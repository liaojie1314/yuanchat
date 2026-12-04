import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { chatSocket, type ServerFrames, type FrameHandler } from "../../ws/chatSocket";
import { useChatBootstrap } from "../../hooks/useChatBootstrap";
import { useConversationStore } from "../../store/conversationStore";
import { useMessageStore, type ChatMessage } from "../../store/messageStore";
import { useAuthStore } from "../../store/authStore";
import { getConversation } from "../../localdb/conversations";
import { persistConversationList } from "../../store/conversationLocalSync";
import { persistMessages } from "../../store/messageLocalSync";
import { closeStoreFixture, openStoreFixture } from "./storeFixtures";
import * as chatApi from "../../api/chat";

const { effect } = vi.hoisted(() => ({ effect: vi.fn<(callback: () => () => void) => void>() }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: effect,
}));
vi.mock("../../store/localStoreLifecycle", async (original) => ({
  ...(await original<typeof import("../../store/localStoreLifecycle")>()),
  startLocalStore: vi.fn(async () => {}),
}));

it("projects the golden group watermarks consistently across frames, history and devices", async () => {
  const ctx = await openStoreFixture([]);
  useAuthStore.setState({ user: { id: ctx.userId, nickname: "author" } });
  let handlers!: FrameHandler;
  const socketSpy = vi.spyOn(chatSocket, "setHandlers").mockImplementation((value) => {
    handlers = value;
  });
  const historySpy = vi.spyOn(chatApi, "fetchMessages").mockRejectedValue(new TypeError("offline"));
  useChatBootstrap();
  const cleanup = effect.mock.lastCall![0]();
  cleanup();

  try {
    const golden = JSON.parse(
      readFileSync(
        new URL("../../../../../contracts/server-frames.golden.json", import.meta.url),
        "utf8",
      ),
    ) as { cases: Array<{ frame: { type: string; payload: ServerFrames["message.read"] } }> };
    const first = golden.cases.find(({ frame }) => frame.type === "message.read")!.frame.payload;
    expect(Object.keys(first).sort()).toEqual([
      "conversation_id",
      "others_min_read_seq",
      "seq",
      "user_id",
    ]);
    const groupId = first.conversation_id;
    const group = {
      id: groupId,
      name: "group",
      type: "group" as const,
      memberCount: 3,
      isMuted: false,
      lastSeq: first.seq + 1,
      unreadCount: 1,
      mentionUnread: true,
      myLastReadSeq: first.seq - 1,
      othersMinReadSeq: 0,
    };
    const conversations = useConversationStore.getState();
    await conversations.addConversation(group);
    const own: ChatMessage = {
      id: "authored",
      conversationId: groupId,
      senderId: ctx.userId,
      isSelf: true,
      kind: "text",
      status: "sent",
      seq: first.seq,
      time: "00:00",
    };
    await persistMessages(ctx, groupId, [own]);
    useMessageStore.setState({ messagesByConv: { [groupId]: [own] } });
    const state = () => useConversationStore.getState().conversations.find((c) => c.id === groupId);
    const status = () => useMessageStore.getState().messagesByConv[groupId][0].status;
    const read = handlers["message.read"]!;

    await read(first);
    expect(status()).toBe("sent");
    await read({ conversation_id: groupId, user_id: "legacy reader", seq: first.seq });
    expect(status()).toBe("sent");
    const allRead = { ...first, user_id: "other reader", others_min_read_seq: first.seq };
    await read(allRead);
    expect(status()).toBe("read");
    expect(state()?.othersMinReadSeq).toBe(first.seq);
    expect((await getConversation(ctx, groupId))?.dto).toMatchObject({
      othersMinReadSeq: first.seq,
    });
    await read(first);
    expect(state()?.othersMinReadSeq).toBe(first.seq);

    // 较早拉取的同成员数列表到达时，已经保存的实时进度仍然生效。
    await persistConversationList(ctx, [group]);
    expect((await getConversation(ctx, groupId))?.dto).toMatchObject({
      othersMinReadSeq: first.seq,
    });
    useMessageStore.setState({ messagesByConv: {} });
    await useMessageStore.getState().loadHistory(groupId);
    expect(status()).toBe("read");

    await read({ ...allRead, user_id: ctx.userId });
    expect(state()).toMatchObject({
      myLastReadSeq: first.seq,
      unreadCount: 1,
      mentionUnread: true,
    });
    await read({ ...allRead, user_id: ctx.userId, seq: group.lastSeq });
    expect(state()).toMatchObject({
      myLastReadSeq: group.lastSeq,
      unreadCount: 0,
      mentionUnread: false,
    });

    await handlers["conversation.updated"]!({ conversation_id: groupId, member_count: 1 });
    expect(status()).toBe("sent");
    await read(allRead);
    expect(state()?.othersMinReadSeq).toBe(0);
    expect(status()).toBe("sent");

    const privateId = "legacy-private";
    await conversations.addConversation({ ...group, id: privateId, type: "private" });
    useMessageStore.setState({
      messagesByConv: { [privateId]: [{ ...own, conversationId: privateId }] },
    });
    await read({ conversation_id: privateId, user_id: "legacy peer", seq: first.seq });
    expect(useMessageStore.getState().messagesByConv[privateId][0].status).toBe("read");
  } finally {
    socketSpy.mockRestore();
    historySpy.mockRestore();
    closeStoreFixture();
  }
});
