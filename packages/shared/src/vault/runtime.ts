import { reqDone, txDone } from "../localdb/db";
import { bytesEqual } from "../crypto/primitives";
import { assertVaultRef, createVaultId, openJson, sealJson } from "./codec";
import {
  assertVaultCounter,
  assertVaultString,
  LIFECYCLE_ADDRESS,
  openVaultDb,
  parseVaultControl,
  storageError,
  VAULT_STORES,
  type VaultControl,
  type VaultLifecycle,
} from "./db";
import { createWebMaster, rewrapWebMaster, unwrapWebMaster } from "./webKey";
import { createNativeMaster, getNativeVaultProvider, unwrapNativeMaster } from "./nativeProvider";
import { closeVaultWriter, readAuthenticatedLifecycle, transitionVaultLifecycle } from "./writer";
import {
  VaultError,
  type VaultContext,
  type VaultErrorCode,
  type VaultPhase,
  type VaultRef,
  type VaultScope,
  type NativeWrapper,
  type WebWrapper,
} from "./types";

/** 存储模块内部句柄；不可从 shared 公共入口导出，也不交给 UI。 */
export interface VaultHandle {
  context: VaultContext;
  db: IDBDatabase;
  master: Uint8Array;
  queue: Promise<void>;
  isCurrent: () => boolean;
  publishMigrationPhase: (phase: "ready" | "corrupt") => void;
}
/** UI 只读取不含主密钥的状态快照。 */
export interface VaultSnapshot {
  phase: VaultPhase;
  context?: VaultContext;
  error?: VaultErrorCode;
}
const handles = new WeakMap<VaultContext, VaultHandle>();

/** 仅接受运行时发布的原上下文对象，复制字段不能伪造内部句柄。 */
export function getVaultHandle(ctx: VaultContext): VaultHandle {
  const handle = handles.get(ctx);
  if (!handle || !handle.isCurrent()) throw new VaultError("stale");
  return handle;
}

/** 立即校验作用域与运行时 epoch；磁盘 epoch 由每次读写再次验证。 */
export function assertVaultCurrent(ctx: VaultContext): void {
  getVaultHandle(ctx);
}

async function transactionFailure(
  tx: IDBTransaction,
  done: Promise<void>,
  error: unknown,
): Promise<never> {
  try {
    tx.abort();
  } catch {
    /* 提交失败后事务可能已经中止。 */
  }
  await done.catch(() => undefined);
  throw storageError(error);
}

async function prepareControl(
  db: IDBDatabase,
  candidate: VaultRef,
): Promise<{ ref: VaultRef; control: VaultControl; wrapper: unknown }> {
  const tx = db.transaction(VAULT_STORES, "readwrite");
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const controlStore = tx.objectStore("vaultControl");
    let raw = await reqDone(controlStore.get("state"));
    if (raw === undefined) {
      // 只有完整空目标允许首次初始化，缺控制记录不能把已有密文当新库。
      for (const name of VAULT_STORES)
        if (await reqDone(tx.objectStore(name).count())) throw new VaultError("corrupt");
      raw = {
        key: "state",
        vaultId: candidate.vaultId,
        phase: "preparing",
        activeSessionId: "",
        projectionEpoch: 0,
        lockEpoch: 0,
        owner: "",
        fence: 0,
        expiresAt: 0,
      } satisfies VaultControl;
      controlStore.put(raw);
    }
    const ref: VaultRef = { ...candidate, vaultId: raw.vaultId };
    assertVaultRef(ref);
    const control = parseVaultControl(raw, ref);
    const wrapper = await reqDone(controlStore.get("wrapper"));
    if (
      wrapper !== undefined &&
      (!wrapper ||
        Object.keys(wrapper).sort().join(",") !== "key,value" ||
        wrapper.key !== "wrapper" ||
        wrapper.value === undefined)
    )
      throw new VaultError("corrupt");
    if (wrapper === undefined) {
      if (
        control.phase !== "preparing" ||
        control.activeSessionId ||
        control.projectionEpoch !== 0 ||
        control.lockEpoch !== 0
      )
        throw new VaultError("unavailable");
      for (const name of VAULT_STORES) {
        const expected = name === "vaultControl" ? 1 : 0;
        if ((await reqDone(tx.objectStore(name).count())) !== expected)
          throw new VaultError("unavailable");
      }
    }
    await done;
    return { ref, control, wrapper: wrapper?.value };
  } catch (error) {
    return transactionFailure(tx, done, error);
  }
}

async function initialize(
  handle: VaultHandle,
  wrapper: WebWrapper | NativeWrapper,
  lifecycle: VaultLifecycle,
): Promise<void> {
  const sealed = sealJson(handle.context, handle.master, LIFECYCLE_ADDRESS, 1, lifecycle);
  const checked = openJson<VaultLifecycle>(
    handle.context,
    handle.master,
    LIFECYCLE_ADDRESS,
    1,
    sealed,
  );
  if (checked.activeSessionId !== lifecycle.activeSessionId) throw new VaultError("corrupt");
  const tx = handle.db.transaction(VAULT_STORES, "readwrite");
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const store = tx.objectStore("vaultControl");
    const control = parseVaultControl(await reqDone(store.get("state")), handle.context);
    if (!handle.isCurrent()) throw new VaultError("stale");
    for (const name of VAULT_STORES) {
      if ((await reqDone(tx.objectStore(name).count())) !== (name === "vaultControl" ? 1 : 0))
        throw new VaultError("conflict");
      if (!handle.isCurrent()) throw new VaultError("stale");
    }
    if (
      control.phase !== "preparing" ||
      control.activeSessionId ||
      control.projectionEpoch ||
      control.lockEpoch
    )
      throw new VaultError("conflict");
    const fence = control.fence + 1;
    assertVaultCounter(fence);
    tx.objectStore("meta").put({ key: "lifecycle", revision: 1, sealed });
    store.put({ key: "wrapper", value: wrapper });
    store.put({ ...control, ...lifecycle, fence, owner: "", expiresAt: 0 });
    await done;
    if (!handle.isCurrent()) throw new VaultError("stale");
  } catch (error) {
    return transactionFailure(tx, done, error);
  }
}

/** 迁移先固定目标标识；此步不创建主密钥，也不读取或删除任何旧来源。 */
export async function prepareVaultRef(scope: VaultScope): Promise<VaultRef> {
  const candidate = { ...scope, vaultId: createVaultId() };
  const db = await openVaultDb(candidate);
  try {
    return (await prepareControl(db, candidate)).ref;
  } finally {
    db.close();
  }
}

/** 迁移完成才发布 ready；坏来源保留当前材料并阻止常规业务水合。 */
export async function publishVaultMigrationResult(
  ctx: VaultContext,
  phase: "ready" | "corrupt",
): Promise<void> {
  const handle = getVaultHandle(ctx);
  const proof = await readAuthenticatedLifecycle(handle);
  if (phase === "ready" && proof.lifecycle.phase !== "ready") {
    await transitionVaultLifecycle(
      handle,
      { ...proof.lifecycle, phase: "ready" },
      false,
      undefined,
      proof.row,
    );
  }
  handle.publishMigrationPhase(phase);
}

/** 创建资源独立的运行时；默认实例和各窗口实例使用相同实现与 IDB 协议。 */
export function createVaultRuntime() {
  let epoch = 0;
  let handle: VaultHandle | undefined;
  let protection: "web" | "native" | undefined;
  let snapshot: VaultSnapshot = { phase: "unconfigured" };
  const listeners = new Set<(next: VaultSnapshot) => void>();

  /** 状态失效先完成，再同步发布不含密钥的副本；观察者失败不能中断生命周期。 */
  function publishSnapshot(next: VaultSnapshot): void {
    snapshot = next;
    for (const listener of listeners) {
      try {
        listener({ ...next });
      } catch {
        // 一个界面订阅失败不能阻止其他界面收到锁定或退休状态。
      }
    }
  }

  /** 订阅运行时阶段变化；调用方在离开时退订，初始状态由快照读取。 */
  function subscribe(listener: (next: VaultSnapshot) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function invalidate(): VaultHandle | undefined {
    epoch += 1;
    const previous = handle;
    handle = undefined;
    protection = undefined;
    publishSnapshot({ phase: "locked" });
    return previous;
  }
  function dispose(previous: VaultHandle | undefined): void {
    if (!previous) return;
    previous.master.fill(0);
    closeVaultWriter(previous);
    previous.db.close();
  }
  function makeHandle(
    ref: VaultRef,
    sessionId: string,
    lifecycle: VaultLifecycle,
    db: IDBDatabase,
    master: Uint8Array,
    generation: number,
  ): VaultHandle {
    const context: VaultContext = Object.freeze({
      ...ref,
      sessionId,
      runtimeEpoch: generation,
      projectionEpoch: lifecycle.projectionEpoch,
      lockEpoch: lifecycle.lockEpoch,
    });
    const next: VaultHandle = {
      context,
      db,
      master,
      queue: Promise.resolve(),
      isCurrent: () => epoch === generation,
      publishMigrationPhase: (phase) => {
        if (epoch !== generation || handle?.context !== context) throw new VaultError("stale");
        publishSnapshot({
          phase,
          context,
          ...(phase === "corrupt" ? { error: "corrupt" as const } : {}),
        });
      },
    };
    handles.set(context, next);
    return next;
  }

  /** 打开或解锁指定会话；异步密码派生迟到时不发布主密钥或上下文。 */
  async function openVaultSession(
    scope: VaultScope,
    sessionId: string,
    password?: string,
    options: { phase?: VaultLifecycle["phase"] } = {},
  ): Promise<VaultPhase> {
    // 同步订阅可能开始另一次打开，不能在通知后借用它的 generation。
    const generation = epoch + 1;
    dispose(invalidate());
    let db: IDBDatabase | undefined;
    let master: Uint8Array | undefined;
    let accepted = false;
    const native = getNativeVaultProvider();
    const assertOpening = () => {
      if (epoch !== generation) throw new VaultError("stale");
    };
    try {
      assertVaultString(sessionId);
      if (
        options.phase !== undefined &&
        !["preparing", "migrating", "ready"].includes(options.phase)
      )
        throw new VaultError("corrupt");
      const candidate: VaultRef = {
        serverScope: scope.serverScope,
        userId: scope.userId,
        vaultId: createVaultId(),
      };
      assertVaultRef(candidate);
      publishSnapshot({ phase: "preparing" });
      db = await openVaultDb(candidate);
      assertOpening();
      const { ref, control, wrapper } = await prepareControl(db, candidate);
      assertOpening();
      const wrapperKind =
        wrapper && typeof wrapper === "object" && "kind" in wrapper ? wrapper.kind : undefined;
      if (wrapper !== undefined && (native ? wrapperKind !== "native" : wrapperKind === "native"))
        throw new VaultError("unavailable");
      if (!native && password === undefined) {
        publishSnapshot({ phase: wrapper === undefined ? "unconfigured" : "locked" });
        return snapshot.phase;
      }
      let lifecycle: VaultLifecycle;
      if (wrapper === undefined) {
        const created = native
          ? await createNativeMaster(native, ref)
          : await createWebMaster(ref, password!);
        master = created.master;
        assertOpening();
        const verification = native
          ? await unwrapNativeMaster(native, ref, created.wrapper)
          : await unwrapWebMaster(ref, password!, created.wrapper);
        try {
          assertOpening();
          if (!bytesEqual(verification, master)) throw new VaultError("corrupt");
        } finally {
          verification.fill(0);
        }
        lifecycle = {
          phase: options.phase ?? "ready",
          activeSessionId: sessionId,
          projectionEpoch: 1,
          lockEpoch: 0,
        };
        const initializing = makeHandle(ref, sessionId, lifecycle, db, master, generation);
        await initialize(initializing, created.wrapper, lifecycle);
        assertOpening();
        await readAuthenticatedLifecycle(initializing);
        assertOpening();
      } else {
        master = native
          ? await unwrapNativeMaster(native, ref, wrapper)
          : await unwrapWebMaster(ref, password!, wrapper);
        assertOpening();
        const opening = makeHandle(ref, control.activeSessionId, control, db, master, generation);
        const proof = await readAuthenticatedLifecycle(opening);
        assertOpening();
        // 口令派生期间发生的跨标签锁定/换号不能被这次迟到解锁覆盖。
        if (
          proof.control.activeSessionId !== control.activeSessionId ||
          proof.control.projectionEpoch !== control.projectionEpoch ||
          proof.control.lockEpoch !== control.lockEpoch
        )
          throw new VaultError("stale");
        lifecycle = proof.lifecycle;
        if (
          lifecycle.activeSessionId !== sessionId ||
          (options.phase === "migrating" && lifecycle.phase !== "migrating")
        ) {
          lifecycle = {
            ...lifecycle,
            ...(options.phase === "migrating" ? { phase: "migrating" as const } : {}),
            activeSessionId: sessionId,
            projectionEpoch: lifecycle.projectionEpoch + 1,
          };
          await transitionVaultLifecycle(
            opening,
            lifecycle,
            options.phase !== "migrating" &&
              proof.lifecycle.phase === "ready" &&
              proof.lifecycle.activeSessionId !== "",
            undefined,
            proof.row,
          );
          assertOpening();
        }
      }
      handle = makeHandle(ref, sessionId, lifecycle, db, master, generation);
      protection = native ? "native" : "web";
      publishSnapshot({ phase: lifecycle.phase, context: handle.context });
      assertOpening();
      accepted = true;
      return snapshot.phase;
    } catch (error) {
      const failure = storageError(error);
      if (epoch !== generation) throw new VaultError("stale");
      if (failure.code === "stale") {
        publishSnapshot({ phase: "locked", error: "stale" });
        throw failure;
      }
      const phase: VaultPhase =
        failure.code === "locked"
          ? "locked"
          : failure.code === "corrupt" || failure.code === "unsupported-version"
            ? "corrupt"
            : "unavailable";
      publishSnapshot({ phase, error: failure.code });
      return phase;
    } finally {
      if (!accepted) {
        master?.fill(0);
        db?.close();
      }
    }
  }

  /** 当前 UI 快照不包含密码、主密钥或数据库句柄。 */
  function getVaultSnapshot(): VaultSnapshot {
    return { ...snapshot };
  }

  /** 仅 ready 才向常规业务提供上下文，迁移只使用快照中显式捕获的上下文。 */
  function currentVault(): VaultContext {
    if (!handle || snapshot.phase !== "ready") throw new VaultError("locked");
    assertVaultCurrent(handle.context);
    return handle.context;
  }

  async function retire(clearContents: boolean, ctx?: VaultContext): Promise<void> {
    if (ctx && (!handle || handle.context !== ctx)) throw new VaultError("stale");
    const previous = invalidate();
    if (!previous) return;
    const deadline = Date.now() + 15_000;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ticket: VaultHandle = {
      ...previous,
      queue: Promise.resolve(),
      isCurrent: () => active && Date.now() < deadline,
    };
    const cleanup = async () => {
      const proof = await readAuthenticatedLifecycle(ticket);
      const next: VaultLifecycle = clearContents
        ? {
            ...proof.lifecycle,
            activeSessionId: "",
            projectionEpoch: proof.lifecycle.projectionEpoch + 1,
            lockEpoch: proof.lifecycle.lockEpoch + 1,
          }
        : { ...proof.lifecycle, lockEpoch: proof.lifecycle.lockEpoch + 1 };
      await transitionVaultLifecycle(ticket, next, clearContents, undefined, proof.row);
    };
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // 不依赖迟到 I/O 返回才失效；即使墙钟随后回拨，旧 ticket 也不能复活。
        active = false;
        reject(new VaultError("stale"));
      }, 15_000);
    });
    try {
      await Promise.race([cleanup(), timeout]);
    } finally {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
      dispose(previous);
    }
  }

  /** 手动锁定立即失效旧工作，提升持久 lockEpoch，保留全部磁盘内容。 */
  function lockVault(): Promise<void> {
    return retire(false);
  }

  /** 使用捕获的旧 session 清理内容，保留密钥、控制记录和隔离档案。 */
  function endVaultSession(ctx: VaultContext): Promise<void> {
    return retire(true, ctx);
  }

  /** 同一 master 重新包裹并验证后原子换 wrapper；失败保留旧密码保护。 */
  async function changeVaultPassword(ctx: VaultContext, password: string): Promise<void> {
    const current = getVaultHandle(ctx);
    if (current !== handle) throw new VaultError("stale");
    if (protection !== "web") throw new VaultError("unavailable");
    const proof = await readAuthenticatedLifecycle(current);
    const wrapper = await rewrapWebMaster(ctx, current.master, password);
    assertVaultCurrent(ctx);
    const verification = await unwrapWebMaster(ctx, password, wrapper);
    try {
      assertVaultCurrent(ctx);
      if (!bytesEqual(verification, current.master)) throw new VaultError("corrupt");
      await transitionVaultLifecycle(current, proof.lifecycle, false, wrapper, proof.row);
    } finally {
      verification.fill(0);
    }
  }

  /** 页面退出只释放内存与连接；不冒充持久锁定或会话清理。 */
  function close(): void {
    dispose(invalidate());
  }

  return {
    openVaultSession,
    getVaultSnapshot,
    subscribe,
    currentVault,
    lockVault,
    endVaultSession,
    changeVaultPassword,
    close,
  };
}

/** 业务和迁移共用的默认窗口运行时；此内部实例不向 UI 暴露数据库或主密钥。 */
export const defaultVaultRuntime = createVaultRuntime();

/** 默认窗口运行时的打开/解锁入口。 */
export const openVaultSession = defaultVaultRuntime.openVaultSession;
/** 默认窗口只读状态。 */
export const getVaultSnapshot = defaultVaultRuntime.getVaultSnapshot;
/** 默认窗口的已解锁上下文。 */
export const currentVault = defaultVaultRuntime.currentVault;
/** 锁定默认窗口的保险库。 */
export const lockVault = defaultVaultRuntime.lockVault;
/** 清理默认窗口捕获的旧会话。 */
export const endVaultSession = defaultVaultRuntime.endVaultSession;
/** 修改默认窗口当前保险库的本地密码。 */
export const changeVaultPassword = defaultVaultRuntime.changeVaultPassword;
