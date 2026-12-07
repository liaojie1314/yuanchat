import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

const native = vi.hoisted(() => ({ probe: vi.fn(), close: vi.fn(), closeMedia: vi.fn() }));
// 本组验证真实auth退休链，保险库窗口许可独立由vaultCallWindow/windowAccess覆盖。
vi.mock("../vault/windowAccess", () => ({
  useVaultWindowAccess: () => ({ allowed: true, nonce: "fixture", isAllowed: () => true }),
}));
vi.mock("@yuanchat/ui", () => ({ CallView: () => null, probeLocalMedia: native.probe }));
vi.mock("../nativeRtc", () => ({
  isNativeRtc: () => false,
  NativeRTCPeerConnection: {
    closeAll: native.closeMedia,
    setMutedAll: async () => {},
    setCameraOff: async () => {},
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "call", close: native.close }),
}));

/** 手动投递服务端吊销，不替代真实 useCallSocket 或会话判断。 */
class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 0;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(_url: string) {
    Socket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  Socket.instances = [];
  vi.stubGlobal("WebSocket", Socket);
  native.close.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["caller", "old-user"],
  ["caller", "new-user"],
  ["joiner", "old-user"],
  ["joiner", "new-user"],
  ["callee", "old-user"],
  ["callee", "new-user"],
])("%s 的媒体探测在 %s 新登录后的退役关闭期间完成也不能重启旧通话", async (role, nextUser) => {
  let mediaReady!: (ready: boolean) => void;
  let mediaClosed!: () => void;
  native.probe.mockReturnValue(
    new Promise<boolean>((resolve) => {
      mediaReady = resolve;
    }),
  );

  native.closeMedia.mockReturnValue(
    new Promise<void>((resolve) => {
      mediaClosed = resolve;
    }),
  );
  let respond!: (response: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const { useAuthStore, useCallStore, chatSocket } = await import("@yuanchat/shared");
  const { installSessionRetirement } = await import("../auth/sessionRetirement");
  const { CallWindowPage } = await import("../pages/CallWindowPage");
  useAuthStore.setState({
    sessionId: "old-session",
    accessToken: "old-token",
    refreshToken: "old-refresh",
    expiresAt: Date.now() + 900_000,
    user: { id: "old-user", nickname: "Old" },
    isAuthenticated: true,
  });
  installSessionRetirement();
  window.history.replaceState(
    null,
    "",
    `/call?role=${role}&call_id=old-call&conversation_id=old-conversation`,
  );
  const send = vi.spyOn(chatSocket, "send");
  render(<CallWindowPage />);
  await waitFor(() => expect(role === "callee" ? fetch : native.probe).toHaveBeenCalledTimes(1));
  const persisted = JSON.parse(localStorage.getItem("yuanchat-auth")!);
  persisted.state.sessionId = "new-session";
  persisted.state.accessToken = "new-token";
  persisted.state.user.id = nextUser;
  localStorage.setItem("yuanchat-auth", JSON.stringify(persisted));
  await act(async () => {
    Socket.instances[0].onclose?.({ code: 4401 });
  });
  expect(native.closeMedia).toHaveBeenCalledTimes(1);
  expect(native.close).not.toHaveBeenCalled();
  await act(async () => {
    if (role === "callee") respond(new Response(JSON.stringify({ code: 0, data: {} })));
    else mediaReady(true);
  });
  expect(useCallStore.getState().phase).toBe("idle");
  expect(send).not.toHaveBeenCalled();
  expect(native.close).not.toHaveBeenCalled();
  expect(Socket.instances).toHaveLength(1);
  expect(localStorage.getItem("yuanchat-auth")).toBe(JSON.stringify(persisted));
  await act(async () => {
    mediaClosed();
  });
  expect(native.close).toHaveBeenCalledTimes(1);
});

it.each([false, true])("已开始的通话结束时，退役=%s 不应绕过正确的关窗顺序", async (retiring) => {
  let mediaClosed!: () => void;
  native.probe.mockResolvedValue(true);
  native.closeMedia.mockReturnValue(
    new Promise<void>((resolve) => {
      mediaClosed = resolve;
    }),
  );
  const { useAuthStore, useCallStore } = await import("@yuanchat/shared");
  const { installSessionRetirement } = await import("../auth/sessionRetirement");
  const { CallWindowPage } = await import("../pages/CallWindowPage");
  useAuthStore.setState({
    sessionId: "old-session",
    accessToken: "old-token",
    refreshToken: "old-refresh",
    expiresAt: Date.now() + 900_000,
    user: { id: "old-user", nickname: "Old" },
    isAuthenticated: true,
  });
  installSessionRetirement();
  window.history.replaceState(null, "", "/call?role=caller&conversation_id=old-conversation");
  render(<CallWindowPage />);
  await waitFor(() => expect(useCallStore.getState().phase).toBe("outgoing"));
  if (retiring) {
    const persisted = JSON.parse(localStorage.getItem("yuanchat-auth")!);
    persisted.state.sessionId = "new-session";
    localStorage.setItem("yuanchat-auth", JSON.stringify(persisted));
    await act(async () => {
      Socket.instances[0].onclose?.({ code: 4401 });
    });
    expect(native.closeMedia).toHaveBeenCalledTimes(1);
    expect(native.close).not.toHaveBeenCalled();
    await act(async () => {
      mediaClosed();
    });
  } else {
    await act(async () => {
      useCallStore.getState().reset();
    });
  }
  await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
});
