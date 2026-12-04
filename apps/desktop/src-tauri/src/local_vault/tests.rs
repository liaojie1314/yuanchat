use super::*;
use std::fs;

/// 每个用例只访问本轮专用临时目录，并在完成时回收。
pub(super) struct Fixture(pub(super) PathBuf);
impl Fixture {
    pub(super) fn new() -> Self {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("yuanchat-vault-{}-{suffix}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) fn vault() -> VaultRef {
    VaultRef {
        server_scope: "a".repeat(64),
        user_id: "测试用户:/\\../one".into(),
        vault_id: "b".repeat(32),
    }
}
fn file() -> VaultFileRef {
    VaultFileRef {
        file_id: "c".repeat(32),
        generation: "d".repeat(32),
    }
}

#[test]
fn local_vault_rejects_auxiliary_windows_and_invalid_scope() {
    assert!(ensure_main("main").is_ok());
    for label in ["search", "call", "login", "register", "forgot-password", ""] {
        assert_eq!(ensure_main(label), Err(UNAVAILABLE));
    }
    assert!(validate_vault(&vault()).is_ok());
    let mut v = vault();
    v.user_id.clear();
    assert_eq!(validate_vault(&v), Err(CORRUPT));
    v = vault();
    v.user_id = "界".repeat(342);
    assert_eq!(validate_vault(&v), Err(CORRUPT));
    v = vault();
    v.server_scope = "A".repeat(64);
    assert_eq!(validate_vault(&v), Err(CORRUPT));
    v = vault();
    v.vault_id = "../escape".into();
    assert_eq!(validate_vault(&v), Err(CORRUPT));
    let mut f = file();
    f.generation = "../escape".into();
    assert_eq!(validate_file(&f), Err(CORRUPT));
}

#[test]
fn local_vault_bounds_base64_before_allocation() {
    let encoded = STANDARD.encode(vec![7; MAX_CHUNK]);
    assert_eq!(decode(&encoded, MAX_CHUNK).unwrap().len(), MAX_CHUNK);
    assert_eq!(
        decode(&STANDARD.encode(vec![7; MAX_CHUNK + 1]), MAX_CHUNK),
        Err(CORRUPT)
    );
    assert_eq!(decode("!invalid!", MAX_CHUNK), Err(CORRUPT));
    assert!(encoded.len() + 16_384 < 1024 * 1024);
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn mock_entry() -> keyring::Entry {
    keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()))
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_create_retry_and_lost_key_preserve_initialized_data() {
    let fixture = Fixture::new();
    let v = vault();
    let entry = mock_entry();
    let first = create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)).unwrap();
    let again = create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)).unwrap();
    assert!(first.master == again.master);
    assert!(
        unlock_with(&fixture.0, &v, &first.wrapper, |old| desktop_material(
            &entry,
            Some(old),
            false
        ))
        .unwrap()
            == first.master
    );
    let record = fs::read_dir(fixture.0.join("vault-meta"))
        .unwrap()
        .filter_map(|e| e.ok())
        .find(|e| e.path().extension().is_some_and(|x| x == "json"))
        .unwrap()
        .path();
    let bytes = fs::read(&record).unwrap();
    assert!(!bytes
        .windows(first.master.len())
        .any(|part| part == first.master.as_bytes()));
    let raw = STANDARD.decode(&first.master).unwrap();
    assert!(!bytes.windows(raw.len()).any(|part| part == raw));
    entry.delete_credential().unwrap();
    assert!(matches!(
        create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)),
        Err(UNAVAILABLE)
    ));
    assert!(matches!(entry.get_secret(), Err(keyring::Error::NoEntry)));
    assert_eq!(fs::read(record).unwrap(), bytes);
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_recovers_existing_key_without_record_and_rejects_bad_records() {
    let fixture = Fixture::new();
    let v = vault();
    let entry = mock_entry();
    entry.set_secret(&[43; 32]).unwrap();
    let first = create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)).unwrap();
    assert!(first.master == STANDARD.encode([43; 32]));
    let mut wrong = v.clone();
    wrong.user_id.push('x');
    assert!(matches!(
        unlock_with(&fixture.0, &wrong, &first.wrapper, |old| desktop_material(
            &entry,
            Some(old),
            false
        )),
        Err(UNAVAILABLE)
    ));
    let record = fs::read_dir(fixture.0.join("vault-meta"))
        .unwrap()
        .filter_map(|e| e.ok())
        .find(|e| e.path().extension().is_some_and(|x| x == "json"))
        .unwrap()
        .path();
    fs::write(&record, b"broken").unwrap();
    assert!(matches!(
        create_with(&fixture.0, &v, |_| panic!(
            "corrupt record must not access system keys"
        )),
        Err(CORRUPT)
    ));
    assert_eq!(fs::read(record).unwrap(), b"broken");
}

#[test]
fn local_vault_files_are_bounded_exclusive_and_finished_atomically() {
    let fixture = Fixture::new();
    let store = Store::open(&fixture.0, &vault()).unwrap();
    let f = file();
    store.create(&f).unwrap();
    assert_eq!(store.create(&f), Err(CONFLICT));
    assert_eq!(store.manifest(&f), Err(STALE));
    let chunk = vec![9; MAX_CHUNK];
    store.write(&f, 0, &chunk).unwrap();
    assert_eq!(store.read(&f, 0).unwrap(), chunk);
    assert_eq!(store.write(&f, 0, &[4; 40]), Err(CONFLICT));
    assert_eq!(store.write(&f, 1, &vec![0; MAX_CHUNK + 1]), Err(CORRUPT));
    assert_eq!(store.finish(&f, &vec![0; MAX_META + 1]), Err(CORRUPT));
    assert_eq!(store.manifest(&f), Err(STALE));
    store.finish(&f, b"sealed manifest").unwrap();
    assert_eq!(store.manifest(&f).unwrap(), b"sealed manifest");
    assert_eq!(store.write(&f, 1, b"late"), Err(CONFLICT));
    assert_eq!(store.finish(&f, b"replacement"), Err(CONFLICT));
    let mut other = f.clone();
    other.generation = "e".repeat(32);
    store.create(&other).unwrap();
    store.write(&other, 0, b"keep").unwrap();
    store.remove(&f).unwrap();
    assert_eq!(store.read(&other, 0).unwrap(), b"keep");
    assert_eq!(store.read(&f, 0), Err(STALE));
}

#[cfg(unix)]
#[test]
fn local_vault_rejects_symlinks_without_touching_external_bytes() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let outside = Fixture::new();
    fs::write(outside.0.join("precious"), b"keep").unwrap();
    symlink(&outside.0, fixture.0.join("vault-meta")).unwrap();
    assert!(matches!(Store::open(&fixture.0, &vault()), Err(CORRUPT)));
    fs::remove_file(fixture.0.join("vault-meta")).unwrap();
    symlink(&outside.0, fixture.0.join("vault-files")).unwrap();
    assert!(matches!(Store::open(&fixture.0, &vault()), Err(CORRUPT)));
    assert_eq!(fs::read(outside.0.join("precious")).unwrap(), b"keep");
}

#[test]
fn local_vault_finished_manifest_rejects_appended_missing_or_oversized_chunks() {
    let fixture = Fixture::new();
    let v = vault();
    let f = file();
    let store = Store::open(&fixture.0, &v).unwrap();
    store.create(&f).unwrap();
    store.write(&f, 0, b"sealed chunk").unwrap();
    store.finish(&f, b"manifest").unwrap();
    let directory = fixture
        .0
        .join("vault-files")
        .join(scope_digest(&v).unwrap())
        .join(&f.file_id)
        .join(&f.generation);
    fs::write(directory.join("0000000001.chunk"), b"appended").unwrap();
    assert_eq!(store.manifest(&f), Err(CORRUPT));
    fs::remove_file(directory.join("0000000001.chunk")).unwrap();
    fs::remove_file(directory.join("0000000000.chunk")).unwrap();
    assert_eq!(store.manifest(&f), Err(CORRUPT));
    fs::write(directory.join("0000000000.chunk"), vec![0; MAX_CHUNK + 1]).unwrap();
    assert_eq!(store.read(&f, 0), Err(CORRUPT));
    assert_eq!(store.manifest(&f), Err(CORRUPT));
}

#[test]
fn local_vault_finish_rejects_gaps_and_supports_empty_files() {
    let fixture = Fixture::new();
    let store = Store::open(&fixture.0, &vault()).unwrap();
    let f = file();
    store.create(&f).unwrap();
    store.write(&f, 1, b"orphan chunk").unwrap();
    assert_eq!(store.finish(&f, b"manifest"), Err(CORRUPT));
    assert_eq!(store.manifest(&f), Err(STALE));
    assert_eq!(store.read(&f, 1).unwrap(), b"orphan chunk");
    let mut empty = f;
    empty.generation = "e".repeat(32);
    store.create(&empty).unwrap();
    store.finish(&empty, b"empty manifest").unwrap();
    assert_eq!(store.manifest(&empty).unwrap(), b"empty manifest");
}

#[test]
fn local_vault_rejects_missing_record_when_protected_files_exist() {
    let fixture = Fixture::new();
    let v = vault();
    {
        let store = Store::open(&fixture.0, &v).unwrap();
        store.create(&file()).unwrap();
    }
    assert!(matches!(
        create_with(&fixture.0, &v, |_| panic!(
            "must not generate a replacement"
        )),
        Err(UNAVAILABLE)
    ));
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_failed_record_commit_keeps_key_for_retry() {
    let fixture = Fixture::new();
    let v = vault();
    let entry = mock_entry();
    let destination = fixture
        .0
        .join("vault-meta")
        .join(format!("{}.json", scope_digest(&v).unwrap()));
    let result = create_with(&fixture.0, &v, |old| {
        let created = desktop_material(&entry, old, true)?;
        fs::create_dir(&destination).unwrap();
        Ok(created)
    });
    assert!(result.is_err());
    let retained = entry.get_secret().unwrap();
    fs::remove_dir(&destination).unwrap();
    let retry = create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)).unwrap();
    assert!(retry.master == STANDARD.encode(retained));
}

#[test]
fn local_vault_android_retry_uses_recorded_wrapper() {
    let fixture = Fixture::new();
    let v = vault();
    let wrapped = WireWrapper {
        kind: "native".into(),
        provider: "android-keystore".into(),
        format: 1,
        nonce: Some(STANDARD.encode([2; 12])),
        ciphertext: Some(STANDARD.encode([3; 48])),
    };
    let master = STANDARD.encode([4; 32]);
    let first = create_with(&fixture.0, &v, |old| {
        assert!(old.is_none());
        Ok(Created {
            master: master.clone(),
            wrapper: wrapped.clone(),
        })
    })
    .unwrap();
    let again = create_with(&fixture.0, &v, |old| {
        assert!(old == Some(&wrapped));
        Ok(Created {
            master: master.clone(),
            wrapper: old.unwrap().clone(),
        })
    })
    .unwrap();
    assert!(first.master == again.master && first.wrapper == again.wrapper);
    let mut wrong = wrapped;
    wrong.nonce = Some(STANDARD.encode([8; 12]));
    assert!(matches!(
        unlock_with(&fixture.0, &v, &wrong, |_| panic!(
            "wrong wrapper must not reach keystore"
        )),
        Err(CORRUPT)
    ));
}

#[cfg(unix)]
#[test]
fn local_vault_nested_links_and_unexpected_files_preserve_data() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let outside = Fixture::new();
    let v = vault();
    let f = file();
    let store = Store::open(&fixture.0, &v).unwrap();
    store.create(&f).unwrap();
    let directory = fixture
        .0
        .join("vault-files")
        .join(scope_digest(&v).unwrap())
        .join(&f.file_id)
        .join(&f.generation);
    let secret = outside.0.join("secret");
    fs::write(&secret, b"outside").unwrap();
    symlink(&secret, directory.join("0000000000.chunk")).unwrap();
    assert_eq!(store.read(&f, 0), Err(CORRUPT));
    assert_eq!(store.remove(&f), Err(CORRUPT));
    fs::remove_file(directory.join("0000000000.chunk")).unwrap();
    fs::hard_link(&secret, directory.join("0000000000.chunk")).unwrap();
    assert_eq!(store.read(&f, 0), Err(CORRUPT));
    assert_eq!(store.remove(&f), Err(CORRUPT));
    fs::remove_file(directory.join("0000000000.chunk")).unwrap();
    store.write(&f, 0, b"keep inside").unwrap();
    fs::create_dir(directory.join("unexpected")).unwrap();
    assert_eq!(store.remove(&f), Err(CORRUPT));
    assert_eq!(store.read(&f, 0).unwrap(), b"keep inside");
    assert_eq!(fs::read(secret).unwrap(), b"outside");
}

/// 用测试二进制的独立子进程验证 OS 锁，不连接真实系统凭据服务。
#[test]
fn local_vault_process_worker() {
    let Ok(root) = std::env::var("YUANCHAT_VAULT_TEST_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let v = vault();
    let mode = std::env::var("YUANCHAT_VAULT_TEST_MODE").unwrap();
    if mode == "hold" {
        let _store = Store::open(&root, &v).unwrap();
        fs::write(root.join("ready"), b"ready").unwrap();
        let mut input = [0; 1];
        std::io::Read::read_exact(&mut std::io::stdin(), &mut input).unwrap();
        return;
    }
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        let entry = mock_entry();
        entry.set_secret(&[13; 32]).unwrap();
        for _ in 0..500 {
            let result = create_with(&root, &v, |old| {
                if old.is_none() {
                    fs::write(root.join("ready"), b"ready").unwrap();
                    let mut events = fs::OpenOptions::new()
                        .append(true)
                        .create(true)
                        .open(root.join("events"))
                        .unwrap();
                    std::io::Write::write_all(&mut events, b"created\n").unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
                desktop_material(&entry, old, true)
            });
            match result {
                Ok(value) => {
                    assert!(value.master == STANDARD.encode([13; 32]));
                    return;
                }
                Err(BUSY) => std::thread::sleep(std::time::Duration::from_millis(10)),
                Err(error) => panic!("creation failed: {}", error.code),
            }
        }
        panic!("creation remained busy");
    }
}

struct Worker(std::process::Child);
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn worker(root: &Path, mode: &str) -> Worker {
    Worker(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "local_vault::tests::local_vault_process_worker"])
            .env("YUANCHAT_VAULT_TEST_ROOT", root)
            .env("YUANCHAT_VAULT_TEST_MODE", mode)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    )
}
fn await_ready(root: &Path) {
    for _ in 0..500 {
        if root.join("ready").exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("worker did not acquire lock");
}

#[test]
fn local_vault_process_exit_releases_lock() {
    let fixture = Fixture::new();
    let mut child = worker(&fixture.0, "hold");
    await_ready(&fixture.0);
    assert!(matches!(Store::open(&fixture.0, &vault()), Err(BUSY)));
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    assert!(Store::open(&fixture.0, &vault()).is_ok());
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_cross_process_creation_is_serialized() {
    let fixture = Fixture::new();
    let mut first = worker(&fixture.0, "create");
    await_ready(&fixture.0);
    let mut second = worker(&fixture.0, "create");
    assert!(first.0.wait().unwrap().success());
    assert!(second.0.wait().unwrap().success());
    assert_eq!(fs::read(fixture.0.join("events")).unwrap(), b"created\n");
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_failed_readback_does_not_complete_initialization() {
    use keyring::credential::CredentialApi;
    // 只在标准内存 mock 的读回值翻转一字节，模拟系统服务未保存预期材料。
    struct BadReadback(keyring::mock::MockCredential);
    impl CredentialApi for BadReadback {
        fn set_secret(&self, value: &[u8]) -> keyring::Result<()> {
            self.0.set_secret(value)
        }
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            self.0.get_secret().map(|mut bytes| {
                bytes[0] ^= 1;
                bytes
            })
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            self.0.delete_credential()
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }
    let fixture = Fixture::new();
    let v = vault();
    let entry = keyring::Entry::new_with_credential(Box::new(BadReadback(
        keyring::mock::MockCredential::default(),
    )));
    assert!(matches!(
        create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)),
        Err(CORRUPT)
    ));
    assert!(!fixture
        .0
        .join("vault-meta")
        .join(format!("{}.json", scope_digest(&v).unwrap()))
        .exists());
    assert_eq!(
        entry
            .get_credential()
            .downcast_ref::<BadReadback>()
            .unwrap()
            .0
            .get_secret()
            .unwrap()
            .len(),
        32
    );
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
#[test]
fn local_vault_malformed_or_unavailable_system_keys_never_get_replaced() {
    let fixture = Fixture::new();
    let v = vault();
    let entry = mock_entry();
    entry.set_secret(&[9; 31]).unwrap();
    assert!(matches!(
        create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)),
        Err(CORRUPT)
    ));
    assert_eq!(entry.get_secret().unwrap().len(), 31);
    entry
        .get_credential()
        .downcast_ref::<keyring::mock::MockCredential>()
        .unwrap()
        .set_error(keyring::Error::PlatformFailure(Box::new(
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "test service unavailable",
            ),
        )));
    assert!(matches!(
        create_with(&fixture.0, &v, |old| desktop_material(&entry, old, true)),
        Err(UNAVAILABLE)
    ));
    assert_eq!(entry.get_secret().unwrap().len(), 31);
}

#[test]
fn local_vault_rejects_unbounded_or_foreign_wrapper_metadata() {
    let wrapper = WireWrapper {
        kind: "native".into(),
        provider: "keyring".into(),
        format: 1,
        nonce: None,
        ciphertext: None,
    };
    assert!(validate_wrapper(&wrapper).is_ok());
    assert!(serde_json::to_value(&wrapper)
        .unwrap()
        .get("nonce")
        .is_none());
    let mut wrong = wrapper.clone();
    wrong.nonce = Some(String::new());
    assert_eq!(validate_wrapper(&wrong), Err(CORRUPT));
    wrong = wrapper.clone();
    wrong.provider = "mock".into();
    assert_eq!(validate_wrapper(&wrong), Err(CORRUPT));
    wrong = wrapper.clone();
    wrong.format = 2;
    assert_eq!(validate_wrapper(&wrong), Err(CORRUPT));
    wrong = wrapper;
    wrong.provider = "android-keystore".into();
    wrong.nonce = Some(STANDARD.encode([1; 12]));
    wrong.ciphertext = Some(STANDARD.encode([2; 49]));
    assert_eq!(validate_wrapper(&wrong), Err(CORRUPT));
    let mut value = serde_json::to_value(vault()).unwrap();
    value["service"] = serde_json::json!("foreign service");
    assert!(serde_json::from_value::<VaultRef>(value).is_err());
}
