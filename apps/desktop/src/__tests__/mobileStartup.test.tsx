import { lazy, Suspense } from "react";
import { act } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";

const shell = new DOMParser().parseFromString(indexHtml, "text/html");
const styles = [...shell.head.querySelectorAll("style")];

function runStartupScript() {
  for (const script of shell.querySelectorAll("script:not([src])")) {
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

it("旧 Android WebView 在重定向与懒加载空提交期间保留标识，仅在页面出现后通知原生一次", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 10; wv)");
  const ready = vi.fn();
  vi.stubGlobal("__yuanchatStartup__", { ready });
  runStartupScript();

  const startup = document.getElementById("mobile-startup");
  expect(startup).not.toBeNull();
  expect(getComputedStyle(startup!).display).toBe("flex");

  const element = document.getElementById("root")!;
  const root = createRoot(element);
  await act(async () => root.render(null));
  expect(startup!.isConnected).toBe(true);
  expect(ready).not.toHaveBeenCalled();

  let resolvePage!: () => void;
  const loaded = new Promise<void>((resolve) => {
    resolvePage = resolve;
  });
  const Page = lazy(async () => {
    await loaded;
    return { default: () => <main /> };
  });
  await act(async () => {
    root.render(
      <Suspense fallback={null}>
        <Page />
      </Suspense>,
    );
  });
  expect(startup!.isConnected).toBe(true);
  expect(ready).not.toHaveBeenCalled();

  await act(async () => resolvePage());
  expect(element.querySelector("main")).not.toBeNull();
  expect(startup!.isConnected).toBe(false);
  expect(ready).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<section />));
  expect(ready).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
});

it("没有原生桥时也能切到错误页，后续空提交不再显示启动画面", async () => {
  vi.stubGlobal("__TAURI_OS_PLUGIN_INTERNALS__", { platform: "ios" });
  runStartupScript();
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<main role="alert" />));
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(document.getElementById("mobile-startup")).toBeNull();
  await act(async () => root.render(null));
  expect(document.getElementById("mobile-startup")).toBeNull();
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
