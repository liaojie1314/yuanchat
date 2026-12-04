import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { chatSocket, useCallStore } from "@yuanchat/shared";
import { readyWindowVault, resetWindowVault } from "./vaultFixture";
import { issueVaultWindowTicket, VAULT_WINDOW_STATE } from "../vault/windowAccess";
import { CallWindowPage } from "../pages/CallWindowPage";

const native = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  close: vi.fn(),
  closeMedia: vi.fn(),
  probe: vi.fn(),
  emitTo: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: native.emitTo,
  listen: vi.fn(async (name: string, fn: (event: { payload: unknown }) => void) => {
    native.handlers.set(name, fn);
    return () => native.handlers.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "call", close: native.close }),
}));
vi.mock("../nativeRtc", () => ({
  isNativeRtc: () => false,
  NativeRTCPeerConnection: {
    closeAll: native.closeMedia,
    setMutedAll: async () => {},
    setCameraOff: async () => {},
  },
}));
vi.mock("@yuanchat/ui", () => ({ CallView: () => null, probeLocalMedia: native.probe }));

/** 真实call-only接线使用专用WebSocket fake，不造聊天帧或存储旁路。 */
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  constructor(_url: string) {
    Socket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}
beforeEach(async () => {
  resetWindowVault();
  vi.clearAllMocks();
  native.handlers.clear();
  Socket.instances = [];
  vi.stubGlobal("WebSocket", Socket);
  await readyWindowVault();
  native.emitTo.mockResolvedValue(undefined);
  native.close.mockResolvedValue(undefined);
  native.closeMedia.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  chatSocket.disconnect();
  useCallStore.getState().reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("没有主窗许可不启动WS或权限探测，直达旧URL只关闭子窗", async () => {
  window.history.replaceState(null, "", "/call?role=caller&conversation_id=old");
  render(<CallWindowPage />);
  await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
  expect(Socket.instances).toHaveLength(0);
  expect(native.probe).not.toHaveBeenCalled();
});

it("锁定中断迟到权限探测，先释放NativeRTC再关窗，不发送旧呼叫", async () => {
  const nonce = issueVaultWindowTicket("call")!;
  window.history.replaceState(
    null,
    "",
    "/call?role=caller&conversation_id=old&vault_ticket=" + nonce,
  );
  let mediaReady!: (ready: boolean) => void;
  let released!: () => void;
  native.probe.mockReturnValue(
    new Promise<boolean>((resolve) => {
      mediaReady = resolve;
    }),
  );
  native.closeMedia.mockReturnValue(
    new Promise<void>((resolve) => {
      released = resolve;
    }),
  );
  const send = vi.spyOn(chatSocket, "send");
  render(<CallWindowPage />);
  await waitFor(() => expect(native.handlers.has(VAULT_WINDOW_STATE)).toBe(true));
  expect(Socket.instances).toHaveLength(0);
  expect(native.probe).not.toHaveBeenCalled();
  const state = native.handlers.get(VAULT_WINDOW_STATE)!;
  act(() => state({ payload: { nonce, allowed: true } }));
  await waitFor(() => expect(native.probe).toHaveBeenCalledTimes(1));
  expect(Socket.instances).toHaveLength(1);
  act(() => state({ payload: { nonce, allowed: false } }));
  await act(async () => {
    mediaReady(true);
  });
  expect(send).not.toHaveBeenCalled();
  expect(useCallStore.getState().phase).toBe("idle");
  expect(native.close).not.toHaveBeenCalled();
  expect(native.closeMedia).toHaveBeenCalledTimes(1);
  await act(async () => {
    released();
  });
  expect(native.close).toHaveBeenCalledTimes(1);
});
