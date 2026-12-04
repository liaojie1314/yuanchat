//! 相对目录句柄的密文存储；所有叶节点独占创建，拒绝符号链接与特殊文件。
use super::*;
use fs2::FileExt;
use rand::RngCore;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::sync::Arc;

#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_SHARE_READ, FILE_SHARE_WRITE, MOVEFILE_WRITE_THROUGH,
};

const MAX_FILES: usize = 1_000_000;
const COMPLETION_HEADER: usize = 5;

fn io_error(error: std::io::Error) -> VaultError {
    match error.kind() {
        std::io::ErrorKind::AlreadyExists => CONFLICT,
        std::io::ErrorKind::NotFound => STALE,
        _ => UNAVAILABLE,
    }
}

/// Unix 用 openat 固定父目录，Windows 保留禁止删除共享的父目录句柄。
pub(super) struct Directory {
    handle: File,
    pub(super) path: PathBuf,
    _parent: Option<Arc<Directory>>,
}

impl Directory {
    pub(super) fn root(path: &Path) -> Result<Arc<Self>> {
        // 根目录来自 Tauri 的应用目录解析器，不接受 WebView 传入路径。
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(io_error)?;
        }
        match fs::create_dir(path) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(io_error(error)),
        }
        if fs::symlink_metadata(path)
            .map_err(io_error)?
            .file_type()
            .is_symlink()
        {
            return Err(CORRUPT);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
        }
        let handle = options.open(path).map_err(io_error)?;
        Self::check_directory(&handle)?;
        Ok(Arc::new(Self {
            handle,
            path: path.to_path_buf(),
            _parent: None,
        }))
    }

    fn check_directory(handle: &File) -> Result<()> {
        let metadata = handle.metadata().map_err(io_error)?;
        if !metadata.is_dir() {
            return Err(CORRUPT);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(CORRUPT);
            }
        }
        Ok(())
    }

    fn name(name: &str) -> Result<std::ffi::CString> {
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
            return Err(CORRUPT);
        }
        std::ffi::CString::new(name).map_err(|_| CORRUPT)
    }

    pub(super) fn child(
        self: &Arc<Self>,
        name: &str,
        create: bool,
        exclusive: bool,
    ) -> Result<Arc<Self>> {
        let component = Self::name(name)?;
        let path = self.path.join(name);
        #[cfg(unix)]
        {
            use std::os::fd::{AsRawFd, FromRawFd};
            if create {
                // 所有系统调用都相对已打开的父目录；路径替换不能把操作重定向到外部。
                let result =
                    unsafe { libc::mkdirat(self.handle.as_raw_fd(), component.as_ptr(), 0o700) };
                if result != 0 {
                    let error = std::io::Error::last_os_error();
                    if exclusive || error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(io_error(error));
                    }
                } else {
                    self.sync()?;
                }
            }
            let fd = unsafe {
                libc::openat(
                    self.handle.as_raw_fd(),
                    component.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                let error = std::io::Error::last_os_error();
                return Err(
                    if matches!(
                        error.raw_os_error(),
                        Some(libc::ELOOP) | Some(libc::ENOTDIR)
                    ) {
                        CORRUPT
                    } else {
                        io_error(error)
                    },
                );
            }
            let handle = unsafe { File::from_raw_fd(fd) };
            Self::check_directory(&handle)?;
            Ok(Arc::new(Self {
                handle,
                path,
                _parent: Some(self.clone()),
            }))
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            if create {
                match fs::create_dir(&path) {
                    Ok(()) => (),
                    Err(e) if !exclusive && e.kind() == std::io::ErrorKind::AlreadyExists => (),
                    Err(e) => return Err(io_error(e)),
                }
            }
            let handle = OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(&path)
                .map_err(io_error)?;
            Self::check_directory(&handle)?;
            Ok(Arc::new(Self {
                handle,
                path,
                _parent: Some(self.clone()),
            }))
        }
    }

    pub(super) fn file(&self, name: &str, create: bool, exclusive: bool) -> Result<File> {
        let component = Self::name(name)?;
        #[cfg(unix)]
        let file = {
            use std::os::fd::{AsRawFd, FromRawFd};
            let mut flags = libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
            flags |= if create {
                libc::O_RDWR | libc::O_CREAT
            } else {
                libc::O_RDONLY
            };
            if exclusive {
                flags |= libc::O_EXCL;
            }
            let fd =
                unsafe { libc::openat(self.handle.as_raw_fd(), component.as_ptr(), flags, 0o600) };
            if fd < 0 {
                let error = std::io::Error::last_os_error();
                return Err(if error.raw_os_error() == Some(libc::ELOOP) {
                    CORRUPT
                } else {
                    io_error(error)
                });
            }
            unsafe { File::from_raw_fd(fd) }
        };
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            OpenOptions::new()
                .read(true)
                .write(create)
                .create(create)
                .create_new(exclusive)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(self.path.join(name))
                .map_err(io_error)?
        };
        let metadata = file.metadata().map_err(io_error)?;
        if !metadata.is_file() {
            return Err(CORRUPT);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if metadata.nlink() != 1 {
                return Err(CORRUPT);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(CORRUPT);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::{
                GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            };
            let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
                return Err(UNAVAILABLE);
            }
            if unsafe { info.assume_init() }.nNumberOfLinks != 1 {
                return Err(CORRUPT);
            }
        }
        Ok(file)
    }

    pub(super) fn read(&self, name: &str, limit: usize) -> Result<Vec<u8>> {
        let file = self.file(name, false, false)?;
        if file.metadata().map_err(io_error)?.len() > limit as u64 {
            return Err(CORRUPT);
        }
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if bytes.len() > limit {
            return Err(CORRUPT);
        }
        Ok(bytes)
    }

    fn write_new(&self, name: &str, bytes: &[u8], limit: usize) -> Result<()> {
        if bytes.len() > limit {
            return Err(CORRUPT);
        }
        let mut file = self.file(name, true, true)?;
        file.write_all(bytes).map_err(io_error)?;
        file.sync_all().map_err(io_error)?;
        drop(file);
        if self.read(name, limit)? != bytes {
            return Err(CORRUPT);
        }
        self.sync()
    }

    pub(super) fn publish(&self, name: &str, bytes: &[u8], limit: usize) -> Result<()> {
        let mut random = [0; 16];
        rand::rngs::OsRng
            .try_fill_bytes(&mut random)
            .map_err(|_| UNAVAILABLE)?;
        let temporary = format!(".tmp-{}", hex(&random));
        self.write_new(&temporary, bytes, limit)?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let source = Self::name(&temporary)?;
            let target = Self::name(name)?;
            // 原子提交且目标必须不存在；进程中断不会留下双硬链接或覆盖已完成记录。
            #[cfg(any(target_os = "linux", target_os = "android"))]
            let status = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    self.handle.as_raw_fd(),
                    source.as_ptr(),
                    self.handle.as_raw_fd(),
                    target.as_ptr(),
                    libc::RENAME_NOREPLACE,
                )
            };
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            let status = unsafe {
                libc::renameatx_np(
                    self.handle.as_raw_fd(),
                    source.as_ptr(),
                    self.handle.as_raw_fd(),
                    target.as_ptr(),
                    libc::RENAME_EXCL,
                )
            };
            if status != 0 {
                return Err(io_error(std::io::Error::last_os_error()));
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            let source: Vec<u16> = self
                .path
                .join(&temporary)
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            let target: Vec<u16> = self
                .path
                .join(name)
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            // 不设置 REPLACE_EXISTING，已有文件只能由调用者显式清理指定 generation。
            if unsafe {
                windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                    source.as_ptr(),
                    target.as_ptr(),
                    MOVEFILE_WRITE_THROUGH,
                )
            } == 0
            {
                return Err(io_error(std::io::Error::last_os_error()));
            }
        }
        self.sync()?;
        if self.read(name, limit)? != bytes {
            return Err(CORRUPT);
        }
        Ok(())
    }

    pub(super) fn names(&self) -> Result<Vec<String>> {
        let mut names = Vec::new();
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            struct Stream(*mut libc::DIR);
            impl Drop for Stream {
                fn drop(&mut self) {
                    unsafe {
                        libc::closedir(self.0);
                    }
                }
            }
            // 重新打开当前目录，避免 dup 共享读游标使第二次枚举漏掉文件。
            let fd = unsafe {
                libc::openat(
                    self.handle.as_raw_fd(),
                    b".\0".as_ptr().cast(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err(UNAVAILABLE);
            }
            let pointer = unsafe { libc::fdopendir(fd) };
            if pointer.is_null() {
                unsafe {
                    libc::close(fd);
                }
                return Err(UNAVAILABLE);
            }
            let stream = Stream(pointer);
            loop {
                #[cfg(target_os = "linux")]
                let errno = unsafe { libc::__errno_location() };
                #[cfg(target_os = "android")]
                let errno = unsafe { libc::__errno() };
                #[cfg(any(target_os = "macos", target_os = "ios"))]
                let errno = unsafe { libc::__error() };
                unsafe {
                    *errno = 0;
                }
                let item = unsafe { libc::readdir(stream.0) };
                if item.is_null() {
                    if unsafe { *errno } != 0 {
                        return Err(UNAVAILABLE);
                    }
                    break;
                }
                let name = unsafe { std::ffi::CStr::from_ptr((*item).d_name.as_ptr()) }
                    .to_str()
                    .map_err(|_| CORRUPT)?;
                if name == "." || name == ".." {
                    continue;
                }
                if names.len() >= MAX_FILES {
                    return Err(CORRUPT);
                }
                names.push(name.to_owned());
            }
        }
        #[cfg(windows)]
        {
            for item in fs::read_dir(&self.path).map_err(io_error)? {
                if names.len() >= MAX_FILES {
                    return Err(CORRUPT);
                }
                names.push(
                    item.map_err(io_error)?
                        .file_name()
                        .into_string()
                        .map_err(|_| CORRUPT)?,
                );
            }
        }
        Ok(names)
    }

    pub(super) fn unlink(&self, name: &str, directory: bool) -> Result<()> {
        let component = Self::name(name)?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let flags = if directory { libc::AT_REMOVEDIR } else { 0 };
            if unsafe { libc::unlinkat(self.handle.as_raw_fd(), component.as_ptr(), flags) } != 0 {
                return Err(io_error(std::io::Error::last_os_error()));
            }
        }
        #[cfg(windows)]
        {
            let path = self.path.join(name);
            if directory {
                fs::remove_dir(path)
            } else {
                fs::remove_file(path)
            }
            .map_err(io_error)?;
        }
        self.sync()
    }

    fn sync(&self) -> Result<()> {
        #[cfg(unix)]
        self.handle.sync_all().map_err(io_error)?;
        Ok(())
    }
}

/// 显式解锁，避免尚未 exec 的子进程暂时持有同一个打开文件对象。
struct StoreLock(File);

impl Drop for StoreLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.0);
    }
}

/// 同一保险库的初始化和文件写入共用 OS 锁，进程退出自动释放。
pub(super) struct Store {
    _lock: StoreLock,
    pub(super) meta: Arc<Directory>,
    pub(super) directory: Arc<Directory>,
    pub(super) digest: String,
}

impl Store {
    pub(super) fn open(root: &Path, vault: &VaultRef) -> Result<Self> {
        validate_vault(vault)?;
        let root = Directory::root(root)?;
        let meta = root.child("vault-meta", true, false)?;
        let digest = scope_digest(vault)?;
        let lock = meta.file(&format!("{digest}.lock"), true, false)?;
        FileExt::try_lock_exclusive(&lock).map_err(|e| {
            if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
                BUSY
            } else {
                UNAVAILABLE
            }
        })?;
        let lock = StoreLock(lock);
        let directory = if legacy::is_quarantine(vault) {
            root.child("quarantine", true, false)?
        } else {
            root.child("vault-files", true, false)?
                .child(&digest, true, false)?
        };
        Ok(Self {
            _lock: lock,
            meta,
            directory,
            digest,
        })
    }

    fn generation(&self, file: &VaultFileRef) -> Result<Arc<Directory>> {
        validate_file(file)?;
        self.directory
            .child(&file.file_id, false, false)?
            .child(&file.generation, false, false)
    }

    pub(super) fn create(&self, file: &VaultFileRef) -> Result<()> {
        validate_file(file)?;
        self.directory
            .child(&file.file_id, true, false)?
            .child(&file.generation, true, true)?;
        Ok(())
    }

    pub(super) fn write(&self, file: &VaultFileRef, index: u32, data: &[u8]) -> Result<()> {
        let generation = self.generation(file)?;
        match generation.read("manifest", MAX_META + COMPLETION_HEADER) {
            Ok(_) => return Err(CONFLICT),
            Err(STALE) => (),
            Err(error) => return Err(error),
        }
        if index as usize >= MAX_FILES - 1 {
            return Err(CORRUPT);
        }
        generation.write_new(&format!("{index:010}.chunk"), data, MAX_CHUNK)
    }

    pub(super) fn read(&self, file: &VaultFileRef, index: u32) -> Result<Vec<u8>> {
        if index as usize >= MAX_FILES - 1 {
            return Err(CORRUPT);
        }
        self.generation(file)?
            .read(&format!("{index:010}.chunk"), MAX_CHUNK)
    }

    pub(super) fn finish(&self, file: &VaultFileRef, data: &[u8]) -> Result<()> {
        let generation = self.generation(file)?;
        match generation.read("manifest", MAX_META + COMPLETION_HEADER) {
            Ok(_) => return Err(CONFLICT),
            Err(STALE) => (),
            Err(error) => return Err(error),
        }
        if data.len() > MAX_META {
            return Err(CORRUPT);
        }
        let count = Self::chunk_count(&generation)?;
        let mut completed = Vec::with_capacity(data.len() + COMPLETION_HEADER);
        completed.push(1);
        completed.extend_from_slice(&count.to_be_bytes());
        completed.extend_from_slice(data);
        generation.publish("manifest", &completed, MAX_META + COMPLETION_HEADER)
    }

    pub(super) fn manifest(&self, file: &VaultFileRef) -> Result<Vec<u8>> {
        let generation = self.generation(file)?;
        let bytes = generation.read("manifest", MAX_META + COMPLETION_HEADER)?;
        if bytes.len() < COMPLETION_HEADER || bytes[0] != 1 {
            return Err(CORRUPT);
        }
        let count = u32::from_be_bytes(bytes[1..5].try_into().map_err(|_| CORRUPT)?);
        if count as usize >= MAX_FILES || count != Self::chunk_count(&generation)? {
            return Err(CORRUPT);
        }
        Ok(bytes[COMPLETION_HEADER..].to_vec())
    }

    fn validate_name(name: &str) -> Result<()> {
        if name == "manifest"
            || (name.len() == 16
                && name.ends_with(".chunk")
                && name.as_bytes()[..10].iter().all(|x| x.is_ascii_digit()))
            || (name.starts_with(".tmp-") && is_hex(&name[5..], 32))
        {
            Ok(())
        } else {
            Err(CORRUPT)
        }
    }

    fn chunk_count(generation: &Directory) -> Result<u32> {
        let mut count = 0u32;
        let mut maximum = 0u32;
        for name in generation.names()? {
            Self::validate_name(&name)?;
            let file = generation.file(&name, false, false)?;
            if name.ends_with(".chunk") {
                let index = name[..10].parse::<u32>().map_err(|_| CORRUPT)?;
                if index as usize >= MAX_FILES - 1
                    || file.metadata().map_err(io_error)?.len() > MAX_CHUNK as u64
                {
                    return Err(CORRUPT);
                }
                count += 1;
                maximum = maximum.max(index);
            } else if file.metadata().map_err(io_error)?.len()
                > (MAX_META + COMPLETION_HEADER) as u64
            {
                return Err(CORRUPT);
            }
        }
        // 文件名唯一，最大下标等于 count-1 即可证明下标集合连续且从零开始。
        if count > 0 && maximum != count - 1 {
            return Err(CORRUPT);
        }
        Ok(count)
    }

    pub(super) fn remove(&self, file: &VaultFileRef) -> Result<()> {
        validate_file(file)?;
        let generation = match self.generation(file) {
            Ok(v) => v,
            Err(STALE) => return Ok(()),
            Err(e) => return Err(e),
        };
        // 不递归删除子目录；遇到不是本存储生成的名字或特殊节点则保留整代数据。
        let names = generation.names()?;
        for name in &names {
            Self::validate_name(name)?;
            generation.file(name, false, false)?;
        }
        for name in names {
            generation.unlink(&name, false)?;
        }
        drop(generation);
        self.directory
            .child(&file.file_id, false, false)?
            .unlink(&file.generation, true)
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn local_vault_drop_unlocks_inherited_descriptor() {
    use super::tests::{vault, Fixture};

    let fixture = Fixture::new();
    let vault = vault();
    let store = Store::open(&fixture.0, &vault).unwrap();
    // dup 和 fork 继承的描述符都引用同一个打开文件对象。
    let inherited = store._lock.0.try_clone().unwrap();
    assert!(matches!(Store::open(&fixture.0, &vault), Err(BUSY)));
    drop(store);
    let reopened = Store::open(&fixture.0, &vault).unwrap();
    drop(inherited);
    assert!(matches!(Store::open(&fixture.0, &vault), Err(BUSY)));
    drop(reopened);
}
