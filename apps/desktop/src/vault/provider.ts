import {
  VaultError,
  setNativeVaultProvider,
  setVaultFileStorage,
  type NativeWrapper,
  type NativeVaultProvider,
} from "@yuanchat/shared";
import { checkedVault, decodeVaultBytes, encodeVaultBytes, invokeVault } from "./ipc";
import { nativeVaultFiles } from "./files";

/** IPC 返回值不信任 TypeScript 类型，只接受约定的固定包裹字段。 */
function parseWrapper(value: unknown): NativeWrapper {
  if (!value || typeof value !== "object") throw new VaultError("corrupt");
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "native" || raw.format !== 1) throw new VaultError("corrupt");
  const fields = Object.keys(raw).sort().join(",");
  if (raw.provider === "keyring" && fields === "format,kind,provider")
    return { kind: "native", provider: "keyring", format: 1 };
  if (raw.provider === "android-keystore" && fields === "ciphertext,format,kind,nonce,provider")
    return {
      kind: "native",
      provider: "android-keystore",
      format: 1,
      nonce: decodeVaultBytes(raw.nonce, 12, 12),
      ciphertext: decodeVaultBytes(raw.ciphertext, 48, 48),
    };
  throw new VaultError("corrupt");
}

function wireWrapper(value: NativeWrapper): Record<string, unknown> {
  if (!value || value.kind !== "native" || value.format !== 1) throw new VaultError("corrupt");
  const fields = Object.keys(value).sort().join(",");
  if (value.provider === "keyring" && fields === "format,kind,provider")
    return { kind: "native", provider: "keyring", format: 1 };
  if (value.provider === "android-keystore" && fields === "ciphertext,format,kind,nonce,provider")
    return {
      kind: "native",
      provider: "android-keystore",
      format: 1,
      nonce: encodeVaultBytes(value.nonce, 12, 12),
      ciphertext: encodeVaultBytes(value.ciphertext, 48, 48),
    };
  throw new VaultError("corrupt");
}

/** 仅从系统服务创建或解锁独立 master，不接受任意系统条目名称。 */
export const nativeVaultProvider: NativeVaultProvider = {
  async create(ref) {
    const value = await invokeVault("local_vault_create", { vault: checkedVault(ref) });
    if (
      !value ||
      typeof value !== "object" ||
      Object.keys(value).sort().join(",") !== "master,wrapper"
    )
      throw new VaultError("corrupt");
    const raw = value as Record<string, unknown>;
    const wrapper = parseWrapper(raw.wrapper);
    return { wrapper, master: decodeVaultBytes(raw.master, 32, 32) };
  },
  async unlock(ref, wrapper) {
    return decodeVaultBytes(
      await invokeVault("local_vault_unlock", {
        vault: checkedVault(ref),
        wrapper: wireWrapper(wrapper),
      }),
      32,
      32,
    );
  },
};

/** 主窗口在 React 挂载前安装系统密钥与密文文件能力。 */
export function installNativeVault(): void {
  setNativeVaultProvider(nativeVaultProvider);
  setVaultFileStorage(nativeVaultFiles);
}
