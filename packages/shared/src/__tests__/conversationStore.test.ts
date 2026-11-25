import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { useConversationStore } from "../store/conversationStore";
import { useAuthStore } from "../store/authStore";
import { putConversations } from "../localdb/conversations";
import type { VaultContext } from "../vault/types";
import { closeStoreFixture, openStoreFixture } from "../vault/__tests__/storeFixtures";

let ctx: VaultContext;
beforeEach(async () => {
  ctx = await openStoreFixture([], "conversation-self");
  useAuthStore.setState({
    user: { id: ctx.userId, nickname: "Test" },
    sessionId: ctx.sessionId,
    accessToken: "conversation-token",
    isAuthenticated: true,
  });
});
afterEach(closeStoreFixture);

/** 将业务断言使用的会话先写入真实受保护记录。 */
async function seedConversations() {
  await putConversations(
    ctx,
    useConversationStore.getState().conversations.map((dto) => ({
      id: dto.id,
      dto,
      maxSeq: dto.lastSeq ?? 0,
      clearedBeforeSeq: 0,
      updatedAt: 1000,
    })),
  );
}

describe("conversationStore", () => {
  beforeEach(async () => {
    // 重置到初始状态（含 DEMO 数据）
    useConversationStore.setState({
      activeId: null,
      conversations: [
        {
          id: "1",
          type: "private",
          name: "张三",
          lastMessage: "好的，明天开会讨论一下",
          lastTime: "14:32",
          unreadCount: 3,
          isOnline: true,
          isMuted: false,
        },
        {
          id: "2",
          type: "group",
          name: "产品研发群",
          lastMessage: "李四: 新版本已经发布了",
          lastTime: "13:15",
          unreadCount: 0,
          isMuted: true,
        },
      ],
    });
    await seedConversations();
  });

  describe("initial state", () => {
    it("has demo conversations", () => {
      const state = useConversationStore.getState();
      expect(state.conversations.length).toBeGreaterThanOrEqual(2);
    });

    it("has null activeId initially", () => {
      const state = useConversationStore.getState();
      expect(state.activeId).toBeNull();
    });
  });

  describe("setActive", () => {
    it("sets active conversation id", () => {
      useConversationStore.getState().setActive("1");
      expect(useConversationStore.getState().activeId).toBe("1");
    });

    it("clears active conversation id with null", () => {
      useConversationStore.getState().setActive("1");
      useConversationStore.getState().setActive(null);
      expect(useConversationStore.getState().activeId).toBeNull();
    });
  });

  describe("addConversation", () => {
    it("adds a new conversation at the top of the list", async () => {
      const newConv = {
        id: "new",
        type: "private" as const,
        name: "新用户",
        lastMessage: "你好",
        lastTime: "15:00",
        unreadCount: 1,
        isMuted: false,
      };
      await useConversationStore.getState().addConversation(newConv);
      const state = useConversationStore.getState();
      expect(state.conversations[0].id).toBe("new");
      expect(state.conversations.length).toBe(3);
    });
  });

  describe("updateConversation", () => {
    it("updates partial fields of a conversation", async () => {
      await useConversationStore.getState().updateConversation("1", {
        lastMessage: "已更新",
        unreadCount: 0,
      });
      const conv = useConversationStore.getState().conversations.find((c) => c.id === "1");
      expect(conv?.lastMessage).toBe("已更新");
      expect(conv?.unreadCount).toBe(0);
      // 其他字段不变
      expect(conv?.name).toBe("张三");
    });

    it("does nothing for non-existent id", async () => {
      const before = useConversationStore.getState().conversations.length;
      await useConversationStore.getState().updateConversation("nonexistent", { name: "x" });
      expect(useConversationStore.getState().conversations.length).toBe(before);
    });
  });

  describe("incrementUnread", () => {
    it("increments unread count by 1", async () => {
      await useConversationStore.getState().incrementUnread("1");
      const conv = useConversationStore.getState().conversations.find((c) => c.id === "1");
      expect(conv?.unreadCount).toBe(4); // was 3
    });
  });

  describe("clearUnread", () => {
    it("sets unread count to 0", async () => {
      await useConversationStore.getState().clearUnread("1");
      const conv = useConversationStore.getState().conversations.find((c) => c.id === "1");
      expect(conv?.unreadCount).toBe(0);
    });
  });

  describe("removeConversation", () => {
    it("移除会话并清空 activeId", async () => {
      useConversationStore.setState({
        conversations: [
          { id: "g1", type: "group", name: "群", unreadCount: 0, isMuted: false },
          { id: "c2", type: "private", name: "b", unreadCount: 0, isMuted: false },
        ],
        activeId: "g1",
      });
      await seedConversations();
      await useConversationStore.getState().removeConversation("g1");
      expect(useConversationStore.getState().conversations.map((c) => c.id)).toEqual(["c2"]);
      expect(useConversationStore.getState().activeId).toBeNull();
    });

    it("非活跃会话不影响 activeId", async () => {
      useConversationStore.setState({
        conversations: [{ id: "g1", type: "group", name: "群", unreadCount: 0, isMuted: false }],
        activeId: "other",
      });
      await seedConversations();
      await useConversationStore.getState().removeConversation("g1");
      expect(useConversationStore.getState().activeId).toBe("other");
    });
  });

  describe("presence", () => {
    it("applyPresenceSnapshot 按 peerId 全量刷新单聊在线态", () => {
      useConversationStore.setState({
        conversations: [
          { id: "c1", type: "private", name: "a", unreadCount: 0, isMuted: false, peerId: "u1" },
          { id: "c2", type: "private", name: "b", unreadCount: 0, isMuted: false, peerId: "u2" },
          { id: "g1", type: "group", name: "g", unreadCount: 0, isMuted: false },
        ],
      });
      useConversationStore.getState().applyPresenceSnapshot(["u1"]);
      const convs = useConversationStore.getState().conversations;
      expect(convs.find((c) => c.id === "c1")!.presence).toBe("online");
      expect(convs.find((c) => c.id === "c2")!.presence).toBe("offline");
      expect(convs.find((c) => c.id === "g1")!.presence).toBeUndefined();
    });

    it("applyPresence 单点更新", () => {
      useConversationStore.setState({
        conversations: [
          {
            id: "c1",
            type: "private",
            name: "a",
            unreadCount: 0,
            isMuted: false,
            peerId: "u1",
            presence: "offline",
          },
        ],
      });
      useConversationStore.getState().applyPresence("u1", true);
      expect(useConversationStore.getState().conversations[0].presence).toBe("online");
    });
  });
});

describe("applyRoleChanged", () => {
  it("increments memberVersion for the target conversation only", () => {
    useConversationStore.setState({
      conversations: [
        { id: "g1", type: "group", name: "g", unreadCount: 0, isMuted: false },
        { id: "g2", type: "group", name: "h", unreadCount: 0, isMuted: false },
      ],
    });
    useConversationStore.getState().applyRoleChanged("g1");
    useConversationStore.getState().applyRoleChanged("g1");
    const convs = useConversationStore.getState().conversations;
    expect(convs.find((c) => c.id === "g1")!.memberVersion).toBe(2);
    expect(convs.find((c) => c.id === "g2")!.memberVersion).toBeUndefined();
  });
});

describe("mentionUnread", () => {
  it("markMentioned 只对目标会话设 mentionUnread=true", async () => {
    useConversationStore.setState({
      conversations: [
        { id: "a", type: "group", name: "x", unreadCount: 0, isMuted: false },
        { id: "b", type: "group", name: "y", unreadCount: 0, isMuted: false },
      ],
    });
    await seedConversations();
    await useConversationStore.getState().markMentioned("a");
    const convs = useConversationStore.getState().conversations;
    expect(convs.find((c) => c.id === "a")!.mentionUnread).toBe(true);
    expect(convs.find((c) => c.id === "b")!.mentionUnread).toBeFalsy();
  });

  it("clearUnread 顺带清 mentionUnread", async () => {
    useConversationStore.setState({
      conversations: [
        {
          id: "a",
          type: "group",
          name: "x",
          unreadCount: 3,
          isMuted: false,
          mentionUnread: true,
          lastSeq: 10,
          myLastReadSeq: 7,
        },
      ],
    });
    await seedConversations();
    await useConversationStore.getState().clearUnread("a");
    const conv = useConversationStore.getState().conversations[0];
    expect(conv.unreadCount).toBe(0);
    expect(conv.mentionUnread).toBe(false);
  });
});
