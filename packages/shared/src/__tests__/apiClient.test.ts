/**
 * api/client 响应解析单元测试
 *
 * 覆盖 204 空响应体分支与非 204 错误响应分支：
 * 前者必须直接返回 undefined（后端 c.Status(204) 没有 body，解析 JSON 会抛 SyntaxError），
 * 后者必须照旧解析信封并抛 ApiError —— 两条一起才能证明 204 短路没有把错误响应吞掉。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { ApiError, apiGet, apiPost, request, setTokenProvider } from "../api/client";
import { deleteFriend, unblockUser } from "../api/contacts";
import { setRefreshHandler } from "../api/tokenManager";

/** 固定异步边界，复现请求、换号和刷新完成之间的顺序。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** fetch 成功返回 HTTP 响应，业务状态仍由客户端解析信封。 */
function envelope(status: number, data: unknown = null): Response {
  return new Response(
    JSON.stringify({ code: status === 200 ? 0 : status, message: "fixture", data }),
    { status },
  );
}

beforeEach(() => {
  setTokenProvider(() => null);
  setRefreshHandler(null);
});

afterEach(() => {
  setTokenProvider(() => null);
  setRefreshHandler(null);
  vi.unstubAllGlobals();
});

/** 模拟一次 204 响应：无 body，`res.json()` 与浏览器一致地抛 SyntaxError */
function mockNoContentOnce() {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      status: 204,
      json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
    }),
  );
}

/** 模拟一次带信封的响应（成功或失败都走这里） */
function mockEnvelopeOnce(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status, json: () => Promise.resolve(body) }));
}

describe("doFetch 的 204 处理", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("认证请求强制禁用 HTTP 磁盘缓存，调用方不能改回 force-cache", async () => {
    mockEnvelopeOnce(200, { code: 0, data: { id: "u1" } });
    await request("/api/v1/users/me", { method: "GET", cache: "force-cache" });
    expect(vi.mocked(fetch).mock.lastCall?.[1]?.cache).toBe("no-store");
  });

  it("204 空响应体返回 undefined 而不抛错", async () => {
    mockNoContentOnce();
    await expect(apiPost<void>("/api/v1/auth/logout", {})).resolves.toBeUndefined();
  });

  it("非 204 的错误响应仍解析信封并抛 ApiError（code 为 number）", async () => {
    mockEnvelopeOnce(400, { code: 400, message: "validation.passwordDigit" });
    const err = await apiGet<unknown>("/api/v1/users/me").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe(400);
    expect(typeof (err as ApiError).code).toBe("number");
    expect((err as ApiError).message).toBe("validation.passwordDigit");
  });

  it("429 限流响应仍抛 ApiError 而不被 204 短路吞掉", async () => {
    mockEnvelopeOnce(429, { code: 429, message: "rate limit exceeded, please try again later" });
    await expect(
      apiPost<void>("/api/v1/auth/password/otp", { account: "a@example.com" }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("200 正常响应照旧返回 data", async () => {
    mockEnvelopeOnce(200, { code: 0, message: "ok", data: { id: "u1" } });
    await expect(apiGet<{ id: string }>("/api/v1/users/u1")).resolves.toEqual({ id: "u1" });
  });
});

describe("既有 204 端点的调用方", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("deleteFriend 打 204 端点时正常完成", async () => {
    mockNoContentOnce();
    await expect(deleteFriend("u1")).resolves.toBeUndefined();
  });

  it("unblockUser 打 204 端点时正常完成", async () => {
    mockNoContentOnce();
    await expect(unblockUser("u1")).resolves.toBeUndefined();
  });
});

describe("REST 请求的登录会话归属", () => {
  let currentSession: string | null;
  let currentToken: string | null;

  beforeEach(() => {
    currentSession = "session-a";
    currentToken = "token-a";
    setTokenProvider(
      () => currentToken,
      () => currentSession,
    );
  });

  /** 用户重新登录，即使同一账号也拥有另一会话。 */
  function switchSession() {
    currentSession = "session-b";
    currentToken = "token-b";
  }

  it("A 请求迟到 401 时不刷新 B，也不以 B 令牌重试", async () => {
    const response = deferred<Response>();
    const started = deferred<void>();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
      })
      .mockResolvedValue(envelope(200, { owner: "b" }));
    vi.stubGlobal("fetch", fetchMock);
    const refresh = vi.fn().mockResolvedValue("token-b-refreshed");
    setRefreshHandler({ getExpiresAt: () => null, refresh });
    const pending = apiGet("/api/v1/users/me");
    await started.promise;
    switchSession();
    response.resolve(envelope(401));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(refresh).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("A 等待前置刷新期间切换到 B 后不发送旧请求", async () => {
    const refreshing = deferred<string>();
    const refresh = vi.fn(() => refreshing.promise);
    setRefreshHandler({ getExpiresAt: () => 0, refresh });
    const fetchMock = vi.fn().mockResolvedValue(envelope(200, { owner: "b" }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = apiPost("/api/v1/users/me", { nickname: "a-profile" });
    expect(refresh).toHaveBeenCalledTimes(1);
    switchSession();
    refreshing.resolve("token-b");

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("A 的 401 兜底刷新尚未完成就切 B 时不重试", async () => {
    const refreshing = deferred<string>();
    const started = deferred<void>();
    const refresh = vi.fn(() => {
      started.resolve();
      return refreshing.promise;
    });
    setRefreshHandler({ getExpiresAt: () => null, refresh });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(envelope(401))
      .mockResolvedValue(envelope(200, { owner: "b" }));
    vi.stubGlobal("fetch", fetchMock);
    const pending = apiGet("/api/v1/users/me");
    await started.promise;
    switchSession();
    refreshing.resolve("token-b");

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["switch", "logout"])("A 成功响应迟到时不交给已改变的登录态：%s", async (change) => {
    const response = deferred<Response>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        started.resolve();
        return response.promise;
      }),
    );
    const pending = apiGet("/api/v1/users/me");
    await started.promise;
    if (change === "switch") switchSession();
    else {
      currentSession = null;
      currentToken = null;
    }
    response.resolve(envelope(200, { owner: "a" }));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("响应体解析期间换号仍丢弃 A 的结果", async () => {
    const body = deferred<unknown>();
    const started = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        json: () => {
          started.resolve();
          return body.promise;
        },
      }),
    );
    const pending = apiGet("/api/v1/users/me");
    await started.promise;
    switchSession();
    body.resolve({ code: 0, message: "ok", data: { owner: "a" } });

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([200, 401, 403])("重试的 %s 响应迟到时也不交给 B", async (status) => {
    const retried = deferred<Response>();
    const started = deferred<void>();
    setRefreshHandler({ getExpiresAt: () => null, refresh: async () => "renewed-a" });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(envelope(401))
      .mockImplementationOnce(() => {
        started.resolve();
        return retried.promise;
      });
    vi.stubGlobal("fetch", fetchMock);
    const pending = apiGet("/api/v1/users/me");
    await started.promise;
    switchSession();
    retried.resolve(envelope(status, { owner: "a" }));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["proactive", "401"])("同一登录内的 %s 刷新照常使用新令牌完成请求", async (mode) => {
    const refresh = vi.fn(async () => {
      currentToken = "renewed-a";
      return currentToken;
    });
    setRefreshHandler({ getExpiresAt: () => (mode === "proactive" ? 0 : null), refresh });
    const fetchMock = vi.fn();
    if (mode === "401") fetchMock.mockResolvedValueOnce(envelope(401));
    fetchMock.mockResolvedValue(envelope(200, { owner: "a" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiGet("/api/v1/users/me")).resolves.toEqual({ owner: "a" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe("Bearer renewed-a");
  });

  it.each(["login", "register"])("匿名 %s 请求正常完成且不尝试刷新", async (entry) => {
    currentSession = null;
    currentToken = null;
    const refresh = vi.fn();
    setRefreshHandler({ getExpiresAt: () => 0, refresh });
    const fetchMock = vi.fn().mockResolvedValue(envelope(200, { access_token: "new-token" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiPost("/api/v1/auth/" + entry, {})).resolves.toEqual({
      access_token: "new-token",
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBeUndefined();
  });

  it("只有 token provider 的既有接线仍允许同一登录刷新", async () => {
    setTokenProvider(() => currentToken);
    setRefreshHandler({
      getExpiresAt: () => 0,
      refresh: async () => {
        currentToken = "renewed-a";
        return currentToken;
      },
    });
    mockEnvelopeOnce(200, { code: 0, message: "ok", data: { owner: "a" } });

    await expect(apiGet("/api/v1/users/me")).resolves.toEqual({ owner: "a" });
  });
});
