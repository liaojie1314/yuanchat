import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let shared: typeof import("@yuanchat/shared");
let api: typeof import("../api");

/** 控制网络与响应体完成时刻，保持认证 Store、刷新协调器和 API 代码真实运行。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 每次登录使用独立身份；同账号重登也不能接收上次登录的结果。 */
function signIn(sessionId = "session-a", userId = "account-a") {
  shared.useAuthStore.setState({
    user: { id: userId, nickname: userId },
    sessionId,
    accessToken: `access-${sessionId}`,
    refreshToken: `refresh-${sessionId}`,
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
}

/** 后台分页元数据在信封顶层，不能退化为 shared 只返回 data 的语义。 */
function response(status = 200): Response {
  return new Response(
    JSON.stringify({
      code: status === 200 ? 0 : status,
      message: "fixture response",
      data: status === 200 ? [{ id: "result-a" }] : null,
      total: 37,
    }),
    { status },
  );
}

/** 刷新只更新令牌，真实 Store 的稳定身份应保持不变。 */
function refreshResponse(): Response {
  return new Response(
    JSON.stringify({
      code: 0,
      message: "ok",
      data: { access_token: "renewed-a", refresh_token: "renewed-refresh-a", expires_in: 900 },
    }),
  );
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  shared = await import("@yuanchat/shared");
  api = await import("../api");
  shared.setSessionRetirementHandler(vi.fn());
  signIn();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("后台请求的稳定会话归属", () => {
  it.each([200, 401, 403, "network"] as const)(
    "旧 GET 的 %s 结果不能交付给新登录，也不刷新、重试或注销新账号",
    async (outcome) => {
      const pendingResponse = deferred<Response>();
      const started = deferred<void>();
      const fetch = vi.fn(() => {
        started.resolve();
        return pendingResponse.promise;
      });
      vi.stubGlobal("fetch", fetch);
      const pending = api.listUsers("", 1);
      await started.promise;
      signIn("session-b", "account-b");
      if (outcome === "network") pendingResponse.reject(new TypeError("network unavailable"));
      else pendingResponse.resolve(response(outcome));
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(shared.useAuthStore.getState().sessionId).toBe("session-b");
      expect(shared.useAuthStore.getState().isAuthenticated).toBe(true);
      expect(api.takeSessionExpired()).toBe(false);
    },
  );

  it.each(["same-account", "logout"])("%s 同样拒绝旧成功响应", async (change) => {
    const pendingResponse = deferred<Response>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return pendingResponse.promise;
      }),
    );
    const pending = api.listUsers("", 1);
    await started.promise;
    if (change === "logout") shared.useAuthStore.getState().clearSession();
    else signIn("session-b", "account-a");
    pendingResponse.resolve(response());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(api.takeSessionExpired()).toBe(false);
  });

  it.each(["proactive", "401"])("%s 刷新期间重登后不发送旧请求", async (mode) => {
    if (mode === "proactive") shared.useAuthStore.setState({ expiresAt: 0 });
    const refreshed = deferred<Response>();
    const started = deferred<void>();
    const fetch = vi.fn((url: string) => {
      if (url.endsWith("/auth/refresh")) {
        started.resolve();
        return refreshed.promise;
      }
      return Promise.resolve(response(401));
    });
    vi.stubGlobal("fetch", fetch);
    const pending = api.listUsers("", 1);
    await started.promise;
    signIn("session-b", "account-b");
    refreshed.resolve(refreshResponse());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(mode === "proactive" ? 1 : 2);
    expect(shared.useAuthStore.getState().accessToken).toBe("access-session-b");
    expect(api.takeSessionExpired()).toBe(false);
  });

  it.each([200, 401, 403, "network"] as const)("重试的 %s 结果也须拒绝旧身份", async (outcome) => {
    const retried = deferred<Response>();
    const started = deferred<void>();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(refreshResponse())
      .mockImplementationOnce(() => {
        started.resolve();
        return retried.promise;
      });
    vi.stubGlobal("fetch", fetch);
    const pending = api.listUsers("", 1);
    await started.promise;
    signIn("session-b", "account-b");
    if (outcome === "network") retried.reject(new TypeError("network unavailable"));
    else retried.resolve(response(outcome));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(shared.useAuthStore.getState().isAuthenticated).toBe(true);
    expect(api.takeSessionExpired()).toBe(false);
  });

  it("响应体解析期间换号也不能交付旧数据", async () => {
    const body = deferred<unknown>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        json: () => {
          started.resolve();
          return body.promise;
        },
      }),
    );
    const pending = api.listUsers("", 1);
    await started.promise;
    signIn("session-b", "account-b");
    body.resolve({ code: 0, data: [{ id: "result-a" }], total: 37 });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each(["proactive", "401"])("同一登录的 %s 刷新保留身份和分页 total", async (mode) => {
    if (mode === "proactive") shared.useAuthStore.setState({ expiresAt: 0 });
    const fetch = vi.fn();
    if (mode === "401") fetch.mockResolvedValueOnce(response(401));
    fetch.mockResolvedValueOnce(refreshResponse()).mockResolvedValueOnce(response());
    vi.stubGlobal("fetch", fetch);
    await expect(api.listUsers("", 1)).resolves.toEqual({ list: [{ id: "result-a" }], total: 37 });
    expect(shared.useAuthStore.getState().sessionId).toBe("session-a");
    expect(fetch.mock.lastCall?.[1].headers.Authorization).toBe("Bearer renewed-a");
    expect(api.takeSessionExpired()).toBe(false);
  });

  it("当前登录重试仍 401 时清登录且保留 ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response(401))
        .mockResolvedValueOnce(refreshResponse())
        .mockResolvedValueOnce(response(401)),
    );
    await expect(api.listUsers("", 1)).rejects.toMatchObject({ name: "ApiError", code: 401 });
    expect(shared.useAuthStore.getState().isAuthenticated).toBe(false);
    expect(api.takeSessionExpired()).toBe(true);
  });

  it.each([200, 401, 403, "network"] as const)(
    "共享存储已换号时，写出口的 %s 回调也不能交付",
    async (outcome) => {
      shared.useAuthStore.setState({ refreshToken: null });
      const pendingResponse = deferred<Response>();
      const started = deferred<void>();
      const fetch = vi.fn(() => {
        started.resolve();
        return pendingResponse.promise;
      });
      vi.stubGlobal("fetch", fetch);
      const pending = api.banUser("target-user");
      await started.promise;
      const persisted = JSON.parse(localStorage.getItem("yuanchat-auth")!);
      persisted.state.sessionId = "session-b";
      persisted.state.accessToken = "access-session-b";
      const newLogin = JSON.stringify(persisted);
      localStorage.setItem("yuanchat-auth", newLogin);
      if (outcome === "network") pendingResponse.reject(new TypeError("network unavailable"));
      else pendingResponse.resolve(response(outcome));
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(localStorage.getItem("yuanchat-auth")).toBe(newLogin);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(api.takeSessionExpired()).toBe(false);
    },
  );
});
