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
  type VaultFileRef,
  type Versioned,
} from "./types";
import type { LegacyDeleteGuard } from "./legacySources";

const LEASE_MS = 15_000;
const HEARTBEAT_MS = 5_000;
type ReadProof = { address: RowAddress; row: VaultRow | undefined };
type StateProof = { control: VaultControl; lifecycle: VaultLifecycle; row: VaultRow };
type OwnedClaim = { owner: string; fence: number; release?: Promise<void> };
type LeaseState = {
  handle: VaultHandle;
  abort: AbortController;
  proof: StateProof;
  reads: Map<string, ReadProof>;
  ended: boolean;
  expiresAt: number;
  claim: OwnedClaim;
};
type WriteProof = {
  context: VaultContext;
  state: VaultRow;
  read: ReadProof;
  next: PreparedWrite["next"];
};
const leases = new WeakMap<VaultLease, LeaseState>();
const active = new WeakMap<VaultHandle, LeaseState>();
const claims = new WeakMap<VaultHandle, OwnedClaim>();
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

/** Gate发布ready前只读等待旧写者释放或到期；不取得租约，续租超过15秒返回busy。 */
export async function waitForVaultWriter(ctx: VaultContext): Promise<void> {
  const handle = getVaultHandle(ctx);
  const deadline = performance.now() + LEASE_MS;
  for (;;) {
    const proof = await readAuthenticatedLifecycle(handle);
    assertContext(proof.control, ctx);
    if (!proof.control.owner || proof.control.expiresAt <= Date.now()) return;
    // 总时长使用单调时钟，轮询在IDB事务外；旧ctx每轮重新认证，不延长或清别人的租约。
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new VaultError("busy");
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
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
  let claim: OwnedClaim | undefined;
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
    // 先登记本handle的取得窗口，close可把释放事务排在本次提交之后。
    claim = { owner, fence };
    claims.set(handle, claim);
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
      claim,
    };
    leases.set(lease, state);
    active.set(handle, state);
    return lease;
  } catch (error) {
    try {
      return await abortTransaction(tx, done, error);
    } finally {
      if (claim) await releaseClaim(handle, claim);
    }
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

/** 不需保留master；只能CAS释放捕获作用域的自有owner/fence，不变更生命周期。 */
function releaseClaim(handle: VaultHandle, claim: OwnedClaim): Promise<void> {
  if (claim.release) return claim.release;
  claim.release = (async () => {
    try {
      // 在close关闭连接前同步创建事务；IDB将其排在取得租约的事务之后。
      const tx = handle.db.transaction("vaultControl", "readwrite");
      const done = txDone(tx);
      void done.catch(() => undefined);
      const control = parseVaultControl(
        await reqDone(tx.objectStore("vaultControl").get("state")),
        handle.context,
      );
      // 迟到的finally或关闭只释放自己的租约，不能触及已接管的新owner。
      if (control.owner === claim.owner && control.fence === claim.fence)
        tx.objectStore("vaultControl").put({ ...control, owner: "", expiresAt: 0 });
      await done;
    } catch {
      /* 正常关闭的尽力释放失败时仍由15秒期限回收，不覆盖业务原结果。 */
    } finally {
      if (claims.get(handle) === claim) claims.delete(handle);
    }
  })();
  return claim.release;
}

/** 内部关闭入口同步撤销本handle工作，并在关闭DB前排入自有租约释放。 */
export function closeVaultWriter(handle: VaultHandle): void {
  const state = active.get(handle);
  if (state) {
    state.ended = true;
    state.abort.abort();
    active.delete(handle);
  }
  const claim = claims.get(handle);
  if (claim) void releaseClaim(handle, claim);
}

async function release(lease: VaultLease): Promise<void> {
  const state = leases.get(lease)!;
  state.ended = true;
  state.abort.abort();
  if (active.get(state.handle) === state) active.delete(state.handle);
  await releaseClaim(state.handle, state.claim);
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

/** 内容退出前认证全部文件来源，密文摘要用于最终 CAS，不能凭裸路径清理。 */
async function contentChunkProofs(handle: VaultHandle, retained: Set<string>) {
  const stores = new Map<"outbox" | "media" | "meta", Map<string, VaultRow>>();
  const files = new Map<string, VaultFileRef>();
  let cleanupRevision = 0;
  const retain = (value: unknown) => {
    if (value === undefined) return;
    if (!value || typeof value !== "object") throw new VaultError("corrupt");
    const file = value as VaultFileRef;
    if (
      typeof file.fileId !== "string" ||
      typeof file.generation !== "string" ||
      !/^[a-f0-9]{32}$/.test(file.fileId) ||
      !/^[a-f0-9]{32}$/.test(file.generation)
    )
      throw new VaultError("corrupt");
    const prefix = `${file.fileId}:${file.generation}:`;
    if (!retained.has(prefix))
      files.set(prefix, { fileId: file.fileId, generation: file.generation });
  };
  for (const store of ["outbox", "media", "meta"] as const) {
    const proofs = new Map<string, VaultRow>();
    stores.set(store, proofs);
    let after: string | undefined;
    for (;;) {
      const tx = handle.db.transaction(store);
      const done = txDone(tx);
      const batch = await reqDone<VaultRow[]>(
        tx
          .objectStore(store)
          .getAll(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), 50),
      );
      await done;
      assertHandle(handle);
      if (!batch.length) break;
      for (const row of batch) {
        const address = addressOfRow(store, row);
        const value = rowValue<Record<string, unknown>>(handle, address, row)!.value;
        proofs.set(address.key, archiveSnapshot(row));
        if (!value || typeof value !== "object") {
          if (
            store !== "meta" ||
            address.key === "cleanup" ||
            address.key.startsWith("outbox-file:") ||
            address.key.startsWith("media-cleanup:")
          )
            throw new VaultError("corrupt");
          continue;
        }
        if (store === "outbox") {
          retain(value.vaultFile);
          if (value.draft && typeof value.draft === "object")
            retain((value.draft as Record<string, unknown>).vaultFile);
        } else if (store === "media") retain(value.manifest);
        else if (address.key.startsWith("outbox-file:")) retain(value.fileRef);
        else if (address.key.startsWith("media-cleanup:")) retain(value.file);
        else if (address.key === "cleanup") {
          cleanupRevision = row.revision;
          if (!Array.isArray(value.files)) throw new VaultError("corrupt");
          for (const file of value.files) retain(file);
        }
      }
      after = batch[batch.length - 1][VAULT_PRIMARY_KEYS[store]] as string;
    }
  }
  return { stores, files: [...files.values()], cleanupRevision };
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
  const content = retained ? await contentChunkProofs(handle, retained.prefixes) : undefined;
  const cleanupAddress: RowAddress = { store: "meta", key: "cleanup", index: {} };
  const cleanupSealed = content
    ? sealJson(handle.context, handle.master, cleanupAddress, content.cleanupRevision + 1, {
        files: content.files,
      })
    : undefined;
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
      // 验证整个已认证内容快照，新增/替换行都不能在清理时逃过文件登记。
      for (const [name, rows] of content!.stores) {
        const store = tx.objectStore(name);
        if ((await reqDone(store.count())) !== rows.size) throw new VaultError("conflict");
        for (const [key, before] of rows) {
          const current = await reqDone(store.get(key));
          assertHandle(handle);
          if (!sameVaultRow(before, archiveSnapshot(current))) throw new VaultError("conflict");
        }
      }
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
      meta.put({ key: "cleanup", revision: content!.cleanupRevision + 1, sealed: cleanupSealed });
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
