import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";

const host = vi.hoisted(() => ({
  label: "main",
  family: "linux",
  steps: [] as string[],
  render: vi.fn(),
}));
vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: () => {
      host.steps.push("render");
      host.render();
    },
  }),
}));
vi.mock("../App", () => ({ default: () => null }));
vi.mock("../../../web/src/App", () => ({ default: () => null }));
vi.mock("@yuanchat/shared", () => ({
  useThemeStore: { getState: () => ({ applyTheme: () => undefined }) },
  initSentry: () => undefined,
  restoreSafeAreaTop: () => undefined,
}));
vi.mock("@yuanchat/shared/store/localStoreLifecycle", () => ({
  installVaultLifecycle: () => {
    host.steps.push("lifecycle");
  },
}));
vi.mock("@yuanchat/shared/vault/legacySources", () => ({
  setLegacyNativeFiles: () => {
    host.steps.push("native-source");
  },
  setLegacyCacheSource: () => {
    host.steps.push("cache-source");
  },
}));
vi.mock("../../../web/src/vault/legacyCache", () => ({
  legacyApiCache: {},
  installVaultClientHandshake: () => {
    host.steps.push("client-handshake");
  },
}));
vi.mock("@tauri-apps/plugin-os", () => ({ platform: () => host.family }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: host.label }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
vi.mock("../auth/sessionRetirement", () => ({
  installSessionRetirement: () => {
    host.steps.push("retirement");
  },
}));
vi.mock("../fileSink", () => ({
  installFileSink: () => {
    host.steps.push("files");
  },
}));
vi.mock("../vault/provider", () => ({
  installNativeVault: () => {
    host.steps.push("native-vault");
  },
}));
vi.mock("../vault/files", () => ({ nativeLegacyFiles: {} }));
vi.mock("../vault/windowAccess", () => ({
  installVaultWindowAccess: () => {
    host.steps.push("window-access");
  },
}));
vi.mock("../nativeRtc", () => ({
  installNativeRtc: async () => false,
  nativeVideoUrl: () => null,
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  host.steps = [];
  host.label = "main";
  host.family = "linux";
  vi.stubGlobal("__APP_VERSION__", "0.7.1");
  vi.stubEnv("VITE_ENABLE_MOCK", "false");
  document.body.innerHTML = '<div id="root"></div>';
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {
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
    },
  });
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["main", "search", "call"])(
  "%s承载在React前组合退休/lifecycle，只有主窗安装系统密钥和旧文件源",
  async (label) => {
    host.label = label;
    await import("../main");
    await waitFor(() => expect(host.render).toHaveBeenCalledTimes(1));
    expect(host.steps.indexOf("retirement")).toBeLessThan(host.steps.indexOf("lifecycle"));
    expect(host.steps.indexOf("lifecycle")).toBeLessThan(host.steps.indexOf("render"));
    if (label === "main") {
      expect(host.steps).toContain("native-vault");
      expect(host.steps).toContain("native-source");
      expect(host.steps).toContain("window-access");
      expect(host.steps.indexOf("native-vault")).toBeLessThan(host.steps.indexOf("render"));
    } else {
      expect(host.steps).not.toContain("native-vault");
      expect(host.steps).not.toContain("native-source");
      expect(host.steps).not.toContain("window-access");
    }
  },
);
it("Android主窗安装Keystore能力但不安装桌面子窗桥", async () => {
  host.family = "android";
  await import("../main");
  await waitFor(() => expect(host.render).toHaveBeenCalledTimes(1));
  expect(host.steps).toContain("native-vault");
  expect(host.steps).not.toContain("window-access");
});
it("Web首次挂载前安装永久客户端握手、旧缓存来源和生命周期", async () => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  await import("../../../web/src/main");
  await waitFor(() => expect(host.render).toHaveBeenCalledTimes(1));
  expect(host.steps).toEqual(["cache-source", "client-handshake", "lifecycle", "render"]);
});
