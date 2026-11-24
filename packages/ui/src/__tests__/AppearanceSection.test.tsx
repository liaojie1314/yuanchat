/**
 * 通用设置字号入口回归：通过真实主题 Store 验证选择、主题重绘与持久化恢复。
 * 编译真实 Tailwind CSS 验证字号继承链；jsdom 不计算的像素值由浏览器另行验收。
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useThemeStore } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { Composer } from "../chat/Composer";
import { MessageBubble } from "../chat/MessageBubble";
import { AppearanceSection } from "../settings/SettingsSections";

/** 保持每个用例的起始字号与应用默认值一致，避免主题样式污染其他用例。 */
function resetTheme() {
  useThemeStore.setState({ fontScale: "normal", mode: "light", skinId: "yuan-light" });
  useThemeStore.getState().applyTheme();
  useThemeStore.getState().setLocale("en-US");
}

beforeEach(() => {
  act(resetTheme);
});
afterEach(() => {
  act(resetTheme);
});

describe("通用设置字号选择", () => {
  it.each([
    ["简体中文", "字号大小", ["小", "标准", "大", "特大"]],
    ["English", "Font Size", ["Small", "Normal", "Large", "Extra Large"]],
    ["日本語", "文字サイズ", ["小", "標準", "大", "特大"]],
    ["한국어", "글자 크기", ["작게", "보통", "크게", "아주 크게"]],
  ] as const)("切换到 %s 后四档名称与可访问标签同步翻译", async (language, title, labels) => {
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole("button", { name: language }));
    const group = await screen.findByRole("group", { name: title });
    expect(
      within(group)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(labels);
    fireEvent.click(within(group).getByRole("button", { name: labels[3] }));
    expect(
      14 * Number(document.documentElement.style.getPropertyValue("--font-scale")),
    ).toBeCloseTo(20);
  });

  it("四档可见、标准默认选中，并立即更新实际主题状态与 CSS 缩放", () => {
    render(<AppearanceSection />);
    const group = screen.getByRole("group", { name: "Font Size" });
    expect(within(group).getByRole("button", { name: "Normal" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    for (const [label, scale, pixels] of [
      ["Small", "small", 14],
      ["Large", "large", 18],
      ["Extra Large", "xlarge", 20],
      ["Normal", "normal", 16],
    ] as const) {
      const option = within(group).getByRole("button", { name: label });
      fireEvent.click(option);
      expect(option).toHaveAttribute("aria-pressed", "true");
      expect(within(group).getAllByRole("button", { pressed: true })).toHaveLength(1);
      expect(useThemeStore.getState().fontScale).toBe(scale);
      expect(
        14 * Number(document.documentElement.style.getPropertyValue("--font-scale")),
      ).toBeCloseTo(pixels);
    }
  });

  it("切换亮暗主题后保留用户已选的字号", () => {
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole("button", { name: "Extra Large" }));
    fireEvent.click(screen.getByRole("button", { name: "Dark" }));
    expect(document.documentElement).toHaveClass("dark");
    expect(
      14 * Number(document.documentElement.style.getPropertyValue("--font-scale")),
    ).toBeCloseTo(20);
    expect(screen.getByRole("button", { name: "Extra Large" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("重新加载持久化设置后恢复已选字号与缩放，不必重新点击", async () => {
    const view = render(<AppearanceSection />);
    fireEvent.click(screen.getByRole("button", { name: "Large" }));
    const saved = localStorage.getItem("yuanchat-theme-v2");
    expect(JSON.parse(saved!).state.fontScale).toBe("large");
    view.unmount();

    // 模拟新进程先有默认内存状态、随后读取上次存储；入口原有 applyTheme 负责写入 CSS。
    act(resetTheme);
    localStorage.setItem("yuanchat-theme-v2", saved!);
    await act(async () => {
      await useThemeStore.persist.rehydrate();
      useThemeStore.getState().applyTheme();
    });
    render(<AppearanceSection />);
    expect(screen.getByRole("button", { name: "Large" })).toHaveAttribute("aria-pressed", "true");
    expect(
      14 * Number(document.documentElement.style.getPropertyValue("--font-scale")),
    ).toBeCloseTo(18);
  });

  it("旧存储的无效字号恢复为标准 16px，入口选中状态与实际缩放一致", async () => {
    localStorage.setItem(
      "yuanchat-theme-v2",
      JSON.stringify({
        state: { skinId: "yuan-light", mode: "light", fontScale: "legacy", locale: "en-US" },
        version: 0,
      }),
    );
    await act(async () => {
      await useThemeStore.persist.rehydrate();
      useThemeStore.getState().applyTheme();
    });
    render(<AppearanceSection />);
    expect(screen.getByRole("button", { name: "Normal" })).toHaveAttribute("aria-pressed", "true");
    expect(
      14 * Number(document.documentElement.style.getPropertyValue("--font-scale")),
    ).toBeCloseTo(16);
  });
});

it("实际 CSS 保持根 14px，输入和普通按钮继承缩放，M3 按钮保留字号与颜色", () => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const requireDesignSystem = createRequire(
    resolve(projectRoot, "packages/design-system/package.json"),
  );
  const stylesheet = document.createElement("style");
  stylesheet.textContent = execFileSync(
    process.execPath,
    [
      requireDesignSystem.resolve("tailwindcss/lib/cli.js"),
      "--config",
      "apps/web/tailwind.config.ts",
      "--input",
      "packages/design-system/src/global.css",
      "--content",
      "packages/ui/src/primitives/Input.tsx,packages/ui/src/primitives/Button.tsx,packages/ui/src/chat/Composer.tsx,packages/ui/src/chat/MessageBubble.tsx",
    ],
    { cwd: projectRoot, encoding: "utf8" },
  );
  document.head.append(stylesheet);
  try {
    const rules = Array.from(stylesheet.sheet!.cssRules).filter(
      (rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE,
    );
    const fontSize = (selector: string) =>
      rules
        .filter((rule) => rule.selectorText.split(",").some((part) => part.trim() === selector))
        .map((rule) => rule.style.getPropertyValue("font-size"))
        .filter(Boolean)
        .pop();

    expect(fontSize("html")).toBe("14px");
    expect(fontSize("body")).toBe("calc(1rem * var(--font-scale, 1))");
    expect(fontSize("input")).toBe("100%");
    expect(fontSize("button")).toBe("100%");
    expect(fontSize(".input-base")).toBeUndefined();
    expect(fontSize(".text-label-lg")).toBe("calc(0.875rem * var(--font-scale, 1))");
    expect(fontSize(".text-body-lg")).toBe("calc(1rem * var(--font-scale, 1))");

    render(
      <>
        <Input aria-label="Scaled input" />
        <Input type="password" aria-label="Scaled password" />
        <Button>Scaled button</Button>
        <Composer onSend={() => expect.fail("字号检查不应发送消息")} />
        <MessageBubble
          msg={{
            id: "font-preview",
            conversationId: "c1",
            kind: "text",
            text: "Scaled message",
            isSelf: false,
            time: "10:00",
            seq: 1,
          }}
        />
      </>,
    );
    expect(screen.getByRole("textbox", { name: "Scaled input" })).toHaveAttribute(
      "class",
      "input-base",
    );
    expect(screen.getByLabelText("Scaled password")).toHaveAttribute("class", "input-base pr-10");
    expect(screen.getByRole("button", { name: "Scaled button" })).toHaveClass(
      "text-label-lg",
      "text-primary-on",
    );
    expect(document.querySelector("textarea")).toHaveClass("text-body-lg");
    expect(screen.getByText("Scaled message")).toHaveClass("text-body-lg");
  } finally {
    stylesheet.remove();
  }
}, 10_000);
