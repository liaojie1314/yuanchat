/** 原生绘制面不缩小时，固定浮层仍跟随可用视口，收起键盘后恢复。 */
import { expect, test } from "@playwright/test";
import { setAuth, gotoAuthenticated } from "./fixtures/auth.fixture";
import { waitForMSW } from "./utils/msw";

test.use({ viewport: { width: 412, height: 891 } });

for (const fontOption of ["标准", "特大"]) {
  test(`${fontOption}字号固定浮层跟随原生键盘高度`, async ({ page }) => {
    await page.addInitScript(() => {
      let availableHeight = window.innerHeight;
      Object.defineProperty(window, "__yuanchatViewport__", {
        value: { height: () => availableHeight },
      });
      window.addEventListener("test:keyboard", (event) => {
        availableHeight = (event as CustomEvent<number>).detail;
        window.dispatchEvent(new Event("yuanchat:viewport"));
      });
    });
    await setAuth(page);
    await waitForMSW(page);
    await gotoAuthenticated(page, "/settings");
    await page.getByRole("button", { name: /^通用设置/ }).click();
    await page.getByRole("button", { name: fontOption, exact: true }).click();
    await page.getByRole("button", { name: "返回", exact: true }).click();
    await page.getByRole("button", { name: /^个人状态/ }).click();

    const overlay = page.locator(".fixed.inset-0").filter({
      has: page.getByRole("heading", { name: "个人状态", exact: true }),
    });
    const input = page.getByRole("textbox", { name: "说说你在做什么…" });
    const save = page.getByRole("button", { name: "保存", exact: true });
    await expect(overlay).toHaveCSS("height", "891px");
    await input.focus();
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("test:keyboard", { detail: 578 }));
    });

    await expect(overlay).toHaveCSS("height", "578px");
    expect(await page.evaluate(() => window.visualViewport?.height)).toBe(891);
    for (const control of [input, save]) {
      const bounds = await control.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(578);
    }

    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("test:keyboard", { detail: 891 }));
    });
    await expect(overlay).toHaveCSS("height", "891px");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await expect(overlay).toHaveCount(0);
  });
}
