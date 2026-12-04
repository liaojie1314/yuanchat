import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { Buffer } from "node:buffer";
import { webcrypto } from "node:crypto";
import { useAuthStore, useVaultStore } from "@yuanchat/shared";
import {
  makeTestVault,
  resetTestStorage,
} from "../../../../packages/shared/src/vault/__tests__/fixtures";
import {
  issueVaultWindowTicket,
  isVaultWindowTicketCurrent,
  installVaultWindowAccess,
  useVaultWindowAccess,
  VAULT_WINDOW_READY,
  VAULT_WINDOW_STATE,
  waitVaultWindowCleanup,
  openVaultWindow,
} from "../vault/windowAccess";

const native = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  emitTo: vi.fn(),
  close: vi.fn(),
  closeMedia: vi.fn(),
  getByLabel: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: native.emitTo,
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    native.handlers.set(name, cb);
    return () => native.handlers.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "call", close: native.close }),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: { getByLabel: native.getByLabel },
}));
vi.mock("../nativeRtc", () => ({ NativeRTCPeerConnection: { closeAll: native.closeMedia } }));
let uninstall: (() => void) | undefined;

beforeEach(async () => {
  resetTestStorage();
  vi.clearAllMocks();
  native.handlers.clear();
  // fake-indexeddb使用Node structuredClone；DOM测试的字节构造器须匹配克隆后的realm。
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer.prototype).constructor);
  vi.stubGlobal("crypto", webcrypto);
  native.emitTo.mockResolvedValue(undefined);
  native.close.mockResolvedValue(undefined);
  native.closeMedia.mockResolvedValue(undefined);
  native.getByLabel.mockResolvedValue({ close: native.close });
  const context = await makeTestVault();
  useAuthStore.setState({
    user: { id: context.userId, nickname: "测试" },
    isAuthenticated: true,
    sessionId: context.sessionId,
    accessToken: "private-access-token",
    refreshToken: "private-refresh-token",
    expiresAt: Date.now() + 900_000,
  });
  useVaultStore.setState({ snapshot: { phase: "ready", context } });
});
afterEach(() => {
  cleanup();
  uninstall?.();
  uninstall = undefined;
  resetTestStorage();
});

describe("主窗保险库承载许可", () => {
  it("旧窗创建在锁定时尚未完成，新窗也必须等旧创建和清理结束", async () => {
    native.getByLabel.mockImplementation(async (label: string) => ({
      close: label === "call" ? native.close : vi.fn(),
    }));
    let created!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const creation = new Promise<void>((resolve) => {
      created = resolve;
    });
    const context = useVaultStore.getState().snapshot.context!;
    const old = issueVaultWindowTicket("call")!;
    uninstall = installVaultWindowAccess();
    const previous = openVaultWindow("call", old, async () => {
      entered();
      await creation;
    });
    await started;
    useVaultStore.setState({ snapshot: { phase: "locked" } });
    useVaultStore.setState({ snapshot: { phase: "ready", context } });
    const fresh = issueVaultWindowTicket("call")!;
    const open = vi.fn(async () => undefined);
    const next = openVaultWindow("call", fresh, open);
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
    created();
    await previous;
    await next;
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(native.close.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]);
  });
  it("重新解锁的新承载须等待旧call关闭完成，不能被迟到清理误关", async () => {
    native.getByLabel.mockImplementation(async (label: string) => ({
      close: label === "call" ? native.close : vi.fn(),
    }));
    let release!: () => void;
    native.closeMedia.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const context = useVaultStore.getState().snapshot.context!;
    const old = issueVaultWindowTicket("call");
    uninstall = installVaultWindowAccess();
    useVaultStore.setState({ snapshot: { phase: "locked" } });
    await waitFor(() => expect(native.closeMedia).toHaveBeenCalledTimes(1));
    useVaultStore.setState({ snapshot: { phase: "ready", context } });
    expect(issueVaultWindowTicket("call")).not.toBe(old);
    let finished = false;
    const waiting = waitVaultWindowCleanup("call").then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await waiting;
    expect(finished).toBe(true);
    expect(native.close).toHaveBeenCalledTimes(1);
  });
  it("未ready不签发票据，票据只含随机身份不含认证token", () => {
    const nonce = issueVaultWindowTicket("search");
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(nonce).not.toContain("private-access-token");
    expect(isVaultWindowTicketCurrent("search", nonce)).toBe(true);
    useVaultStore.setState({ snapshot: { phase: "locked" } });
    expect(issueVaultWindowTicket("search")).toBeNull();
    expect(isVaultWindowTicketCurrent("search", nonce)).toBe(false);
  });
  it("令牌轮换不作废承载，同账号重新登录的新ctx不复用旧票据", async () => {
    const nonce = issueVaultWindowTicket("search");
    useAuthStore.setState({ accessToken: "rotated", refreshToken: "rotated-refresh" });
    expect(isVaultWindowTicketCurrent("search", nonce)).toBe(true);
    const context = await makeTestVault({ sessionId: "new-session" });
    useAuthStore.setState({ sessionId: context.sessionId });
    useVaultStore.setState({ snapshot: { phase: "ready", context } });
    expect(isVaultWindowTicketCurrent("search", nonce)).toBe(false);
    expect(issueVaultWindowTicket("search")).not.toBe(nonce);
  });
  it("锁定先同步作废票据，再等待原生媒体释放后关闭call窗", async () => {
    native.getByLabel.mockImplementation(async (label: string) => ({
      close: label === "call" ? native.close : vi.fn(),
    }));
    let release!: () => void;
    native.closeMedia.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const nonce = issueVaultWindowTicket("call");
    uninstall = installVaultWindowAccess();
    useVaultStore.setState({ snapshot: { phase: "locked" } });
    expect(isVaultWindowTicketCurrent("call", nonce)).toBe(false);
    await waitFor(() => expect(native.closeMedia).toHaveBeenCalledTimes(1));
    expect(native.close).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
    expect(native.emitTo).toHaveBeenCalledWith("call", VAULT_WINDOW_STATE, {
      nonce,
      allowed: false,
    });
  });
  it("子窗握手只核验已签发票据，不启动保险库或放行旧nonce", async () => {
    const nonce = issueVaultWindowTicket("search");
    uninstall = installVaultWindowAccess();
    await waitFor(() => expect(native.handlers.has(VAULT_WINDOW_READY)).toBe(true));
    native.handlers.get(VAULT_WINDOW_READY)!({ payload: { label: "search", nonce } });
    expect(native.emitTo).toHaveBeenLastCalledWith("search", VAULT_WINDOW_STATE, {
      nonce,
      allowed: true,
    });
    native.handlers.get(VAULT_WINDOW_READY)!({
      payload: { label: "search", nonce: "0".repeat(32) },
    });
    expect(native.emitTo).toHaveBeenLastCalledWith("search", VAULT_WINDOW_STATE, {
      nonce: "0".repeat(32),
      allowed: false,
    });
  });
});

describe("子窗许可与迟到工作", () => {
  it("主窗未回答许可时超时关闭，始终不挂正文承载", async () => {
    vi.useFakeTimers();
    const nonce = issueVaultWindowTicket("search")!;
    window.history.replaceState(null, "", "/search-window?vault_ticket=" + nonce);
    const hook = renderHook(() => useVaultWindowAccess("search"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(3001);
    });
    expect(hook.result.current.allowed).toBe(false);
    expect(native.close).toHaveBeenCalledTimes(1);
  });
  it("许可前不挂承载，撤销同步阻断，资源释放前不关窗且旧许可不能复活", async () => {
    const nonce = issueVaultWindowTicket("call")!;
    window.history.replaceState(null, "", "/call?vault_ticket=" + nonce);
    let release!: () => void;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const hook = renderHook(() => useVaultWindowAccess("call", stop));
    expect(hook.result.current.allowed).toBe(false);
    await waitFor(() =>
      expect(native.emitTo).toHaveBeenCalledWith("main", VAULT_WINDOW_READY, {
        label: "call",
        nonce,
      }),
    );
    const state = native.handlers.get(VAULT_WINDOW_STATE)!;
    act(() => state({ payload: { nonce, allowed: true } }));
    expect(hook.result.current.isAllowed()).toBe(true);
    act(() => state({ payload: { nonce, allowed: false } }));
    expect(hook.result.current.isAllowed()).toBe(false);
    expect(native.close).not.toHaveBeenCalled();
    act(() => state({ payload: { nonce, allowed: true } }));
    expect(hook.result.current.allowed).toBe(false);
    release();
    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
  });
  it("错误nonce不能开启正文，缺票据的直达子窗立即关闭", async () => {
    window.history.replaceState(null, "", "/search-window");
    const hook = renderHook(() => useVaultWindowAccess("search"));
    expect(hook.result.current.allowed).toBe(false);
    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
    expect(native.emitTo).not.toHaveBeenCalled();
  });
});
