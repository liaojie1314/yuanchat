import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useCloseAuthWindow, useOpenAuthWindow } from "../hooks/useTauriAuth";

const native = vi.hoisted(() => ({
  isTauri: vi.fn(),
  platform: vi.fn(),
  create: vi.fn(),
  getByLabel: vi.fn(),
  getCurrentWindow: vi.fn(),
  setSize: vi.fn(),
  setFocus: vi.fn(),
  center: vi.fn(),
  once: vi.fn(),
  emit: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: native.isTauri }));
vi.mock("@tauri-apps/plugin-os", () => ({ platform: native.platform }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = native.getByLabel;
    once = native.once;
    constructor(...args: unknown[]) {
      native.create(...args);
    }
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: native.getCurrentWindow,
  LogicalSize: class {
    constructor(
      public width: number,
      public height: number,
    ) {}
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: native.emit }));

function renderAuthHooks(initialRoute = "/login") {
  return renderHook(
    () => ({
      open: useOpenAuthWindow(),
      close: useCloseAuthWindow(),
      location: useLocation(),
      navigate: useNavigate(),
    }),
    {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={[initialRoute]}>{children}</MemoryRouter>
      ),
    },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  native.isTauri.mockReturnValue(true);
  native.platform.mockReturnValue("linux");
  native.getByLabel.mockResolvedValue(null);
  native.getCurrentWindow.mockReturnValue({ label: "register", close: native.close });
  native.once.mockResolvedValue(() => {});
  native.emit.mockResolvedValue(undefined);
  native.close.mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("认证入口平台导航", () => {
  describe.each(["android", "ios"])("%s 原生平台", (family) => {
    it.each(["/register", "/forgot-password"])("宽屏也在当前路由打开 %s", async (route) => {
      native.platform.mockReturnValue(family);
      vi.stubGlobal("innerWidth", 1280);
      const { result } = renderAuthHooks();

      await act(() => result.current.open(route, "Auth"));

      expect(result.current.location.pathname).toBe(route);
      expect(native.getByLabel).not.toHaveBeenCalled();
      expect(native.create).not.toHaveBeenCalled();
      await act(() => result.current.navigate(-1));
      expect(result.current.location.pathname).toBe("/login");
    });
  });

  it.each(["/register", "/forgot-password"])("浏览器同页打开 %s，不访问原生 API", async (route) => {
    native.isTauri.mockReturnValue(false);
    native.platform.mockImplementation(() => {
      throw new Error("No native platform in a browser");
    });
    const { result } = renderAuthHooks();

    await act(() => result.current.open(route, "Auth"));

    expect(result.current.location.pathname).toBe(route);
    expect(native.platform).not.toHaveBeenCalled();
    expect(native.getByLabel).not.toHaveBeenCalled();
    expect(native.create).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  describe.each(["linux", "macos", "windows"])("%s 桌面平台", (family) => {
    it.each([
      { route: "/register", title: "Register", height: 750 },
      { route: "/forgot-password", title: "Reset password", height: 640 },
    ])("窄屏仍以原参数创建 $route 独立窗口", async ({ route, title, height }) => {
      native.platform.mockReturnValue(family);
      vi.stubGlobal("innerWidth", 390);
      const { result } = renderAuthHooks();

      await act(() => result.current.open(route, title, 540, height));

      expect(native.create).toHaveBeenCalledTimes(1);
      expect(native.create).toHaveBeenCalledWith(route.slice(1), {
        url: route,
        title,
        width: 540,
        height,
        center: true,
        resizable: false,
        decorations: false,
      });
      expect(result.current.location.pathname).toBe("/login");
    });
  });

  it("保留桌面开发 URL 与默认窗口尺寸", async () => {
    vi.stubGlobal("__TAURI_DEV__", true);
    const { result } = renderAuthHooks();

    await act(() => result.current.open("/register", "Register"));

    expect(native.create).toHaveBeenCalledWith(
      "register",
      expect.objectContaining({ url: "http://localhost:1420/register", width: 540, height: 760 }),
    );
  });

  it("复用桌面已有窗口，更新尺寸并聚焦居中", async () => {
    native.getByLabel.mockResolvedValue({
      setSize: native.setSize,
      setFocus: native.setFocus,
      center: native.center,
    });
    const { result } = renderAuthHooks();

    await act(() => result.current.open("/forgot-password", "Reset password", 540, 640));

    expect(native.getByLabel).toHaveBeenCalledTimes(1);
    expect(native.getByLabel).toHaveBeenCalledWith("forgot-password");
    expect(native.setSize).toHaveBeenCalledWith(
      expect.objectContaining({ width: 540, height: 640 }),
    );
    expect(native.setFocus).toHaveBeenCalledTimes(1);
    expect(native.center).toHaveBeenCalledTimes(1);
    expect(native.create).not.toHaveBeenCalled();
    expect(result.current.location.pathname).toBe("/login");
  });

  it.each(["platform", "getByLabel", "create", "once"] as const)(
    "%s 异常时回退同页路由",
    async (operation) => {
      native[operation].mockImplementationOnce(() => {
        throw new Error(`${operation} failed`);
      });
      const { result } = renderAuthHooks();

      await act(() => result.current.open("/register", "Register"));

      expect(result.current.location.pathname).toBe("/register");
      expect(console.error).toHaveBeenCalled();
    },
  );

  it("桌面异步创建失败时同样回退路由", async () => {
    const { result } = renderAuthHooks();
    await act(() => result.current.open("/register", "Register"));
    expect(native.once).toHaveBeenCalledWith("tauri://error", expect.any(Function));

    const onError = native.once.mock.calls[0][1];
    await act(() => onError({ payload: "Native window creation failed" }));

    expect(result.current.location.pathname).toBe("/register");
    expect(console.error).toHaveBeenCalled();
  });
});

describe("注册成功后的窗口处理", () => {
  it.each(["android", "ios", "browser"])(
    "%s 留给认证路由跳转，不关窗或重复通知",
    async (family) => {
      native.isTauri.mockReturnValue(family !== "browser");
      native.platform.mockReturnValue(family);
      const { result } = renderAuthHooks("/register");
      const location = result.current.location;

      await act(() => result.current.close());

      expect(native.getCurrentWindow).not.toHaveBeenCalled();
      expect(native.emit).not.toHaveBeenCalled();
      expect(native.close).not.toHaveBeenCalled();
      expect(result.current.location).toEqual(location);
      if (family === "browser") expect(native.platform).not.toHaveBeenCalled();
    },
  );

  it.each(["linux", "macos", "windows"])("%s 子窗只通知一次并在通知后关闭", async (family) => {
    native.platform.mockReturnValue(family);
    const { result } = renderAuthHooks("/register");

    await act(() => result.current.close());

    expect(native.emit).toHaveBeenCalledTimes(1);
    expect(native.emit).toHaveBeenCalledWith("auth-success", {});
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(native.emit.mock.invocationCallOrder[0]).toBeLessThan(
      native.close.mock.invocationCallOrder[0],
    );
    expect(result.current.location.pathname).toBe("/register");
  });

  it("桌面同页回退后的 main 也不得关闭或重复通知", async () => {
    native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
    const { result } = renderAuthHooks("/register");

    await act(() => result.current.close());

    expect(native.emit).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
  });

  it.each(["platform", "getCurrentWindow", "emit"] as const)(
    "%s 失败时不关闭当前窗口",
    async (operation) => {
      native[operation].mockImplementationOnce(() => {
        throw new Error(`${operation} failed`);
      });
      const { result } = renderAuthHooks("/register");

      await act(() => result.current.close());

      expect(native.close).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalled();
    },
  );

  it("关闭拒绝只记录错误，不重复通知主窗", async () => {
    native.close.mockRejectedValueOnce(new Error("Close failed"));
    const { result } = renderAuthHooks("/register");

    await act(() => result.current.close());

    expect(native.emit).toHaveBeenCalledTimes(1);
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
  });
});
