/** 共同入口的菜单策略须覆盖所有窗口，并放行应用菜单和键盘编辑事件。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@yuanchat/design-system/i18n";
import { MessageBubble } from "@yuanchat/ui";

const { platform, host, renderRoot } = vi.hoisted(() => ({
  platform: vi.fn(() => "linux"),
  host: { label: "main" },
  renderRoot: vi.fn(),
}));
vi.mock("../vault/provider", () => ({ installNativeVault: vi.fn() }));
vi.mock("../vault/files", () => ({ nativeLegacyFiles: { list: async () => [] } }));
vi.mock("../vault/windowAccess", () => ({ installVaultWindowAccess: vi.fn() }));
vi.mock("@yuanchat/shared/store/localStoreLifecycle", () => ({ installVaultLifecycle: vi.fn() }));
vi.mock("@tauri-apps/plugin-os", () => ({ platform }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../auth/sessionRetirement", () => ({ installSessionRetirement: vi.fn() }));
vi.mock("../fileSink", () => ({ installFileSink: vi.fn() }));
vi.mock("../nativeRtc", () => ({ installNativeRtc: async () => false, nativeVideoUrl: vi.fn() }));
vi.mock("../App", () => ({ default: () => null }));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render: renderRoot }) }));

let contextListeners: EventListener[];

beforeEach(() => {
  vi.resetModules();
  renderRoot.mockClear();
  host.label = "main";
  vi.stubGlobal("__APP_VERSION__", "0.7.1");
  vi.stubGlobal("__TAURI_INTERNALS__", {
    metadata: {
      currentWindow: {
        get label() {
          return host.label;
        },
      },
      currentWebview: {
        get label() {
          return host.label;
        },
      },
    },
  });
  platform.mockReturnValue("linux");
  contextListeners = [];
  const addEventListener = document.addEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
    if (type === "contextmenu") contextListeners.push(listener as EventListener);
    addEventListener(type, listener, options);
  });
});

afterEach(() => {
  for (const listener of contextListeners) document.removeEventListener("contextmenu", listener);
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["/chat", "/login", "/register", "/search-window", "/call"])(
  "%s 通过共同入口禁止普通区域的 WebView 菜单",
  async (path) => {
    window.history.replaceState({}, "", path);
    host.label = path === "/call" ? "call" : path === "/search-window" ? "search" : "main";
    await import("../main");
    await waitFor(() => expect(renderRoot).toHaveBeenCalledTimes(1));
    expect(fireEvent.contextMenu(document.body)).toBe(false);
  },
);

it.each(["android", "ios"])("%s 保留原生触屏选择行为", async (os) => {
  platform.mockReturnValue(os);
  await import("../main");
  await waitFor(() => expect(renderRoot).toHaveBeenCalledTimes(1));
  expect(fireEvent.contextMenu(document.body)).toBe(true);
});

it("浏览器运行桌面 bundle 时不禁用浏览器菜单", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("__APP_VERSION__", "0.7.1");
  await import("../main");
  await waitFor(() => expect(renderRoot).toHaveBeenCalledTimes(1));
  expect(fireEvent.contextMenu(document.body)).toBe(true);
});

it("不拦截消息菜单和键盘复制粘贴", async () => {
  await import("../main");
  await waitFor(() => expect(renderRoot).toHaveBeenCalledTimes(1));
  const { container } = render(
    <MessageBubble
      msg={{
        id: "m1",
        conversationId: "c1",
        kind: "text",
        text: "消息",
        isSelf: false,
        time: "10:00",
        seq: 1,
      }}
    />,
  );
  fireEvent.contextMenu(container.querySelector(".msg-bubble-peer")!);
  expect(screen.getByRole("menuitem", { name: i18n.t("chat.message.copy") })).toBeTruthy();
  const input = document.createElement("textarea");
  document.body.append(input);
  for (const key of ["c", "v"]) {
    expect(fireEvent.keyDown(input, { key, ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key, metaKey: true })).toBe(true);
  }
  expect(fireEvent.copy(input)).toBe(true);
  expect(fireEvent.paste(input)).toBe(true);
  input.remove();
});
