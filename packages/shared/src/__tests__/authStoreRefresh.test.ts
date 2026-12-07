/** 刷新失败只有明确认证拒绝才能注销；短暂离线保留会话并沿现有 REST/WS 重试恢复。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  vi.stubGlobal("window", {
    localStorage: storage,
    location: { reload: vi.fn() },
    addEventListener() {},
  });
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 使用实际 Store 注册实际令牌管理器与 REST 客户端，替代的只有网络。 */
async function session(expired = true) {
  const { useAuthStore } = await import("../store/authStore");
  const { ensureFreshToken } = await import("../api/tokenManager");
  const { apiGet } = await import("../api/client");
  useAuthStore.setState({
    user: { id: "account-a", nickname: "A" },
    sessionId: "session-a",
    accessToken: "access-a",
    refreshToken: "refresh-a",
    expiresAt: Date.now() + (expired ? -1 : 900_000),
    isAuthenticated: true,
  });
  return { store: useAuthStore, ensureFreshToken, apiGet };
}

/** 实际响应信封保留 HTTP 状态与业务码，不伪造 ApiError。 */
function errorResponse(code: number, status = code) {
  return Response.json({ code, message: "rejected", data: null }, { status });
}

it.each([
  ["空 data", {}],
  ["缺少 access", { refresh_token: "new-refresh", expires_in: 900 }],
  ["缺少 refresh", { access_token: "new-access", expires_in: 900 }],
  ["空 access", { access_token: "", refresh_token: "new-refresh", expires_in: 900 }],
  ["空 refresh", { access_token: "new-access", refresh_token: "", expires_in: 900 }],
  ["纯空白 access", { access_token: " \n\t ", refresh_token: "new-refresh", expires_in: 900 }],
  ["纯空白 refresh", { access_token: "new-access", refresh_token: " \n\t ", expires_in: 900 }],
  ["错误类型 access", { access_token: 123, refresh_token: "new-refresh", expires_in: 900 }],
  ["错误类型 refresh", { access_token: "new-access", refresh_token: null, expires_in: 900 }],
  ["缺少 expires", { access_token: "new-access", refresh_token: "new-refresh" }],
  ["空 expires", { access_token: "new-access", refresh_token: "new-refresh", expires_in: null }],
  [
    "错误类型 expires",
    { access_token: "new-access", refresh_token: "new-refresh", expires_in: "900" },
  ],
  ["零 expires", { access_token: "new-access", refresh_token: "new-refresh", expires_in: 0 }],
  ["负 expires", { access_token: "new-access", refresh_token: "new-refresh", expires_in: -1 }],
  [
    "溢出 expires",
    { access_token: "new-access", refresh_token: "new-refresh", expires_in: Number.MAX_VALUE },
  ],
])("成功信封 %s 不合法时保留原凭据，后续可在同会话重试", async (_name, data) => {
  const { store, ensureFreshToken } = await session();
  const before = store.getState();
  const fetch = vi.fn(async () => Response.json({ code: 0, data }));
  vi.stubGlobal("fetch", fetch);
  const renewed = await ensureFreshToken();
  expect(store.getState()).toMatchObject({
    sessionId: before.sessionId,
    accessToken: before.accessToken,
    refreshToken: before.refreshToken,
    expiresAt: before.expiresAt,
    isAuthenticated: true,
  });
  expect(renewed).toBeNull();
  fetch.mockImplementation(async () =>
    Response.json({
      code: 0,
      data: { access_token: "renewed-a", refresh_token: "renewed-refresh-a", expires_in: 900 },
    }),
  );
  expect(await ensureFreshToken()).toBe("renewed-a");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(store.getState()).toMatchObject({
    sessionId: before.sessionId,
    accessToken: "renewed-a",
    refreshToken: "renewed-refresh-a",
    isAuthenticated: true,
  });
  expect(Number.isFinite(store.getState().expiresAt)).toBe(true);
});

it.each(["network", "server", "json"] as const)(
  "%s 刷新暂时失败不清原会话或持久化凭据",
  async (failure) => {
    const { store, ensureFreshToken } = await session();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (failure === "network") throw new TypeError("Failed to fetch");
        return failure === "server"
          ? errorResponse(500)
          : new Response("truncated JSON", { status: 200 });
      }),
    );
    expect(await ensureFreshToken()).toBeNull();
    expect(store.getState()).toMatchObject({
      user: { id: "account-a" },
      sessionId: "session-a",
      accessToken: "access-a",
      refreshToken: "refresh-a",
      isAuthenticated: true,
    });
    expect(JSON.parse(localStorage.getItem("yuanchat-auth")!).state).toMatchObject({
      sessionId: "session-a",
      accessToken: "access-a",
      refreshToken: "refresh-a",
      isAuthenticated: true,
    });
  },
);

it("原 REST 401 后刷新网络失败仍保留会话，不能变成换号取消或注销", async () => {
  const { store, apiGet } = await session(false);
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/auth/refresh")) throw new TypeError("Failed to fetch");
    return errorResponse(401);
  });
  vi.stubGlobal("fetch", fetch);
  await expect(apiGet("/api/v1/users/me")).rejects.toMatchObject({ name: "ApiError", code: 401 });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(store.getState()).toMatchObject({
    sessionId: "session-a",
    accessToken: "access-a",
    refreshToken: "refresh-a",
    isAuthenticated: true,
  });
});

it.each([
  [401, 401],
  [40301, 403],
])("明确 refresh 拒绝 %i 清除当前原会话，原请求不得再用失效凭据重试", async (code, status) => {
  const { store, apiGet } = await session(false);
  const fetch = vi.fn(async (url: string) =>
    url.endsWith("/auth/refresh") ? errorResponse(code, status) : errorResponse(401),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(apiGet("/api/v1/users/me")).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(store.getState()).toMatchObject({
    user: null,
    sessionId: null,
    accessToken: null,
    refreshToken: null,
    isAuthenticated: false,
  });
});

it.each([
  [401, 401],
  [40301, 403],
])("旧 session 在途 refresh 拒绝 %i 不能注销新账号", async (code, status) => {
  const { store, ensureFreshToken } = await session();
  let finish!: (value: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>((resolve) => (finish = resolve))),
  );
  const refreshing = ensureFreshToken();
  store.setState({
    user: { id: "account-b", nickname: "B" },
    sessionId: "session-b",
    accessToken: "access-b",
    refreshToken: "refresh-b",
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
  finish(errorResponse(code, status));
  expect(await refreshing).toBeNull();
  expect(store.getState()).toMatchObject({
    user: { id: "account-b" },
    sessionId: "session-b",
    accessToken: "access-b",
    refreshToken: "refresh-b",
    isAuthenticated: true,
  });
});

it("网络恢复后同 session 可重新刷新，并发调用仍只发一次请求", async () => {
  const { store, ensureFreshToken } = await session();
  let reject!: (reason: unknown) => void;
  const fetch = vi.fn(() => new Promise<Response>((_resolve, failure) => (reject = failure)));
  vi.stubGlobal("fetch", fetch);
  const pending = [ensureFreshToken(), ensureFreshToken(), ensureFreshToken()];
  expect(fetch).toHaveBeenCalledTimes(1);
  reject(new TypeError("Failed to fetch"));
  expect(await Promise.all(pending)).toEqual([null, null, null]);
  expect(store.getState().isAuthenticated).toBe(true);

  fetch.mockImplementation(async () =>
    Response.json({
      code: 0,
      data: { access_token: "renewed-a", refresh_token: "renewed-refresh-a", expires_in: 900 },
    }),
  );
  expect(await Promise.all([ensureFreshToken(), ensureFreshToken(), ensureFreshToken()])).toEqual([
    "renewed-a",
    "renewed-a",
    "renewed-a",
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(store.getState()).toMatchObject({
    sessionId: "session-a",
    accessToken: "renewed-a",
    refreshToken: "renewed-refresh-a",
    isAuthenticated: true,
  });
});

it("合法刷新凭据只用 trim 判断非空，存储和返回仍保留服务器原字符", async () => {
  const { store, ensureFreshToken } = await session();
  const access = "  access-raw\t";
  const refresh = " refresh-raw ";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        code: 0,
        data: { access_token: access, refresh_token: refresh, expires_in: 60 },
      }),
    ),
  );
  expect(await ensureFreshToken()).toBe(access);
  expect(store.getState()).toMatchObject({
    sessionId: "session-a",
    accessToken: access,
    refreshToken: refresh,
    isAuthenticated: true,
  });
  expect(Number.isFinite(store.getState().expiresAt)).toBe(true);
  expect(JSON.parse(localStorage.getItem("yuanchat-auth")!).state).toMatchObject({
    accessToken: access,
    refreshToken: refresh,
  });
});
