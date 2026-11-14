import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  fromBase64,
  toBase64,
  VaultError,
  type VaultRef,
  type VaultFileRef,
} from "@yuanchat/shared";

/** 原生还会再次检查权限；此处阻止辅助窗口误用能力和传输无界参数。 */
export async function invokeVault(
  command:
    | "local_vault_create"
    | "local_vault_unlock"
    | "local_vault_file_create"
    | "local_vault_file_write"
    | "local_vault_file_read"
    | "local_vault_file_read_manifest"
    | "local_vault_file_finish"
    | "local_vault_file_remove"
    | "local_vault_legacy_list"
    | "local_vault_legacy_read"
    | "local_vault_legacy_remove"
    | "local_vault_legacy_quarantine"
    | "local_vault_quarantine_verify",
  args: Record<string, unknown>,
): Promise<unknown> {
  try {
    if (getCurrentWindow().label !== "main") throw new VaultError("unavailable");
    // 余量包含 Tauri command/callback/options 等固定包装，不只计算裸密文字节。
    if (new TextEncoder().encode(JSON.stringify({ command, args })).length + 4096 > 1024 * 1024)
      throw new VaultError("corrupt");
    return await invoke<unknown>(command, args);
  } catch (error) {
    if (error instanceof VaultError) throw error;
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (
      code === "unavailable" ||
      code === "corrupt" ||
      code === "busy" ||
      code === "conflict" ||
      code === "stale"
    )
      throw new VaultError(code);
    throw new VaultError("unavailable");
  }
}

/** IPC 只携带规定的身份字段，不能注入系统 service/account 或任意文件路径。 */
export function checkedVault(ref: VaultRef): VaultRef {
  if (
    !ref ||
    typeof ref.serverScope !== "string" ||
    !/^[a-f0-9]{64}$/.test(ref.serverScope) ||
    typeof ref.vaultId !== "string" ||
    !/^[a-f0-9]{32}$/.test(ref.vaultId) ||
    typeof ref.userId !== "string" ||
    !ref.userId ||
    ref.userId.length > 1024 ||
    new TextEncoder().encode(ref.userId).length > 1024
  )
    throw new VaultError("corrupt");
  return { serverScope: ref.serverScope, userId: ref.userId, vaultId: ref.vaultId };
}

/** 文件名和代次只能是随机标识，原文件名始终留在加密草稿内。 */
export function checkedFile(file: VaultFileRef): VaultFileRef {
  if (
    !file ||
    typeof file.fileId !== "string" ||
    !/^[a-f0-9]{32}$/.test(file.fileId) ||
    typeof file.generation !== "string" ||
    !/^[a-f0-9]{32}$/.test(file.generation)
  )
    throw new VaultError("corrupt");
  return { fileId: file.fileId, generation: file.generation };
}

/** 先限制字节数再编码，避免 Android 把 typed array 展开成数字数组。 */
export function encodeVaultBytes(bytes: Uint8Array, min: number, max: number): string {
  if (!(bytes instanceof Uint8Array) || bytes.length < min || bytes.length > max)
    throw new VaultError("corrupt");
  return toBase64(bytes);
}

/** 只解码有界、规范 Base64；空值、宽松 padding 和数字数组都不能成为 master。 */
export function decodeVaultBytes(value: unknown, min: number, max: number): Uint8Array {
  if (
    typeof value !== "string" ||
    value.length > 4 * Math.ceil(max / 3) ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    throw new VaultError("corrupt");
  let bytes: Uint8Array | undefined;
  try {
    bytes = fromBase64(value);
    if (bytes.length < min || bytes.length > max || toBase64(bytes) !== value)
      throw new VaultError("corrupt");
    return bytes;
  } catch {
    bytes?.fill(0);
    throw new VaultError("corrupt");
  }
}
