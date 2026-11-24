import { describe, it, expect } from "vitest";
import { cn, formatTime, truncate } from "../utils";

describe("cn", () => {
  it("merges simple class names", () => {
    expect(cn("a", "b")).toBe("a b");
  });

  it("filters falsy values", () => {
    const hidden: string | false = false;
    expect(cn("a", hidden && "hidden", "b")).toBe("a b");
  });

  it("handles conditional objects", () => {
    expect(cn("base", { active: true, disabled: false })).toBe("base active");
  });
});

describe("cn 的 M3 字号分类", () => {
  it.each([
    "display-lg",
    "display-md",
    "display-sm",
    "headline-lg",
    "headline-md",
    "headline-sm",
    "title-lg",
    "title-md",
    "title-sm",
    "body-lg",
    "body-md",
    "body-sm",
    "label-lg",
    "label-md",
    "label-sm",
    "label-xs",
  ])("%s 字号可与文字颜色共存", (size) => {
    expect(cn(`text-${size}`, "text-primary-on")).toBe(`text-${size} text-primary-on`);
    expect(cn("text-primary-on", `text-${size}`)).toBe(`text-primary-on text-${size}`);
  });

  it("字号互相覆盖，且与原生字号同属一组", () => {
    expect(cn("text-body-lg text-label-lg", "text-on-surface")).toBe(
      "text-label-lg text-on-surface",
    );
    expect(cn("text-label-lg", "text-sm")).toBe("text-sm");
    expect(cn("text-sm", "text-label-lg")).toBe("text-label-lg");
  });

  it("颜色仍由最后一个覆盖，不删除字号", () => {
    expect(cn("text-label-lg text-error", "text-primary-on")).toBe("text-label-lg text-primary-on");
  });

  it("hover 和响应式修饰的字号与颜色分别合并", () => {
    expect(
      cn("text-body-lg hover:text-title-lg", "hover:text-label-lg hover:text-primary-on"),
    ).toBe("text-body-lg hover:text-label-lg hover:text-primary-on");
    expect(cn("md:text-body-lg md:text-error", "md:text-label-lg")).toBe(
      "md:text-error md:text-label-lg",
    );
  });

  it("important 与颜色透明度不会破坏字号分组或普通样式", () => {
    expect(cn("!text-body-lg !text-error", "!text-label-lg !text-primary-on")).toBe(
      "!text-label-lg !text-primary-on",
    );
    expect(cn("text-body-lg text-on-surface/60", "text-on-surface/80")).toBe(
      "text-body-lg text-on-surface/80",
    );
    expect(cn("text-label-lg px-4 py-2", { "px-6": true, hidden: false })).toBe(
      "text-label-lg py-2 px-6",
    );
  });

  it("任意字号与颜色、行高及间距沿用原合并行为", () => {
    expect(cn("text-label-lg", "text-[18px] text-[#fff]")).toBe("text-[18px] text-[#fff]");
    expect(cn("text-body-lg leading-6", "text-label-lg/5")).toBe("text-label-lg/5");
    expect(cn("text-label-lg px-4", "text-primary-on px-6").split(" ").sort()).toEqual([
      "px-6",
      "text-label-lg",
      "text-primary-on",
    ]);
  });
});

describe("truncate", () => {
  it("returns short text unchanged", () => {
    expect(truncate("hello", 10)).toBe("hello");
  });

  it("truncates long text with ellipsis", () => {
    expect(truncate("hello world this is long", 8)).toBe("hello wo…");
  });
});

describe("formatTime", () => {
  it("returns HH:MM for today", () => {
    const today = new Date();
    const result = formatTime(today);
    expect(result).toMatch(/^\d{2}:\d{2}$/);
  });

  it("returns '昨天' for yesterday", () => {
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
    expect(formatTime(yesterday)).toBe("昨天");
  });
});
