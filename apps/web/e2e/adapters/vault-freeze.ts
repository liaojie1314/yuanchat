/**
 * 真实后端浏览器验收的开发环境保险库探针。
 * 仅由 dev Playwright 动态 import；正式 app entry 和生产构建不得 import 此文件。
 * RPC 仅返回协调字段、错误码、固定用例布尔证据和摘要，不返回正文、master、DB/lease。
 */
import { currentVault } from "@vault-test/vault/runtime";
import { openVaultDb } from "@vault-test/vault/db";
import { reqDone, txDone } from "@vault-test/localdb/db";
import { getMessage } from "@vault-test/localdb/messages";
import { useMessageStore, type ChatMessage } from "@yuanchat/shared/store/messageStore";
import { useAuthStore } from "@yuanchat/shared/store/authStore";
import { useContactStore } from "@yuanchat/shared/store/contactStore";
import { useConversationStore } from "@yuanchat/shared/store/conversationStore";
import { useVaultStore } from "@yuanchat/shared/store/vaultStore";
import { chatSocket } from "@vault-test/ws/chatSocket";
import {
  commitVaultBatch,
  prepareVaultWrite,
  readVaultRow,
  renewVaultLease,
  withVaultWrite,
} from "@vault-test/vault/writer";
import type { VaultContext, VaultLease } from "@vault-test/vault/types";
import { matchesPersistedMessage } from "./proofCorrelation";

const STALE_ADDRESS = { store: "meta" as const, key: "task5-freeze-stale-sentinel", index: {} };

type Counters = { activeTransactions: number; webLocksPresent: boolean; webLockCalls: number };
type Held = {
  owner: string;
  fence: number;
  expiresAt: number;
  vaultId: string;
  activeTransactions: number;
};
type Control = { owner: string; fence: number; expiresAt: number; vaultId: string; now: number };
type UiProof = {
  conversationId: string;
  id: string;
  clientMsgId: string;
  seq: number;
  semanticDigest: string;
  bodyMatches: true;
};
type Finished = { renew: string; commit: string; outer: string; aborted: boolean };

function startup() {
  const vault = useVaultStore.getState();
  const auth = useAuthStore.getState();
  const conversations = useConversationStore.getState();
  const messages = useMessageStore.getState();
  const activeId = conversations.activeId;
  const historyPublished =
    !!activeId &&
    Object.prototype.hasOwnProperty.call(messages.messagesByConv, activeId) &&
    Object.prototype.hasOwnProperty.call(messages.hasMoreByConv, activeId);
  // Freeze用新建小会话；不在有待分页的长历史窗口混入loadMore实际REST。
  const historyComplete =
    historyPublished && !!activeId && messages.hasMoreByConv[activeId] === false;
  const pendingClientDrafts = Object.values(messages.messagesByConv)
    .flat()
    .filter((message) => message.isSelf && message.seq === undefined).length;
  const ctx = vault.snapshot.context;
  const contextMatchesAuth =
    !!ctx &&
    auth.isAuthenticated &&
    ctx.userId === auth.user?.id &&
    ctx.sessionId === (auth.sessionId ?? auth.accessToken);
  const observed = counters();
  return {
    activeId,
    historyPublished,
    historyComplete,
    pendingClientDrafts,
    vaultPhase: vault.snapshot.phase,
    vaultBusy: vault.busy,
    vaultError: vault.error ?? null,
    conversationsLoading: conversations.loading,
    friendsLoading: useContactStore.getState().loading,
    socketOpen: chatSocket.isOpen(),
    contextMatchesAuth,
    ready:
      vault.snapshot.phase === "ready" &&
      !vault.busy &&
      !vault.error &&
      contextMatchesAuth &&
      !conversations.loading &&
      !useContactStore.getState().loading &&
      chatSocket.isOpen() &&
      !!activeId &&
      conversations.conversations.some((conversation) => conversation.id === activeId) &&
      historyComplete &&
      pendingClientDrafts === 0 &&
      observed.activeTransactions === 0,
  };
}

function code(error: unknown): string {
  const result = (error as { code?: unknown })?.code;
  return typeof result === "string" ? result : "unexpected-error";
}

function counters(): Counters {
  const api = (window as unknown as { __task5SafetyCounters?: { snapshot: () => Counters } })
    .__task5SafetyCounters;
  if (!api) throw new Error("test-only transaction/Web Locks observation was not installed");
  return api.snapshot();
}

async function rawControl(ctx: VaultContext): Promise<Control> {
  const db = await openVaultDb(ctx);
  try {
    const tx = db.transaction("vaultControl");
    const done = txDone(tx);
    const row = await reqDone<{ owner: string; fence: number; expiresAt: number; vaultId: string }>(
      tx.objectStore("vaultControl").get("state"),
    );
    await done;
    return {
      owner: row.owner,
      fence: row.fence,
      expiresAt: row.expiresAt,
      vaultId: row.vaultId,
      now: Date.now(),
    };
  } finally {
    db.close();
  }
}

async function digest(text: string): Promise<string> {
  const hashed = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hashed), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 安装无正文、钥匙或通用写接口的开发环境故障探针。
 * @returns 仅包含安装完成标记，不向驱动交付闭包或上下文。
 */
export function installTask5VaultFreezeProbe() {
  if (!import.meta.env.DEV || !["127.0.0.1", "localhost"].includes(location.hostname))
    throw new Error("Task5 probe requires an explicitly selected loopback dev origin");
  const targetContext = currentVault(); // 固定正式表单解锁的默认scope/epoch，不能换scope继续出证明。
  let held: Held | null = null;
  let releaseWait: (() => void) | undefined;
  let running: Promise<void> | undefined;
  let finished: Finished | null = null;
  let baseline = new Set<string>();
  let baselineConvId: string | null = null;
  let uiMarker: string | null = null;

  const api = Object.freeze({
    /** 只读真实持久控制；不会取得写租约，原始业务行不越过 RPC。 */
    control: () => rawControl(currentVault()),
    /** 查询原平台调用计数；不提供事务对象或 Web Locks mock。 */
    counters,
    /** 只读取已有公开store/连接状态，不新增loading API或发起补拉。 */
    startup,
    /** 初次历史持久化完成后记录当前会话已有ID，防旧服务端同文消息假通过。 */
    primeUiBaseline: (marker: string) => {
      if (currentVault() !== targetContext)
        throw new Error("probe target scope changed before baseline");
      const observed = startup();
      if (!observed.ready || !observed.activeId)
        throw new Error("both startup/history must complete before priming");
      baselineConvId = observed.activeId;
      uiMarker = marker;
      baseline = new Set(
        (useMessageStore.getState().messagesByConv[baselineConvId] ?? []).map(
          (message) => message.id,
        ),
      );
    },
    /** 持有真实逻辑租约，在已完成所有 IDB 事务的计算等待期停住。 */
    arm: async (): Promise<Held> => {
      if (running) throw new Error("probe is single-use; no automatic retry");
      if (!startup().ready)
        throw new Error("do not acquire the held lease during bootstrap/history persistence");
      const ctx = currentVault();
      let ready!: (value: Held) => void;
      let fail!: (error: unknown) => void;
      const entered = new Promise<Held>((resolve, reject) => {
        ready = resolve;
        fail = reject;
      });
      const resume = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      running = withVaultWrite(ctx, async (lease: VaultLease) => {
        const prepared = await prepareVaultWrite(
          ctx,
          STALE_ADDRESS,
          { marker: "TASK5_A_MUST_NOT_LAND" },
          null,
        );
        const control = await rawControl(ctx);
        const observed = counters();
        if (observed.activeTransactions !== 0 || control.expiresAt - control.now <= 10_000)
          throw new Error("freeze boundary is not transaction-free/fresh; fail without retry");
        if (control.owner !== lease.owner || control.fence !== lease.fence)
          throw new Error("persistent lease does not match the captured lease");
        held = {
          owner: lease.owner,
          fence: lease.fence,
          expiresAt: control.expiresAt,
          vaultId: ctx.vaultId,
          activeTransactions: 0,
        };
        ready(held);
        // 只有 JS 计算等待 Promise；lease心跳未更改，CDP冻结会停止该页任务调度。
        await resume;
        const result: Finished = { renew: "", commit: "", outer: "", aborted: false };
        try {
          await renewVaultLease(lease);
          result.renew = "accepted";
        } catch (error) {
          result.renew = code(error);
        }
        // 即使renew已abort，仍显式尝试原prepared字节；不能改用新lease或重算。
        try {
          await commitVaultBatch(lease, [prepared]);
          result.commit = "accepted";
        } catch (error) {
          result.commit = code(error);
        }
        result.aborted = lease.signal.aborted;
        finished = result;
      }).then(
        () => {
          if (finished) finished.outer = "accepted";
        },
        (error: unknown) => {
          if (finished) finished.outer = code(error);
          else fail(error);
        },
      );
      return entered;
    },
    /** 只在CDP恢复active之后调用；等待旧lease释放finally完成再返回。 */
    resume: async (): Promise<Finished> => {
      if (!held || !releaseWait || !running) throw new Error("probe was not armed");
      releaseWait();
      await running;
      if (!finished) throw new Error("old work did not produce a result");
      return { ...finished };
    },
    /** 用默认已解锁实例认证本轮UI消息，仅交付非正文证据。 */
    uiProof: async (): Promise<UiProof | null> => {
      if (currentVault() !== targetContext) return null;
      if (
        !uiMarker ||
        !baselineConvId ||
        useConversationStore.getState().activeId !== baselineConvId
      )
        return null;
      const candidate = (useMessageStore.getState().messagesByConv[baselineConvId] ?? []).find(
        (message) =>
          !baseline.has(message.id) &&
          message.conversationId === baselineConvId &&
          message.isSelf &&
          message.kind === "text" &&
          message.text === uiMarker &&
          typeof message.seq === "number" &&
          message.seq > 0 &&
          (message.status === "sent" || message.status === "read"),
      );
      if (!candidate || !candidate.clientMsgId || candidate.seq === undefined) return null;
      const row = await getMessage(targetContext, candidate.id);
      const stored = row?.dto as ChatMessage | undefined;
      // 关联条件与纯自检复用同一实现；行自身认证一致仍不足以证明属于目标会话。
      if (
        !row ||
        !stored?.clientMsgId ||
        !matchesPersistedMessage(baselineConvId, candidate, row, uiMarker)
      )
        return null;
      const semanticDigest = await digest(
        JSON.stringify({
          id: row.id,
          conversationId: row.conversationId,
          seq: row.seq,
          kind: stored.kind,
          text: stored.text,
        }),
      );
      if (
        currentVault() !== targetContext ||
        useConversationStore.getState().activeId !== baselineConvId
      )
        return null;
      return {
        conversationId: row.conversationId,
        id: row.id,
        clientMsgId: stored.clientMsgId,
        seq: row.seq,
        bodyMatches: true,
        // 只摘要稳定正文语义；正常已读/重放造成的revision重密封不能被误判为正文变化。
        semanticDigest,
      };
    },
    /** 固定旧写哨兵是否存在；没有任意密文/正文读取参数。 */
    staleMarkerExists: async () => (await readVaultRow(currentVault(), STALE_ADDRESS)) !== null,
  });
  Object.defineProperty(window, "__task5VaultFreezeProbe", { value: api, configurable: true });
  return { installed: true }; // 不将api/closures/lease上下文作为evaluate返回值。
}
