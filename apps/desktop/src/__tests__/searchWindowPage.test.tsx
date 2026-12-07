/**
 * SearchWindowPage 桥接测试 —— 把「选中必关窗」钉死。
 *
 * 用户实测踩过的坑：搜索窗口选中条目后主窗口跳了，搜索窗口却还开着。
 * 链路上每一环都可能在真机才暴露（emit 与 close 的时序、emit 失败被 catch
 * 吞掉后忘关窗），所以这里全程 mock `@tauri-apps/api/event` 与
 * `@tauri-apps/api/window`，从组件交互一路钉到 emit/close 的调用形状：
 *   1. Enter 选中 → 先 emit("search:navigate", payload) 再 close；
 *   2. emit 抛错（非 Tauri / 无桥）也必须照常 close；
 *   3. 标题栏关闭按钮 → close（不 emit）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import {
  useAuthStore,
  useConversationStore,
  useContactStore,
  useThemeStore,
} from "@yuanchat/shared";
// 模块转换属于测试装配，不能占用首个交互用例的超时预算。
import { SearchWindowPage } from "../pages/SearchWindowPage";

const emit = vi.fn().mockResolvedValue(undefined);
const close = vi.fn().mockResolvedValue(undefined);
const listen = vi.fn().mockResolvedValue(() => {});
const emitTo = vi.fn().mockResolvedValue(undefined);

// 本组独立钉搜索交互桥；真实主窗许可/撤销由vaultWindowAccess回归验证。
vi.mock("../vault/windowAccess", () => ({
  useVaultWindowAccess: () => ({ allowed: true, nonce: "fixture", isAllowed: () => true }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: (...args: unknown[]) => emit(...args),
  listen: (...args: unknown[]) => listen(...args),
  emitTo: (...args: unknown[]) => emitTo(...args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ isAuthenticated: true, user: { id: "search-user", nickname: "甲" } });
  useConversationStore.setState({
    conversations: [],
    loadConversations: vi.fn().mockResolvedValue(undefined),
  });
  useContactStore.setState({ loadFriends: vi.fn().mockResolvedValue(undefined) });
});

async function mountPage(url = "/search-window") {
  render(
    <MemoryRouter initialEntries={[url]}>
      <SearchWindowPage />
    </MemoryRouter>,
  );
}

describe("SearchWindowPage 跨窗口导航桥", () => {
  it("同步皮肤时同时更新暗色 class 与颜色变量，未知皮肤不覆盖现有主题", async () => {
    useThemeStore.getState().setSkin("yuan-light");
    await mountPage("/search-window?conversation_id=c1");
    await waitFor(() => expect(emitTo).toHaveBeenCalledWith("main", "search:ready"));
    const receive = listen.mock.calls.find(([event]) => event === "search:scope")![1];
    act(() =>
      receive({ payload: { conversationId: "c1", skinId: "yuan-dark", windowNonce: "fixture" } }),
    );
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--md-sys-color-surface")).toBe(
      useThemeStore.getState().getCurrentScheme().surface,
    );
    act(() =>
      receive({
        payload: { conversationId: "c1", skinId: "unknown-skin", windowNonce: "fixture" },
      }),
    );
    expect(useThemeStore.getState().skinId).toBe("yuan-dark");
    act(() =>
      receive({ payload: { conversationId: "c1", skinId: "yuan-light", windowNonce: "fixture" } }),
    );
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("首次 URL 范围传进 Host，scope 事件能切回全局动作", async () => {
    await mountPage("/search-window?conversation_id=c1");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    await waitFor(() =>
      expect(listen).toHaveBeenCalledWith("search:scope", expect.any(Function), expect.anything()),
    );
    const receive = listen.mock.calls.find(([event]) => event === "search:scope")![1];
    act(() => receive({ payload: { conversationId: null, windowNonce: "fixture" } }));
    expect(screen.getAllByRole("option").length).toBeGreaterThan(0);
    act(() => receive({ payload: { conversationId: "c2", windowNonce: "fixture" } }));
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(emitTo).toHaveBeenCalledWith("main", "search:ready");
  });
  it("选中条目 → 先 emit search:navigate 再关窗（选中必关窗）", async () => {
    await mountPage();
    // 第一个动作是 new-group → 主窗口跳 /chat?new=group
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      "search:navigate",
      expect.objectContaining({ userId: "search-user", path: "/chat?new=group" }),
    );
  });

  it("emit 失败不阻断关窗：导航没落地顶多白选一次，窗口不能残留", async () => {
    emit.mockRejectedValueOnce(new Error("no bridge (browser dev)"));
    await mountPage();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it("Escape 关窗但不 emit（没有选中就没有导航）", async () => {
    await mountPage();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(emit).not.toHaveBeenCalled();
  });

  it("标题栏关闭按钮 → 只关窗、不 emit", async () => {
    await mountPage();
    fireEvent.click(screen.getByRole("button", { name: /关闭搜索|Close search/i }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(emit).not.toHaveBeenCalled();
  });
});
