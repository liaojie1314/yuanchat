/**
 * applyConversationSetting 单测：乐观更新 / 失败回滚 / mock 跳过
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { applyConversationSetting } from "../conversationSettings";
import { useConversationStore } from "../store/conversationStore";
import { useToastStore } from "../store/toastStore";
import { useAuthStore } from "../store/authStore";
import { getConversation, putConversations } from "../localdb/conversations";
import { defaultVaultRuntime } from "../vault/runtime";
import type { VaultContext } from "../vault/types";
import { deferred, makeTestVault } from "../vault/__tests__/fixtures";
import { closeStoreFixture, openStoreFixture } from "../vault/__tests__/storeFixtures";

vi.mock("../api/chat", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../api/chat")>();
  return { ...mod, updateConversationSettings: vi.fn() };
});
vi.mock("../hooks/useChatBootstrap", () => ({ isMockEnabled: vi.fn(() => false) }));

import { updateConversationSettings } from "../api/chat";
import { isMockEnabled } from "../hooks/useChatBootstrap";

const CONV = {
  id: "c1",
  type: "private" as const,
  name: "张三",
  unreadCount: 0,
  isMuted: false,
  isPinned: false,
};
let ctx: VaultContext;

beforeEach(async () => {
  ctx = await openStoreFixture([], "settings-self");
  useAuthStore.setState({
    user: { id: ctx.userId, nickname: "Test" },
    sessionId: ctx.sessionId,
    accessToken: "settings-token",
    isAuthenticated: true,
  });
  await putConversations(ctx, [
    { id: CONV.id, dto: CONV, maxSeq: 0, clearedBeforeSeq: 0, updatedAt: 1000 },
  ]);
  vi.mocked(updateConversationSettings).mockReset();
  vi.mocked(isMockEnabled).mockReturnValue(false);
  useConversationStore.setState({ conversations: [{ ...CONV }], activeId: null });
  useToastStore.setState({ toasts: [] });
});
afterEach(closeStoreFixture);

describe("applyConversationSetting", () => {
  it("optimistically pins with local pinnedAt and calls API", async () => {
    const entered = deferred<void>();
    const response = deferred<Awaited<ReturnType<typeof updateConversationSettings>>>();
    let observed: typeof CONV | undefined;
    vi.mocked(updateConversationSettings).mockImplementation(() => {
      observed = useConversationStore.getState().conversations[0] as typeof CONV;
      entered.resolve();
      return response.promise;
    });
    const p = applyConversationSetting("c1", { isPinned: true });
    await entered.promise;
    // 乐观反馈必须先受保护提交，不能让 REST 成功掩盖尚未落盘的投影。
    expect(observed?.isPinned).toBe(true);
    expect(useConversationStore.getState().conversations[0].pinnedAt).toBeTruthy();
    expect((await getConversation(ctx, "c1"))?.dto).toMatchObject({ isPinned: true });
    response.resolve({
      is_pinned: true,
      pinned_at: "2026-07-31T09:00:00+08:00",
      is_muted: false,
    });
    await p;
    expect(updateConversationSettings).toHaveBeenCalledWith("c1", { is_pinned: true });
  });

  it("旧账号设置请求失败不能回滚同名新会话或弹旧错误提示", async () => {
    const entered = deferred<void>();
    let reject!: (reason: Error) => void;
    vi.mocked(updateConversationSettings).mockImplementation(() => {
      entered.resolve();
      return new Promise((_resolve, fail) => {
        reject = fail;
      });
    });
    const pending = applyConversationSetting("c1", { isMuted: true });
    await entered.promise;
    expect(useConversationStore.getState().conversations[0].isMuted).toBe(true);
    defaultVaultRuntime.close();
    const fresh = await makeTestVault({
      runtime: defaultVaultRuntime,
      userId: "other",
      sessionId: "session-b",
    });
    const sentinel = { ...CONV, name: "New account sentinel", isMuted: true, isPinned: true };
    await putConversations(fresh, [
      { id: "c1", dto: sentinel, maxSeq: 0, clearedBeforeSeq: 0, updatedAt: 1000 },
    ]);
    useAuthStore.setState({
      user: { id: fresh.userId, nickname: "Other" },
      sessionId: fresh.sessionId,
      accessToken: "other-token",
    });
    useConversationStore.setState({ conversations: [sentinel] });
    reject(new Error("old request failed"));
    await pending;
    expect(useConversationStore.getState().conversations).toEqual([sentinel]);
    expect((await getConversation(fresh, "c1"))?.dto).toEqual(sentinel);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("reverts and toasts on API failure", async () => {
    vi.mocked(updateConversationSettings).mockRejectedValue(new Error("boom"));
    await applyConversationSetting("c1", { isMuted: true });
    const conv = useConversationStore.getState().conversations[0];
    expect(conv.isMuted).toBe(false); // 已回滚
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0].kind).toBe("error");
  });

  it("skips API entirely in mock mode", async () => {
    vi.mocked(isMockEnabled).mockReturnValue(true);
    await applyConversationSetting("c1", { isPinned: true });
    expect(useConversationStore.getState().conversations[0].isPinned).toBe(true);
    expect(updateConversationSettings).not.toHaveBeenCalled();
  });

  it("no-ops on unknown conversation", async () => {
    await applyConversationSetting("nope", { isPinned: true });
    expect(updateConversationSettings).not.toHaveBeenCalled();
  });
});
