/** 私有媒体以认证manifest引用分块，配额与删除任务和投影同一提交。 */
import { listMeta, readProtectedRow, readProtectedRows } from "./db";
import type { MediaRow } from "./types";
import { createVaultId } from "../vault/codec";
import { utf8ToBytes } from "../crypto/primitives";
import type { LocalMessageRow } from "./types";
import type { ChatMessage } from "../store/messageStore";
import { getVaultFileStorage, readVaultFile, stageVaultFile } from "../vault/chunks";
import {
  VaultError,
  type ChunkManifest,
  type PreparedWrite,
  type VaultContext,
  type VaultLease,
} from "../vault/types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  withVaultWrite,
} from "../vault/writer";

/** 配额账本在加密meta中的固定键。 */
export const META_MEDIA_BYTES = "mediaBytesTotal";
/** 保留原200MiB明文字节配额。 */
export const MEDIA_QUOTA_BYTES = 200 * 1024 * 1024;
/** 淘汰保留余量，避免短时间反复触发。 */
export const MEDIA_EVICT_TARGET = 0.8;

const metaAddress = (key: string) => ({ store: "meta" as const, key, index: {} });
const cleanupKey = (file: ChunkManifest | { fileId: string; generation: string }) =>
  `media-cleanup:${file.fileId}:${file.generation}`;
let releaseUrls: (ctx: VaultContext, keys: readonly string[]) => void = () => {};
/** URL层安装唯一释放回调；只在已提交撤销且当前没有可见引用后调用。 */
export function setMediaReleaseHandler(handler: typeof releaseUrls): void {
  releaseUrls = handler;
}
/** 认证读取账本，坏值不能当零。 */
export async function mediaBytesTotal(ctx: VaultContext): Promise<number> {
  const row = await readProtectedRow<{ key: string; value: number }>(ctx, "meta", META_MEDIA_BYTES);
  if (!row) return 0;
  if (!Number.isSafeInteger(row.value.value) || row.value.value < 0)
    throw new VaultError("corrupt");
  return row.value.value;
}
async function bytesWrite(lease: VaultLease, delta: number): Promise<PreparedWrite> {
  const old = await readProtectedRow<{ key: string; value: number }>(
    lease.context,
    "meta",
    META_MEDIA_BYTES,
  );
  const total = Math.max(0, (old?.value.value ?? 0) + delta);
  if (!Number.isSafeInteger(total)) throw new VaultError("corrupt");
  return prepareVaultWrite(
    lease.context,
    metaAddress(META_MEDIA_BYTES),
    { key: META_MEDIA_BYTES, value: total },
    old?.revision ?? null,
  );
}
async function cleanupWrite(
  lease: VaultLease,
  file: ChunkManifest | { fileId: string; generation: string } | undefined,
  objectKey?: string,
): Promise<PreparedWrite> {
  if (
    objectKey !== undefined &&
    (typeof objectKey !== "string" || !objectKey || utf8ToBytes(objectKey).length > 1024)
  )
    throw new VaultError("corrupt");
  if (!file && objectKey === undefined) throw new VaultError("corrupt");
  const key = file ? cleanupKey(file) : `media-cleanup:release:${createVaultId()}`;
  const old = await readProtectedRow(lease.context, "meta", key);
  return prepareVaultWrite(
    lease.context,
    metaAddress(key),
    { ...(file ? { file } : {}), ...(objectKey === undefined ? {} : { objectKey }) },
    old?.revision ?? null,
  );
}
/** 将media删除、账本和自有文件清理任务准备为同一批，外层统一commit。 */
export async function prepareMediaDeletes(
  lease: VaultLease,
  keys: readonly string[],
): Promise<PreparedWrite[]> {
  const writes: PreparedWrite[] = [];
  let freed = 0;
  for (const key of new Set(keys)) {
    if (typeof key !== "string" || !key || utf8ToBytes(key).length > 1024)
      throw new VaultError("corrupt");
    const old = await readProtectedRow<MediaRow>(lease.context, "media", key);
    if (!old) {
      writes.push(await cleanupWrite(lease, undefined, key));
      continue;
    }
    if (!old.value.manifest) throw new VaultError("corrupt");
    freed += old.value.bytes;
    writes.push(
      await prepareVaultDelete(
        lease.context,
        {
          store: "media",
          key,
          index: { bytes: old.value.bytes, lastAccessAt: old.value.lastAccessAt },
        },
        old.revision,
      ),
    );
    writes.push(await cleanupWrite(lease, old.value.manifest, key));
  }
  if (freed) writes.push(await bytesWrite(lease, -freed));
  return writes;
}
/** 提交后清理已认证的自有代次；失败保留任务，锁定/换号不能继续写当前作用域。 */
export async function drainMediaCleanup(ctx: VaultContext): Promise<void> {
  for (const entry of await listMeta(ctx, "media-cleanup:")) {
    await withVaultWrite(ctx, async (lease) => {
      const current = await readProtectedRow<{ file?: ChunkManifest; objectKey?: string }>(
        ctx,
        "meta",
        entry.key,
      );
      if (!current) return;
      if (!current.value || typeof current.value !== "object") throw new VaultError("corrupt");
      const file = current.value.file;
      if (
        file !== undefined &&
        (!file || !/^[a-f0-9]{32}$/.test(file.fileId) || !/^[a-f0-9]{32}$/.test(file.generation))
      )
        throw new VaultError("corrupt");
      const key = current.value.objectKey;
      if (file === undefined && key === undefined) throw new VaultError("corrupt");
      if (key !== undefined) {
        if (typeof key !== "string" || !key || utf8ToBytes(key).length > 1024)
          throw new VaultError("corrupt");
        const referenced = (await readProtectedRows<LocalMessageRow>(ctx, "messages")).some(
          (row) => !(row.dto as ChatMessage).recalled && row.mediaKeys.includes(key),
        );
        if (!referenced) releaseUrls(ctx, [key]);
      }
      if (file) await getVaultFileStorage().remove(ctx, file);
      await commitVaultBatch(lease, [
        await prepareVaultDelete(ctx, metaAddress(entry.key), current.revision),
      ]);
    });
  }
}
/** 缓存写入先记录自有代次，验证块后原子替换manifest和配额。 */
export async function putMedia(
  ctx: VaultContext,
  objectKey: string,
  buffer: ArrayBuffer,
  mimeType: string,
  assertAccess?: () => void | Promise<void>,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    await assertAccess?.();
    const old = await readProtectedRow<MediaRow>(ctx, "media", objectKey);
    const file = { fileId: createVaultId(), generation: createVaultId() };
    const pending = await cleanupWrite(lease, file);
    await commitVaultBatch(lease, [pending]);
    const manifest = await stageVaultFile(ctx, file, new Uint8Array(buffer));
    const row: MediaRow = {
      objectKey,
      manifest,
      mimeType,
      bytes: buffer.byteLength,
      lastAccessAt: Date.now(),
    };
    const journal = await readProtectedRow(ctx, "meta", cleanupKey(file));
    const writes = [
      await prepareVaultWrite(
        ctx,
        {
          store: "media",
          key: objectKey,
          index: { bytes: row.bytes, lastAccessAt: row.lastAccessAt },
        },
        row,
        old?.revision ?? null,
      ),
      await bytesWrite(lease, row.bytes - (old?.value.bytes ?? 0)),
      await prepareVaultDelete(ctx, metaAddress(cleanupKey(file)), journal!.revision),
    ];
    if (old) writes.push(await cleanupWrite(lease, old.value.manifest));
    await assertAccess?.();
    await commitVaultBatch(lease, writes);
  });
  await drainMediaCleanup(ctx);
}
/** 读取认证的manifest并刷新访问时间，缺行才返回null。 */
export async function getMedia(ctx: VaultContext, objectKey: string): Promise<MediaRow | null> {
  return withVaultWrite(ctx, async (lease) => {
    const current = await readProtectedRow<MediaRow>(ctx, "media", objectKey);
    if (!current) return null;
    const row = { ...current.value, lastAccessAt: Date.now() };
    await commitVaultBatch(lease, [
      await prepareVaultWrite(
        ctx,
        {
          store: "media",
          key: objectKey,
          index: { bytes: row.bytes, lastAccessAt: row.lastAccessAt },
        },
        row,
        current.revision,
      ),
    ]);
    return row;
  });
}
/** 按元数据LRU淘汰，不把媒体正文一起读入内存。 */
export async function evictMediaTo(ctx: VaultContext, targetBytes: number): Promise<number> {
  const freed = await withVaultWrite(ctx, async (lease) => {
    let total = await mediaBytesTotal(ctx);
    const original = total;
    const keys: string[] = [];
    for (const row of await readProtectedRows<MediaRow>(ctx, "media", { index: "by_access" })) {
      if (total <= targetBytes) break;
      total -= row.bytes;
      keys.push(row.objectKey);
    }
    const writes = await prepareMediaDeletes(lease, keys);
    if (writes.length) await commitVaultBatch(lease, writes);
    return original - total;
  });
  await drainMediaCleanup(ctx);
  return freed;
}
/** 配额不足可放弃本次缓存；认证/锁定等错误必须向上抛，不能当普通未命中。 */
export async function cacheMedia(
  ctx: VaultContext,
  objectKey: string,
  buffer: ArrayBuffer,
  mimeType: string,
  assertAccess?: () => void | Promise<void>,
): Promise<boolean> {
  const target = Math.floor(MEDIA_QUOTA_BYTES * MEDIA_EVICT_TARGET);
  if ((await mediaBytesTotal(ctx)) + buffer.byteLength > MEDIA_QUOTA_BYTES)
    await evictMediaTo(ctx, Math.max(0, target - buffer.byteLength));
  try {
    await putMedia(ctx, objectKey, buffer, mimeType, assertAccess);
    return true;
  } catch (error) {
    if (!(error instanceof VaultError) || error.code !== "quota") throw error;
    await evictMediaTo(ctx, target);
    try {
      await putMedia(ctx, objectKey, buffer, mimeType, assertAccess);
      return true;
    } catch (retryError) {
      if (retryError instanceof VaultError && retryError.code === "quota") return false;
      throw retryError;
    }
  }
}
/** 全部块及摘要认证成功后才重建Blob，不读取旧明文buf作为回落。 */
export async function readMediaBlob(ctx: VaultContext, objectKey: string): Promise<Blob | null> {
  const row = await getMedia(ctx, objectKey);
  if (!row) return null;
  const bytes = await readVaultFile(ctx, row.manifest);
  return new Blob([bytes], { type: row.mimeType });
}
