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
