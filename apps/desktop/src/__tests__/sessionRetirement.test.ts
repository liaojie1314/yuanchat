import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionRetirement } from "../auth/sessionRetirement";

const state = vi.hoisted(() => ({
  label: "main",
  reload: vi.fn(),
  close: vi.fn(),
  closeMedia: vi.fn(),
  handler: () => {},
}));
vi.mock("@yuanchat/shared", () => ({
  setSessionRetirementHandler: (handler: () => void) => {
    state.handler = handler;
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: state.label, close: state.close }),
}));
vi.mock("../nativeRtc", () => ({
  NativeRTCPeerConnection: { closeAll: state.closeMedia },
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.handler = state.reload;
  state.close.mockResolvedValue(undefined);
  state.closeMedia.mockResolvedValue(undefined);
  vi.stubGlobal("window", { location: { reload: state.reload } });
});
afterEach(() => vi.unstubAllGlobals());

describe("原生承载退役", () => {
  it("主窗口重载，不删除或关闭主窗口", () => {
    state.label = "main";
    installSessionRetirement();
    state.handler();
    expect(state.reload).toHaveBeenCalledTimes(1);
    expect(state.close).not.toHaveBeenCalled();
    expect(state.closeMedia).not.toHaveBeenCalled();
  });

  it.each(["search", "register", "login", "forgot-password"])(
    "%s 子窗口关闭，不重载旧 URL",
    async (label) => {
      state.label = label;
      installSessionRetirement();
      await state.handler();
      expect(state.close).toHaveBeenCalledTimes(1);
      expect(state.reload).not.toHaveBeenCalled();
      expect(state.closeMedia).not.toHaveBeenCalled();
    },
  );

  it("通话窗口等待原生媒体释放后才关闭，不重播旧拨号参数", async () => {
    state.label = "call";
    let released!: () => void;
    state.closeMedia.mockReturnValue(
      new Promise<void>((resolve) => {
        released = resolve;
      }),
    );
    installSessionRetirement();
    const retiring = state.handler();
    expect(state.closeMedia).toHaveBeenCalledTimes(1);
    expect(state.close).not.toHaveBeenCalled();
    released();
    await retiring;
    expect(state.close).toHaveBeenCalledTimes(1);
    expect(state.reload).not.toHaveBeenCalled();
  });

  it("关窗失败也不重载旧通话 URL，并记录错误", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    state.label = "call";
    state.close.mockRejectedValue(new Error("window unavailable"));
    installSessionRetirement();
    await state.handler();
    expect(state.closeMedia).toHaveBeenCalledTimes(1);
    expect(state.close).toHaveBeenCalledTimes(1);
    expect(state.reload).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
