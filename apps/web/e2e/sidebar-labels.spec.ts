/** 侧栏标签的真实字形范围必须完整落在省略容器内，避免中文等字体的笔画被裁剪。 */
import { expect, test } from "@playwright/test";
import { gotoAuthenticated, setAuth } from "./fixtures/auth.fixture";
import { waitForMSW } from "./utils/msw";

test.use({ viewport: { width: 1280, height: 800 } });

for (const locale of ["zh-CN", "en-US", "ja-JP", "ko-KR"]) {
  test(`${locale} 默认版式侧栏标签字形完整可见`, async ({ page }) => {
    await page.addInitScript((locale) => {
      if (!location.hostname) return;
      localStorage.setItem(
        "yuanchat-theme-v2",
        JSON.stringify({
          state: { skinId: "yuan-light", mode: "light", locale },
          version: 1,
        }),
      );
    }, locale);
    await setAuth(page);
    await waitForMSW(page);
    await gotoAuthenticated(page, "/chat");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator("html")).toHaveCSS("font-size", "14px");
    await expect(page.locator("body")).toHaveCSS("font-size", "14px");

    const labels = await page.locator("nav a[title] > span:first-of-type").evaluateAll((spans) =>
      spans.map((span) => {
        const range = document.createRange();
        range.selectNodeContents(span);
        const glyph = range.getBoundingClientRect();
        const box = span.getBoundingClientRect();
        return {
          text: span.textContent,
          glyphTop: glyph.top,
          glyphBottom: glyph.bottom,
          boxTop: box.top,
          boxBottom: box.bottom,
        };
      }),
    );
    expect(labels).toHaveLength(5);
    for (const label of labels) {
      // 容忍半像素字形对齐误差，不能容忍实际超出行框的上下笔画。
      expect(label.glyphTop, `${label.text} 上沿被裁剪`).toBeGreaterThanOrEqual(label.boxTop - 0.5);
      expect(label.glyphBottom, `${label.text} 下沿被裁剪`).toBeLessThanOrEqual(
        label.boxBottom + 0.5,
      );
    }
  });
}
