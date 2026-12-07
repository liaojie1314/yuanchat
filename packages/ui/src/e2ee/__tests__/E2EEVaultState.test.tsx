/** 端到端加密界面的解锁快照、异步操作和迟到结果回归。 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi, UseBoundStore } from "zustand";
import { useAuthStore } from "@yuanchat/shared";
import i18n from "@yuanchat/design-system/i18n";
import type { VaultContext } from "@yuanchat/shared";
import type { VaultState } from "@yuanchat/shared";
import { E2EESection } from "../E2EESection";
import { E2EEIndicator } from "../E2EEIndicator";
import { SafetyNumberDialog } from "../SafetyNumberDialog";

type TestVaultState = VaultState;

const calls = vi.hoisted(() => ({
  isEnabled: vi.fn(),
  hasSession: vi.fn(),
  enableE2EE: vi.fn(),
  disableE2EE: vi.fn(),
  createBackup: vi.fn(),
  restoreBackup: vi.fn(),
  hasRemoteBackup: vi.fn(),
  computeSafetyNumber: vi.fn(),
  resetSession: vi.fn(),
  refreshE2EE: vi.fn(),
  showToast: vi.fn(),
  store: undefined as unknown as UseBoundStore<StoreApi<TestVaultState>>,
}));

vi.mock("@yuanchat/shared", async (original) => {
  const { create } = await import("zustand");
  calls.store = create<TestVaultState>()(() => ({
    snapshot: { phase: "locked" },
    native: false,
    busy: false,
    sources: [],
    error: undefined,
    e2eeEnabled: null,
    sessionPeers: [],
    prepare: vi.fn().mockResolvedValue(undefined),
    open: vi.fn().mockResolvedValue(undefined),
    lock: vi.fn().mockResolvedValue(undefined),
    changePassword: vi.fn().mockResolvedValue(undefined),
    refreshE2EE: calls.refreshE2EE,
  }));
  const mod = await original<typeof import("@yuanchat/shared")>();
  return { ...mod, ...calls, useVaultStore: calls.store };
});

const context: VaultContext = {
  serverScope: "0".repeat(64),
  userId: "self-a",
  vaultId: "1".repeat(32),
  sessionId: "session-a",
  runtimeEpoch: 1,
  projectionEpoch: 1,
  lockEpoch: 0,
};

/** 迟到请求由测试手动交付，避免真实网络或密码学开销遮住界面时序。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const mock of [
    calls.hasRemoteBackup,
    calls.computeSafetyNumber,
    calls.resetSession,
    calls.disableE2EE,
    calls.refreshE2EE,
  ])
    mock.mockReset();
  calls.store.setState({
    snapshot: { phase: "ready", context },
    e2eeEnabled: true,
    sessionPeers: [],
    busy: false,
    error: undefined,
  });
  calls.isEnabled.mockReturnValue(true);
  calls.hasSession.mockReturnValue(false);
  calls.hasRemoteBackup.mockResolvedValue(false);
  calls.enableE2EE.mockResolvedValue(undefined);
  calls.disableE2EE.mockResolvedValue(undefined);
  calls.refreshE2EE.mockResolvedValue(undefined);
  calls.computeSafetyNumber.mockResolvedValue("1".repeat(60));
  calls.resetSession.mockResolvedValue(undefined);
  useAuthStore.setState({
    user: { id: context.userId, nickname: "Test" } as NonNullable<
      ReturnType<typeof useAuthStore.getState>["user"]
    >,
    sessionId: context.sessionId,
    accessToken: "ui-test-token",
    isAuthenticated: true,
  });
});
afterEach(cleanup);

describe("端到端加密快照", () => {
  it("同账号新登录不能沿用旧保险库状态显示安全锁或查询备份", () => {
    useAuthStore.setState({ sessionId: "new-session" });
    calls.store.setState({ sessionPeers: ["peer-a"] });
    render(
      <>
        <E2EEIndicator selfId="self-a" peerId="peer-a" />
        <E2EESection />
      </>,
    );
    expect(screen.queryByRole("button", { name: i18n.t("e2ee.secured") })).toBeNull();
    expect(screen.queryByText(i18n.t("e2ee.enabledDesc"))).toBeNull();
    expect(calls.hasRemoteBackup).not.toHaveBeenCalled();
  });

  it("缺少本人和保险库上下文时不能显示安全锁", () => {
    calls.store.setState({
      snapshot: { phase: "ready" },
      e2eeEnabled: true,
      sessionPeers: ["peer-a"],
    });
    render(<E2EEIndicator peerId="peer-a" />);
    expect(screen.queryByRole("button", { name: i18n.t("e2ee.secured") })).toBeNull();
  });
  it("锁定后不能用旧启用状态显示安全锁或查询备份", () => {
    calls.hasSession.mockReturnValue(true);
    calls.store.setState({ snapshot: { phase: "locked" }, e2eeEnabled: null });
    render(
      <>
        <E2EEIndicator selfId="self-a" peerId="peer-a" />
        <E2EESection />
      </>,
    );
    expect(screen.queryByRole("button", { name: i18n.t("e2ee.secured") })).toBeNull();
    expect(screen.queryByText(i18n.t("e2ee.disabledDesc"))).toBeNull();
    expect(calls.hasRemoteBackup).not.toHaveBeenCalled();
  });

  it("同一对端的已提交会话快照变化立即由待建立变为已加密", () => {
    render(<E2EEIndicator selfId="self-a" peerId="peer-a" />);
    expect(screen.getByRole("button", { name: i18n.t("e2ee.pending") })).toBeInTheDocument();
    act(() => calls.store.setState({ sessionPeers: ["peer-a"] }));
    expect(screen.getByRole("button", { name: i18n.t("e2ee.secured") })).toBeInTheDocument();
  });

  it("启用快照未加载时不冒充关闭，也不提供开关操作", () => {
    calls.store.setState({ e2eeEnabled: null });
    render(<E2EESection />);
    expect(screen.queryByText(i18n.t("e2ee.disabledDesc"))).toBeNull();
    expect(screen.queryByRole("button", { name: i18n.t("push.enable") })).toBeNull();
    expect(screen.getByText(i18n.t("common.loading"))).toBeInTheDocument();
  });

  it("关闭必须等待受保护操作及快照刷新完成", async () => {
    const pending = deferred<void>();
    calls.disableE2EE.mockReturnValueOnce(pending.promise);
    calls.refreshE2EE.mockImplementationOnce(async () =>
      calls.store.setState({ e2eeEnabled: false }),
    );
    render(<E2EESection />);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("push.disable") }));
    expect(screen.queryByText(i18n.t("e2ee.disabledDesc"))).toBeNull();
    expect(screen.getByRole("button", { name: i18n.t("push.disable") })).toBeDisabled();
    pending.resolve();
    await screen.findByText(i18n.t("e2ee.disabledDesc"));
    expect(calls.disableE2EE).toHaveBeenCalledWith(context);
  });

  it("备份检查失败显示可重试错误，不能变成无备份", async () => {
    calls.hasRemoteBackup.mockRejectedValueOnce(new Error("network"));
    render(<E2EESection />);
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("e2ee.backupCheckFailed"));
    expect(screen.queryByText(i18n.t("e2ee.noBackup"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("common.retry") }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("安全指纹异步归属", () => {
  const props = {
    selfId: "self-a",
    peerId: "peer-a",
    peerName: "Peer",
    open: true,
    onClose: () => {},
  };

  it("同账号新登录同步隐藏旧指纹，不能沿用旧上下文重新读取", async () => {
    render(<SafetyNumberDialog {...props} />);
    await screen.findAllByText("11111");
    act(() => useAuthStore.setState({ sessionId: "new-session" }));
    expect(screen.queryAllByText("11111")).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.computeSafetyNumber).toHaveBeenCalledTimes(1);
  });

  it("安全指纹支持模态焦点循环、Escape关闭与原焦点恢复", async () => {
    const launcher = document.createElement("button");
    document.body.append(launcher);
    launcher.focus();
    const close = vi.fn();
    const view = render(<SafetyNumberDialog {...props} onClose={close} />);
    try {
      await screen.findAllByText("11111");
      const closeButton = screen.getByRole("button", { name: i18n.t("common.close") });
      expect(closeButton).toHaveFocus();
      screen.getByRole("button", { name: i18n.t("common.ok") }).focus();
      fireEvent.keyDown(document, { key: "Tab" });
      expect(closeButton).toHaveFocus();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(close).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(launcher).toHaveFocus();
    } finally {
      view.unmount();
      launcher.remove();
    }
  });

  it("换对端开始读取时不保留上一人的数字", async () => {
    const later = deferred<string | null>();
    calls.computeSafetyNumber
      .mockResolvedValueOnce("1".repeat(60))
      .mockReturnValueOnce(later.promise);
    const view = render(<SafetyNumberDialog {...props} />);
    await screen.findAllByText("11111");
    view.rerender(<SafetyNumberDialog {...props} peerId="peer-b" />);
    expect(screen.queryAllByText("11111")).toHaveLength(0);
    later.resolve("2".repeat(60));
    await screen.findAllByText("22222");
  });

  it("旧对端迟到结果不能覆盖当前数字", async () => {
    const old = deferred<string | null>();
    calls.computeSafetyNumber
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce("2".repeat(60));
    const view = render(<SafetyNumberDialog {...props} />);
    view.rerender(<SafetyNumberDialog {...props} peerId="peer-b" />);
    await screen.findAllByText("22222");
    await act(async () => old.resolve("1".repeat(60)));
    expect(screen.queryAllByText("11111")).toHaveLength(0);
    expect(screen.getAllByText("22222")).toHaveLength(12);
  });

  it("锁定时不读取指纹，也不显示旧数字", async () => {
    calls.store.setState({ snapshot: { phase: "locked" }, e2eeEnabled: null });
    render(<SafetyNumberDialog {...props} />);
    await act(async () => {});
    expect(calls.computeSafetyNumber).not.toHaveBeenCalled();
    expect(screen.queryAllByText("11111")).toHaveLength(0);
  });

  it("重置尚未提交不能显示已重置", async () => {
    const pending = deferred<void>();
    calls.resetSession.mockReturnValueOnce(pending.promise);
    render(<SafetyNumberDialog {...props} />);
    await screen.findAllByText("11111");
    fireEvent.click(screen.getByRole("button", { name: i18n.t("e2ee.resetSession") }));
    expect(screen.queryByText(i18n.t("e2ee.sessionReset"))).toBeNull();
    pending.resolve();
    await screen.findByRole("button", { name: i18n.t("e2ee.sessionReset") });
    expect(calls.resetSession).toHaveBeenCalledWith(context, "peer-a");
  });

  it("有待发消息的重置拒绝保留当前状态并说明原因", async () => {
    const failure = Promise.reject({ code: "conflict" });
    void failure.catch(() => undefined);
    calls.resetSession.mockReturnValueOnce(failure);
    render(<SafetyNumberDialog {...props} />);
    await screen.findAllByText("11111");
    fireEvent.click(screen.getByRole("button", { name: i18n.t("e2ee.resetSession") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("e2ee.resetPending"));
    expect(screen.queryByText(i18n.t("e2ee.sessionReset"))).toBeNull();
  });
});
