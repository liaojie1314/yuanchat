import {
  VaultError,
  type VaultFileStorage,
  type VaultRef,
  type VaultFileRef,
} from "@yuanchat/shared";
import { checkedVault, checkedFile, encodeVaultBytes, decodeVaultBytes, invokeVault } from "./ipc";

import {
  legacyDigest,
  type LegacyNativeFile,
  type LegacyNativeFiles,
} from "@yuanchat/shared/vault/legacySources";

const MAX_BLOCK_BYTES = 512 * 1024 + 64;
const MAX_MANIFEST_BYTES = 1024 + 29;

function fileArgs(ref: VaultRef, file: VaultFileRef) {
  return { vault: checkedVault(ref), file: checkedFile(file) };
}

function checkedIndex(index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) throw new VaultError("corrupt");
  return index;
}

/** 原生只保存固定目录内的认证密文，所有命令还受 Rust 的主窗口检查保护。 */
export const nativeVaultFiles: VaultFileStorage = {
  async create(ref, file) {
    await invokeVault("local_vault_file_create", fileArgs(ref, file));
  },
  async write(ref, file, index, sealed) {
    await invokeVault("local_vault_file_write", {
      ...fileArgs(ref, file),
      index: checkedIndex(index),
      data: encodeVaultBytes(sealed, 29, MAX_BLOCK_BYTES),
    });
  },
  async read(ref, file, index) {
    return decodeVaultBytes(
      await invokeVault("local_vault_file_read", {
        ...fileArgs(ref, file),
        index: checkedIndex(index),
      }),
      29,
      MAX_BLOCK_BYTES,
    );
  },
  async readManifest(ref, file) {
    return decodeVaultBytes(
      await invokeVault("local_vault_file_read_manifest", fileArgs(ref, file)),
      29,
      MAX_MANIFEST_BYTES,
    );
  },
  async finish(ref, file, sealedManifest) {
    await invokeVault("local_vault_file_finish", {
      ...fileArgs(ref, file),
      data: encodeVaultBytes(sealedManifest, 29, MAX_MANIFEST_BYTES),
    });
  },
  async remove(ref, file) {
    await invokeVault("local_vault_file_remove", fileArgs(ref, file));
  },
};

function checkedLegacyFile(value: unknown): LegacyNativeFile {
  if (!value || typeof value !== "object") throw new VaultError("corrupt");
  const file = value as LegacyNativeFile;
  if (
    Object.keys(file).sort().join(",") !== "bytes,id,name,sha256" ||
    typeof file.name !== "string" ||
    !file.name ||
    file.name.length > 1024 ||
    /[/\\\0]/.test(file.name) ||
    [".", ".."].includes(file.name) ||
    file.id !== legacyDigest(file.name) ||
    typeof file.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(file.sha256) ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 0
  )
    throw new VaultError("corrupt");
  return { id: file.id, name: file.name, bytes: file.bytes, sha256: file.sha256 };
}
/** 迁移旧副本的窄接口；路径校验和固定应用隔离钥匙都由原生再次验证。 */
export const nativeLegacyFiles: LegacyNativeFiles = {
  async list(after) {
    if (after !== undefined && !/^[0-9a-f]{64}$/.test(after)) throw new VaultError("corrupt");
    const raw = await invokeVault("local_vault_legacy_list", { after: after ?? null });
    if (!raw || typeof raw !== "object") throw new VaultError("corrupt");
    const page = raw as { files: unknown[]; next: unknown };
    if (
      !Array.isArray(page.files) ||
      page.files.length > 50 ||
      !(page.next === null || (typeof page.next === "string" && /^[a-f0-9]{64}$/.test(page.next)))
    )
      throw new VaultError("corrupt");
    const files = page.files.map(checkedLegacyFile);
    if (
      files.some((file, i) => file.id <= (i ? files[i - 1].id : (after ?? ""))) ||
      (page.next !== null && page.next !== files[files.length - 1]?.id)
    )
      throw new VaultError("corrupt");
    return { files, next: page.next as string | null };
  },
  async read(file, offset) {
    const source = checkedLegacyFile(file);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.bytes)
      throw new VaultError("corrupt");
    return decodeVaultBytes(
      await invokeVault("local_vault_legacy_read", { file: source, offset }),
      0,
      512 * 1024,
    );
  },
  async remove(file, guard) {
    const source = checkedLegacyFile(file);
    await guard.check();
    guard.assertCurrent();
    const result = await invokeVault("local_vault_legacy_remove", {
      file: source,
    });
    if (typeof result !== "boolean") throw new VaultError("corrupt");
    return result;
  },
  async quarantine(file) {
    const result = await invokeVault("local_vault_legacy_quarantine", {
      file: checkedLegacyFile(file),
    });
    if (typeof result !== "boolean") throw new VaultError("corrupt");
    return result;
  },
  async verifyQuarantine(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new VaultError("corrupt");
    const result = await invokeVault("local_vault_quarantine_verify", { id });
    if (result !== true) throw new VaultError("corrupt");
  },
};
