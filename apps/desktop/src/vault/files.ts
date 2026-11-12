import {
  VaultError,
  type VaultFileStorage,
  type VaultRef,
  type VaultFileRef,
} from "@yuanchat/shared";
import { checkedVault, checkedFile, encodeVaultBytes, decodeVaultBytes, invokeVault } from "./ipc";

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
