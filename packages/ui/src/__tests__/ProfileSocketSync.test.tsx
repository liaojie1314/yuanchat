/** 用真实 bootstrap 帧分发验证本人各端、联系人与消息资料同步。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  useAuthStore,
  useContactStore,
  useConversationStore,
  useMessageStore,
} from "@yuanchat/shared";
import { useChatBootstrap } from "@yuanchat/shared/hooks/useChatBootstrap";
import { readyUiVault, seedUiConversations, closeUiVault } from "./vaultFixture";

// 本测试只隔离启动时的磁盘和 REST 拉取，WS 分发、登录与联系人 Store 使用实际实现。
vi.mock("../../../shared/src/store/localStoreLifecycle", async (original) => ({
  ...(await original<typeof import("../../../shared/src/store/localStoreLifecycle")>()),
  startLocalStore: async () => undefined,
  reconcileOnForeground: () => undefined,
}));
vi.mock("../../../shared/src/api/presence", () => ({ fetchPresence: async () => [] }));

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    Socket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  receive(type: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, payload }) });
  }
}

describe("资料 WS 端到 Store 接线", () => {
  beforeEach(async () => {
    const context = await readyUiVault("self", "session-a");
    Socket.instances = [];
    vi.stubGlobal("WebSocket", Socket);
    vi.stubEnv("VITE_ENABLE_MOCK", "false");
    useAuthStore.setState({
      user: { id: "self", nickname: "旧本人", avatarUrl: "/old-self.png" },
      accessToken: "token",
      sessionId: "session-a",
      expiresAt: Date.now() + 900000,
      isAuthenticated: true,
    });
    useContactStore.setState({
      profiles: {},
      friends: [
        {
          id: "peer",
          nickname: "旧好友",
          avatarUrl: "/old-peer.png",
          shortId: 2,
          conversationId: "c",
        },
      ],
      requests: [],
    });
    useConversationStore.setState({
      conversations: [
        {
          id: "c",
          peerId: "peer",
          name: "旧好友",
          type: "private",
          avatarUrl: "/old-peer.png",
          unreadCount: 0,
          isMuted: true,
        },
      ],
    });
    vi.spyOn(useContactStore.getState(), "loadRequests").mockResolvedValue();
    vi.spyOn(useConversationStore.getState(), "loadConversations").mockResolvedValue();
    await seedUiConversations(context, useConversationStore.getState().conversations);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeUiVault();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("资料帧更新本人和好友投影，实时消息保留头像，切账号后旧帧无效", async () => {
    const hook = renderHook(() => useChatBootstrap());
    await waitFor(() => expect(Socket.instances).toHaveLength(1));
    const socket = Socket.instances[0];
    await act(async () => {
      socket.onopen?.();
      socket.receive("user.profile_updated", {
        id: "self",
        nickname: "新本人",
        avatar_url: "/new-self.png",
      });
      socket.receive("user.profile_updated", { id: "peer", nickname: "新好友", avatar_url: null });
      socket.receive("message.receive", {
        message_id: "m",
        conversation_id: "c",
        sender_id: "peer",
        sender_nickname: "新好友",
        sender_avatar_url: "/snapshot.png",
        content: { type: "text", text: "内容" },
        seq: 1,
        timestamp: Date.now(),
      });
    });
    await waitFor(() =>
      expect(useAuthStore.getState().user).toMatchObject({
        nickname: "新本人",
        avatarUrl: "/new-self.png",
      }),
    );
    expect(useContactStore.getState().friends[0]).toMatchObject({
      nickname: "新好友",
      avatarUrl: null,
    });
    await waitFor(() =>
      expect(useConversationStore.getState().conversations[0]).toMatchObject({
        name: "新好友",
        avatarUrl: null,
      }),
    );
    await waitFor(() =>
      expect(useMessageStore.getState().messagesByConv.c[0].senderAvatarUrl).toBe("/snapshot.png"),
    );
    act(() => {
      useAuthStore.setState({
        user: { id: "new-account", nickname: "新账号" },
        sessionId: "session-b",
        accessToken: "token-b",
      });
      socket.receive("user.profile_updated", {
        id: "late",
        nickname: "旧账号迟到资料",
        avatar_url: "/late.png",
      });
    });
    expect(useContactStore.getState().profiles.late).toBeUndefined();
    expect(useAuthStore.getState().user?.nickname).toBe("新账号");
    hook.unmount();
  });
});
