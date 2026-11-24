import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import type { RefreshHandler } from "../api/tokenManager";

const api = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  refreshHandlers: [] as RefreshHandler[],
}));

vi.mock("../api/client", async (importOriginal) => {
  // 保留真实 ApiError，让刷新拒绝走与生产一致的认证错误判定。
  const real = await importOriginal<typeof import("../api/client")>();
  return { ...real, apiPost: api.post, apiGet: api.get, setTokenProvider: vi.fn() };
});
vi.mock("../api/tokenManager", () => ({
  setRefreshHandler: (handler: RefreshHandler) => api.refreshHandlers.push(handler),
}));
vi.mock("../api/auth", () => ({ sendRegisterCode: vi.fn() }));
vi.mock("../api/users", () => ({ updateMyProfile: api.update }));

const reload = vi.fn();
const key = "yuanchat-auth";
const data = new Map<string, string>();
const storage = {
  getItem: vi.fn((name: string) => data.get(name) ?? null),
  setItem: vi.fn((name: string, value: string) => {
    data.set(name, value);
  }),
  removeItem: vi.fn((name: string) => {
    data.delete(name);
  }),
};

/** 真实 persist store 的独立模块上下文，模拟主窗与通话窗共用 localStorage。 */
async function openWindow() {
  vi.resetModules();
  const { useAuthStore: store } = await import("../store/authStore");
  return { store, refresh: api.refreshHandlers[api.refreshHandlers.length - 1].refresh };
}

/** API 响应故意复用令牌字符串，确保会话身份来自每次登录而非账号或测试令牌。 */
function loginResponse(account: string) {
  return {
    user: { id: account, nickname: account },
    access_token: "fixture-access",
    refresh_token: "fixture-refresh",
    expires_in: 900,
  };
}

/** 控制真实异步动作的完成顺序，不模拟 Zustand 或持久化。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  data.clear();
  vi.clearAllMocks();
  api.refreshHandlers.length = 0;
  vi.stubGlobal("window", { localStorage: storage, location: { reload } });
  vi.stubGlobal("localStorage", storage);
  api.post.mockImplementation(async (url: string, body: { account?: string }) => {
    if (url.endsWith("/login")) return loginResponse(body.account ?? "user");
    if (url.endsWith("/register")) return loginResponse("registered");
    if (url.endsWith("/refresh")) {
      return { access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 900 };
    }
    return undefined;
  });
  api.get.mockResolvedValue({ id: "scanned", nickname: "scanned" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth session ownership across windows", () => {
  it.each(["password", "registration", "scanned"])(
    "%s login creates a new identity even when returned tokens are unchanged",
    async (entry) => {
      const main = await openWindow();
      const enter = async () => {
        if (entry === "password") {
          await main.store.getState().loginWithPassword("same-user", "fixture-password");
        } else if (entry === "registration") {
          await main.store
            .getState()
            .registerWithPassword("same@fixture.test", "123456", "fixture-password", "same-user");
        } else {
          await main.store.getState().sessionFromTokens({
            accessToken: "fixture-access",
            refreshToken: "fixture-refresh",
            expiresIn: 900,
          });
        }
      };
      await enter();
      const oldId = main.store.getState().sessionId;
      expect(oldId).toMatch(/^[a-f0-9]{32}$/);
      await enter();
      const newId = main.store.getState().sessionId;
      expect(newId).toMatch(/^[a-f0-9]{32}$/);
      expect(newId).not.toBe(oldId);
      expect(JSON.parse(data.get(key)!).state.sessionId).toBe(newId);
      main.store.getState().clearSession(oldId);
      expect(main.store.getState().isAuthenticated).toBe(true);
    },
  );

  it.each(["revocation", "explicit clear"])(
    "%s from an old window preserves the newer shared login",
    async (mode) => {
      const main = await openWindow();
      await main.store.getState().loginWithPassword("old-user", "fixture-password");
      const old = await openWindow();
      const oldId = old.store.getState().sessionId ?? old.store.getState().accessToken;
      await main.store.getState().loginWithPassword("new-user", "fixture-password");
      const persisted = data.get(key);
      storage.setItem.mockClear();

      if (mode === "revocation") old.store.getState().clearSession(oldId);
      else old.store.getState().clearSession();

      expect(data.get(key)).toBe(persisted);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(old.store.getState().user?.id).toBe("old-user");
      expect(reload).toHaveBeenCalledTimes(1);
      expect(main.store.getState().isAuthenticated).toBe(true);
    },
  );

  it("a delayed revocation cannot clear a newer login in the same window", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("same-user", "fixture-password");
    const oldId = main.store.getState().sessionId;
    await main.store.getState().loginWithPassword("same-user", "fixture-password");
    expect(main.store.getState().sessionId).not.toBe(oldId);
    main.store.getState().clearSession(oldId);
    expect(main.store.getState().isAuthenticated).toBe(true);
  });

  it("refresh preserves the login identity so an older connection can still revoke that login", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("user", "fixture-password");
    const old = await openWindow();
    const sessionId = main.store.getState().sessionId;
    expect(sessionId).toEqual(expect.any(String));
    await main.refresh();
    expect(main.store.getState().sessionId).toBe(sessionId);
    expect(main.store.getState().accessToken).toBe("rotated-access");
    old.store.getState().clearSession(sessionId);
    await main.store.persist.rehydrate();
    expect(main.store.getState().isAuthenticated).toBe(false);
    expect(main.store.getState().sessionId).toBeNull();
  });

  it("legacy persisted auth freezes its initial access token as the identity when refreshing", async () => {
    data.set(
      key,
      JSON.stringify({
        version: 0,
        state: {
          user: { id: "legacy", nickname: "legacy" },
          accessToken: "legacy-access",
          refreshToken: "legacy-refresh",
          isAuthenticated: true,
          expiresAt: Date.now() + 900_000,
        },
      }),
    );
    const main = await openWindow();
    const old = await openWindow();
    const connectionId = old.store.getState().sessionId ?? old.store.getState().accessToken;
    await main.refresh();
    expect(main.store.getState().sessionId).toBe("legacy-access");
    old.store.getState().clearSession(connectionId);
    await main.store.persist.rehydrate();
    expect(main.store.getState().accessToken).toBeNull();
  });

  it("a legacy window cannot revoke a newer login that has its own identity", async () => {
    data.set(
      key,
      JSON.stringify({
        version: 0,
        state: {
          user: { id: "legacy", nickname: "legacy" },
          accessToken: "legacy-access",
          refreshToken: "legacy-refresh",
          isAuthenticated: true,
          expiresAt: Date.now() + 900_000,
        },
      }),
    );
    const old = await openWindow();
    const main = await openWindow();
    await main.store.getState().loginWithPassword("new-user", "fixture-password");
    const persisted = data.get(key);
    storage.setItem.mockClear();
    old.store.getState().clearSession("legacy-access");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(data.get(key)).toBe(persisted);
    expect(old.store.getState().user?.id).toBe("legacy");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("normal logout clears the current identity and persisted credentials", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("user", "fixture-password");
    await main.store.getState().logout();
    expect(main.store.getState()).toMatchObject({
      sessionId: null,
      accessToken: null,
      refreshToken: null,
      user: null,
      isAuthenticated: false,
    });
    expect(JSON.parse(data.get(key)!).state.sessionId).toBeNull();
  });

  it.each(["resolve", "reject"])(
    "an old refresh that later %ss cannot overwrite or clear a newer shared login",
    async (result) => {
      const main = await openWindow();
      await main.store.getState().loginWithPassword("old-user", "fixture-password");
      const old = await openWindow();
      const waiting = deferred<ReturnType<typeof loginResponse>>();
      api.post.mockImplementation((url: string, body: { account?: string }) =>
        url.endsWith("/refresh")
          ? waiting.promise
          : Promise.resolve(loginResponse(body.account ?? "new-user")),
      );
      const refreshing = old.refresh();
      await main.store.getState().loginWithPassword("new-user", "fixture-password");
      const persisted = data.get(key);
      if (result === "resolve") waiting.resolve(loginResponse("old-user"));
      else waiting.reject(new ApiError(401, "expired"));
      expect(await refreshing).toBeNull();
      expect(data.get(key)).toBe(persisted);
      expect(old.store.getState().user?.id).toBe("old-user");
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it("a stale window does not start a refresh after another window has changed the session", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("old-user", "fixture-password");
    const old = await openWindow();
    await main.store.getState().loginWithPassword("new-user", "fixture-password");
    const persisted = data.get(key);
    api.post.mockClear();
    expect(await old.refresh()).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(data.get(key)).toBe(persisted);
    expect(old.store.getState().user?.id).toBe("old-user");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("an old logout response cannot clear a subsequent login in the same window", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("old-user", "fixture-password");
    const waiting = deferred<void>();
    api.post.mockImplementation((url: string, body: { account?: string }) =>
      url.endsWith("/logout")
        ? waiting.promise
        : Promise.resolve(loginResponse(body.account ?? "new-user")),
    );
    const loggingOut = main.store.getState().logout();
    await main.store.getState().loginWithPassword("new-user", "fixture-password");
    waiting.resolve();
    await loggingOut;
    expect(main.store.getState().user?.id).toBe("new-user");
  });

  it.each(["resolve", "reject"])(
    "a stale scanned-session profile that %ss cannot change the current login",
    async (result) => {
      const old = await openWindow();
      const waiting = deferred<{ id: string; nickname: string }>();
      api.get.mockReturnValue(waiting.promise);
      const scanning = old.store.getState().sessionFromTokens({
        accessToken: "scanned-access",
        refreshToken: "scanned-refresh",
        expiresIn: 900,
      });
      const main = await openWindow();
      await main.store.getState().loginWithPassword("new-user", "fixture-password");
      const persisted = data.get(key);
      if (result === "resolve") waiting.resolve({ id: "scanned", nickname: "scanned" });
      else waiting.reject(new Error("profile failed"));
      await scanning.catch(() => undefined);
      expect(data.get(key)).toBe(persisted);
      expect(old.store.getState().user).toBeNull();
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["same window", "another window"])(
    "a late profile update cannot overwrite a newer login in %s",
    async (mode) => {
      const main = await openWindow();
      await main.store.getState().loginWithPassword("old-user", "fixture-password");
      const old = mode === "same window" ? main : await openWindow();
      const waiting = deferred<{ nickname: string }>();
      api.update.mockReturnValue(waiting.promise);
      const updating = old.store.getState().updateProfile({ nickname: "late nickname" });
      await main.store.getState().loginWithPassword("new-user", "fixture-password");
      const persisted = data.get(key);
      storage.setItem.mockClear();
      waiting.resolve({ nickname: "late nickname" });
      await updating;
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(data.get(key)).toBe(persisted);
      expect(old.store.getState().user).toMatchObject(
        mode === "same window"
          ? { id: "new-user", nickname: "new-user" }
          : { id: "old-user", nickname: "old-user" },
      );
      expect(reload).toHaveBeenCalledTimes(mode === "same window" ? 0 : 1);
    },
  );

  it.each(["same-user", "other-user"])(
    "a retired window exits once and cannot write another session for %s",
    async (account) => {
      const main = await openWindow();
      await main.store.getState().loginWithPassword("same-user", "fixture-password");
      const old = await openWindow();
      const oldId = old.store.getState().sessionId;
      await main.store.getState().loginWithPassword(account, "fixture-password");
      const persisted = data.get(key);
      storage.setItem.mockClear();
      old.store.getState().clearSession(oldId);
      old.store.getState().clearSession(oldId);
      expect(await old.refresh()).toBeNull();
      await expect(
        old.store.getState().loginWithPassword("late", "fixture-password"),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(data.get(key)).toBe(persisted);
      expect(old.store.getState().sessionId).toBe(oldId);
    },
  );

  it.each(["password", "registration"])(
    "a delayed %s login response cannot overwrite another window's newer login",
    async (entry) => {
      const main = await openWindow();
      await main.store.getState().loginWithPassword("old-user", "fixture-password");
      const old = await openWindow();
      const waiting = deferred<ReturnType<typeof loginResponse>>();
      api.post.mockImplementation((url: string, body: { account?: string }) =>
        url.endsWith("/register") || body.account === "late"
          ? waiting.promise
          : Promise.resolve(loginResponse(body.account ?? "new-user")),
      );
      const loggingIn =
        entry === "password"
          ? old.store.getState().loginWithPassword("late", "fixture-password")
          : old.store
              .getState()
              .registerWithPassword("late@example.test", "123456", "fixture-password", "late");
      await main.store.getState().loginWithPassword("new-user", "fixture-password");
      const persisted = data.get(key);
      storage.setItem.mockClear();
      waiting.resolve(loginResponse("late"));
      await expect(loggingIn).rejects.toMatchObject({ name: "AbortError" });
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(data.get(key)).toBe(persisted);
      expect(old.store.getState().user?.id).toBe("old-user");
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it("a stale window cannot write scanned tokens over a newer shared login", async () => {
    const main = await openWindow();
    await main.store.getState().loginWithPassword("old-user", "fixture-password");
    const old = await openWindow();
    await main.store.getState().loginWithPassword("new-user", "fixture-password");
    const persisted = data.get(key);
    storage.setItem.mockClear();
    await expect(
      old.store.getState().sessionFromTokens({
        accessToken: "late-access",
        refreshToken: "late-refresh",
        expiresIn: 900,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(api.get).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(data.get(key)).toBe(persisted);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
