import { initLocalStore, closeLocalStore } from "../localdb";
import { restoreOutbox, drainOutboxFileCleanup } from "./outboxSync";
import { subscribeSessionRetirement, useAuthStore } from "./authStore";
import { useConversationStore } from "./conversationStore";
import { reconcileConversation } from "./messageLocalSync";
import { useMessageStore } from "./messageStore";
import { restoreDownloads } from "../download/downloadStore";
import { clearChatMemory } from "./resetStores";
import { invalidateVaultSession, useVaultStore } from "./vaultStore";
import { currentVault, assertVaultCurrent, defaultVaultRuntime } from "../vault/runtime";
import { VaultError, type VaultContext } from "../vault/types";
import { chatSocket } from "../ws/chatSocket";
import { LIFECYCLE_ADDRESS } from "../vault/db";
import { readVaultRow } from "../vault/writer";

/** 解锁后先处理上次文件清理，再水合待发；存储失败必须阻止正常发送。 */
export async function startLocalStore(ctx: VaultContext): Promise<void> {
  assertVaultCurrent(ctx);
  await initLocalStore(ctx);
  await drainOutboxFileCleanup(ctx);
  await restoreDownloads(ctx);
  const pending = await restoreOutbox(ctx);
  assertVaultCurrent(ctx);
  for (const message of pending) useMessageStore.getState().receiveMessage(message);
}

/** 存储状态异常同步停止正文任务；网络失败由原重试链处理，不能冒充密文损坏。 */
export function reportVaultFailure(error: unknown, ctx?: VaultContext): void {
  if (!(error instanceof VaultError)) return;
  if (ctx) {
    try {
      assertVaultCurrent(ctx);
    } catch {
      return;
    }
  }
  invalidateVaultSession();
  clearChatMemory();
  chatSocket.disconnect();
  closeLocalStore();
  useVaultStore.setState({
    error: error.code,
    snapshot: {
      phase:
        error.code === "stale" || error.code === "locked"
          ? "locked"
          : error.code === "corrupt" || error.code === "unsupported-version"
            ? "corrupt"
            : "unavailable",
      error: error.code,
    },
  });
}

let uninstall: (() => void) | undefined;
let lifecycleChannel: BroadcastChannel | undefined;
const LIFECYCLE_NOTICE_KEY = "yuanchat-vault-lifecycle";

/** 只广播已持久提交的显式锁定；关闭一个标签不锁住其他标签。 */
export function publishVaultLock(ctx: VaultContext): void {
  const notice = {
    serverScope: ctx.serverScope,
    userId: ctx.userId,
    vaultId: ctx.vaultId,
    lockEpoch: ctx.lockEpoch,
  };
  if (lifecycleChannel) lifecycleChannel.postMessage(notice);
  else if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LIFECYCLE_NOTICE_KEY, JSON.stringify(notice));
    } catch {
      /* 通知失败不撤销已提交的锁定；回前台仍核验磁盘。 */
    }
  }
}

/** 在任何 Gate 挂载前安装；退休不变更 auth Store，也必须失效旧运行时和正文任务。 */
export function installVaultLifecycle(): () => void {
  if (uninstall) return uninstall;
  const stop = () => {
    chatSocket.disconnect();
    closeLocalStore();
    clearChatMemory();
  };
  const unsubscribeAuth = useAuthStore.subscribe((next, previous) => {
    const oldSession = previous.sessionId ?? previous.accessToken;
    const newSession = next.sessionId ?? next.accessToken;
    if (
      oldSession === newSession &&
      previous.user?.id === next.user?.id &&
      previous.isAuthenticated === next.isAuthenticated
    )
      return;
    const ctx = defaultVaultRuntime.getVaultSnapshot().context;
    if (
      previous.isAuthenticated &&
      !next.isAuthenticated &&
      ctx?.sessionId === oldSession &&
      ctx.userId === previous.user?.id
    ) {
      // end 在首个 await 前失效普通句柄，专用票据只清捕获旧 session 的内容。
      void defaultVaultRuntime.endVaultSession(ctx).catch(() => undefined);
    }
    invalidateVaultSession();
    stop();
  });
  const unsubscribeRetirement = subscribeSessionRetirement(() => {
    invalidateVaultSession();
    stop();
  });
  const checkLifecycle = () => {
    const ctx = defaultVaultRuntime.getVaultSnapshot().context;
    if (ctx)
      void readVaultRow(ctx, LIFECYCLE_ADDRESS).catch((error) => reportVaultFailure(error, ctx));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === "yuanchat-auth") useAuthStore.getState().isCurrentSession();
    if (event.key === LIFECYCLE_NOTICE_KEY) checkLifecycle();
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") checkLifecycle();
  };
  if (typeof BroadcastChannel !== "undefined" && typeof window !== "undefined") {
    lifecycleChannel = new BroadcastChannel("yuanchat-vault-lifecycle");
    lifecycleChannel.onmessage = (event) => {
      const ctx = defaultVaultRuntime.getVaultSnapshot().context;
      const hint = event.data;
      if (
        !ctx ||
        !hint ||
        hint.serverScope !== ctx.serverScope ||
        hint.userId !== ctx.userId ||
        hint.vaultId !== ctx.vaultId
      )
        return;
      // 广播只作提示，认证磁盘生命周期才决定失效，不信任另一页面的明文控制字段。
      void readVaultRow(ctx, LIFECYCLE_ADDRESS).catch((error) => reportVaultFailure(error, ctx));
    };
  }
  let wasReady = defaultVaultRuntime.getVaultSnapshot().phase === "ready";
  const unsubscribeRuntime = defaultVaultRuntime.subscribe((next) => {
    if (wasReady && next.phase !== "ready") stop();
    wasReady = next.phase === "ready";
  });
  const onHide = () => {
    defaultVaultRuntime.close();
    stop();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onHide);
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", checkLifecycle);
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  uninstall = () => {
    unsubscribeAuth();
    unsubscribeRetirement();
    unsubscribeRuntime();
    lifecycleChannel?.close();
    lifecycleChannel = undefined;
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", checkLifecycle);
    }
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", onVisible);
    uninstall = undefined;
  };
  return uninstall;
}

const FOREGROUND_RECONCILE_MS = 30_000;
let lastReconcileAt = 0;

/** 回前台只对已解锁的当前会话对账；迟到结果不能跨锁定或换号回填。 */
export function reconcileOnForeground(): void {
  const convId = useConversationStore.getState().activeId;
  if (!convId || useVaultStore.getState().snapshot.phase !== "ready") return;
  const now = Date.now();
  if (now - lastReconcileAt < FOREGROUND_RECONCILE_MS) return;
  const ctx = currentVault();
  const auth = useAuthStore.getState();
  if (auth.user?.id !== ctx.userId || !auth.isCurrentSession(ctx.sessionId)) return;
  lastReconcileAt = now;
  void reconcileConversation(ctx, convId, ctx.userId).catch((error) =>
    reportVaultFailure(error, ctx),
  );
}

/** 仅测试用：重置前台对账节流。 */
export function __resetForegroundReconcile(): void {
  lastReconcileAt = 0;
}
