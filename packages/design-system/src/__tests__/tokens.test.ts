import { describe, it, expect } from "vitest";
import { lightScheme, darkScheme, fontScale, shapes } from "../tokens";

describe("M3 Color Tokens", () => {
  it("light scheme has required colors", () => {
    expect(lightScheme.primary).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(lightScheme.onPrimary).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(lightScheme.background).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(lightScheme.surface).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(lightScheme.error).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(lightScheme.outline).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it("dark scheme has required colors", () => {
    expect(darkScheme.primary).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(darkScheme.onPrimary).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(darkScheme.background).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(darkScheme.surface).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(darkScheme.error).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(darkScheme.outline).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it("light and dark schemes have different backgrounds", () => {
    expect(lightScheme.background).not.toBe(darkScheme.background);
    expect(lightScheme.onBackground).not.toBe(darkScheme.onBackground);
  });
});

describe("Typography", () => {
  it.each([
    ["small", 14],
    ["normal", 16],
    ["large", 18],
    ["xlarge", 20],
  ] as const)("%s 档在固定 14px 根刻度下提供 %ipx 正文", (scale, pixels) => {
    expect(14 * fontScale[scale]).toBeCloseTo(pixels);
  });
});

describe("Shapes", () => {
  it("border radius tokens are defined", () => {
    expect(shapes.none).toBe("0px");
    expect(shapes.full).toBe("9999px");
  });
});
