/**
 * 通用设置外观回归：保留主题和语言，恢复固定版式并移除字号调节。
 * 编译真实 Tailwind CSS 验证固定字体继承链；jsdom 不计算的像素值由浏览器另行验收。
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useThemeStore } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { Composer } from "../chat/Composer";
import { MessageBubble } from "../chat/MessageBubble";
import { AppearanceSection } from "../settings/SettingsSections";

/** 保持每个用例的起始主题与应用默认值一致，避免主题样式污染其他用例。 */
function resetTheme() {
  useThemeStore.setState({ mode: "light", skinId: "yuan-light" });
  useThemeStore.getState().applyTheme();
  useThemeStore.getState().setLocale("en-US");
}

beforeEach(() => {
  act(resetTheme);
});
afterEach(() => {
  act(resetTheme);
});

describe("通用设置外观选项", () => {
  it.each([
    ["简体中文", "主题", "语言", "字号大小"],
    ["English", "Theme", "Language", "Font Size"],
    ["日本語", "テーマ", "言語", "文字サイズ"],
    ["한국어", "테마", "언어", "글자 크기"],
  ] as const)(
    "切换到 %s 后保留主题和语言，不再提供字号调节",
    async (language, theme, title, removed) => {
      render(<AppearanceSection />);
      fireEvent.click(screen.getByRole("button", { name: language }));
      expect(await screen.findByRole("heading", { name: theme })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
      expect(screen.queryByRole("group", { name: removed })).toBeNull();
      expect(screen.queryByRole("heading", { name: removed })).toBeNull();
    },
  );

  it("亮暗主题仍即时应用并持久化，语言选择仍保留", () => {
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole("button", { name: "Dark" }));
    expect(document.documentElement).toHaveClass("dark");
    expect(useThemeStore.getState().skinId).toBe("yuan-dark");
    expect(useThemeStore.getState().locale).toBe("en-US");
    expect(JSON.parse(localStorage.getItem("yuanchat-theme-v2")!).state).toEqual({
      skinId: "yuan-dark",
      mode: "dark",
      locale: "en-US",
    });
  });
});

it("实际 CSS 保持固定 14px，输入和普通按钮继承正文，M3 按钮保留字号与颜色", () => {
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
    expect(fontSize("body")).toBeUndefined();
    expect(fontSize("input")).toBe("100%");
    expect(fontSize("button")).toBe("100%");
    expect(fontSize(".input-base")).toBeUndefined();
    expect(fontSize(".text-label-lg")).toBe("0.875rem");
    expect(fontSize(".text-body-lg")).toBe("1rem");

    render(
      <>
        <Input aria-label="Default input" />
        <Input type="password" aria-label="Default password" />
        <Button>Default button</Button>
        <Composer onSend={() => expect.fail("版式检查不应发送消息")} />
        <MessageBubble
          msg={{
            id: "font-preview",
            conversationId: "c1",
            kind: "text",
            text: "Default message",
            isSelf: false,
            time: "10:00",
            seq: 1,
          }}
        />
      </>,
    );
    expect(screen.getByRole("textbox", { name: "Default input" })).toHaveAttribute(
      "class",
      "input-base",
    );
    expect(screen.getByLabelText("Default password")).toHaveAttribute("class", "input-base pr-10");
    expect(screen.getByRole("button", { name: "Default button" })).toHaveClass(
      "text-label-lg",
      "text-primary-on",
    );
    expect(document.querySelector("textarea")).toHaveClass("text-body-lg");
    expect(screen.getByText("Default message")).toHaveClass("text-body-lg");
  } finally {
    stylesheet.remove();
  }
}, 10_000);
