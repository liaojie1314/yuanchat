/** 资料变更应更新已显示与后续消息，快照仅在当前资料未知时兜底。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useAuthStore, useContactStore, useConversationStore } from "@yuanchat/shared";
import type { ChatMessage, fetchFriends } from "@yuanchat/shared";
import { MessageBubble } from "../chat/MessageBubble";
import { closeUiVault, readyUiVault } from "./vaultFixture";

// 图片解码不属于资料投影测试；保留实际传给头像的 URL 与可访问名称。
vi.mock("../primitives/Avatar", () => ({
  Avatar: ({ name, src }: { name: string; src?: string | null }) =>
    src ? <img src={src} alt={name} /> : <span data-testid="avatar-fallback">{name}</span>,
}));

const message: ChatMessage = {
  id: "old",
  conversationId: "c",
  kind: "text",
  text: "历史消息",
  time: "10:00",
  isSelf: false,
  senderId: "peer",
  senderName: "旧昵称",
  senderAvatarUrl: "/old.png",
};

describe("消息头像资料同步", () => {
  beforeEach(async () => {
    await readyUiVault("self", "message-profile-session");
    useAuthStore.setState({ user: { id: "self", nickname: "本人昵称", avatarUrl: "/self.png" } });
    useContactStore.setState({ friends: [], profiles: {} });
    useConversationStore.setState({ conversations: [] });
  });
  afterEach(() => {
    cleanup();
    closeUiVault();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("旧推送之后刷新好友列表，已显示气泡和新气泡一起采用 HTTP 新资料", async () => {
    await useContactStore
      .getState()
      .applyProfile({ id: "peer", nickname: "推送旧名", avatarUrl: "/push.png" });
    const { rerender } = render(<MessageBubble msg={message} />);
    const contactsApi = await vi.importActual<{ fetchFriends: typeof fetchFriends }>(
      "@yuanchat/shared/api/contacts",
    );
    vi.spyOn(contactsApi, "fetchFriends").mockResolvedValue([
      { id: "peer", nickname: "HTTP新名", avatarUrl: null, shortId: 2, conversationId: "c" },
    ]);
    await act(() => useContactStore.getState().loadFriends());
    expect(useContactStore.getState().friends[0].nickname).toBe("HTTP新名");
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByTestId("avatar-fallback")).toHaveTextContent("HTTP新名");
    rerender(<MessageBubble msg={{ ...message, id: "new" }} />);
    expect(screen.getByTestId("avatar-fallback")).toHaveTextContent("HTTP新名");
  });

  it("本人气泡使用当前 auth 头像与昵称，清空后使用真实昵称占位", () => {
    render(<MessageBubble msg={{ ...message, isSelf: true, senderId: "self" }} />);
    expect(screen.getByRole("img", { name: "本人昵称" })).toHaveAttribute("src", "/self.png");
    act(() => useAuthStore.setState({ user: { id: "self", nickname: "新本人", avatarUrl: null } }));
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByTestId("avatar-fallback")).toHaveTextContent("新本人");
  });

  it("联系人更新会重绘旧气泡，后续消息也使用当前资料而非旧快照", () => {
    const { rerender } = render(<MessageBubble msg={message} />);
    expect(screen.getByRole("img", { name: "旧昵称" })).toHaveAttribute("src", "/old.png");
    act(() =>
      useContactStore.setState({
        friends: [
          {
            id: "peer",
            nickname: "新昵称",
            avatarUrl: "/new.png",
            shortId: 2,
            conversationId: "c",
          },
        ],
      }),
    );
    expect(screen.getByRole("img", { name: "新昵称" })).toHaveAttribute("src", "/new.png");
    rerender(<MessageBubble msg={{ ...message, id: "new", text: "新消息" }} />);
    expect(screen.getByRole("img", { name: "新昵称" })).toHaveAttribute("src", "/new.png");
    act(() =>
      useContactStore.setState({
        friends: [
          { id: "peer", nickname: "无头像", avatarUrl: null, shortId: 2, conversationId: "c" },
        ],
      }),
    );
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByTestId("avatar-fallback")).toHaveTextContent("无头像");
  });

  it("群内昵称保留，头像仍取该用户当前资料", () => {
    useContactStore.setState({
      friends: [
        { id: "peer", nickname: "本名", avatarUrl: "/peer.png", shortId: 2, conversationId: null },
      ],
    });
    useConversationStore.setState({
      conversations: [{ id: "c", type: "group", name: "群", unreadCount: 0, isMuted: false }],
    });
    render(<MessageBubble msg={{ ...message, senderName: "群昵称" }} />);
    expect(screen.getByRole("img", { name: "群昵称" })).toHaveAttribute("src", "/peer.png");
  });

  it("没有任何头像或当前资料时保留消息昵称占位", () => {
    render(<MessageBubble msg={{ ...message, senderAvatarUrl: null }} />);
    expect(screen.getByTestId("avatar-fallback")).toHaveTextContent("旧昵称");
  });
});
