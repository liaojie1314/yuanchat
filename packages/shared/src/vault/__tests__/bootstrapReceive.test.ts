import { afterEach, expect, it, vi } from "vitest";
import { makeE2eePair, TEST_CONVERSATION_ID } from "./messagingFixtures";
import { makeTestVault, resetTestStorage } from "./fixtures";
import { defaultVaultRuntime } from "../runtime";
import { useChatBootstrap } from "../../hooks/useChatBootstrap";
import { chatSocket, type ServerFrames } from "../../ws/chatSocket";
import { useConversationStore } from "../../store/conversationStore";
import { useContactStore } from "../../store/contactStore";
import { useMessageStore } from "../../store/messageStore";
import { useVaultStore } from "../../store/vaultStore";
import { useAuthStore } from "../../store/authStore";
import { getConversation, prepareConversationWrite } from "../../localdb/conversations";
import { commitVaultBatch, withVaultWrite } from "../writer";
import * as chatApi from "../../api/chat";

const effects = vi.hoisted(() => [] as Array<() => void | (() => void)>);
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => {
    effects.push(effect);
  },
}));
vi.mock("../../api/presence", () => ({ fetchPresence: vi.fn(async () => []) }));
vi.mock("../../notify", () => ({ notifyIncoming: vi.fn() }));
vi.mock("../../store/localStoreLifecycle", async (original) => ({
  ...(await original<typeof import("../../store/localStoreLifecycle")>()),
  startLocalStore: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.restoreAllMocks();
  defaultVaultRuntime.close();
  resetTestStorage();
});

it("the actual receive handler never acknowledges unavailable ciphertext and accepts a later authenticated retry", async () => {
  resetTestStorage();
  const pair = await makeE2eePair();
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId: "bob", sessionId: "b" });
  useAuthStore.setState({
    user: { id: ctx.userId, nickname: "Bob" },
    sessionId: ctx.sessionId,
    accessToken: "access-b",
    refreshToken: "refresh-b",
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
  useVaultStore.setState({ snapshot: defaultVaultRuntime.getVaultSnapshot() });
  useMessageStore.setState({ messagesByConv: {} });
  useConversationStore.setState({
    conversations: [
      {
        id: TEST_CONVERSATION_ID,
        type: "private",
        peerId: "alice",
        name: "Alice",
        unreadCount: 0,
        isMuted: false,
        lastSeq: 0,
      },
    ],
    activeId: TEST_CONVERSATION_ID,
  });
  vi.spyOn(useConversationStore.getState(), "loadConversations").mockResolvedValue(undefined);
  vi.spyOn(useContactStore.getState(), "loadRequests").mockResolvedValue(undefined);
  vi.spyOn(chatSocket, "connect").mockImplementation(() => {});
  const send = vi.spyOn(chatSocket, "send").mockReturnValue(true);
  let receive: ((frame: ServerFrames["message.receive"]) => void | Promise<void>) | undefined;
  vi.spyOn(chatSocket, "setHandlers").mockImplementation((handlers) => {
    receive = handlers["message.receive"];
  });
  useChatBootstrap();
  const cleanup = effects.pop()!();
  const frame = {
    ...pair.deliver(pair.firstCipher("authenticated retry")),
    mentions: [ctx.userId],
  };
  if (frame.content.type !== "e2ee" || !frame.content.ciphertext)
    throw new Error("fixture must be encrypted");
  try {
    await receive!({
      ...frame,
      content: {
        ...frame.content,
        ciphertext: "A".repeat(frame.content.ciphertext.length - 2) + "==",
      },
    });
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.maxSeq).toBe(0);
    expect(send.mock.calls.filter(([type]) => type === "message.read")).toEqual([]);
    await useConversationStore.getState().clearUnread(TEST_CONVERSATION_ID);
    expect(send.mock.calls.filter(([type]) => type === "message.read")).toEqual([]);
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.dto).toMatchObject({
      myLastReadSeq: 0,
      unreadCount: 1,
      mentionUnread: true,
    });
    await receive!(frame);
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.maxSeq).toBe(1);
    expect(useMessageStore.getState().messagesByConv[TEST_CONVERSATION_ID][0].text).toBe(
      "authenticated retry",
    );
    expect(send).toHaveBeenCalledWith("message.read", {
      conversation_id: TEST_CONVERSATION_ID,
      seq: 1,
    });
    await useConversationStore.getState().clearUnread(TEST_CONVERSATION_ID);
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.dto).toMatchObject({
      myLastReadSeq: 1,
      unreadCount: 0,
      mentionUnread: false,
    });
    await withVaultWrite(ctx, async (lease) => {
      const old = (await getConversation(ctx, TEST_CONVERSATION_ID))!;
      if (!old.dto || typeof old.dto !== "object")
        throw new Error("fixture requires a conversation");
      await commitVaultBatch(lease, [
        await prepareConversationWrite(lease, {
          ...old,
          maxSeq: 1,
          dto: { ...old.dto, myLastReadSeq: 5, lastSeq: 5 },
        }),
      ]);
    });
    useConversationStore.setState((state) => ({
      conversations: state.conversations.map((c) => ({ ...c, myLastReadSeq: 5, lastSeq: 5 })),
    }));
    vi.spyOn(chatApi, "fetchMessagesAfter").mockResolvedValue({ messages: [], hasMore: false });
    send.mockClear();
    await receive!({
      ...frame,
      message_id: "new-after-prior-read",
      client_msg_id: "new-intent",
      seq: 6,
      content: { type: "text", text: "new message after confirmed server read" },
    });
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.dto).toMatchObject({
      myLastReadSeq: 5,
    });
    expect(send.mock.calls.filter(([type]) => type === "message.read")).toEqual([]);

    let resume!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const acquired = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holding = withVaultWrite(ctx, async (lease) => {
      const old = (await getConversation(ctx, TEST_CONVERSATION_ID))!;
      if (!old.dto || typeof old.dto !== "object")
        throw new Error("fixture requires a conversation");
      entered();
      await blocked;
      await commitVaultBatch(lease, [
        await prepareConversationWrite(lease, {
          ...old,
          dto: { ...old.dto, myLastReadSeq: 9, lastSeq: 9 },
        }),
      ]);
    });
    await acquired;
    const updating = useConversationStore
      .getState()
      .updateConversation(TEST_CONVERSATION_ID, { myLastReadSeq: 2 });
    resume();
    await Promise.all([holding, updating]);
    expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.dto).toMatchObject({
      myLastReadSeq: 9,
    });
    expect(useConversationStore.getState().conversations[0].myLastReadSeq).toBe(9);
    await withVaultWrite(ctx, async (lease) => {
      const old = (await getConversation(ctx, TEST_CONVERSATION_ID))!;
      await commitVaultBatch(lease, [await prepareConversationWrite(lease, { ...old, maxSeq: 9 })]);
    });
    const update = useConversationStore.getState().updateConversation;
    const racing = vi
      .spyOn(useConversationStore.getState(), "updateConversation")
      .mockImplementation(async (id, partial) => {
        if (partial.myLastReadSeq === 10) {
          await withVaultWrite(ctx, async (lease) => {
            const old = (await getConversation(ctx, TEST_CONVERSATION_ID))!;
            if (!old.dto || typeof old.dto !== "object")
              throw new Error("fixture requires a conversation");
            await commitVaultBatch(lease, [
              await prepareConversationWrite(lease, {
                ...old,
                dto: { ...old.dto, myLastReadSeq: 12, lastSeq: 12 },
              }),
            ]);
          });
        }
        await update(id, partial);
      });
    send.mockClear();
    try {
      await receive!({
        ...frame,
        message_id: "after-racing-read",
        client_msg_id: "racing-intent",
        seq: 10,
        content: { type: "text", text: "racing confirmation" },
      });
      expect((await getConversation(ctx, TEST_CONVERSATION_ID))?.dto).toMatchObject({
        myLastReadSeq: 12,
      });
      expect(send.mock.calls.filter(([type]) => type === "message.read")).toEqual([]);
    } finally {
      racing.mockRestore();
      useConversationStore.setState({ updateConversation: update });
    }
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});
