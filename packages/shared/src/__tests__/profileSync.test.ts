/** 资料推送复用联系人与登录 Store，账号切换必须拒绝旧连接的帧。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../store/authStore";
import { useContactStore } from "../store/contactStore";
import { useConversationStore } from "../store/conversationStore";
import type { Conversation } from "../store/conversationStore";
import { mapMessage } from "../api/chat";
import * as contactsApi from "../api/contacts";
import * as chatApi from "../api/chat";
import * as usersApi from "../api/users";
import { putConversations } from "../localdb/conversations";
import {
  closeStoreFixture,
  openStoreFixture,
  flushStoreRequests,
} from "../vault/__tests__/storeFixtures";

describe("公开资料同步", () => {
  beforeEach(async () => {
    const ctx = await openStoreFixture([], "self");
    useAuthStore.setState({
      user: {
        id: "self",
        nickname: "本人",
        avatarUrl: "/old.png",
        email: "private@example.com",
        bio: "本人签名",
        gender: 1,
      },
      sessionId: "session-a",
      accessToken: "token-a",
      isAuthenticated: true,
    });
    useContactStore.setState({
      profiles: {},
      friends: [
        { id: "peer", nickname: "旧名", avatarUrl: "/old.png", shortId: 12, conversationId: "c" },
      ],
      requests: [],
    });
    useConversationStore.setState({
      conversations: [
        {
          id: "c",
          type: "private",
          peerId: "peer",
          name: "旧名",
          avatarUrl: "/old.png",
          unreadCount: 3,
          isMuted: false,
        },
      ],
    });
    await putConversations(
      ctx,
      useConversationStore.getState().conversations.map((dto) => ({
        id: dto.id,
        dto,
        maxSeq: 0,
        clearedBeforeSeq: 0,
        updatedAt: 1000,
      })),
    );
  });
  afterEach(async () => {
    await flushStoreRequests();
    closeStoreFixture();
    vi.restoreAllMocks();
  });

  it.each(["before", "during", "after"])(
    "保存 HTTP 与本人资料推送按请求顺序合并，推送时机=%s",
    async (pushTiming) => {
      const pushed = { id: "self", nickname: "另一设备的新名", avatarUrl: "" };
      const saved: usersApi.PublicProfile = {
        id: "self",
        nickname: "HTTP保存的名字",
        avatarUrl: "/saved.png",
        shortId: 1,
        bio: "已保存的签名",
        gender: 2,
        statusEmoji: "",
        statusText: "",
      };
      let resolve!: (profile: usersApi.PublicProfile) => void;
      vi.spyOn(usersApi, "updateMyProfile").mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      if (pushTiming === "before") useAuthStore.getState().applyProfile(pushed);
      const saving = useAuthStore.getState().updateProfile({ bio: saved.bio ?? "" });
      if (pushTiming === "during") useAuthStore.getState().applyProfile(pushed);
      resolve(saved);
      await saving;
      if (pushTiming === "after") useAuthStore.getState().applyProfile(pushed);
      const expected = pushTiming === "before" ? saved : pushed;
      expect(useAuthStore.getState()).toMatchObject({
        sessionId: "session-a",
        accessToken: "token-a",
        user: {
          nickname: expected.nickname,
          avatarUrl: expected.avatarUrl,
          email: "private@example.com",
          bio: saved.bio,
          gender: saved.gender,
        },
      });
    },
  );

  it("其他保存回包、非本人推送和令牌刷新不阻止在途头像保存", async () => {
    const saved: usersApi.PublicProfile = {
      id: "self",
      nickname: "本人",
      avatarUrl: "/saved.png",
      shortId: 1,
      bio: "已保存的签名",
      gender: 1,
      statusEmoji: "",
      statusText: "",
    };
    let resolve!: (profile: usersApi.PublicProfile) => void;
    vi.spyOn(usersApi, "updateMyProfile")
      .mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce({ ...saved, avatarUrl: "/old.png" });
    const saving = useAuthStore.getState().updateProfile({ avatarUrl: "/saved.png" });
    await useAuthStore.getState().updateProfile({ bio: "已保存的签名" });
    useAuthStore.getState().applyProfile({ id: "peer", nickname: "好友新名", avatarUrl: null });
    useAuthStore.setState({ accessToken: "refreshed-token" });
    resolve(saved);
    await saving;
    expect(useAuthStore.getState()).toMatchObject({
      accessToken: "refreshed-token",
      sessionId: "session-a",
      user: { nickname: "本人", avatarUrl: "/saved.png", bio: "已保存的签名" },
    });
  });

  it.each(["request", "accepted"])("%s 关系事件不把已更新的公开头像退回旧快照", async (event) => {
    useContactStore.setState({ friends: [], requests: [] });
    const current = { id: "peer", nickname: "当前昵称", avatarUrl: null };
    const snapshot = { id: "peer", nickname: "旧昵称", avatarUrl: "/old.png", shortId: 12 };
    await useContactStore.getState().applyProfile(current);
    vi.spyOn(useConversationStore.getState(), "loadConversations").mockResolvedValue();
    if (event === "request") {
      useContactStore.getState().applyIncomingRequest({
        id: "r",
        direction: "in",
        status: 0,
        message: "申请",
        peer: snapshot,
        updatedAt: "2026-11-15",
      });
      expect(useContactStore.getState().requests[0].peer).toEqual({ ...snapshot, ...current });
    } else {
      await useContactStore.getState().applyAccepted("r", snapshot, "c");
      expect(useContactStore.getState().friends[0]).toEqual({
        ...snapshot,
        ...current,
        conversationId: "c",
      });
    }
    expect(useContactStore.getState().profiles.peer).toEqual(current);
  });

  it.each([false, true])(
    "申请 HTTP 与推送按请求顺序合并，途中推送=%s",
    async (pushDuringRequest) => {
      const pushed = { id: "peer", nickname: "推送名", avatarUrl: "" };
      const peer = { id: "peer", nickname: "HTTP名", avatarUrl: "/http.png", shortId: 12 };
      let resolve!: (requests: contactsApi.FriendRequestItem[]) => void;
      vi.spyOn(contactsApi, "listFriendRequests").mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      if (!pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      const loading = useContactStore.getState().loadRequests();
      if (pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      resolve([
        { id: "r", direction: "in", status: 0, message: "申请", peer, updatedAt: "2026-11-14" },
      ]);
      await loading;
      expect(useContactStore.getState().requests[0].peer).toMatchObject(
        pushDuringRequest ? pushed : peer,
      );
    },
  );

  it.each(["friends", "requests", "conversations", "profile"])(
    "%s 请求切换登录会话后，迟到响应不能写入新账号",
    async (source) => {
      let finish!: () => void;
      let loading: Promise<unknown>;
      const friend = { id: "peer", nickname: "旧账号资料", shortId: 12, conversationId: "c" };
      if (source === "friends") {
        vi.spyOn(contactsApi, "fetchFriends").mockReturnValue(
          new Promise((resolve) => {
            finish = () => resolve([friend]);
          }),
        );
        loading = useContactStore.getState().loadFriends();
      } else if (source === "requests") {
        vi.spyOn(contactsApi, "listFriendRequests").mockReturnValue(
          new Promise((resolve) => {
            finish = () =>
              resolve([
                { id: "r", peer: friend, direction: "in", status: 0, message: "", updatedAt: "" },
              ]);
          }),
        );
        loading = useContactStore.getState().loadRequests();
      } else if (source === "conversations") {
        vi.spyOn(chatApi, "fetchConversations").mockReturnValue(
          new Promise((resolve) => {
            finish = () =>
              resolve([
                {
                  id: "c",
                  type: "private",
                  peerId: "peer",
                  name: "旧账号资料",
                  unreadCount: 0,
                  isMuted: false,
                },
              ]);
          }),
        );
        loading = useConversationStore.getState().loadConversations();
      } else {
        vi.spyOn(usersApi, "fetchPublicProfile").mockReturnValue(
          new Promise((resolve) => {
            finish = () => resolve({ ...friend, gender: 0, statusEmoji: "", statusText: "" });
          }),
        );
        loading = useContactStore.getState().loadProfile("peer");
      }
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      useAuthStore.setState({
        sessionId: "session-b",
        accessToken: "token-b",
        user: { id: "other", nickname: "新账号" },
      });
      useContactStore.setState({ friends: [], requests: [], profiles: {}, loading: true });
      useConversationStore.setState({ conversations: [], loading: true });
      finish();
      if (source === "profile") await expect(loading).rejects.toMatchObject({ name: "AbortError" });
      else await loading;
      expect(useContactStore.getState()).toMatchObject({
        friends: [],
        requests: [],
        profiles: {},
        loading: true,
      });
      expect(useConversationStore.getState()).toMatchObject({ conversations: [], loading: true });
      expect(useAuthStore.getState().user?.nickname).toBe("新账号");
    },
  );

  it.each([false, true])(
    "本人 HTTP 刷新保留私有字段，途中本人资料变化=%s",
    async (changedDuringRequest) => {
      let resolve!: (profile: usersApi.PublicProfile) => void;
      vi.spyOn(usersApi, "fetchPublicProfile").mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const loading = useContactStore.getState().loadProfile("self");
      if (changedDuringRequest)
        useAuthStore.getState().applyProfile({ id: "self", nickname: "新本人", avatarUrl: "" });
      resolve({
        id: "self",
        nickname: "HTTP本人",
        avatarUrl: null,
        shortId: 1,
        gender: 0,
        statusEmoji: "",
        statusText: "",
      });
      await loading;
      expect(useAuthStore.getState().user).toMatchObject({
        nickname: changedDuringRequest ? "新本人" : "HTTP本人",
        avatarUrl: changedDuringRequest ? "" : null,
        email: "private@example.com",
        bio: "本人签名",
        gender: 1,
      });
    },
  );

  it("其他用户推送和同会话令牌刷新不阻止当前用户 HTTP 资料生效", async () => {
    let resolve!: (friends: contactsApi.Friend[]) => void;
    vi.spyOn(contactsApi, "fetchFriends").mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const loading = useContactStore.getState().loadFriends();
    await useContactStore
      .getState()
      .applyProfile({ id: "member", nickname: "另一人", avatarUrl: null });
    useAuthStore.setState({ accessToken: "refreshed-token" });
    resolve([
      { id: "peer", nickname: "HTTP名", avatarUrl: null, shortId: 12, conversationId: "c" },
    ]);
    await loading;
    expect(useContactStore.getState().profiles.peer).toEqual({
      id: "peer",
      nickname: "HTTP名",
      avatarUrl: null,
    });
    expect(useContactStore.getState().profiles.member.nickname).toBe("另一人");
  });

  it.each([false, true])(
    "好友 HTTP 与推送按请求顺序合并，途中推送=%s",
    async (pushDuringRequest) => {
      const pushed = { id: "peer", nickname: "推送名", avatarUrl: null };
      const fetched = {
        id: "peer",
        nickname: "HTTP名",
        avatarUrl: "/http.png",
        shortId: 12,
        conversationId: "c",
      };
      let resolve!: (friends: contactsApi.Friend[]) => void;
      vi.spyOn(contactsApi, "fetchFriends").mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      if (!pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      const loading = useContactStore.getState().loadFriends();
      if (pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      resolve([fetched]);
      await loading;
      const expected = pushDuringRequest ? pushed : fetched;
      expect(useContactStore.getState().friends[0]).toMatchObject(expected);
      expect(useContactStore.getState().profiles.peer).toMatchObject({
        nickname: expected.nickname,
        avatarUrl: expected.avatarUrl,
      });
      expect(useConversationStore.getState().conversations[0]).toMatchObject({
        name: expected.nickname,
        avatarUrl: expected.avatarUrl,
      });
    },
  );

  it.each([false, true])(
    "会话 HTTP 与推送按请求顺序合并，途中推送=%s",
    async (pushDuringRequest) => {
      const pushed = { id: "peer", nickname: "推送名", avatarUrl: null };
      let resolve!: (conversations: Conversation[]) => void;
      vi.spyOn(chatApi, "fetchConversations").mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      if (!pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      const loading = useConversationStore.getState().loadConversations();
      await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
      if (pushDuringRequest) await useContactStore.getState().applyProfile(pushed);
      resolve([
        {
          id: "c",
          type: "private",
          peerId: "peer",
          name: "HTTP名",
          avatarUrl: "/http.png",
          unreadCount: 3,
          isMuted: false,
        },
      ]);
      await loading;
      const expected = pushDuringRequest ? pushed : { nickname: "HTTP名", avatarUrl: "/http.png" };
      expect(useConversationStore.getState().conversations[0]).toMatchObject({
        name: expected.nickname,
        avatarUrl: expected.avatarUrl,
      });
      expect(useContactStore.getState().profiles.peer).toMatchObject(expected);
    },
  );

  it("本人其他设备收到资料时保留凭据和私有字段，显式清头像", () => {
    useAuthStore.getState().applyProfile({ id: "self", nickname: "新名", avatarUrl: null });
    expect(useAuthStore.getState()).toMatchObject({
      accessToken: "token-a",
      sessionId: "session-a",
      user: { id: "self", nickname: "新名", avatarUrl: null, email: "private@example.com" },
    });
    useAuthStore
      .getState()
      .applyProfile({ id: "other", nickname: "不能覆盖", avatarUrl: "/other.png" });
    expect(useAuthStore.getState().user?.nickname).toBe("新名");
  });

  it("联系人与单聊投影一起改，非好友群成员也保留可用头像", async () => {
    await useContactStore
      .getState()
      .applyProfile({ id: "peer", nickname: "更新名", avatarUrl: null });
    expect(useContactStore.getState().friends[0]).toMatchObject({
      nickname: "更新名",
      avatarUrl: null,
      shortId: 12,
    });
    expect(useConversationStore.getState().conversations[0]).toMatchObject({
      name: "更新名",
      avatarUrl: null,
      unreadCount: 3,
    });
    await useContactStore
      .getState()
      .applyProfile({ id: "member", nickname: "群成员", avatarUrl: "/member.png" });
    expect(useContactStore.getState().profiles.member.avatarUrl).toBe("/member.png");
    expect(useContactStore.getState().friends).toHaveLength(1);
  });

  it("历史映射保留发送者头像，供当前资料未知的消息兜底", () => {
    expect(
      mapMessage(
        {
          id: "m",
          conversation_id: "c",
          sender_id: "peer",
          sender_nickname: "名字",
          sender_avatar_url: "/history.png",
          seq: 1,
          message_type: 1,
          content: '{"text":"正文"}',
          status: 1,
          created_at: "2026-11-12T00:00:00Z",
        },
        "self",
      ),
    ).toMatchObject({ senderId: "peer", senderAvatarUrl: "/history.png" });
  });
});
