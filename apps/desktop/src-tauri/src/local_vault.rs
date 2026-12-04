//! 系统保护的主密钥与有界密文文件，只接受主窗口和已验证的保险库引用。
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const MAX_CHUNK: usize = 512 * 1024 + 64;
const MAX_META: usize = 16 * 1024;
const UNAVAILABLE: VaultError = VaultError {
    code: "unavailable",
};
const CORRUPT: VaultError = VaultError { code: "corrupt" };
const CONFLICT: VaultError = VaultError { code: "conflict" };
const STALE: VaultError = VaultError { code: "stale" };
const BUSY: VaultError = VaultError { code: "busy" };

/// IPC 只暴露错误类别，不包含凭据、路径或系统服务错误。
#[derive(Debug, Copy, Clone, Serialize, PartialEq, Eq)]
pub struct VaultError {
    code: &'static str,
}
type Result<T> = std::result::Result<T, VaultError>;

/// 已认证运行时给出的账号与保险库引用，不能直接用作文件路径。
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultRef {
    server_scope: String,
    user_id: String,
    vault_id: String,
}

/// 每个文件及写入代次都使用独立随机标识。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VaultFileRef {
    file_id: String,
    generation: String,
}

/// 桌面仅保存系统服务引用，Android 仅保存已包裹的主密钥。
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WireWrapper {
    kind: String,
    provider: String,
    format: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ciphertext: Option<String>,
}

/// 主密钥只在解锁后的 IPC 响应中短时存在。
#[derive(Serialize, Deserialize)]
pub struct Created {
    master: String,
    wrapper: WireWrapper,
}

/// 必须验证框架注入的真实窗口，不能相信前端提交的 label。
fn ensure_main(label: &str) -> Result<()> {
    if label == "main" {
        Ok(())
    } else {
        Err(UNAVAILABLE)
    }
}

fn is_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|x| x.is_ascii_digit() || (b'a'..=b'f').contains(&x))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn validate_vault(vault: &VaultRef) -> Result<()> {
    if !is_hex(&vault.server_scope, 64)
        || !is_hex(&vault.vault_id, 32)
        || vault.user_id.is_empty()
        || vault.user_id.len() > 1024
    {
        return Err(CORRUPT);
    }
    Ok(())
}

fn validate_file(file: &VaultFileRef) -> Result<()> {
    if !is_hex(&file.file_id, 32) || !is_hex(&file.generation, 32) {
        return Err(CORRUPT);
    }
    Ok(())
}

fn scope_digest(vault: &VaultRef) -> Result<String> {
    use sha2::{Digest, Sha256};
    validate_vault(vault)?;
    let encoded = serde_json::to_vec(vault).map_err(|_| CORRUPT)?;
    Ok(hex(&Sha256::digest(encoded)))
}

fn decode(data: &str, limit: usize) -> Result<Vec<u8>> {
    if data.len() > ((limit + 2) / 3) * 4 {
        return Err(CORRUPT);
    }
    let bytes = STANDARD.decode(data).map_err(|_| CORRUPT)?;
    if bytes.len() > limit {
        return Err(CORRUPT);
    }
    Ok(bytes)
}

fn validate_wrapper(wrapper: &WireWrapper) -> Result<()> {
    if wrapper.kind != "native" || wrapper.format != 1 {
        return Err(CORRUPT);
    }
    match wrapper.provider.as_str() {
        "keyring" if wrapper.nonce.is_none() && wrapper.ciphertext.is_none() => Ok(()),
        "android-keystore" => {
            let nonce = decode(wrapper.nonce.as_deref().ok_or(CORRUPT)?, 12)?;
            let ciphertext = decode(wrapper.ciphertext.as_deref().ok_or(CORRUPT)?, 48)?;
            if nonce.len() != 12 || ciphertext.len() != 48 {
                return Err(CORRUPT);
            }
            Ok(())
        }
        _ => Err(CORRUPT),
    }
}

fn validate_created(created: &Created) -> Result<()> {
    validate_wrapper(&created.wrapper)?;
    if decode(&created.master, 32)?.len() != 32 {
        return Err(CORRUPT);
    }
    Ok(())
}

/// 原生初始化记录只保存作用域与系统服务引用或包裹后的主密钥。
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Initialization {
    format: u8,
    vault: VaultRef,
    wrapper: WireWrapper,
}

fn initialization(store: &Store, vault: &VaultRef) -> Result<Option<Initialization>> {
    let bytes = match store.meta.read(&format!("{}.json", store.digest), MAX_META) {
        Ok(bytes) => bytes,
        Err(STALE) => return Ok(None),
        Err(error) => return Err(error),
    };
    let record: Initialization = serde_json::from_slice(&bytes).map_err(|_| CORRUPT)?;
    if record.format != 1 || record.vault != *vault {
        return Err(CORRUPT);
    }
    validate_wrapper(&record.wrapper)?;
    Ok(Some(record))
}

fn create_with(
    root: &Path,
    vault: &VaultRef,
    material: impl FnOnce(Option<&WireWrapper>) -> Result<Created>,
) -> Result<Created> {
    let store = Store::open(root, vault)?;
    let record = initialization(&store, vault)?;
    // 记录缺失但目标已有内容也不是首次初始化，不能生成一把打不开旧内容的新钥匙。
    if record.is_none() && !store.directory.names()?.is_empty() {
        return Err(UNAVAILABLE);
    }
    let created = material(record.as_ref().map(|value| &value.wrapper))?;
    validate_created(&created)?;
    if let Some(record) = record {
        if created.wrapper != record.wrapper {
            return Err(CORRUPT);
        }
    } else {
        let record = Initialization {
            format: 1,
            vault: vault.clone(),
            wrapper: created.wrapper.clone(),
        };
        let bytes = serde_json::to_vec(&record).map_err(|_| CORRUPT)?;
        store
            .meta
            .publish(&format!("{}.json", store.digest), &bytes, MAX_META)?;
    }
    Ok(created)
}

fn unlock_with(
    root: &Path,
    vault: &VaultRef,
    wrapper: &WireWrapper,
    material: impl FnOnce(&WireWrapper) -> Result<Created>,
) -> Result<String> {
    validate_wrapper(wrapper)?;
    let store = Store::open(root, vault)?;
    let record = initialization(&store, vault)?.ok_or(UNAVAILABLE)?;
    if record.wrapper != *wrapper {
        return Err(CORRUPT);
    }
    let created = material(wrapper)?;
    validate_created(&created)?;
    if created.wrapper != *wrapper {
        return Err(CORRUPT);
    }
    Ok(created.master)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn desktop_material(
    entry: &keyring::Entry,
    wrapper: Option<&WireWrapper>,
    allow_create: bool,
) -> Result<Created> {
    use rand::RngCore;
    if let Some(wrapper) = wrapper {
        validate_wrapper(wrapper)?;
        if wrapper.provider != "keyring" {
            return Err(CORRUPT);
        }
    }
    let secret = match entry.get_secret() {
        Ok(secret) => secret,
        Err(keyring::Error::NoEntry) if allow_create && wrapper.is_none() => {
            let mut secret = [0; 32];
            rand::rngs::OsRng
                .try_fill_bytes(&mut secret)
                .map_err(|_| UNAVAILABLE)?;
            entry.set_secret(&secret).map_err(|_| UNAVAILABLE)?;
            // 写入与读回必须一致；失败保留系统条目供下次读取，不覆盖或删除。
            let verified = entry.get_secret().map_err(|_| UNAVAILABLE)?;
            if verified != secret {
                return Err(CORRUPT);
            }
            secret.fill(0);
            verified
        }
        Err(_) => return Err(UNAVAILABLE),
    };
    if secret.len() != 32 {
        return Err(CORRUPT);
    }
    let master = STANDARD.encode(&secret);
    let mut secret = secret;
    secret.fill(0);
    Ok(Created {
        master,
        wrapper: WireWrapper {
            kind: "native".into(),
            provider: "keyring".into(),
            format: 1,
            nonce: None,
            ciphertext: None,
        },
    })
}

#[path = "local_vault/legacy.rs"]
mod legacy;

#[path = "local_vault/files.rs"]
mod files;
use files::Store;

#[cfg(test)]
#[path = "local_vault/tests.rs"]
mod tests;

/// 从框架窗口取得应用目录，拒绝辅助窗和格式不合法的引用。
fn request(window: &tauri::WebviewWindow, value: serde_json::Value) -> Result<(PathBuf, VaultRef)> {
    use tauri::Manager;
    ensure_main(window.label())?;
    let vault: VaultRef = serde_json::from_value(value).map_err(|_| CORRUPT)?;
    validate_vault(&vault)?;
    let root = window
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?;
    Ok((root, vault))
}

fn platform_material(
    app: &tauri::AppHandle,
    vault: &VaultRef,
    wrapper: Option<&WireWrapper>,
    allow_create: bool,
) -> Result<Created> {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        let _ = app;
        let account = format!(
            "{}:{}:{}",
            vault.server_scope, vault.user_id, vault.vault_id
        );
        let entry = keyring::Entry::new("com.yuanchat.local-vault.v1", &account)
            .map_err(|_| UNAVAILABLE)?;
        desktop_material(&entry, wrapper, allow_create)
    }
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Response {
            Created(Created),
            Error { code: String },
        }
        let plugin = app.state::<AndroidVault<tauri::Wry>>();
        let response = plugin
            .0
            .run_mobile_plugin::<Response>(
                "material",
                serde_json::json!({
                    "vault": vault, "wrapper": wrapper, "allowCreate": allow_create,
                }),
            )
            .map_err(|_| UNAVAILABLE)?;
        match response {
            Response::Created(value) => Ok(value),
            Response::Error { code } => Err(if code == "corrupt" {
                CORRUPT
            } else {
                UNAVAILABLE
            }),
        }
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "windows",
        target_os = "android"
    )))]
    {
        let _ = (app, vault, wrapper, allow_create);
        Err(UNAVAILABLE)
    }
}

/// 创建或恢复同一初始化材料，记录确认落盘后才向主窗返回。
#[tauri::command]
pub async fn local_vault_create(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
) -> Result<Created> {
    use tauri::Manager;
    let (root, vault) = request(&window, vault)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_with(&root, &vault, |old| {
            platform_material(&app, &vault, old, true)
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

/// 只读取已完成初始化的系统材料，缺钥匙不会重新创建。
#[tauri::command]
pub async fn local_vault_unlock(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    wrapper: serde_json::Value,
) -> Result<String> {
    use tauri::Manager;
    let (root, vault) = request(&window, vault)?;
    let wrapper: WireWrapper = serde_json::from_value(wrapper).map_err(|_| CORRUPT)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        unlock_with(&root, &vault, &wrapper, |old| {
            platform_material(&app, &vault, Some(old), false)
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

/// 文件操作与系统钥匙共用作用域校验及跨进程互斥边界。
async fn file_request<T: Send + 'static>(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
    operation: impl FnOnce(&Store, &VaultFileRef) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (root, vault) = request(&window, vault)?;
    let file: VaultFileRef = serde_json::from_value(file).map_err(|_| CORRUPT)?;
    validate_file(&file)?;
    tauri::async_runtime::spawn_blocking(move || operation(&Store::open(&root, &vault)?, &file))
        .await
        .map_err(|_| UNAVAILABLE)?
}

/// 独占创建随机代次，不覆盖既有文件。
#[tauri::command]
pub async fn local_vault_file_create(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
) -> Result<()> {
    file_request(window, vault, file, |store, file| store.create(file)).await
}

/// 只保存有界 Base64 密文块；落盘关闭并读回后才成功。
#[tauri::command]
pub async fn local_vault_file_write(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
    index: u32,
    data: String,
) -> Result<()> {
    file_request(window, vault, file, move |store, file| {
        store.write(file, index, &decode(&data, MAX_CHUNK)?)
    })
    .await
}

/// Base64 响应避免 Android IPC 把二进制展开为超过上限的数字数组。
#[tauri::command]
pub async fn local_vault_file_read(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
    index: u32,
) -> Result<String> {
    file_request(window, vault, file, move |store, file| {
        Ok(STANDARD.encode(store.read(file, index)?))
    })
    .await
}

/// 只读取已完成且块集合完整的密封清单。
#[tauri::command]
pub async fn local_vault_file_read_manifest(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
) -> Result<String> {
    file_request(window, vault, file, |store, file| {
        Ok(STANDARD.encode(store.manifest(file)?))
    })
    .await
}

/// 原子提交密封清单并冻结本代文件，不能继续追加或覆写。
#[tauri::command]
pub async fn local_vault_file_finish(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
    data: String,
) -> Result<()> {
    file_request(window, vault, file, move |store, file| {
        store.finish(file, &decode(&data, MAX_META)?)
    })
    .await
}

/// 只移除指定的自有代次，保留同一账号的其他文件与钥匙。
#[tauri::command]
pub async fn local_vault_file_remove(
    window: tauri::WebviewWindow,
    vault: serde_json::Value,
    file: serde_json::Value,
) -> Result<()> {
    file_request(window, vault, file, |store, file| store.remove(file)).await
}

/// 独立状态类型避免与原有 LocalFilePlugin 的裸 PluginHandle 冲突。
#[cfg(target_os = "android")]
struct AndroidVault<R: tauri::Runtime>(tauri::plugin::PluginHandle<R>);

/// 注册只有 Rust 内部调用入口的 Android Keystore 插件。
#[cfg(target_os = "android")]
pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::Manager;
    tauri::plugin::Builder::new("local-vault")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.yuanchat.desktop", "LocalVaultPlugin")?;
            app.manage(AndroidVault(handle));
            Ok(())
        })
        .build()
}

/// 旧来源命令仅接受框架提供的主窗口与应用根，不接收任意目录。
async fn legacy_request<T: Send + 'static>(
    window: tauri::WebviewWindow,
    work: impl FnOnce(PathBuf) -> Result<T> + Send + 'static,
) -> Result<T> {
    use tauri::Manager;
    ensure_main(window.label())?;
    let root = window
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?;
    tauri::async_runtime::spawn_blocking(move || work(root))
        .await
        .map_err(|_| UNAVAILABLE)?
}

/// 仅枚举旧 outbox 平铺文件，一页最多五十条，不扫描下载目录。
#[tauri::command]
pub async fn local_vault_legacy_list(
    window: tauri::WebviewWindow,
    after: Option<String>,
) -> Result<legacy::LegacyPage> {
    legacy_request(window, move |root| legacy::list(&root, after.as_deref())).await
}
/// 以有界 Base64 读取旧副本；非法路径、符号链接或文件长度变化均拒绝。
#[tauri::command]
pub async fn local_vault_legacy_read(
    window: tauri::WebviewWindow,
    file: serde_json::Value,
    offset: u64,
) -> Result<String> {
    let file: legacy::LegacyFile = serde_json::from_value(file).map_err(|_| CORRUPT)?;
    legacy_request(window, move |root| legacy::read(&root, &file, offset)).await
}
/// 重新核对完整源摘要，只有仍为同一旧文件才删除；清理失败可重试。
#[tauri::command]
pub async fn local_vault_legacy_remove(
    window: tauri::WebviewWindow,
    file: serde_json::Value,
) -> Result<bool> {
    let file: legacy::LegacyFile = serde_json::from_value(file).map_err(|_| CORRUPT)?;
    legacy_request(window, move |root| legacy::remove(&root, &file)).await
}
/// 未知文件用固定应用系统钥匙加密隔离，原名只进入认证封存记录；不绑定登录账号。
#[tauri::command]
pub async fn local_vault_legacy_quarantine(
    window: tauri::WebviewWindow,
    file: serde_json::Value,
) -> Result<bool> {
    use tauri::Manager;
    let file: legacy::LegacyFile = serde_json::from_value(file).map_err(|_| CORRUPT)?;
    let app = window.app_handle().clone();
    legacy_request(window, move |root| {
        let vault = legacy::quarantine_ref();
        let material = create_with(&root, &vault, |old| {
            platform_material(&app, &vault, old, true)
        })?;
        legacy::quarantine(&root, &file, &material)
    })
    .await
}

/// 只解锁既有应用隔离钥匙并重验全部块，源已清理也不能跳过密文验证。
#[tauri::command]
pub async fn local_vault_quarantine_verify(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<bool> {
    use tauri::Manager;
    let app = window.app_handle().clone();
    legacy_request(window, move |root| {
        let vault = legacy::quarantine_ref();
        let store = Store::open(&root, &vault)?;
        let record = initialization(&store, &vault)?.ok_or(UNAVAILABLE)?;
        drop(store);
        let master = unlock_with(&root, &vault, &record.wrapper, |old| {
            platform_material(&app, &vault, Some(old), false)
        })?;
        legacy::verify_quarantine(
            &root,
            &id,
            &Created {
                master,
                wrapper: record.wrapper,
            },
        )
    })
    .await
}
