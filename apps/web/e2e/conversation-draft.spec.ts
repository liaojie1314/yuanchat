import { expect, test } from "@playwright/test";
import { gotoAuthenticated, setAuth } from "./fixtures/auth.fixture";
import { waitForMSW } from "./utils/msw";

test("草稿保存到云端并在切换会话后恢复", async ({ page }) => {
  await setAuth(page);
  await waitForMSW(page);
  await gotoAuthenticated(page, "/chat");
  const group = page.getByRole("button", { name: /产品研发群/ });
  await group.click();

  const input = page.locator("textarea").first();
  const written = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().endsWith("/api/v1/conversations/1/draft") &&
      response.ok(),
  );
  await input.fill("同步之后再发");
  const response = await written;
  const saved = await response.json();
  expect(saved.data).toMatchObject({ text: "同步之后再发", cloud_allowed: true });

  await page.getByRole("button", { name: /李四/ }).first().click();
  await expect(input).toHaveValue("");
  await group.click();
  await expect(input).toHaveValue("同步之后再发");
});

for (const compact of [false, true]) {
  test(`草稿冲突可在${compact ? "窄屏保留本机" : "桌面使用云端"}版本，操作区与输入框分离`, async ({
    page,
  }) => {
    if (compact) await page.setViewportSize({ width: 320, height: 680 });
    await setAuth(page);
    await waitForMSW(page);
    await gotoAuthenticated(page, "/chat");
    const initial = page.waitForResponse(
      (r) => r.request().method() === "GET" && r.url().endsWith("/conversations/1/draft"),
    );
    await page.getByRole("button", { name: /产品研发群/ }).click();
    const response = await initial;
    const { data } = await response.json();
    // 同一账号的另一端抢先写入，让本机按原版本保存时收到真实的模拟服务冲突响应。
    const updated = await page.evaluate(
      async ({ url, authorization, draft }) => {
        const result = await fetch(url, {
          method: "PUT",
          headers: { Authorization: authorization, "Content-Type": "application/json" },
          body: JSON.stringify({
            member_id: draft.member_id,
            expected_revision: draft.revision,
            text: "云端更新",
          }),
        });
        return result.ok;
      },
      {
        url: response.url(),
        authorization: response.request().headers().authorization,
        draft: data,
      },
    );
    expect(updated).toBe(true);
    const input = page.locator("textarea").first();
    await input.fill("本机内容");
    const bar = page.getByRole("group", { name: /另一台设备/ });
    await expect(bar).toBeVisible();
    await expect(input).toHaveValue("本机内容");
    for (const button of await bar.getByRole("button").all()) {
      const bounds = await button.boundingBox();
      expect(bounds!.height).toBeGreaterThanOrEqual(compact ? 44 : 32);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      expect(bounds!.y + bounds!.height + 6).toBeLessThanOrEqual((await input.boundingBox())!.y);
    }
    await bar.getByRole("button", { name: compact ? "保留本机版本" : "使用云端版本" }).click();
    await expect(bar).toBeHidden();
    await expect(input).toHaveValue(compact ? "本机内容" : "云端更新");
  });
}
