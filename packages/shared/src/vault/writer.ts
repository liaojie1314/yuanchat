import { sha256 } from "@noble/hashes/sha2.js";
import { reqDone, txDone } from "../localdb/db";
import { createVaultId, openJson, sealJson } from "./codec";
import {
  addressOfRow,
  assertVaultAddress,
  assertVaultCounter,
  CONTENT_CLEAR_ADDRESS,
  LIFECYCLE_ADDRESS,
  parseVaultControl,
  readVaultSnapshot,
  sameVaultRow,
  storageError,
  VAULT_STORES,
  VAULT_PRIMARY_KEYS,
  type VaultControl,
  type VaultLifecycle,
  type VaultRow,
} from "./db";
import { getVaultHandle, type VaultHandle } from "./runtime";
import {
  VaultError,
  type PreparedWrite,
  type RowAddress,
  type VaultContext,
  type VaultLease,
  type Versioned,
} from "./types";
import type { LegacyDeleteGuard } from "./legacySources";

const LEASE_MS = 15_000;
const HEARTBEAT_MS = 5_000;
type ReadProof = { address: RowAddress; row: VaultRow | undefined };
type StateProof = { control: VaultControl; lifecycle: VaultLifecycle; row: VaultRow };
type LeaseState = {
  handle: VaultHandle;
  abort: AbortController;
  proof: StateProof;
  reads: Map<string, ReadProof>;
  ended: boolean;
  expiresAt: number;
};
type WriteProof = {
  context: VaultContext;
  state: VaultRow;
  read: ReadProof;
  next: PreparedWrite["next"];
};
const leases = new WeakMap<VaultLease, LeaseState>();
const active = new WeakMap<VaultHandle, LeaseState>();
const prepared = new WeakMap<PreparedWrite, WriteProof>();

function id(address: RowAddress): string {
  return JSON.stringify([address.store, address.key]);
}
function assertHandle(handle: VaultHandle): void {
  if (!handle.isCurrent()) throw new VaultError("stale");
}
function assertContext(control: VaultControl, ctx: VaultContext): void {
  if (
    control.vaultId !== ctx.vaultId ||
    control.activeSessionId !== ctx.sessionId ||
    control.projectionEpoch !== ctx.projectionEpoch ||
    control.lockEpoch !== ctx.lockEpoch
  )
    throw new VaultError("stale");
}
function rowValue<T>(handle: VaultHandle, address: RowAddress, raw: unknown): Versioned<T> | null {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new VaultError("corrupt");
  const row = raw as VaultRow;
  if (row[VAULT_PRIMARY_KEYS[address.store]] !== address.key) throw new VaultError("corrupt");
  const stored = addressOfRow(address.store, row);
  const requested = Object.entries(address.index).sort();
  if (JSON.stringify(Object.entries(stored.index).sort()) !== JSON.stringify(requested))
    throw new VaultError("corrupt");
  return {
    revision: row.revision,
    value: openJson<T>(handle.context, handle.master, address, row.revision, row.sealed),
  };
}
function authenticate(
  handle: VaultHandle,
  raw: { control: unknown; lifecycle: unknown },
): StateProof {
  const control = parseVaultControl(raw.control, handle.context);
  const record = rowValue<VaultLifecycle>(handle, LIFECYCLE_ADDRESS, raw.lifecycle);
  if (!record) throw new VaultError("corrupt");
  const lifecycle = record.value;
  if (
    !lifecycle ||
    typeof lifecycle !== "object" ||
    Object.keys(lifecycle).sort().join(",") !== "activeSessionId,lockEpoch,phase,projectionEpoch" ||
    lifecycle.activeSessionId !== control.activeSessionId ||
    lifecycle.projectionEpoch !== control.projectionEpoch ||
    lifecycle.lockEpoch !== control.lockEpoch ||
    lifecycle.phase !== control.phase
  )
    throw new VaultError("corrupt");
  assertHandle(handle);
  return { control, lifecycle, row: raw.lifecycle as VaultRow };
}

/** 内部生命周期操作先验证控制镜像，认证结果不得作为公开明文真源。 */
export async function readAuthenticatedLifecycle(handle: VaultHandle): Promise<StateProof> {
  assertHandle(handle);
  const raw = await readVaultSnapshot(handle.db);
  assertHandle(handle);
  return authenticate(handle, raw);
}

function remember(handle: VaultHandle, address: RowAddress, row: VaultRow | undefined): void {
  const state = active.get(handle);
  if (!state) return;
  const old = state.reads.get(id(address));
  if (old && !sameVaultRow(old.row, row)) throw new VaultError("conflict");
  state.reads.set(id(address), { address, row });
}

async function read(
  handle: VaultHandle,
  address: RowAddress,
  updatingIndex = false,
): Promise<{ state: StateProof; raw: VaultRow | undefined; value: Versioned<unknown> | null }> {
  assertHandle(handle);
  assertVaultAddress(address);
  const snapshot = await readVaultSnapshot(handle.db, address);
  assertHandle(handle);
  const state = authenticate(handle, snapshot);
  assertContext(state.control, handle.context);
  const authenticatedAddress =
    updatingIndex && snapshot.row !== undefined
      ? addressOfRow(address.store, snapshot.row as VaultRow)
      : address;
  const value = rowValue(handle, authenticatedAddress, snapshot.row);
  remember(handle, address, snapshot.row as VaultRow | undefined);
  return { state, raw: snapshot.row as VaultRow | undefined, value };
}

/** 读取并认证一行；仅确实不存在返回 null，任何损坏或旧上下文均抛错。 */
export async function readVaultRow<T>(
  ctx: VaultContext,
  address: RowAddress,
): Promise<Versioned<T> | null> {
  const handle = getVaultHandle(ctx);
  return (await read(handle, address)).value as Versioned<T> | null;
}

async function prepare(
  ctx: VaultContext,
  address: RowAddress,
  value: unknown,
  expectedRevision: number | null,
  remove: boolean,
): Promise<PreparedWrite> {
  const handle = getVaultHandle(ctx);
  if (address.store === "meta" && address.key === "lifecycle") throw new VaultError("conflict");
  const snapshot = await read(handle, address, !remove);
  assertHandle(handle);
  if (
    (snapshot.value?.revision ?? null) !== expectedRevision ||
    (remove && expectedRevision === null)
  )
    throw new VaultError("conflict");
  const nextRevision = (expectedRevision ?? 0) + 1;
  const copy: RowAddress = Object.freeze({
    store: address.store,
    key: address.key,
    index: Object.freeze({ ...address.index }),
  });
  const next = remove
    ? null
    : { revision: nextRevision, sealed: sealJson(ctx, handle.master, copy, nextRevision, value) };
  const result: PreparedWrite = { address: copy, expectedRevision, next };
  // 保存独立副本，调用方改变返回的 typed array 不能改变待提交的受认证字节。
  const sealed = next?.sealed;
  prepared.set(result, {
    context: ctx,
    state: snapshot.state.row,
    read: { address: copy, row: snapshot.raw },
    next: sealed
      ? {
          revision: nextRevision,
          sealed: { ...sealed, nonce: sealed.nonce.slice(), ciphertext: sealed.ciphertext.slice() },
        }
      : null,
  });
  return result;
}

/** 在事务外认证旧值并密封下一 revision，写入仍须使用同一上下文提交。 */
export function prepareVaultWrite<T>(
  ctx: VaultContext,
  address: RowAddress,
  value: T,
  expectedRevision: number | null,
): Promise<PreparedWrite> {
  return prepare(ctx, address, value, expectedRevision, false);
}

/** 删除也必须先认证原行，不能仅凭未经验证的 revision 删除坏数据。 */
export function prepareVaultDelete(
  ctx: VaultContext,
  address: RowAddress,
  expectedRevision: number,
): Promise<PreparedWrite> {
  return prepare(ctx, address, undefined, expectedRevision, true);
}

function leaseState(lease: VaultLease): LeaseState {
  const state = leases.get(lease);
  if (!state || state.ended || state.abort.signal.aborted || state.expiresAt <= Date.now()) {
    // 一旦观察到过期即永久撤销，墙钟回拨不能让同一租约复活。
    state?.abort.abort();
    throw new VaultError("stale");
  }
  assertHandle(state.handle);
  return state;
}
function checkLease(control: VaultControl, lease: VaultLease): void {
  assertContext(control, lease.context);
  if (control.phase !== leases.get(lease)!.proof.lifecycle.phase) throw new VaultError("corrupt");
  if (
    control.owner !== lease.owner ||
    control.fence !== lease.fence ||
    control.expiresAt <= Date.now()
  ) {
    leases.get(lease)!.abort.abort();
    throw new VaultError("stale");
  }
}
async function abortTransaction(
  tx: IDBTransaction,
  done: Promise<void>,
  error: unknown,
): Promise<never> {
  try {
    tx.abort();
  } catch {
    /* 已结束的失败事务无需再次中止。 */
  }
  await done.catch(() => undefined);
  throw storageError(error);
}

async function acquire(handle: VaultHandle): Promise<VaultLease> {
  const proof = await readAuthenticatedLifecycle(handle);
  assertContext(proof.control, handle.context);
  const owner = createVaultId();
  const tx = handle.db.transaction(["vaultControl", "meta"], "readwrite");
  const done = txDone(tx);
  // 立即登记拒绝处理；事务中仍统一等待 done 后才能向上返回。
  void done.catch(() => undefined);
  try {
    const control = parseVaultControl(
      await reqDone(tx.objectStore("vaultControl").get("state")),
      handle.context,
    );
    assertHandle(handle);
    assertContext(control, handle.context);
    const row = await reqDone(tx.objectStore("meta").get("lifecycle"));
    assertHandle(handle);
    if (!sameVaultRow(proof.row, row)) throw new VaultError("conflict");
    if (control.phase !== proof.lifecycle.phase) throw new VaultError("corrupt");
    if (control.owner && control.expiresAt > Date.now()) throw new VaultError("busy");
    const fence = control.fence + 1;
    assertVaultCounter(fence);
    tx.objectStore("vaultControl").put({
      ...control,
      owner,
      fence,
      expiresAt: Date.now() + LEASE_MS,
    });
    await done;
    assertHandle(handle);
    const abort = new AbortController();
    const lease: VaultLease = Object.freeze({
      context: handle.context,
      owner,
      fence,
      signal: abort.signal,
    });
    const state: LeaseState = {
      handle,
      abort,
      proof,
      reads: new Map(),
      ended: false,
      expiresAt: Date.now() + LEASE_MS,
    };
    leases.set(lease, state);
    active.set(handle, state);
    return lease;
  } catch (error) {
    return abortTransaction(tx, done, error);
  }
}

/** 仅有效 owner/fence 可续租；过期的 owner 即使尚未被接管也不可复活。 */
export async function renewVaultLease(lease: VaultLease): Promise<void> {
  const state = leaseState(lease);
  const tx = state.handle.db.transaction(["vaultControl", "meta"], "readwrite");
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const control = parseVaultControl(
      await reqDone(tx.objectStore("vaultControl").get("state")),
      lease.context,
    );
    leaseState(lease);
    checkLease(control, lease);
    const row = await reqDone(tx.objectStore("meta").get("lifecycle"));
    leaseState(lease);
    if (!sameVaultRow(row, state.proof.row)) throw new VaultError("stale");
    const expiresAt = Date.now() + LEASE_MS;
    tx.objectStore("vaultControl").put({ ...control, expiresAt });
    await done;
    state.expiresAt = expiresAt;
    leaseState(lease);
  } catch (error) {
    state.abort.abort();
    return abortTransaction(tx, done, error);
  }
}

/** 源删除复用目标写租约；异步适配器不能把早先的认证当作永久删除许可。 */
export function vaultDeletionGuard(lease: VaultLease): LegacyDeleteGuard {
  leaseState(lease);
  return {
    check: () => renewVaultLease(lease),
    assertCurrent: () => {
      leaseState(lease);
    },
  };
}

// CAS 保存密文摘要，避免把所有归档正文同时驻留内存；认证仍先在事务外完成。
function archiveSnapshot(row: VaultRow): VaultRow {
  if (!row?.sealed || !(row.sealed.ciphertext instanceof Uint8Array))
    throw new VaultError("conflict");
  return { ...row, sealed: { ...row.sealed, ciphertext: sha256(row.sealed.ciphertext) } };
}

async function archivedChunkProofs(
  handle: VaultHandle,
): Promise<{ rows: Map<string, VaultRow>; prefixes: Set<string>; clearRevision: number }> {
  const rows = new Map<string, VaultRow>();
  const prefixes = new Set<string>();
  let after: string | undefined;
  let clearRevision = 0;
  const retain = (candidate: unknown) => {
    if (candidate === undefined) return;
    if (!candidate || typeof candidate !== "object") throw new VaultError("corrupt");
    const m = candidate as Record<string, unknown>;
    if (
      m.format !== 1 ||
      typeof m.fileId !== "string" ||
      !/^[a-f0-9]{32}$/.test(m.fileId) ||
      typeof m.generation !== "string" ||
      !/^[a-f0-9]{32}$/.test(m.generation) ||
      m.chunkBytes !== 512 * 1024 ||
      typeof m.plainBytes !== "number" ||
      !Number.isSafeInteger(m.plainBytes) ||
      m.plainBytes < 0 ||
      m.count !== Math.ceil(m.plainBytes / (512 * 1024)) ||
      typeof m.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(m.sha256)
    )
      throw new VaultError("corrupt");
    prefixes.add(`${m.fileId}:${m.generation}:`);
  };
  for (;;) {
    const tx = handle.db.transaction("legacyArchive");
    const done = txDone(tx);
    const batch = await reqDone<VaultRow[]>(
      tx
        .objectStore("legacyArchive")
        .getAll(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), 50),
    );
    await done;
    assertHandle(handle);
    if (!batch.length) break;
    for (const row of batch) {
      const address = addressOfRow("legacyArchive", row);
      const value = rowValue<Record<string, unknown>>(handle, address, row)!.value;
      rows.set(address.key, archiveSnapshot(row));
      if (address.key === CONTENT_CLEAR_ADDRESS.key) clearRevision = row.revision;
      if (!value || typeof value !== "object") continue;
      retain(value.manifest);
      if (value.raw && typeof value.raw === "object")
        retain((value.raw as Record<string, unknown>).manifest);
      // 临时文件引用只在源清理尚未完成时存在；完成记录不会保留正常聊天文件。
      retain(value.projectionFile);
      retain(value.cleanupFile);
      if (value.cleanupFiles !== undefined) {
        if (!Array.isArray(value.cleanupFiles)) throw new VaultError("corrupt");
        for (const file of value.cleanupFiles) retain(file);
      }
    }
    after = batch[batch.length - 1].key as string;
  }
  return { rows, prefixes, clearRevision };
}

async function release(lease: VaultLease): Promise<void> {
  const state = leases.get(lease)!;
  state.ended = true;
  state.abort.abort();
  if (active.get(state.handle) === state) active.delete(state.handle);
  try {
    const tx = state.handle.db.transaction("vaultControl", "readwrite");
    const done = txDone(tx);
    void done.catch(() => undefined);
    const control = (await reqDone(tx.objectStore("vaultControl").get("state"))) as
      | VaultControl
      | undefined;
    // 迟到的 finally 只能释放自己的租约，不能触及接管者。
    if (control?.owner === lease.owner && control.fence === lease.fence)
      tx.objectStore("vaultControl").put({ ...control, owner: "", expiresAt: 0 });
    await done;
  } catch {
    /* 释放失败由租约到期回收，不覆盖已提交结果或原始失败。 */
  }
}

/** 同运行时 FIFO、跨标签 IDB 租约；回调内读/运算/准备，禁止递归获取同一租约。 */
export async function withVaultWrite<T>(
  ctx: VaultContext,
  work: (lease: VaultLease) => Promise<T>,
): Promise<T> {
  const handle = getVaultHandle(ctx);
  const previous = handle.queue;
  let unlock!: () => void;
  handle.queue = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  await previous;
  let lease: VaultLease | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    assertHandle(handle);
    lease = await acquire(handle);
    assertHandle(handle);
    const currentLease = lease;
    timer = setInterval(() => {
      void renewVaultLease(currentLease).catch(() => undefined);
    }, HEARTBEAT_MS);
    const result = await work(lease);
    leaseState(lease);
    return result;
  } catch (error) {
    throw storageError(error);
  } finally {
    if (timer !== undefined) clearInterval(timer);
    if (lease) await release(lease);
    unlock();
  }
}

/** 所有敏感行同一事务提交；校验租约、生命周期、全部已读行后才执行写入。 */
export async function commitVaultBatch(
  lease: VaultLease,
  writes: readonly PreparedWrite[],
): Promise<void> {
  const state = leaseState(lease);
  const reads = new Map(state.reads);
  const batch: WriteProof[] = [];
  const unique = new Set<string>();
  for (const write of writes) {
    let proof = prepared.get(write);
    if (!proof && write.next === null) {
      assertVaultAddress(write.address);
      const read = state.reads.get(id(write.address));
      if (
        !read?.row ||
        read.row.revision !== write.expectedRevision ||
        (write.address.store === "meta" && write.address.key === "lifecycle") ||
        JSON.stringify(Object.entries(read.address.index).sort()) !==
          JSON.stringify(Object.entries(write.address.index).sort())
      )
        throw new VaultError("conflict");
      proof = { context: lease.context, state: state.proof.row, read, next: null };
    }
    if (!proof || proof.context !== lease.context) throw new VaultError("stale");
    const key = id(proof.read.address);
    if (unique.has(key)) throw new VaultError("conflict");
    unique.add(key);
    if (!sameVaultRow(proof.state, state.proof.row)) throw new VaultError("stale");
    const seen = reads.get(key);
    if (seen && !sameVaultRow(seen.row, proof.read.row)) throw new VaultError("conflict");
    reads.set(key, proof.read);
    batch.push(proof);
  }
  const tx = state.handle.db.transaction(
    Array.from(
      new Set(["vaultControl", "meta", ...Array.from(reads.values(), (r) => r.address.store)]),
    ),
    "readwrite",
  );
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const control = parseVaultControl(
      await reqDone(tx.objectStore("vaultControl").get("state")),
      lease.context,
    );
    leaseState(lease);
    checkLease(control, lease);
    const lifecycle = await reqDone(tx.objectStore("meta").get("lifecycle"));
    leaseState(lease);
    if (!sameVaultRow(lifecycle, state.proof.row)) throw new VaultError("stale");
    for (const proof of reads.values()) {
      const row = await reqDone(tx.objectStore(proof.address.store).get(proof.address.key));
      leaseState(lease);
      if (!sameVaultRow(row, proof.row)) throw new VaultError("conflict");
    }
    // 所有 IDB await 后再核对期限；过期事务不可借首次校验继续落盘。
    checkLease(control, lease);
    for (const proof of batch) {
      const { address } = proof.read;
      const store = tx.objectStore(address.store);
      if (proof.next)
        store.put({
          ...address.index,
          [VAULT_PRIMARY_KEYS[address.store]]: address.key,
          ...proof.next,
        });
      else store.delete(address.key);
    }
    await done;
    leaseState(lease);
    for (const proof of batch)
      state.reads.set(id(proof.read.address), {
        address: proof.read.address,
        row: proof.next
          ? {
              ...proof.read.address.index,
              [VAULT_PRIMARY_KEYS[proof.read.address.store]]: proof.read.address.key,
              ...proof.next,
            }
          : undefined,
      });
  } catch (error) {
    return abortTransaction(tx, done, error);
  }
}

/** 专用生命周期 CAS 提升 fence，立即撤销冻结写者；清理仅针对认证过的旧 session。 */
export async function transitionVaultLifecycle(
  handle: VaultHandle,
  next: VaultLifecycle,
  clearContents: boolean,
  wrapper?: unknown,
  expectedLifecycle?: VaultRow,
): Promise<void> {
  const proof = await readAuthenticatedLifecycle(handle);
  assertContext(proof.control, handle.context);
  if (expectedLifecycle && !sameVaultRow(proof.row, expectedLifecycle))
    throw new VaultError("conflict");
  const revision = proof.row.revision + 1;
  const sealed = sealJson(handle.context, handle.master, LIFECYCLE_ADDRESS, revision, next);
  const retained = clearContents ? await archivedChunkProofs(handle) : undefined;
  const clearSealed = retained
    ? sealJson(handle.context, handle.master, CONTENT_CLEAR_ADDRESS, retained.clearRevision + 1, {
        projectionEpoch: proof.lifecycle.projectionEpoch,
      })
    : undefined;
  const tx = handle.db.transaction(
    clearContents ? VAULT_STORES : ["vaultControl", "meta"],
    "readwrite",
  );
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const control = parseVaultControl(
      await reqDone(tx.objectStore("vaultControl").get("state")),
      handle.context,
    );
    assertHandle(handle);
    assertContext(control, handle.context);
    const row = await reqDone(tx.objectStore("meta").get("lifecycle"));
    assertHandle(handle);
    if (!sameVaultRow(row, proof.row)) throw new VaultError("conflict");
    if (control.phase !== proof.lifecycle.phase) throw new VaultError("corrupt");
    if (clearContents) {
      const archives = tx.objectStore("legacyArchive");
      if ((await reqDone(archives.count())) !== retained!.rows.size)
        throw new VaultError("conflict");
      for (const [key, before] of retained!.rows) {
        const current = await reqDone(archives.get(key));
        assertHandle(handle);
        if (!sameVaultRow(before, archiveSnapshot(current))) throw new VaultError("conflict");
      }
      for (const store of ["messages", "conversations", "outbox", "media", "capabilities"])
        tx.objectStore(store).clear();
      const chunks = tx.objectStore("vaultChunks");
      const chunkKeys = await reqDone(chunks.getAllKeys());
      assertHandle(handle);
      for (const key of chunkKeys) {
        const text = String(key);
        const prefix = text.slice(0, text.lastIndexOf(":") + 1);
        if (!retained!.prefixes.has(prefix)) chunks.delete(key);
      }
      const meta = tx.objectStore("meta");
      const keys = await reqDone(meta.getAllKeys());
      assertHandle(handle);
      // cleanup journal 留给后续原生副本收尾；档案与密钥永远不属于会话内容。
      for (const key of keys) if (key !== "lifecycle" && key !== "cleanup") meta.delete(key);
      archives.put({
        key: CONTENT_CLEAR_ADDRESS.key,
        revision: retained!.clearRevision + 1,
        sealed: clearSealed,
      });
    }
    const fence = control.fence + 1;
    assertVaultCounter(fence);
    tx.objectStore("meta").put({ key: "lifecycle", revision, sealed });
    tx.objectStore("vaultControl").put({ ...control, ...next, fence, owner: "", expiresAt: 0 });
    if (wrapper !== undefined)
      tx.objectStore("vaultControl").put({ key: "wrapper", value: wrapper });
    await done;
    assertHandle(handle);
  } catch (error) {
    return abortTransaction(tx, done, error);
  }
}
