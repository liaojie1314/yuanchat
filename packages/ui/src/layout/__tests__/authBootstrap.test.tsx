/** 真实布局初始化后，旧会话的写请求不能借新账号凭据重试。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { apiPut, chatSocket } from "@yuanchat/shared";
import { useChatBootstrap } from "@yuanchat/shared/hooks/useChatBootstrap";
import { useAuthStore } from "@yuanchat/shared/store/authStore";
import { useContactStore } from "@yuanchat/shared/store/contactStore";
import { useConversationStore } from "@yuanchat/shared/store/conversationStore";
import { readyUiVault, closeUiVault } from "../../__tests__/vaultFixture";

// 外部在线快照与连接不参与会话身份接线，保留真实 Hook、认证 Store 和 REST 客户端。
vi.mock("@yuanchat/shared/api/presence", () => ({ fetchPresence: async () => [] }));

/** 固定网络完成顺序，让换号发生在旧请求发出之后。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 真实响应解析经过 HTTP 状态与业务信封。 */
function response(status: number, data: unknown): Response {
  return new Response(JSON.stringify({ code: status === 200 ? 0 : status, data }), { status });
}

beforeEach(async () => {
  await readyUiVault("account-a", "session-a");
  vi.stubEnv("VITE_ENABLE_MOCK", "false");
  useAuthStore.setState({
    user: { id: "account-a", nickname: "A" },
    sessionId: "session-a",
    accessToken: "token-a",
    refreshToken: "refresh-a",
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
  vi.spyOn(useConversationStore.getState(), "loadConversations").mockResolvedValue();
  vi.spyOn(useContactStore.getState(), "loadRequests").mockResolvedValue();
  vi.spyOn(chatSocket, "connect").mockImplementation(() => {});
  vi.spyOn(chatSocket, "disconnect").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  closeUiVault();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("聊天初始化保留 REST 会话保护，A 的迟到 401 不刷新或修改 B", async () => {
  renderHook(() => useChatBootstrap());
  await waitFor(() => expect(chatSocket.connect).toHaveBeenCalled());
  const started = deferred<void>();
  const stale = deferred<Response>();
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(() => {
      started.resolve();
      return stale.promise;
    })
    .mockImplementation(async () =>
      response(200, {
        access_token: "renewed-b",
        refresh_token: "renewed-refresh-b",
        expires_in: 900,
      }),
    );
  vi.stubGlobal("fetch", fetchMock);
  const pending = apiPut("/api/v1/users/me", { nickname: "A 的迟到修改" });
  await started.promise;
  useAuthStore.setState({
    user: { id: "account-b", nickname: "B" },
    sessionId: "session-b",
    accessToken: "token-b",
    refreshToken: "refresh-b",
  });
  stale.resolve(response(401, null));

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(useAuthStore.getState().accessToken).toBe("token-b");
});
