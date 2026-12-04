import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { useAuthStore } from "@yuanchat/shared";
import i18n from "@yuanchat/design-system/i18n";
import { RegisterPage } from "../pages/RegisterPage";
import { ForgotPasswordPage } from "../pages/ForgotPasswordPage";
import App from "../App";

const native = vi.hoisted(() => ({
  getByLabel: vi.fn(),
  getCurrentWindow: vi.fn(),
  close: vi.fn(),
  setFocus: vi.fn(),
  center: vi.fn(),
  emit: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: native.getCurrentWindow }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: { getByLabel: native.getByLabel },
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: native.emit, listen: native.listen }));
vi.mock("../components/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("../hooks/useCallWindow", () => ({ useCallWindow: () => {} }));
vi.mock("../hooks/useSearchWindow", () => ({
  useSearchWindow: () => {},
  SEARCH_NAVIGATE_EVENT: "search:navigate",
  applySearchNavigation: vi.fn(),
}));
vi.mock("../pages/ChatPage", () => ({ ChatPage: () => <p>Chat route</p> }));
vi.mock("@yuanchat/ui", async (original) => ({
  ...(await original<typeof import("@yuanchat/ui")>()),
  MainLayout: () => <Outlet />,
}));
vi.mock("@yuanchat/shared", async (original) => ({
  ...(await original<typeof import("@yuanchat/shared")>()),
  useKeyboardAwareViewport: () => {},
}));

const server = setupServer(
  http.post("*/api/v1/auth/register", () =>
    HttpResponse.json({
      code: 0,
      message: "ok",
      data: {
        user: { id: "auth-navigation-user", nickname: "Test user" },
        access_token: "test-access-token",
        refresh_token: "test-refresh-token",
        expires_in: 900,
      },
    }),
  ),
  http.post("*/api/v1/auth/password/otp", () => new HttpResponse(null, { status: 204 })),
  http.post("*/api/v1/auth/password/verify", () =>
    HttpResponse.json({
      code: 0,
      message: "ok",
      data: { reset_ticket: "test-reset-ticket", expires_in: 300 },
    }),
  ),
  http.post("*/api/v1/auth/password/reset", () => new HttpResponse(null, { status: 204 })),
);

const pages = [
  { route: "/register", returnKey: "auth.loginNow" },
  { route: "/forgot-password", returnKey: "auth.backToLogin" },
] as const;

function setPlatform(family: string) {
  vi.stubGlobal("isTauri", family !== "browser");
  if (family !== "browser") {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform: family });
  }
}

function mountPage(route: string) {
  const router = createMemoryRouter(
    [
      { path: "/login", element: <p>Login route</p> },
      { path: "/register", element: <RegisterPage /> },
      { path: "/forgot-password", element: <ForgotPasswordPage /> },
    ],
    { initialEntries: ["/login", route] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
beforeEach(() => {
  vi.resetAllMocks();
  native.getByLabel.mockResolvedValue({ setFocus: native.setFocus, center: native.center });
  native.getCurrentWindow.mockReturnValue({ label: "register", close: native.close });
  native.close.mockResolvedValue(undefined);
  native.setFocus.mockResolvedValue(undefined);
  native.center.mockResolvedValue(undefined);
  native.emit.mockResolvedValue(undefined);
  native.listen.mockResolvedValue(() => {});
  useAuthStore.setState({
    user: null,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    isAuthenticated: false,
  });
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(pages)("$route 返回登录", ({ route, returnKey }) => {
  it.each(["android", "ios", "browser"])("%s 按 SDK 平台同页返回，不关闭主窗", async (family) => {
    setPlatform(family);
    vi.stubGlobal("innerWidth", 1280);
    native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
    const router = mountPage(route);
    const role = family === "browser" && route === "/register" ? "link" : "button";

    fireEvent.click(await screen.findByRole(role, { name: i18n.t(returnKey) }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(native.getCurrentWindow).not.toHaveBeenCalled();
    expect(native.getByLabel).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
    expect(native.emit).not.toHaveBeenCalled();
  });

  it.each(["linux", "macos", "windows"])("%s 窄屏也只关闭子窗并聚焦主窗", async (family) => {
    setPlatform(family);
    vi.stubGlobal("innerWidth", 390);
    native.getCurrentWindow.mockReturnValue({ label: route.slice(1), close: native.close });
    const router = mountPage(route);

    fireEvent.click(await screen.findByRole("button", { name: i18n.t(returnKey) }));

    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
    expect(native.setFocus).toHaveBeenCalledTimes(1);
    expect(native.center).toHaveBeenCalledTimes(1);
    expect(native.emit).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe(route);
  });

  it.each(["main", "missing-platform", "missing-main", "lookup-error", "close-error"])(
    "%s 时退回登录路由，不能误关 main 或重复导航",
    async (condition) => {
      setPlatform("linux");
      if (condition === "main") {
        native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
      } else if (condition === "missing-platform") {
        vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", undefined);
      } else if (condition === "missing-main") {
        native.getByLabel.mockResolvedValue(null);
      } else if (condition === "lookup-error") {
        native.getByLabel.mockRejectedValue(new Error("Window lookup failed"));
      } else {
        native.close.mockRejectedValue(new Error("Close failed"));
      }
      const router = mountPage(route);
      const navigations = vi.fn();
      router.subscribe(navigations);

      fireEvent.click(await screen.findByRole("button", { name: i18n.t(returnKey) }));

      await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
      expect(router.state.historyAction).toBe("REPLACE");
      expect(navigations).toHaveBeenCalledTimes(1);
      expect(native.emit).not.toHaveBeenCalled();
      if (condition !== "close-error") expect(native.close).not.toHaveBeenCalled();
    },
  );
});

it.each(pages)(
  "Android 系统返回从 $route 回登录，消费返回事件而不退出",
  async ({ route, returnKey }) => {
    setPlatform("android");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
    native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
    const router = createMemoryRouter([{ path: "*", element: <App /> }], {
      initialEntries: [route],
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole("button", { name: i18n.t(returnKey) });

    act(() => {
      expect((window as Window & { __androidBack__?: () => boolean }).__androidBack__?.()).toBe(
        true,
      );
    });

    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(native.close).not.toHaveBeenCalled();
    expect(native.emit).not.toHaveBeenCalled();
  },
);

it.each(["android", "ios"])(
  "%s 注册成功由真实 App 路由接管，只跳转一次且不关主窗",
  async (family) => {
    setPlatform(family);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      family === "android" ? "Android" : "iPhone",
    );
    native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
    const router = createMemoryRouter([{ path: "*", element: <App /> }], {
      initialEntries: ["/register"],
    });
    const navigations = vi.fn();
    router.subscribe(navigations);
    render(<RouterProvider router={router} />);
    fireEvent.change(await screen.findByPlaceholderText(i18n.t("auth.nickname")), {
      target: { value: "Test user" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: i18n.t("auth.email") }), {
      target: { value: "test@example.com" },
    });
    fireEvent.change(screen.getByPlaceholderText(i18n.t("auth.otpPlaceholder")), {
      target: { value: "123456" },
    });
    fireEvent.change(screen.getByPlaceholderText(i18n.t("auth.passwordPlaceholder")), {
      target: { value: "FreshPassword1" },
    });

    fireEvent.click(screen.getByRole("button", { name: i18n.t("auth.register") }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/chat"));
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(navigations).toHaveBeenCalledTimes(1);
    expect(native.emit).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
  },
);

it.each(["android", "ios"])("%s 完成找回密码后同页返回登录，不触发登录成功事件", async (family) => {
  setPlatform(family);
  native.getCurrentWindow.mockReturnValue({ label: "main", close: native.close });
  const router = mountPage("/forgot-password");
  fireEvent.change(screen.getByPlaceholderText(i18n.t("auth.emailPlaceholder")), {
    target: { value: "test@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("auth.sendCode") }));
  fireEvent.change(await screen.findByPlaceholderText(i18n.t("auth.otpPlaceholder")), {
    target: { value: "123456" },
  });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("auth.next") }));
  fireEvent.change(await screen.findByPlaceholderText(i18n.t("auth.newPassword")), {
    target: { value: "FreshPassword1" },
  });
  fireEvent.change(screen.getByPlaceholderText(i18n.t("auth.confirmNewPassword")), {
    target: { value: "FreshPassword1" },
  });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("auth.confirmChange") }));
  await screen.findByText(i18n.t("auth.resetSuccess"));

  fireEvent.click(screen.getByRole("button", { name: i18n.t("auth.loginNow") }));

  await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  expect(useAuthStore.getState().isAuthenticated).toBe(false);
  expect(native.emit).not.toHaveBeenCalled();
  expect(native.close).not.toHaveBeenCalled();
});
