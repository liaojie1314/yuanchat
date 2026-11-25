import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  initLocalStore,
  purgeLocalStore,
  closeLocalStore,
  putConversations,
  putMessages,
  listMessagesDesc,
  listOutbox,
} from "../localdb";
import { startLocalStore } from "../store/localStoreLifecycle";
import { enqueueSend } from "../store/outboxSync";
import { useMessageStore } from "../store/messageStore";
import { resetChatStores } from "../store/resetStores";
import { localRowOf } from "../store/messageLocalSync";
import type { ChatMessage } from "../store/messageStore";
import { defaultVaultRuntime } from "../vault/runtime";
import { makeTestVault, resetTestStorage } from "../vault/__tests__/fixtures";
import type { VaultContext } from "../vault/types";

const CONV = "c1";
let ctx: VaultContext;

const fetchHistory = vi.hoisted(() => vi.fn());
vi.mock("../api/chat", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return { ...real, fetchMessages: fetchHistory };
});

function text(seq: number): ChatMessage {
  return {
    id: "m" + seq,
    conversationId: CONV,
    senderId: "peer",
    kind: "text",
    isSelf: false,
    text: "t" + seq,
    time: "10:00",
    seq,
    status: "sent",
  } as ChatMessage;
}

/** 独立账号沿正式加密运行时打开，会话投影保持真实业务身份。 */
async function openAccount(userId: string): Promise<void> {
  ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId });
  await initLocalStore(ctx);
  await putConversations(ctx, [
    {
      id: CONV,
      dto: { id: CONV, type: "private", name: "test", isMuted: false, unreadCount: 0 },
      maxSeq: 0,
      clearedBeforeSeq: 0,
      updatedAt: Date.now(),
    },
  ]);
}

/** 精确发送意图先持久提交，测试恢复时无需等待后台定时器。 */
async function queueText(id: string, body: string): Promise<void> {
  await enqueueSend({
    context: ctx,
    draft: {
      id,
      clientMsgId: id,
      conversationId: CONV,
      senderId: ctx.userId,
      kind: "text",
      isSelf: true,
      text: body,
      time: "",
      status: "failed",
    },
    payload: { conversation_id: CONV, client_msg_id: id, content: { type: "text", text: body } },
  });
}

beforeEach(async () => {
  defaultVaultRuntime.close();
  resetTestStorage();
  fetchHistory.mockReset();
  fetchHistory.mockResolvedValue({ messages: [], hasMore: false });
  useMessageStore.setState({ messagesByConv: {}, hasMoreByConv: {} });
  await openAccount("lifecycle-test");
});

afterEach(() => {
  closeLocalStore();
  defaultVaultRuntime.close();
  vi.unstubAllGlobals();
});

describe("账号隔离", () => {
  it("登录 A 存数据 → 登出 → 登录 B：B 看不到 A 的任何数据", async () => {
    await openAccount("userA");
    await startLocalStore(ctx);
    await putMessages(ctx, [localRowOf(text(1))]);

    resetChatStores();
    await purgeLocalStore();

    await openAccount("userB");
    await startLocalStore(ctx);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
  });

  it("登出后再登录 A：A 的数据已被删掉（登出即清，不是留着）", async () => {
    await openAccount("userA");
    await startLocalStore(ctx);
    await putMessages(ctx, [localRowOf(text(1))]);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(1);

    resetChatStores();
    await purgeLocalStore();

    await openAccount("userA");
    await startLocalStore(ctx);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
  });
});

describe("存储失效阻断正文", () => {
  it("保险库关闭后 startLocalStore 拒绝旧上下文，不恢复待发或拉正文", async () => {
    defaultVaultRuntime.close();
    await expect(startLocalStore(ctx)).rejects.toMatchObject({ code: "stale" });
    expect(useMessageStore.getState().messagesByConv).toEqual({});
    expect(fetchHistory).not.toHaveBeenCalled();
  });
});

describe("待发队列恢复", () => {
  it("恢复出的条目是 failed 气泡、带 clientMsgId，落在对应会话末尾", async () => {
    await queueText("cid-left", "上次没发出去的");
    // 换个「冷启动」：关掉句柄重新按登录流程开库
    expect(await listOutbox(ctx)).toHaveLength(1);
    closeLocalStore();
    defaultVaultRuntime.close();
    ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId: "lifecycle-test" });

    await startLocalStore(ctx);

    const list = useMessageStore.getState().messagesByConv[CONV] ?? [];
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe("failed");
    expect(list[0].clientMsgId).toBe("cid-left");
    expect(list[0].text).toBe("上次没发出去的");
  });

  it("重复调用不会把同一条恢复成两个气泡", async () => {
    await queueText("cid-dup", "x");

    await startLocalStore(ctx);
    await startLocalStore(ctx);

    expect(useMessageStore.getState().messagesByConv[CONV] ?? []).toHaveLength(1);
  });

  it("队列为空时不动 store", async () => {
    await startLocalStore(ctx);
    expect(useMessageStore.getState().messagesByConv[CONV]).toBeUndefined();
  });
});

describe("未确认条目不被历史加载冲掉", () => {
  it("只有 failed 气泡的会话仍会去拉历史，拉回来后气泡留在末尾", async () => {
    await startLocalStore(ctx);
    useMessageStore.setState({
      messagesByConv: {
        [CONV]: [
          {
            id: "cid-keep",
            clientMsgId: "cid-keep",
            conversationId: CONV,
            kind: "text",
            isSelf: true,
            text: "没发出去",
            time: "",
            status: "failed",
          } as ChatMessage,
        ],
      },
    });
    fetchHistory.mockResolvedValueOnce({ messages: [text(1), text(2)], hasMore: false });

    await useMessageStore.getState().loadHistory(CONV);

    // 列表里只有未确认条目时不算「已加载过」，否则 failed 气泡会永久挡住历史
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    const list = useMessageStore.getState().messagesByConv[CONV];
    expect(list.map((m) => m.id)).toEqual(["m1", "m2", "cid-keep"]);
  });

  it("已有已确认历史时照旧短路，不重复拉", async () => {
    await startLocalStore(ctx);
    useMessageStore.setState({ messagesByConv: { [CONV]: [text(1)] } });

    await useMessageStore.getState().loadHistory(CONV);

    expect(fetchHistory).not.toHaveBeenCalled();
  });
});
