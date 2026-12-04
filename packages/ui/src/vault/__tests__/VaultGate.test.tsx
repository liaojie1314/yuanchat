/** 保险库页面的身份隔离、密码边界和旧来源确认回归。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi, UseBoundStore } from "zustand";
import { MemoryRouter } from "react-router-dom";
import { useAuthStore } from "@yuanchat/shared";
import i18n from "@yuanchat/design-system/i18n";
import type { VaultState } from "@yuanchat/shared";
import type { VaultContext } from "@yuanchat/shared";
import { VaultGate } from "../VaultGate";
import { LocalVaultSection } from "../LocalVaultSection";

const external = vi.hoisted(() => ({
  prepare: vi.fn(),
  open: vi.fn(),
  lock: vi.fn(),
  changePassword: vi.fn(),
  logout: vi.fn(),
  store: undefined as unknown as UseBoundStore<StoreApi<VaultState>>,
}));
vi.mock("@yuanchat/shared", async (original) => {
  const { create } = await import("zustand");
  external.store = create<VaultState>()(() => ({
    snapshot: { phase: "locked" },
    native: false,
    busy: false,
    sources: [],
    error: undefined,
    e2eeEnabled: null,
    sessionPeers: [],
    prepare: external.prepare,
    open: external.open,
    lock: external.lock,
    changePassword: external.changePassword,
    refreshE2EE: vi.fn(),
  }));
  const mod = await original<typeof import("@yuanchat/shared")>();
  return { ...mod, useVaultStore: external.store };
});
const context: VaultContext = {
  serverScope: "0".repeat(64),
  userId: "user-a",
  vaultId: "1".repeat(32),
  sessionId: "session-a",
  runtimeEpoch: 1,
  projectionEpoch: 1,
  lockEpoch: 0,
};
const password = "  十二字符本地长口令安全  ";
const t = (key: string) => i18n.t(key);

/** 原生与存储异步边界由测试手动交付，页面仍使用真实 Zustand 和设计组件。 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function setupPassword(value = password, confirmation = value) {
  fireEvent.change(screen.getByLabelText(t("vault.password")), { target: { value } });
  fireEvent.change(screen.getByLabelText(t("vault.confirmPassword")), {
    target: { value: confirmation },
  });
}
function gate(initialPath = "/chat") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <VaultGate titleBar={<header>Desktop title</header>}>
        <main>Private chat</main>
      </VaultGate>
    </MemoryRouter>,
  );
}
beforeEach(() => {
  for (const mock of [
    external.prepare,
    external.open,
    external.lock,
    external.changePassword,
    external.logout,
  ])
    mock.mockReset().mockResolvedValue(undefined);
  external.store.setState({
    snapshot: { phase: "unconfigured" },
    native: false,
    busy: false,
    sources: [],
    error: undefined,
    e2eeEnabled: null,
    sessionPeers: [],
  });
  useAuthStore.setState({
    user: { id: "user-a", nickname: "Test" },
    sessionId: "session-a",
    accessToken: "token-a",
    isAuthenticated: true,
    logout: external.logout,
  });
});
afterEach(cleanup);

describe("保险库入口", () => {
  it("锁定阶段隔离聊天并保留标题栏与退出", () => {
    gate();
    expect(screen.queryByText("Private chat")).toBeNull();
    expect(screen.getByText("Desktop title")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: t("settings.logout") }));
    expect(external.logout).toHaveBeenCalledOnce();
  });
  it("只有当前账号与认证会话匹配的 ready 才挂正文", () => {
    external.store.setState({
      snapshot: { phase: "ready", context: { ...context, sessionId: "old-session" } },
    });
    gate();
    expect(screen.queryByText("Private chat")).toBeNull();
    act(() => external.store.setState({ snapshot: { phase: "ready", context } }));
    expect(screen.getByText("Private chat")).toBeInTheDocument();
    expect(screen.queryByText("Desktop title")).toBeNull();
  });
  it("同一认证会话手动锁定后不能重新触发自动准备", async () => {
    external.store.setState({ native: true, snapshot: { phase: "unconfigured" } });
    external.prepare.mockImplementation(async () =>
      external.store.setState({ snapshot: { phase: "ready", context } }),
    );
    gate();
    await waitFor(() => expect(external.prepare).toHaveBeenCalledOnce());
    act(() => external.store.setState({ snapshot: { phase: "locked" } }));
    await act(async () => {});
    expect(screen.queryByText("Private chat")).toBeNull();
    expect(external.prepare).toHaveBeenCalledOnce();
  });
  it("已解锁的相同身份重新挂入口时不重新打开保险库", () => {
    external.store.setState({ snapshot: { phase: "ready", context } });
    external.prepare.mockImplementation(async () =>
      external.store.setState({ snapshot: { phase: "locked" } }),
    );
    gate();
    expect(screen.getByText("Private chat")).toBeInTheDocument();
    expect(external.prepare).not.toHaveBeenCalled();
  });
  it("来源检查未完成时不显示密码或允许创建", () => {
    external.store.setState({ sources: null });
    gate();
    expect(screen.queryByLabelText(t("vault.password"))).toBeNull();
    expect(screen.queryByRole("button", { name: t("vault.setup") })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(t("vault.preparing"));
  });
  it("设置保留原始字符，等待实际 ready 才清密码并显示正文", async () => {
    external.open.mockImplementation(async () =>
      external.store.setState({ snapshot: { phase: "ready", context } }),
    );
    gate();
    setupPassword();
    fireEvent.click(screen.getByRole("button", { name: t("vault.setup") }));
    await screen.findByText("Private chat");
    expect(external.open).toHaveBeenCalledWith({
      password,
      decisions: [],
      oldWritersClosed: false,
    });
    act(() => external.store.setState({ snapshot: { phase: "locked" } }));
    expect(screen.getByLabelText(t("vault.password"))).toHaveValue("");
  });
  it.each([
    ["🔒".repeat(11), "🔒".repeat(11), "vault.passwordRule"],
    ["密".repeat(342), "密".repeat(342), "vault.passwordTooLong"],
    [password, password.trim(), "vault.passwordMismatch"],
  ])("拒绝不合规新密码并保留输入：%s", async (value, confirmation, error) => {
    gate();
    setupPassword(value, confirmation);
    fireEvent.click(screen.getByRole("button", { name: t("vault.setup") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t(error));
    expect(external.open).not.toHaveBeenCalled();
    expect(screen.getByLabelText(t("vault.password"))).toHaveValue(value);
  });
  it("解锁只需一个密码且失败保留输入和旧内容", async () => {
    external.store.setState({ snapshot: { phase: "locked" } });
    external.open.mockImplementation(async () => external.store.setState({ error: "corrupt" }));
    gate();
    expect(screen.queryByLabelText(t("vault.confirmPassword"))).toBeNull();
    fireEvent.change(screen.getByLabelText(t("vault.password")), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: t("vault.unlock") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("vault.error.corrupt"));
    expect(screen.getByLabelText(t("vault.password"))).toHaveValue("short");
    expect(external.open).toHaveBeenCalledWith({
      password: "short",
      decisions: [],
      oldWritersClosed: false,
    });
    expect(screen.queryByText("Private chat")).toBeNull();
  });
  it("迁移逐个确认归属和旧写者关闭，API 缓存只允许封存", async () => {
    external.store.setState({
      sources: [
        { id: "local", kind: "l1", records: 12, ownership: "unclaimed" },
        { id: "cache", kind: "api-cache", records: 3, ownership: "verified" },
      ],
    });
    gate("/settings?section=account");
    setupPassword();
    const submit = screen.getByRole("button", { name: t("vault.setup") });
    expect(submit).toBeDisabled();
    expect(screen.queryByRole("combobox")).toBeNull();
    const local = within(
      screen.getByRole("group", { name: i18n.t("vault.sources.l1", { count: 12 }) }),
    );
    const cache = within(
      screen.getByRole("group", { name: i18n.t("vault.sources.apiCache", { count: 3 }) }),
    );
    const importLocal = local.getByRole("radio", { name: t("vault.sources.import") });
    const archiveLocal = local.getByRole("radio", { name: t("vault.sources.archive") });
    const archiveCache = cache.getByRole("radio", { name: t("vault.sources.archive") });
    const writersClosed = screen.getByRole("checkbox", { name: t("vault.sources.writersClosed") });
    for (const control of [importLocal, archiveLocal, archiveCache, writersClosed]) {
      expect(control).not.toBeChecked();
      expect(control).toHaveClass("sr-only");
    }
    fireEvent.click(archiveLocal);
    fireEvent.click(importLocal);
    expect(archiveLocal).not.toBeChecked();
    expect(importLocal).toBeChecked();
    expect(cache.queryByRole("radio", { name: t("vault.sources.import") })).toBeNull();
    fireEvent.click(writersClosed);
    expect(submit).toBeDisabled();
    fireEvent.click(archiveCache);
    expect(submit).toBeEnabled();
    fireEvent.click(writersClosed);
    expect(submit).toBeDisabled();
    fireEvent.click(writersClosed);
    fireEvent.click(submit);
    await waitFor(() =>
      expect(external.open).toHaveBeenCalledWith({
        password,
        decisions: [
          { sourceId: "local", action: "import" },
          { sourceId: "cache", action: "archive" },
        ],
        oldWritersClosed: true,
      }),
    );
  });
  it("冲突来源不能覆盖或重新创建保险库", () => {
    external.store.setState({
      sources: [{ id: "conflict", kind: "e2ee-localStorage", records: 1, ownership: "conflict" }],
    });
    gate("/settings?section=account");
    expect(screen.getByRole("alert")).toHaveTextContent(t("vault.error.conflict"));
    expect(screen.getByRole("button", { name: t("vault.setup") })).toBeDisabled();
    expect(screen.queryByRole("radio")).toBeNull();
  });
  it("有旧来源时聊天只给设置入口，确认表单在账号与安全中打开", () => {
    external.store.setState({
      sources: [{ id: "local", kind: "l1", records: 1, ownership: "unclaimed" }],
    });
    gate();
    const settings = screen.getByRole("link", { name: t("vault.sources.openSettings") });
    expect(settings).toHaveAttribute("href", "/settings?section=account");
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("Private chat")).toBeNull();
    fireEvent.click(settings);
    expect(screen.getByText(t("settings.account"))).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: t("vault.sources.import") })).toBeInTheDocument();
    expect(screen.queryByText("Private chat")).toBeNull();
    expect(external.open).not.toHaveBeenCalled();
  });
  it("原生不可用提供重试且从不显示密码", async () => {
    external.store.setState({
      native: true,
      snapshot: { phase: "unavailable" },
      error: "unavailable",
      sources: null,
    });
    external.prepare
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async () =>
        external.store.setState({ error: undefined, snapshot: { phase: "ready", context } }),
      );
    gate();
    expect(screen.queryByLabelText(t("vault.password"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("common.retry") }));
    await screen.findByText("Private chat");
  });
  it.each(["migrating", "preparing"] as const)(
    "%s 中失败仍可带原密码重试，不能永远停在处理中",
    async (phase) => {
      external.store.setState({ snapshot: { phase }, error: "quota" });
      gate();
      expect(screen.getByRole("alert")).toHaveTextContent(t("vault.error.quota"));
      fireEvent.change(screen.getByLabelText(t("vault.password")), { target: { value: password } });
      fireEvent.click(screen.getByRole("button", { name: t("common.retry") }));
      await waitFor(() =>
        expect(external.open).toHaveBeenCalledWith({
          password,
          decisions: [],
          oldWritersClosed: false,
        }),
      );
      expect(screen.getByLabelText(t("vault.password"))).toHaveValue(password);
    },
  );
  it("输入法选字中的回车不能提交本地密码", async () => {
    gate();
    setupPassword();
    const input = screen.getByLabelText(t("vault.password"));
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.submit(input.closest("form")!);
    await act(async () => {});
    expect(external.open).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(external.open).toHaveBeenCalledOnce());
  });
  it("换认证会话清除旧密码和迁移选择", async () => {
    gate();
    setupPassword();
    act(() => useAuthStore.setState({ sessionId: "session-b" }));
    expect(screen.getByLabelText(t("vault.password"))).toHaveValue("");
    await waitFor(() => expect(external.prepare).toHaveBeenCalledTimes(2));
  });
});

describe("本地保护设置", () => {
  beforeEach(() => external.store.setState({ snapshot: { phase: "ready", context } }));
  it("Web 修改密码失败保留输入，真实成功才清除并显示完成", async () => {
    external.changePassword.mockImplementationOnce(async () =>
      external.store.setState({ error: "quota" }),
    );
    render(<LocalVaultSection />);
    fireEvent.click(screen.getByRole("button", { name: t("vault.changePassword") }));
    setupPassword();
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("vault.error.quota"));
    expect(screen.getByLabelText(t("vault.password"))).toHaveValue(password);
    external.changePassword.mockImplementationOnce(async () =>
      external.store.setState({ error: undefined }),
    );
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    expect(await screen.findByRole("status")).toHaveTextContent(t("vault.passwordChanged"));
    expect(screen.queryByLabelText(t("vault.password"))).toBeNull();
    expect(external.changePassword).toHaveBeenCalledWith(password);
  });
  it("改密码仍要求长密码和精确双输入", async () => {
    render(<LocalVaultSection />);
    fireEvent.click(screen.getByRole("button", { name: t("vault.changePassword") }));
    setupPassword(password, password.trim());
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("vault.passwordMismatch"));
    expect(external.changePassword).not.toHaveBeenCalled();
  });
  it("手动锁定先说明通话与搜索影响，取消不锁，确认等待完成", async () => {
    const pending = deferred();
    external.lock.mockImplementation(async () => {
      await pending.promise;
      external.store.setState({ snapshot: { phase: "locked" } });
    });
    render(<LocalVaultSection />);
    fireEvent.click(screen.getByRole("button", { name: t("vault.lock") }));
    expect(screen.getByRole("dialog")).toHaveTextContent(t("vault.lockImpact"));
    fireEvent.click(screen.getByRole("button", { name: t("common.cancel") }));
    expect(external.lock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("vault.lock") }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: t("vault.lock") }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: t("vault.lock") })).toBeDisabled();
    pending.resolve();
    await waitFor(() => expect(screen.queryByRole("button", { name: t("vault.lock") })).toBeNull());
  });
  it("原生只显示系统保护与锁定，不提供改密码", () => {
    external.store.setState({ native: true });
    render(<LocalVaultSection />);
    expect(screen.getByText(t("vault.nativeProtection"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t("vault.changePassword") })).toBeNull();
    expect(screen.getByRole("button", { name: t("vault.lock") })).toBeEnabled();
  });
});
