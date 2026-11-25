/** 手机状态栏背景延伸、内容避让及返回恢复的浏览器几何回归。 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { setAuth, gotoAuthenticated } from "./fixtures/auth.fixture";
import { waitForMSW } from "./utils/msw";

const SAFE_TOP = 28;

/** 检查页面真实绘制到状态栏，并保持内容底部位于导航之上。 */
async function expectImmersiveHeader(page: Page, header: Locator) {
  await expect(header.getByRole("heading")).toBeVisible();
  await expect.poll(async () => (await header.boundingBox())?.y).toBeCloseTo(0, 1);
  await expect
    .poll(() => header.evaluate((element) => element.contains(document.elementFromPoint(10, 10))))
    .toBe(true);

  const title = await header.getByRole("heading").boundingBox();
  expect(title!.y).toBeGreaterThanOrEqual(SAFE_TOP);
  const bottomNav = page.getByRole("navigation").filter({
    has: page.getByRole("link", { name: "设置", exact: true }),
  });
  const navBounds = await bottomNav.boundingBox();
  const pageBounds = await header.locator("..").boundingBox();
  expect(pageBounds!.y + pageBounds!.height).toBeCloseTo(navBounds!.y, 1);
}

for (const mode of ["light", "dark"]) {
  test.describe(`${mode} 手机安全区`, () => {
    test.use({ viewport: { width: 412, height: 891 } });
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(
        ({ mode, inset }) => {
          localStorage.setItem(
            "yuanchat-theme-v2",
            JSON.stringify({
              state: {
                skinId: mode === "dark" ? "yuan-dark" : "yuan-light",
                mode,
                locale: "zh-CN",
                fontScale: "normal",
              },
              version: 0,
            }),
          );
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.style.setProperty("--safe-area-top", `${inset}px`);
          });
        },
        { mode, inset: SAFE_TOP },
      );
      await setAuth(page);
      await waitForMSW(page);
    });

    test("聊天标题背景延伸到状态栏，返回消息列表不重复安全区", async ({ page }) => {
      await gotoAuthenticated(page, "/chat");
      await page.getByRole("button", { name: /产品研发群/ }).click();
      const title = page.getByRole("heading", { name: "产品研发群", exact: true });
      const header = page.locator("header").filter({ has: title });
      await expect(title).toBeVisible();
      expect((await header.boundingBox())!.y).toBeCloseTo(0, 1);
      expect((await title.boundingBox())!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      expect(
        await header.evaluate((element) => element.contains(document.elementFromPoint(10, 10))),
      ).toBe(true);
      const back = page.getByRole("button", { name: "返回", exact: true });
      expect((await back.boundingBox())!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      await back.click();
      const listTitle = page.getByRole("heading", { name: "消息", exact: true });
      await expect(listTitle).toBeVisible();
      expect((await listTitle.boundingBox())!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      expect(
        await page
          .locator(".app-screen")
          .evaluate((element) => document.elementFromPoint(10, 10) === element),
      ).toBe(true);
    });

    test("好友横幅延伸到状态栏，返回恢复通讯录安全区", async ({ page }) => {
      await gotoAuthenticated(page, "/contacts");
      const title = page.getByRole("heading", { name: "通讯录", exact: true });
      const initialTitle = await title.boundingBox();
      expect(initialTitle!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      await page.getByRole("button", { name: /陈曦/ }).click();
      const back = page.getByRole("button", { name: "返回", exact: true });
      const background = back.locator(
        "xpath=ancestor::div[contains(@class, 'mobile-safe-area-page')][1]",
      );
      const bounds = await background.boundingBox();
      expect(bounds!.y).toBeCloseTo(0, 1);
      expect(
        await background.evaluate((element) => document.elementFromPoint(10, 10) === element),
      ).toBe(true);
      await expect(background).toHaveCSS("background-image", /linear-gradient/);
      expect((await back.boundingBox())!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      await back.click();
      await expect(title).toBeVisible();
      expect((await title.boundingBox())!.y).toBeCloseTo(initialTitle!.y, 1);
      expect(
        await page
          .locator(".app-screen")
          .evaluate((element) => document.elementFromPoint(10, 10) === element),
      ).toBe(true);
    });

    test("窄高屏特大字号滚动资料时，状态栏不出现头像文字或操作", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 360 });
      await gotoAuthenticated(page, "/settings");
      await page.getByRole("button", { name: /^通用设置/ }).click();
      await page.getByRole("button", { name: "特大", exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            Number(document.documentElement.style.getPropertyValue("--font-scale")),
          ),
        )
        .toBeCloseTo(20 / 14);
      await gotoAuthenticated(page, "/contacts");
      await expect(page.getByRole("heading", { name: "通讯录", exact: true })).toBeVisible();
      await page.getByRole("button", { name: /陈曦/ }).click();
      const nickname = page.getByRole("heading", { name: "陈曦", exact: true });
      const scroll = nickname.locator(
        "xpath=ancestor::div[contains(@class, 'overflow-y-auto')][1]",
      );
      await scroll.evaluate((element) => {
        const heading = element.querySelector("h2")!;
        element.scrollTop += heading.getBoundingClientRect().top - 14;
      });
      expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect((await scroll.boundingBox())!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      expect(
        await scroll.evaluate((element) =>
          [1, 14, 27].every((y) =>
            [10, 160, 310].every((x) => !element.contains(document.elementFromPoint(x, y))),
          ),
        ),
      ).toBe(true);
      const remove = page.getByRole("button", { name: "删除好友", exact: true });
      await remove.scrollIntoViewIfNeeded();
      const bounds = await remove.boundingBox();
      expect(bounds!.y).toBeGreaterThanOrEqual(SAFE_TOP);
      await expect(remove).toBeVisible();
      await remove.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("button", { name: "取消", exact: true }).click();
    });

    test("朋友圈信息流、发布和互动页连续背景且不挤掉底栏", async ({ page }) => {
      await gotoAuthenticated(page, "/moments");
      await expectImmersiveHeader(
        page,
        page.getByRole("heading", { name: "朋友圈", exact: true }).locator(".."),
      );
      await page.getByRole("button", { name: "发布", exact: true }).click();
      await expect(page).toHaveURL(/\/moments\/compose$/);
      await expect(page.getByPlaceholder("这一刻的想法…")).toBeVisible();
      await expectImmersiveHeader(page, page.locator("header"));
      await page.getByRole("button", { name: "返回", exact: true }).click();
      await expect(page).toHaveURL(/\/moments$/);
      await page.getByRole("button", { name: "互动消息", exact: true }).click();
      await expect(page).toHaveURL(/\/moments\/activities$/);
      await expect(page.getByRole("heading", { name: "互动消息", exact: true })).toBeVisible();
      await expectImmersiveHeader(page, page.locator("header"));
      await page.getByRole("button", { name: "返回", exact: true }).click();
      await expect(page).toHaveURL(/\/moments$/);
      await expectImmersiveHeader(
        page,
        page.getByRole("heading", { name: "朋友圈", exact: true }).locator(".."),
      );
    });
  });
}

test("宽屏朋友圈不采用手机安全区负边距", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 891 });
  await setAuth(page);
  await waitForMSW(page);
  await gotoAuthenticated(page, "/moments");
  await page.evaluate(() => document.documentElement.style.setProperty("--safe-area-top", "28px"));
  const header = page.getByRole("heading", { name: "朋友圈", exact: true }).locator("..");
  expect((await header.boundingBox())!.y).toBeCloseTo(SAFE_TOP, 1);
  await expect(header).toHaveCSS("height", "60px");
});
