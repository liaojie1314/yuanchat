/** 真实旧偏好在启动恢复时丢弃字号，保留皮肤、明暗和语言并重写磁盘。 */
import { describe, expect, it, vi } from "vitest";

const { cell, cssVars } = vi.hoisted(() => {
  const cell: Record<string, string> = {
    "yuanchat-theme-v2": JSON.stringify({
      state: { skinId: "ocean-dark", mode: "dark", locale: "ko-KR", fontScale: "xlarge" },
      version: 0,
    }),
  };
  const cssVars: Record<string, string> = {};
  const storage = {
    getItem: (key: string) => cell[key] ?? null,
    setItem: (key: string, value: string) => {
      cell[key] = value;
    },
    removeItem: (key: string) => {
      delete cell[key];
    },
  };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("navigator", { language: "ja-JP" });
  vi.stubGlobal("document", {
    documentElement: {
      style: {
        setProperty: (key: string, value: string) => {
          cssVars[key] = value;
        },
      },
      classList: { toggle: () => false },
    },
  });
  return { cell, cssVars };
});

import i18n from "@yuanchat/design-system/i18n";
import { useThemeStore } from "../store/themeStore";

describe("主题偏好迁移", () => {
  it("启动即保留旧主题和语言，移除旧字号并将清理结果写回存储", async () => {
    const state = useThemeStore.getState();
    expect(state).toMatchObject({ skinId: "ocean-dark", mode: "dark", locale: "ko-KR" });
    expect(state).not.toHaveProperty("fontScale");
    await Promise.resolve();
    expect(i18n.language).toBe("ko-KR");
    expect(JSON.parse(cell["yuanchat-theme-v2"])).toEqual({
      state: { skinId: "ocean-dark", mode: "dark", locale: "ko-KR" },
      version: 1,
    });
    state.applyTheme();
    expect(cssVars["--md-sys-color-primary"]).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(cssVars["--font-scale"]).toBeUndefined();
  });

  it("后续主题与语言修改以及再次恢复都不会重新持久化旧字号", async () => {
    useThemeStore.getState().setSkin("ocean-light");
    useThemeStore.getState().setLocale("ja-JP");
    const saved = JSON.parse(cell["yuanchat-theme-v2"]);
    expect(saved).toEqual({
      state: { skinId: "ocean-light", mode: "light", locale: "ja-JP" },
      version: 1,
    });
    await useThemeStore.persist.rehydrate();
    expect(useThemeStore.getState()).toMatchObject(saved.state);
    expect(useThemeStore.getState()).not.toHaveProperty("fontScale");
  });
});
