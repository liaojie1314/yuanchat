//! 旧 outbox 只通过应用根相对句柄访问；未知归属材料由固定应用钥匙隔离封存。
use super::files::Directory;
use super::*;
use ring::{aead, hkdf};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Arc;

const PLAIN_CHUNK: usize = 512 * 1024;

/// 只在迁移 IPC 内出现的文件描述，公开来源清单不包含文件名。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct LegacyFile {
    id: String,
    name: String,
    bytes: u64,
    sha256: String,
}
/// 有界返回旧目录的一页，游标为文件名摘要。
#[derive(Serialize)]
pub struct LegacyPage {
    files: Vec<LegacyFile>,
    next: Option<String>,
}

pub(super) fn quarantine_ref() -> VaultRef {
    VaultRef {
        server_scope: hex(&Sha256::digest(b"com.yuanchat.legacy-quarantine.v1")),
        user_id: "quarantine".into(),
        vault_id: "00000000000000000000000000000001".into(),
    }
}
pub(super) fn is_quarantine(vault: &VaultRef) -> bool {
    *vault == quarantine_ref()
}

fn old_directory(root: &Path) -> Result<Option<Arc<Directory>>> {
    let app = Directory::root(root)?;
    match app.child("outbox", false, false) {
        Ok(dir) => Ok(Some(dir)),
        Err(STALE) => Ok(None),
        Err(error) => Err(error),
    }
}
fn checked_file(file: &LegacyFile) -> Result<()> {
    if file.name.is_empty()
        || file.name.len() > 1024
        || file.name.contains(['/', '\\', '\0'])
        || file.name == "."
        || file.name == ".."
        || !is_hex(&file.sha256, 64)
        || file.id != hex(&Sha256::digest(file.name.as_bytes()))
        || file.bytes > 9_007_199_254_740_991
    {
        return Err(CORRUPT);
    }
    Ok(())
}
fn fingerprint(directory: &Directory, name: &str) -> Result<LegacyFile> {
    let mut file = directory.file(name, false, false)?;
    let len = file.metadata().map_err(|_| UNAVAILABLE)?.len();
    let mut hash = Sha256::new();
    let mut buffer = vec![0; PLAIN_CHUNK];
    let mut total = 0;
    loop {
        let read = file.read(&mut buffer).map_err(|_| UNAVAILABLE)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
        total += read as u64;
    }
    buffer.fill(0);
    if total != len || file.metadata().map_err(|_| UNAVAILABLE)?.len() != len {
        return Err(CONFLICT);
    }
    let value = LegacyFile {
        id: hex(&Sha256::digest(name.as_bytes())),
        name: name.into(),
        bytes: len,
        sha256: hex(&hash.finalize()),
    };
    checked_file(&value)?;
    Ok(value)
}
pub(super) fn list(root: &Path, after: Option<&str>) -> Result<LegacyPage> {
    if after.is_some_and(|id| !is_hex(id, 64)) {
        return Err(CORRUPT);
    }
    let Some(dir) = old_directory(root)? else {
        return Ok(LegacyPage {
            files: vec![],
            next: None,
        });
    };
    let mut names = dir
        .names()?
        .into_iter()
        .map(|name| (hex(&Sha256::digest(name.as_bytes())), name))
        .collect::<Vec<_>>();
    names.sort_by(|a, b| a.0.cmp(&b.0));
    let names = names
        .into_iter()
        .filter(|(id, _)| after.map_or(true, |cursor| id.as_str() > cursor))
        .take(51)
        .collect::<Vec<_>>();
    let more = names.len() > 50;
    let mut files = Vec::new();
    for (_, name) in names.into_iter().take(50) {
        files.push(fingerprint(&dir, &name)?);
    }
    let next = if more {
        files.last().map(|file| file.id.clone())
    } else {
        None
    };
    Ok(LegacyPage { files, next })
}
pub(super) fn read(root: &Path, file: &LegacyFile, offset: u64) -> Result<String> {
    checked_file(file)?;
    if offset > file.bytes {
        return Err(CORRUPT);
    }
    let dir = old_directory(root)?.ok_or(STALE)?;
    let mut input = dir.file(&file.name, false, false)?;
    if input.metadata().map_err(|_| UNAVAILABLE)?.len() != file.bytes {
        return Err(CONFLICT);
    }
    input
        .seek(SeekFrom::Start(offset))
        .map_err(|_| UNAVAILABLE)?;
    let count = (file.bytes - offset).min(PLAIN_CHUNK as u64) as usize;
    let mut bytes = vec![0; count];
    input.read_exact(&mut bytes).map_err(|_| CONFLICT)?;
    let encoded = STANDARD.encode(&bytes);
    bytes.fill(0);
    Ok(encoded)
}
pub(super) fn remove(root: &Path, file: &LegacyFile) -> Result<bool> {
    checked_file(file)?;
    let Some(dir) = old_directory(root)? else {
        return Ok(false);
    };
    match fingerprint(&dir, &file.name) {
        Ok(current) if current == *file => (),
        Ok(_) => return Err(CONFLICT),
        Err(STALE) => return Ok(false),
        Err(error) => return Err(error),
    }
    // 旧写者退出是迁移前置；最后仍用相对句柄再拒绝符号链接及特殊文件。
    dir.file(&file.name, false, false)?;
    match dir.unlink(&file.name, false) {
        Ok(()) => Ok(true),
        Err(UNAVAILABLE) => Ok(false),
        Err(error) => Err(error),
    }
}

fn random_id() -> Result<String> {
    use rand::RngCore;
    let mut bytes = [0; 16];
    rand::rngs::OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    Ok(hex(&bytes))
}
fn seal(key: &[u8], bytes: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    use rand::RngCore;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| CORRUPT)?,
    );
    let mut nonce = [0; 12];
    rand::rngs::OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| UNAVAILABLE)?;
    let mut body = bytes.to_vec();
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::from(aad),
        &mut body,
    )
    .map_err(|_| UNAVAILABLE)?;
    let mut result = vec![1];
    result.extend_from_slice(&nonce);
    result.extend_from_slice(&body);
    body.fill(0);
    Ok(result)
}
fn open(key: &[u8], bytes: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() < 29 || bytes[0] != 1 {
        return Err(CORRUPT);
    }
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, key).map_err(|_| CORRUPT)?,
    );
    let nonce: [u8; 12] = bytes[1..13].try_into().map_err(|_| CORRUPT)?;
    let mut body = bytes[13..].to_vec();
    let result = key
        .open_in_place(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(aad),
            &mut body,
        )
        .map_err(|_| CORRUPT)?
        .to_vec();
    body.fill(0);
    Ok(result)
}
fn file_key(master: &[u8], file: &VaultFileRef) -> Result<[u8; 32]> {
    struct KeyLength;
    impl hkdf::KeyType for KeyLength {
        fn len(&self) -> usize {
            32
        }
    }
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, file.generation.as_bytes()).extract(master);
    let mut result = [0; 32];
    prk.expand(&[b"yuanchat-vault-file-v1"], KeyLength)
        .map_err(|_| CORRUPT)?
        .fill(&mut result)
        .map_err(|_| CORRUPT)?;
    Ok(result)
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    file_id: String,
    generation: String,
    format: u8,
    plain_bytes: u64,
    chunk_bytes: usize,
    count: u32,
    sha256: String,
}
fn aad(
    vault: &VaultRef,
    file: &VaultFileRef,
    manifest: Option<(&Manifest, u32)>,
) -> Result<Vec<u8>> {
    let mut value = serde_json::json!([
        if manifest.is_some() {
            "yuanchat-vault-file-chunk"
        } else {
            "yuanchat-vault-file-manifest"
        },
        1,
        vault.server_scope,
        vault.user_id,
        vault.vault_id,
        file.file_id,
        file.generation
    ]);
    if let Some((m, index)) = manifest {
        value.as_array_mut().ok_or(CORRUPT)?.extend([
            serde_json::json!(index),
            serde_json::json!(m.count),
            serde_json::json!(m.plain_bytes),
        ]);
    }
    serde_json::to_vec(&value).map_err(|_| CORRUPT)
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
    source: LegacyFile,
    file: VaultFileRef,
}

fn verify(
    store: &Store,
    vault: &VaultRef,
    file: &VaultFileRef,
    expected: &LegacyFile,
    key: &[u8],
) -> Result<()> {
    let mut raw = open(key, &store.manifest(file)?, &aad(vault, file, None)?)?;
    let m: Manifest = serde_json::from_slice(&raw).map_err(|_| CORRUPT)?;
    raw.fill(0);
    if m.format != 1
        || m.file_id != file.file_id
        || m.generation != file.generation
        || m.chunk_bytes != PLAIN_CHUNK
        || m.plain_bytes != expected.bytes
        || u64::from(m.count) != expected.bytes.div_ceil(PLAIN_CHUNK as u64)
        || m.sha256 != expected.sha256
    {
        return Err(CORRUPT);
    }
    let mut hash = Sha256::new();
    let mut total = 0;
    for index in 0..m.count {
        let mut plain = open(
            key,
            &store.read(file, index)?,
            &aad(vault, file, Some((&m, index)))?,
        )?;
        if plain.len() as u64 != (m.plain_bytes - total).min(PLAIN_CHUNK as u64) {
            return Err(CORRUPT);
        }
        total += plain.len() as u64;
        hash.update(&plain);
        plain.fill(0);
    }
    if total != expected.bytes || hex(&hash.finalize()) != expected.sha256 {
        return Err(CORRUPT);
    }
    Ok(())
}

/// 只封存并认证，不删除源；调用方提交恢复 journal 后才条件删除明文。
pub(super) fn quarantine(root: &Path, source: &LegacyFile, created: &Created) -> Result<bool> {
    checked_file(source)?;
    validate_created(created)?;
    let vault = quarantine_ref();
    let store = Store::open(root, &vault)?;
    let directory = old_directory(root)?.ok_or(STALE)?;
    if fingerprint(&directory, &source.name)? != *source {
        return Err(CONFLICT);
    }
    let mut master = decode(&created.master, 32)?;
    let result = (|| {
        let name = format!("quarantine-{}", source.id);
        let associated = serde_json::to_vec(&serde_json::json!([
            "yuanchat-quarantine-source",
            1,
            source.id
        ]))
        .map_err(|_| CORRUPT)?;
        let checkpoint = match store.meta.read(&name, MAX_META) {
            Ok(sealed) => {
                let mut raw = open(&master, &sealed, &associated)?;
                let checkpoint: Checkpoint = serde_json::from_slice(&raw).map_err(|_| CORRUPT)?;
                raw.fill(0);
                checkpoint
            }
            Err(STALE) => {
                let checkpoint = Checkpoint {
                    source: source.clone(),
                    file: VaultFileRef {
                        file_id: random_id()?,
                        generation: random_id()?,
                    },
                };
                let mut raw = serde_json::to_vec(&checkpoint).map_err(|_| CORRUPT)?;
                let sealed = seal(&master, &raw, &associated)?;
                raw.fill(0);
                store.meta.publish(&name, &sealed, MAX_META)?;
                checkpoint
            }
            Err(error) => return Err(error),
        };
        if checkpoint.source != *source {
            return Err(CONFLICT);
        }
        validate_file(&checkpoint.file)?;
        let file = checkpoint.file;
        let mut key = file_key(&master, &file)?;
        let result = (|| {
            match store.manifest(&file) {
                Ok(_) => {
                    verify(&store, &vault, &file, source, &key)?;
                    return Ok(true);
                }
                Err(STALE) => (),
                Err(error) => return Err(error),
            }
            // 同一受保护 checkpoint 的未完成代原位重做，绝不生成重复副本链。
            store.remove(&file)?;
            store.create(&file)?;
            let count =
                u32::try_from(source.bytes.div_ceil(PLAIN_CHUNK as u64)).map_err(|_| CORRUPT)?;
            let manifest = Manifest {
                file_id: file.file_id.clone(),
                generation: file.generation.clone(),
                format: 1,
                plain_bytes: source.bytes,
                chunk_bytes: PLAIN_CHUNK,
                count,
                sha256: source.sha256.clone(),
            };
            let mut input: File = directory.file(&source.name, false, false)?;
            let mut hash = Sha256::new();
            let mut total = 0;
            for index in 0..count {
                let mut plain = vec![0; (source.bytes - total).min(PLAIN_CHUNK as u64) as usize];
                input.read_exact(&mut plain).map_err(|_| CONFLICT)?;
                total += plain.len() as u64;
                hash.update(&plain);
                let sealed = seal(&key, &plain, &aad(&vault, &file, Some((&manifest, index)))?)?;
                plain.fill(0);
                store.write(&file, index, &sealed)?;
            }
            let mut extra = [0];
            if input.read(&mut extra).map_err(|_| UNAVAILABLE)? != 0
                || hex(&hash.finalize()) != source.sha256
            {
                return Err(CONFLICT);
            }
            store.finish(
                &file,
                &seal(
                    &key,
                    &serde_json::to_vec(&manifest).map_err(|_| CORRUPT)?,
                    &aad(&vault, &file, None)?,
                )?,
            )?;
            verify(&store, &vault, &file, source, &key)?;
            Ok(true)
        })();
        key.fill(0);
        result
    })();
    master.fill(0);
    result
}

/// 不依赖旧明文存在，重启后重新认证固定应用隔离副本。
pub(super) fn verify_quarantine(root: &Path, id: &str, created: &Created) -> Result<bool> {
    if !is_hex(id, 64) {
        return Err(CORRUPT);
    }
    validate_created(created)?;
    let vault = quarantine_ref();
    let store = Store::open(root, &vault)?;
    let mut master = decode(&created.master, 32)?;
    let result = (|| {
        let associated =
            serde_json::to_vec(&serde_json::json!(["yuanchat-quarantine-source", 1, id]))
                .map_err(|_| CORRUPT)?;
        let mut raw = open(
            &master,
            &store.meta.read(&format!("quarantine-{id}"), MAX_META)?,
            &associated,
        )?;
        let checkpoint: Checkpoint = serde_json::from_slice(&raw).map_err(|_| CORRUPT)?;
        raw.fill(0);
        checked_file(&checkpoint.source)?;
        validate_file(&checkpoint.file)?;
        if checkpoint.source.id != id {
            return Err(CORRUPT);
        }
        let mut key = file_key(&master, &checkpoint.file)?;
        let result = verify(&store, &vault, &checkpoint.file, &checkpoint.source, &key);
        key.fill(0);
        result.map(|()| true)
    })();
    master.fill(0);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("yuanchat-legacy-{}", random_id().unwrap()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn seed(&self, name: &str, bytes: &[u8]) -> LegacyFile {
            fs::create_dir_all(self.0.join("outbox")).unwrap();
            fs::write(self.0.join("outbox").join(name), bytes).unwrap();
            list(&self.0, None)
                .unwrap()
                .files
                .into_iter()
                .find(|f| f.name == name)
                .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn created() -> Created {
        Created {
            master: STANDARD.encode([7; 32]),
            wrapper: WireWrapper {
                kind: "native".into(),
                provider: "keyring".into(),
                format: 1,
                nonce: None,
                ciphertext: None,
            },
        }
    }

    #[test]
    fn local_vault_legacy_empty_directory_is_not_created() {
        let fixture = Fixture::new();
        assert!(list(&fixture.0, None).unwrap().files.is_empty());
        assert!(!fixture.0.join("outbox").exists());
    }
    #[test]
    fn local_vault_legacy_bounded_read_and_changed_source_preservation() {
        let fixture = Fixture::new();
        let bytes = vec![42; PLAIN_CHUNK + 9];
        let file = fixture.seed("draft-1-报告.txt", &bytes);
        fs::create_dir(fixture.0.join("downloads")).unwrap();
        fs::write(fixture.0.join("downloads/user.txt"), b"user-export").unwrap();
        assert_eq!(list(&fixture.0, None).unwrap().files.len(), 1);
        assert_eq!(
            decode(&read(&fixture.0, &file, 0).unwrap(), PLAIN_CHUNK)
                .unwrap()
                .len(),
            PLAIN_CHUNK
        );
        assert_eq!(
            decode(
                &read(&fixture.0, &file, PLAIN_CHUNK as u64).unwrap(),
                PLAIN_CHUNK
            )
            .unwrap()
            .len(),
            9
        );
        fs::write(
            fixture.0.join("outbox").join(&file.name),
            vec![43; bytes.len()],
        )
        .unwrap();
        assert_eq!(remove(&fixture.0, &file), Err(CONFLICT));
        assert!(fixture.0.join("outbox").join(&file.name).exists());
        assert_eq!(
            fs::read(fixture.0.join("downloads/user.txt")).unwrap(),
            b"user-export"
        );
    }
    #[test]
    fn local_vault_legacy_pagination_does_not_repeat_entries() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("outbox")).unwrap();
        for i in 0..51 {
            fs::write(
                fixture.0.join("outbox").join(format!("draft-{i}")),
                b"fixture",
            )
            .unwrap();
        }
        let first = list(&fixture.0, None).unwrap();
        assert_eq!(first.files.len(), 50);
        let second = list(&fixture.0, first.next.as_deref()).unwrap();
        assert_eq!(second.files.len(), 1);
        assert!(second.next.is_none());
        assert!(!first.files.iter().any(|file| file.id == second.files[0].id));
    }
    #[cfg(unix)]
    #[test]
    fn local_vault_legacy_rejects_symlinks_hardlinks_and_nested_directories() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("outside")).unwrap();
        fs::write(fixture.0.join("outside/keep"), b"keep").unwrap();
        symlink(fixture.0.join("outside"), fixture.0.join("outbox")).unwrap();
        assert!(list(&fixture.0, None).is_err());
        fs::remove_file(fixture.0.join("outbox")).unwrap();
        fs::create_dir(fixture.0.join("outbox")).unwrap();
        symlink(
            fixture.0.join("outside/keep"),
            fixture.0.join("outbox/link"),
        )
        .unwrap();
        assert!(list(&fixture.0, None).is_err());
        fs::remove_file(fixture.0.join("outbox/link")).unwrap();
        fs::hard_link(
            fixture.0.join("outside/keep"),
            fixture.0.join("outbox/link"),
        )
        .unwrap();
        assert!(list(&fixture.0, None).is_err());
        fs::remove_file(fixture.0.join("outbox/link")).unwrap();
        fs::create_dir(fixture.0.join("outbox/nested")).unwrap();
        assert!(list(&fixture.0, None).is_err());
        assert_eq!(fs::read(fixture.0.join("outside/keep")).unwrap(), b"keep");
    }
    #[test]
    fn local_vault_quarantine_keeps_source_and_reuses_protected_checkpoint() {
        let fixture = Fixture::new();
        let bytes = b"fixture-only orphan plaintext private contents".repeat(40000);
        let source = fixture.seed("orphan-private-name.bin", &bytes);
        let material = created();
        assert!(quarantine(&fixture.0, &source, &material).unwrap());
        assert!(fixture.0.join("outbox").join(&source.name).exists());
        let store = Store::open(&fixture.0, &quarantine_ref()).unwrap();
        assert!(store
            .directory
            .path
            .starts_with(fixture.0.join("quarantine")));
        let before = store.directory.names().unwrap();
        assert_eq!(before.len(), 1);
        assert!(!before[0].contains("orphan"));
        let record = store
            .meta
            .read(&format!("quarantine-{}", source.id), MAX_META)
            .unwrap();
        assert!(!record
            .windows(source.name.len())
            .any(|w| w == source.name.as_bytes()));
        drop(store);
        assert!(quarantine(&fixture.0, &source, &material).unwrap());
        let store = Store::open(&fixture.0, &quarantine_ref()).unwrap();
        assert_eq!(store.directory.names().unwrap(), before);
        drop(store);
        assert!(remove(&fixture.0, &source).unwrap());
        assert!(verify_quarantine(&fixture.0, &source.id, &material).unwrap());
        assert!(!fixture.0.join("outbox").join(&source.name).exists());
    }
    #[test]
    fn local_vault_quarantine_partial_generation_resumes_and_corruption_preserves_source() {
        let fixture = Fixture::new();
        let source = fixture.seed("orphan.bin", &vec![8; PLAIN_CHUNK + 4]);
        let material = created();
        quarantine(&fixture.0, &source, &material).unwrap();
        let store = Store::open(&fixture.0, &quarantine_ref()).unwrap();
        let id = store.directory.names().unwrap().pop().unwrap();
        let base = store.directory.path.join(&id);
        let generation = fs::read_dir(&base).unwrap().next().unwrap().unwrap().path();
        drop(store);
        fs::remove_file(generation.join("manifest")).unwrap();
        assert!(quarantine(&fixture.0, &source, &material).unwrap());
        assert!(generation.join("manifest").exists());
        let path = generation.join("0000000000.chunk");
        let mut bytes = fs::read(&path).unwrap();
        bytes[20] ^= 1;
        fs::write(&path, bytes).unwrap();
        assert_eq!(quarantine(&fixture.0, &source, &material), Err(CORRUPT));
        assert!(fixture.0.join("outbox").join(&source.name).exists());
    }
    #[test]
    fn local_vault_quarantine_matches_shared_hkdf_and_chunk_aad() {
        let file = VaultFileRef {
            file_id: "c".repeat(32),
            generation: "d".repeat(32),
        };
        let key = file_key(&[7; 32], &file).unwrap();
        assert_eq!(
            hex(&key),
            "f238706d3c007c32bd6b03f357336b5e71b5e68711a3c1d851f8d18f85f72355"
        );
        let vault = VaultRef {
            server_scope: "a".repeat(64),
            user_id: "quarantine".into(),
            vault_id: "b".repeat(32),
        };
        let manifest = Manifest {
            file_id: file.file_id.clone(),
            generation: file.generation.clone(),
            format: 1,
            plain_bytes: 3,
            chunk_bytes: PLAIN_CHUNK,
            count: 1,
            sha256: hex(&Sha256::digest([1, 2, 3])),
        };
        let sealed = STANDARD
            .decode("AQUFBQUFBQUFBQUFBckPSUzFN1+h+iOOArr+PI5tNRU=")
            .unwrap();
        assert_eq!(
            open(
                &key,
                &sealed,
                &aad(&vault, &file, Some((&manifest, 0))).unwrap()
            )
            .unwrap(),
            vec![1, 2, 3]
        );
    }
}
