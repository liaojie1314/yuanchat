import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, decrypt, encrypt, kdf, utf8ToBytes } from "../crypto/primitives";
import { assertVaultRef } from "./codec";
import { LIFECYCLE_ADDRESS, storageError } from "./db";
import { assertVaultCurrent, getVaultHandle } from "./runtime";
import { readVaultRow } from "./writer";
import { idbVaultFiles } from "./idbFiles";
import {
  VaultError,
  type ChunkManifest,
  type VaultContext,
  type VaultFileRef,
  type VaultFileStorage,
  type VaultRef,
} from "./types";

/** 留出 Base64、nonce/tag 与 Tauri JSON 包装余量，兼容 Android 的 postMessage 通道。 */
export const VAULT_CHUNK_BYTES = 512 * 1024;
const ENVELOPE_BYTES = 29;
const MANIFEST_BYTES = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
let storage: VaultFileStorage | null = null;

/** 原生宿主注入只收密文的文件能力；Web 媒体块另存于保险库 IDB。 */
export function setVaultFileStorage(value: VaultFileStorage | null): void {
  storage = value;
}

/** 仅用于保险库内部清理捕获的文件代次，不向 UI 暴露任意文件访问。 */
export function getVaultFileStorage(): VaultFileStorage {
  return storage ?? idbVaultFiles;
}

/** 快照文件身份，避免调用方在异步写入期间换掉删除目标。 */
function fileRef(value: VaultFileRef): VaultFileRef {
  if (
    !value ||
    typeof value.fileId !== "string" ||
    typeof value.generation !== "string" ||
    !/^[0-9a-f]{32}$/.test(value.fileId) ||
    !/^[0-9a-f]{32}$/.test(value.generation)
  )
    throw new VaultError("corrupt");
  return Object.freeze({ fileId: value.fileId, generation: value.generation });
}

function vaultRef(ctx: VaultContext): VaultRef {
  assertVaultCurrent(ctx);
  assertVaultRef(ctx);
  return Object.freeze({ serverScope: ctx.serverScope, userId: ctx.userId, vaultId: ctx.vaultId });
}

/** 同时验证内存和持久 epoch；其他标签的锁定不能被在途原生 I/O 绕过。 */
async function checkpoint(ctx: VaultContext): Promise<void> {
  await readVaultRow(ctx, LIFECYCLE_ADDRESS);
  assertVaultCurrent(ctx);
}

function fileKey(ctx: VaultContext, file: VaultFileRef): Uint8Array {
  return kdf(
    getVaultHandle(ctx).master,
    utf8ToBytes(file.generation),
    "yuanchat-vault-file-v1",
    32,
  );
}

function aad(ref: VaultRef, file: VaultFileRef, manifest?: ChunkManifest, index?: number) {
  return utf8ToBytes(
    JSON.stringify([
      manifest ? "yuanchat-vault-file-chunk" : "yuanchat-vault-file-manifest",
      1,
      ref.serverScope,
      ref.userId,
      ref.vaultId,
      file.fileId,
      file.generation,
      ...(manifest ? [index, manifest.count, manifest.plainBytes] : []),
    ]),
  );
}

/** 二进制头保持固定大小，密文始终包括 GCM 的认证 tag。 */
function seal(key: Uint8Array, bytes: Uint8Array, associated: Uint8Array): Uint8Array {
  try {
    const sealed = encrypt(key, bytes, associated);
    return concatBytes(new Uint8Array([1]), sealed.nonce, sealed.ciphertext);
  } catch {
    throw new VaultError("unavailable");
  }
}

function open(
  key: Uint8Array,
  sealed: Uint8Array,
  associated: Uint8Array,
  maxBytes: number,
): Uint8Array {
  if (
    !(sealed instanceof Uint8Array) ||
    sealed.length < ENVELOPE_BYTES ||
    sealed.length > maxBytes + ENVELOPE_BYTES ||
    sealed[0] !== 1
  )
    throw new VaultError("corrupt");
  try {
    return decrypt(key, sealed.subarray(1, 13), sealed.subarray(13), associated);
  } catch {
    throw new VaultError("corrupt");
  }
}

/** 先限制总量和格式再分配读取缓冲；字段都来自已认证的 manifest。 */
function checkedManifest(value: unknown): ChunkManifest {
  if (!value || typeof value !== "object") throw new VaultError("corrupt");
  const m = value as ChunkManifest;
  const file = fileRef(m);
  if (
    Object.keys(m).sort().join(",") !==
      "chunkBytes,count,fileId,format,generation,plainBytes,sha256" ||
    m.format !== 1 ||
    m.chunkBytes !== VAULT_CHUNK_BYTES ||
    !Number.isSafeInteger(m.plainBytes) ||
    m.plainBytes < 0 ||
    !Number.isSafeInteger(m.count) ||
    m.count !== Math.ceil(m.plainBytes / VAULT_CHUNK_BYTES) ||
    typeof m.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(m.sha256)
  )
    throw new VaultError("corrupt");
  return {
    ...file,
    format: 1,
    plainBytes: m.plainBytes,
    chunkBytes: m.chunkBytes,
    count: m.count,
    sha256: m.sha256,
  };
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 逐块加密并封存 manifest；失败只尝试清理本次确已创建的 generation。 */
export async function stageVaultFile(
  ctx: VaultContext,
  input: VaultFileRef,
  bytes: Uint8Array,
): Promise<ChunkManifest> {
  const ref = vaultRef(ctx);
  const file = fileRef(input);
  if (!(bytes instanceof Uint8Array)) throw new VaultError("corrupt");
  const target = getVaultFileStorage();
  await checkpoint(ctx);
  const key = fileKey(ctx, file);
  const hash = sha256.create();
  const manifest: ChunkManifest = {
    ...file,
    format: 1,
    plainBytes: bytes.length,
    chunkBytes: VAULT_CHUNK_BYTES,
    count: Math.ceil(bytes.length / VAULT_CHUNK_BYTES),
    sha256: "",
  };
  let created = false;
  try {
    await target.create(ref, file);
    created = true;
    await checkpoint(ctx);
    for (let index = 0; index < manifest.count; index++) {
      const plain = bytes.slice(index * VAULT_CHUNK_BYTES, (index + 1) * VAULT_CHUNK_BYTES);
      let sealed: Uint8Array;
      try {
        hash.update(plain);
        sealed = seal(key, plain, aad(ref, file, manifest, index));
      } finally {
        plain.fill(0);
      }
      await target.write(ref, file, index, sealed);
      await checkpoint(ctx);
    }
    const complete = { ...manifest, sha256: hex(hash.digest()) };
    const encoded = utf8ToBytes(JSON.stringify(complete));
    try {
      await target.finish(ref, file, seal(key, encoded, aad(ref, file)));
    } finally {
      encoded.fill(0);
    }
    await checkpoint(ctx);
    return complete;
  } catch (error) {
    // 仅清本次已占有的随机代次；删除失败留给调用方的受保护清理记录重试。
    if (created) await target.remove(ref, file).catch(() => undefined);
    throw storageError(error);
  } finally {
    key.fill(0);
    hash.destroy();
  }
}

/** 全部认证成功才交付明文；当前上传器仍需整文件缓冲，不宣称恒定内存。 */
export async function readVaultFile(ctx: VaultContext, input: ChunkManifest): Promise<Uint8Array> {
  const ref = vaultRef(ctx);
  const expected = checkedManifest(input);
  const file = fileRef(expected);
  const target = getVaultFileStorage();
  await checkpoint(ctx);
  const key = fileKey(ctx, file);
  const hash = sha256.create();
  let bytes: Uint8Array | undefined;
  let delivered = false;
  try {
    const sealed = await target.readManifest(ref, file);
    await checkpoint(ctx);
    const plain = open(key, sealed, aad(ref, file), MANIFEST_BYTES);
    let manifest: ChunkManifest;
    try {
      manifest = checkedManifest(JSON.parse(decoder.decode(plain)));
    } catch {
      throw new VaultError("corrupt");
    } finally {
      plain.fill(0);
    }
    if (JSON.stringify(manifest) !== JSON.stringify(expected)) throw new VaultError("corrupt");
    try {
      bytes = new Uint8Array(manifest.plainBytes);
    } catch {
      throw new VaultError("unavailable");
    }
    for (let index = 0; index < manifest.count; index++) {
      const chunk = await target.read(ref, file, index);
      await checkpoint(ctx);
      const plain = open(key, chunk, aad(ref, file, manifest, index), VAULT_CHUNK_BYTES);
      try {
        const offset = index * VAULT_CHUNK_BYTES;
        if (plain.length !== Math.min(VAULT_CHUNK_BYTES, manifest.plainBytes - offset))
          throw new VaultError("corrupt");
        bytes.set(plain, offset);
        hash.update(plain);
      } finally {
        plain.fill(0);
      }
    }
    if (hex(hash.digest()) !== manifest.sha256) throw new VaultError("corrupt");
    await checkpoint(ctx);
    delivered = true;
    return bytes;
  } catch (error) {
    throw storageError(error);
  } finally {
    key.fill(0);
    hash.destroy();
    if (!delivered) bytes?.fill(0);
  }
}
