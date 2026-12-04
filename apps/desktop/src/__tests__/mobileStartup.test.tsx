import { act } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";

const shell = new DOMParser().parseFromString(indexHtml, "text/html");
const styles = [...shell.head.querySelectorAll("style")];

function runStartupScript() {
  for (const script of shell.head.querySelectorAll("script:not([src])")) {
    window.eval(script.textContent ?? "");
  }
}

beforeEach(() => {
  document.head.append(...styles);
  document.body.innerHTML = shell.body.innerHTML;
});

afterEach(() => {
  styles.forEach((style) => style.remove());
  document.documentElement.className = "";
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("在旧 Android WebView 的首份 HTML 中显示标识，交给 React 首次提交替换", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 10; wv)");
  runStartupScript();

  const startup = document.getElementById("mobile-startup");
  expect(startup).not.toBeNull();
  expect(getComputedStyle(startup!).display).toBe("flex");

  const element = document.getElementById("root")!;
  const root = createRoot(element);
  act(() => root.render(<main />));
  expect(element.querySelector("main")).not.toBeNull();
  expect(startup!.isConnected).toBe(false);
  act(() => root.unmount());
});

it.each([
  ["android", "flex"],
  ["ios", "flex"],
  ["linux", "none"],
])("按 Tauri 宿主平台判断是否显示 %s 启动画面", (platform, display) => {
  vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform });
  runStartupScript();
  expect(getComputedStyle(document.getElementById("mobile-startup")!).display).toBe(display);
});
