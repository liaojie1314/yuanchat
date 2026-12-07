import { reqDone, txDone } from "../localdb/db";
import { createVaultId } from "./codec";
import { LIFECYCLE_ADDRESS, parseVaultControl, sameVaultRow, storageError } from "./db";
import { legacyDigest } from "./legacySources";
import { getVaultHandle } from "./runtime";
import { VaultError, type VaultContext } from "./types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  readAuthenticatedLifecycle,
  readVaultRow,
  withVaultWrite,
} from "./writer";

const address = (key: string) => ({ store: "meta" as const, key, index: {} });
interface Metadata<T> {
  key: string;
  value: T;
}

/** 兼容迁入的散列 meta；正文、路径和名称始终留在认证封套内。 */
export async function readVaultMetadata<T>(ctx: VaultContext, key: string): Promise<T | undefined> {
  const row =
    (await readVaultRow<Metadata<T>>(ctx, address(key))) ??
    (await readVaultRow<Metadata<T>>(ctx, address(`legacy-meta:${legacyDigest(key)}`)));
  if (!row) return undefined;
  if (!row.value || row.value.key !== key) throw new VaultError("corrupt");
  return row.value.value;
}

/** 同一个 writer 内更新或删除元数据，并清理已消费的旧散列副本。 */
export async function updateVaultMetadata<T>(
  ctx: VaultContext,
  key: string,
  update: (previous: T | undefined) => T | undefined,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const target = address(key);
    const legacy = address(`legacy-meta:${legacyDigest(key)}`);
    const current = await readVaultRow<Metadata<T>>(ctx, target);
    const old = await readVaultRow<Metadata<T>>(ctx, legacy);
    if (current && old) throw new VaultError("conflict");
    const previous = current ?? old;
    if (previous && (!previous.value || previous.value.key !== key))
      throw new VaultError("corrupt");
    const next = update(previous?.value.value);
    const writes = [];
    if (next !== undefined)
      writes.push(
        await prepareVaultWrite(ctx, target, { key, value: next }, current?.revision ?? null),
      );
    else if (current) writes.push(await prepareVaultDelete(ctx, target, current.revision));
    if (old) writes.push(await prepareVaultDelete(ctx, legacy, old.revision));
    if (writes.length) await commitVaultBatch(lease, writes);
  });
}

/** 仅目录句柄作为独立能力保存；不接受文件句柄或用户路径。 */
export async function saveDirectoryCapability(
  ctx: VaultContext,
  directory: FileSystemDirectoryHandle,
): Promise<string> {
  if (directory.kind !== "directory") throw new VaultError("corrupt");
  const key = createVaultId();
  await withVaultWrite(ctx, async (lease) => {
    const handle = getVaultHandle(ctx);
    const proof = await readAuthenticatedLifecycle(handle);
    const tx = handle.db.transaction(["vaultControl", "meta", "capabilities"], "readwrite");
    const done = txDone(tx);
    void done.catch(() => undefined);
    try {
      const control = parseVaultControl(
        await reqDone(tx.objectStore("vaultControl").get("state")),
        ctx,
      );
      const lifecycle = await reqDone(tx.objectStore("meta").get("lifecycle"));
      if (
        getVaultHandle(ctx) !== handle ||
        lease.signal.aborted ||
        control.owner !== lease.owner ||
        control.fence !== lease.fence ||
        control.expiresAt <= Date.now() ||
        !sameVaultRow(lifecycle, proof.row)
      )
        throw new VaultError("stale");
      tx.objectStore("capabilities").add({ key, handle: directory });
      await done;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* 事务可能已经中止。 */
      }
      await done.catch(() => undefined);
      throw storageError(error);
    }
  });
  return key;
}

/** 读取当前认证作用域的目录能力；失效不能回落成任意同名磁盘路径。 */
export async function readDirectoryCapability(
  ctx: VaultContext,
  key: string,
): Promise<FileSystemDirectoryHandle | undefined> {
  await readVaultRow(ctx, LIFECYCLE_ADDRESS);
  const handle = getVaultHandle(ctx);
  const tx = handle.db.transaction("capabilities");
  const done = txDone(tx);
  const row = await reqDone<{ handle: FileSystemDirectoryHandle } | undefined>(
    tx.objectStore("capabilities").get(key),
  );
  await done;
  await readVaultRow(ctx, LIFECYCLE_ADDRESS);
  if (row && row.handle?.kind !== "directory") throw new VaultError("corrupt");
  return row?.handle;
}
