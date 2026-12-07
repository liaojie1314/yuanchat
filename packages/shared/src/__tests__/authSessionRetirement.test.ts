import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";

/** 只替代网络；会话 Store、持久化、REST、WS 生命周期均使用真实实现。 */
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(_url: string) {
    Socket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

const reload = vi.fn();
const storage = new Map<string, string>();
let disconnect = () => {};
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  storage.clear();
  Socket.instances = [];
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  };
  vi.stubGlobal("window", {
    localStorage,
    location: { reload },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("indexedDB", new IDBFactory());
});

afterEach(() => {
  disconnect();
  vi.unstubAllGlobals();
});

it.each(["account-a", "account-b"])(
  "retiring for %s stops open WS, new REST and late responses without adopting new credentials",
  async (nextAccount) => {
    const { useAuthStore: store } = await import("../store/authStore");
    const { apiGet, getAccessToken } = await import("../api/client");
    const { chatSocket } = await import("../ws/chatSocket");
    const { initLocalStore, closeLocalStore } = await import("../localdb/session");
    const { makeTestVault, TEST_PASSWORD } = await import("../vault/__tests__/fixtures");
    const { defaultVaultRuntime, createVaultRuntime } = await import("../vault/runtime");
    const { readVaultMetadata, updateVaultMetadata } = await import("../vault/metadata");
    const { installVaultLifecycle } = await import("../store/localStoreLifecycle");
    const uninstall = installVaultLifecycle();
    disconnect = () => {
      chatSocket.disconnect();
      closeLocalStore();
      defaultVaultRuntime.close();
      uninstall();
    };
    store.setState({
      user: { id: "account-a", nickname: "A" },
      sessionId: "old-session",
      accessToken: "old-token",
      refreshToken: "old-refresh",
      expiresAt: Date.now() + 900_000,
      isAuthenticated: true,
    });
    const ctx = await makeTestVault({
      runtime: defaultVaultRuntime,
      userId: "account-a",
      sessionId: "old-session",
    });
    await initLocalStore(ctx);
    await updateVaultMetadata(ctx, "retirement-check", () => "keep shared data");
    chatSocket.setTokenProvider(() =>
      store.getState().isCurrentSession() ? store.getState().accessToken : null,
    );
    chatSocket.connect();
    const socket = Socket.instances[0];
    socket.readyState = Socket.OPEN;
    socket.onopen?.();
    let respond!: (value: Response) => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pendingResponse = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const fetch = vi.fn(() => {
      started();
      return pendingResponse;
    });
    vi.stubGlobal("fetch", fetch);
    const pending = apiGet("/api/v1/users/me");
    await began;
    const persisted = JSON.stringify({
      version: 0,
      state: {
        user: { id: nextAccount, nickname: "new login" },
        sessionId: "new-session",
        accessToken: "new-token",
        refreshToken: "new-refresh",
        isAuthenticated: true,
        expiresAt: Date.now() + 900_000,
      },
    });
    storage.set("yuanchat-auth", persisted);
    store.getState().clearSession("old-session");
    expect(chatSocket.isOpen()).toBe(false);
    expect(socket.readyState).toBe(3);
    // 管理端分页 GET 直接读取该令牌，退役后也必须中止，不能继续发匿名请求。
    expect(() => getAccessToken()).toThrow(expect.objectContaining({ name: "AbortError" }));
    chatSocket.send("call.answer", { call_id: "old-call", accept: true });
    chatSocket.connect();
    expect(Socket.instances).toHaveLength(1);
    expect(socket.sent).toEqual([]);
    await expect(apiGet("/api/v1/users/me")).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(1);
    respond(new Response(JSON.stringify({ code: 0, data: { id: "account-a" } })));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(store.getState().user?.id).toBe("account-a");
    expect(storage.get("yuanchat-auth")).toBe(persisted);
    // 退休只释放本窗口，不清共享密文；独立运行时用原口令认证后仍能读取。
    const reopened = createVaultRuntime();
    try {
      expect(await reopened.openVaultSession(ctx, "old-session", TEST_PASSWORD)).toBe("ready");
      expect(await readVaultMetadata(reopened.currentVault(), "retirement-check")).toBe(
        "keep shared data",
      );
    } finally {
      reopened.close();
    }
    chatSocket.disconnect();
  },
);
