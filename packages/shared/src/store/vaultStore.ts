import { create } from "zustand";
import { API_BASE } from "../api/client";
import { ensureFreshToken, needsRefresh } from "../api/tokenManager";
import { isE2EEEnabled, listSessionPeers } from "../crypto/keyStore";
import { deriveVaultScope } from "../vault/codec";
import { storageError } from "../vault/db";
import {
  authorizeLegacyContext,
  claimLegacySources,
  inspectLegacySources,
  readClaimedLegacyDecisions,
  verifyLegacyWebClients,
  type LegacyDecision,
  type LegacySource,
} from "../vault/legacySources";
import { migrateLegacySources, prepareLegacyMigration } from "../vault/migration";
import { getNativeVaultProvider } from "../vault/nativeProvider";
import {
  assertVaultCurrent,
  defaultVaultRuntime,
  prepareVaultRef,
  type VaultSnapshot,
} from "../vault/runtime";
import {
  VaultError,
  type VaultContext,
  type VaultErrorCode,
  type VaultRef,
  type VaultScope,
} from "../vault/types";
import { useAuthStore } from "./authStore";
import { publishVaultLock } from "./localStoreLifecycle";
import { waitForVaultWriter } from "../vault/writer";

/** 设置或解锁所需选择；本地口令不保存在 Store 中。 */
export interface OpenVaultOptions {
  password?: string;
  decisions?: readonly LegacyDecision[];
  oldWritersClosed?: boolean;
}
/** 界面只接触阶段、公开来源与 E2EE 标记，不接触 master 或数据库句柄。 */
export interface VaultState {
  snapshot: VaultSnapshot;
  native: boolean;
  busy: boolean;
  sources: LegacySource[] | null;
  error?: VaultErrorCode;
  e2eeEnabled: boolean | null;
  sessionPeers: string[];
  prepare(): Promise<void>;
  open(options?: OpenVaultOptions): Promise<void>;
  lock(): Promise<void>;
  changePassword(password: string): Promise<void>;
  refreshE2EE(context: VaultContext): Promise<void>;
}
interface PreparedSession {
  scope: VaultScope;
  ref: VaultRef;
  sessionId: string;
}
let prepared: PreparedSession | undefined;
let generation = 0;
let pending: Promise<void> | undefined;

/** 同账号重新登录也必须匹配原 session；令牌轮换不影响这一身份。 */
function belongsToAuth(ctx: Pick<VaultContext, "sessionId" | "userId">): boolean {
  const auth = useAuthStore.getState();
  return (
    auth.isAuthenticated && auth.user?.id === ctx.userId && auth.isCurrentSession(ctx.sessionId)
  );
}

/** 立即释放旧运行时并清可见状态；调用方决定是否另用捕获上下文清磁盘。 */
export function invalidateVaultSession(): void {
  generation++;
  pending = undefined;
  prepared = undefined;
  defaultVaultRuntime.close();
  useVaultStore.setState({
    snapshot: { phase: "locked" },
    sources: null,
    error: undefined,
    busy: false,
    e2eeEnabled: null,
    sessionPeers: [],
  });
}

/** 登录身份固定后检查来源；尚未完成检查不允许创建系统密钥。 */
async function prepareSession(check: () => void): Promise<PreparedSession> {
  const auth = useAuthStore.getState();
  const sessionId = auth.sessionId ?? auth.accessToken;
  if (!auth.user || !sessionId || !auth.isCurrentSession(sessionId)) throw new VaultError("stale");
  const scope = await deriveVaultScope(API_BASE, auth.user.id);
  check();
  if (!belongsToAuth({ userId: scope.userId, sessionId })) throw new VaultError("stale");
  const ref = await prepareVaultRef(scope);
  check();
  const sources = await inspectLegacySources(scope);
  check();
  if (!belongsToAuth({ userId: scope.userId, sessionId })) throw new VaultError("stale");
  prepared = { scope, ref, sessionId };
  useVaultStore.setState({ sources, native: getNativeVaultProvider() !== null });
  return prepared;
}

/** 各操作单飞行；换号后的旧结果既不能结束新忙碌状态，也不能发布旧内容。 */
function operate(work: (check: () => void) => Promise<void>): Promise<void> {
  if (pending) return pending;
  const current = ++generation;
  const check = () => {
    if (current !== generation) throw new VaultError("stale");
  };
  useVaultStore.setState({ busy: true, error: undefined });
  pending = (async () => {
    try {
      await work(check);
    } catch (error) {
      if (current === generation) {
        const failure = storageError(error);
        const ctx = defaultVaultRuntime.getVaultSnapshot().context;
        if (ctx && !belongsToAuth(ctx)) {
          invalidateVaultSession();
          return;
        }
        useVaultStore.setState({ error: failure.code });
      }
    } finally {
      if (current === generation) {
        pending = undefined;
        useVaultStore.setState({ busy: false });
      }
    }
  })();
  return pending;
}

/** 来源确认、旧写者检查和迁移完成全部成功后才向界面发布 ready。 */
async function openPrepared(options: OpenVaultOptions, check: () => void): Promise<void> {
  const session =
    prepared && belongsToAuth({ userId: prepared.scope.userId, sessionId: prepared.sessionId })
      ? prepared
      : await prepareSession(check);
  const { scope, ref, sessionId } = session;
  const sources = await inspectLegacySources(scope);
  check();
  useVaultStore.setState({ sources });
  let ctx: VaultContext;
  if (sources.length) {
    if (!options.oldWritersClosed) throw new VaultError("busy");
    const decisions = options.decisions;
    if (
      !decisions ||
      decisions.length !== sources.length ||
      sources.some((s) => !decisions.some((d) => d.sourceId === s.id))
    )
      throw new VaultError("source-unclaimed");
    // 先处理即将失效的登录，避免迁移删源后才被认证拒绝并清掉刚导入的正文。
    if (needsRefresh()) {
      const refreshed = await ensureFreshToken();
      check();
      if (!belongsToAuth({ userId: scope.userId, sessionId })) throw new VaultError("stale");
      if (!refreshed) throw new VaultError("unavailable");
    }
    ctx = await prepareLegacyMigration(
      defaultVaultRuntime,
      scope,
      sessionId,
      decisions,
      { oldWritersClosed: true },
      options.password,
    );
    check();
    if (!(await migrateLegacySources(ctx, decisions)).complete) throw new VaultError("busy");
  } else {
    // 即使没有待迁移字节，也先核实生产 SW 控制器，避免旧 API 缓存重新泄漏内容。
    await claimLegacySources(ref, [], { oldWritersClosed: true });
    check();
    const phase = await defaultVaultRuntime.openVaultSession(scope, sessionId, options.password);
    check();
    const snapshot = defaultVaultRuntime.getVaultSnapshot();
    if (phase !== "ready" && phase !== "migrating") {
      useVaultStore.setState({ snapshot, error: snapshot.error });
      return;
    }
    ctx = snapshot.context!;
    if (phase === "migrating") {
      // 最后一个源已删除后崩溃，仍按原已持久确认的选择完成 journal。
      const decisions = await readClaimedLegacyDecisions(ref);
      await claimLegacySources(ref, decisions, { oldWritersClosed: true });
      authorizeLegacyContext(ref, ctx);
      if (!(await migrateLegacySources(ctx, decisions)).complete) throw new VaultError("busy");
    } else await verifyLegacyWebClients(ref);
  }
  check();
  if (!belongsToAuth(ctx)) throw new VaultError("stale");
  // 页面销毁不保证异步释放事务提交，先等待旧写者正常释放或原租约到期。
  await waitForVaultWriter(ctx);
  check();
  await useVaultStore.getState().refreshE2EE(ctx);
  check();
  useVaultStore.setState({
    snapshot: defaultVaultRuntime.getVaultSnapshot(),
    sources: [],
    error: undefined,
  });
}

/** 本地保险库产品状态；所有敏感业务由 ready 的原上下文驱动。 */
export const useVaultStore = create<VaultState>()((set) => ({
  snapshot: defaultVaultRuntime.getVaultSnapshot(),
  native: getNativeVaultProvider() !== null,
  busy: false,
  sources: null,
  e2eeEnabled: null,
  sessionPeers: [],
  prepare: () =>
    operate(async (check) => {
      const session = await prepareSession(check);
      if (getNativeVaultProvider() && !useVaultStore.getState().sources?.length)
        await openPrepared({}, check);
      else if (!getNativeVaultProvider()) {
        await defaultVaultRuntime.openVaultSession(session.scope, session.sessionId);
        check();
        set({ snapshot: defaultVaultRuntime.getVaultSnapshot() });
      } else set({ snapshot: { phase: "unconfigured" } });
    }),
  open: (options = {}) => operate((check) => openPrepared(options, check)),
  lock: () =>
    operate(async () => {
      const ctx = defaultVaultRuntime.currentVault();
      await defaultVaultRuntime.lockVault();
      publishVaultLock(ctx);
    }),
  changePassword: (password) =>
    operate(async (check) => {
      const ctx = defaultVaultRuntime.currentVault();
      await defaultVaultRuntime.changeVaultPassword(ctx, password);
      check();
    }),
  refreshE2EE: async (ctx) => {
    const enabled = await isE2EEEnabled(ctx);
    const peers = await listSessionPeers(ctx);
    assertVaultCurrent(ctx);
    if (!belongsToAuth(ctx)) throw new VaultError("stale");
    set({ e2eeEnabled: enabled, sessionPeers: peers });
  },
}));

defaultVaultRuntime.subscribe((next) => {
  // ready 的生产切换点属于 openPrepared，不能在 SW 复验或 E2EE 快照读取前提前挂正文。
  const snapshot =
    next.phase === "ready" && useVaultStore.getState().busy
      ? { ...next, phase: "preparing" as const }
      : next;
  useVaultStore.setState({
    snapshot,
    ...(snapshot.phase !== "ready" ? { e2eeEnabled: null, sessionPeers: [] } : {}),
  });
});
