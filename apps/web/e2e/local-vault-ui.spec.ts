/** 正式保险库入口的设置、错误口令、锁定、重载与改密交互回归；密码学验收另列。 */
import { expect, test } from "@playwright/test";
import { seedAuth, setAuth, unlockVault, TEST_LOCAL_PASSWORD } from "./fixtures/auth.fixture";

test("首次设置前隔离业务，短口令失败保留输入，正式表单解锁后才显示导航", async ({ page }) => {
  await seedAuth(page);
  await expect(page.getByLabel("本地密码", { exact: true })).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
  await page.getByLabel("本地密码", { exact: true }).fill("short");
  await page.getByLabel("再次输入本地密码").fill("short");
  await page.getByRole("button", { name: "设置本地保护", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("至少 12 个字符");
  await expect(page.getByLabel("本地密码", { exact: true })).toHaveValue("short");
  await unlockVault(page);
  await expect(page.locator("nav").first()).toBeVisible();
});

test("手动锁定与重载都需正式解锁，错误密码不恢复正文", async ({ page }) => {
  await setAuth(page);
  await page.getByRole("link", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: /^账号与安全/ }).click();
  await page.getByRole("button", { name: "锁定", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("结束当前通话");
  await expect
    .poll(() =>
      dialog.evaluate((panel) => {
        const overlay = panel.parentElement!;
        const bounds = overlay.getBoundingClientRect();
        return {
          top: bounds.top,
          bottom: innerHeight - bounds.bottom,
          reachesTop: document.elementFromPoint(innerWidth / 2, 1) === overlay,
        };
      }),
    )
    .toEqual({ top: 0, bottom: 0, reachesTop: true });
  await page.getByRole("dialog").getByRole("button", { name: "锁定", exact: true }).click();
  await expect(page.getByLabel("本地密码", { exact: true })).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
  await page.getByLabel("本地密码", { exact: true }).fill("incorrect local password");
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("尚未解锁");
  await expect(page.getByLabel("本地密码", { exact: true })).toHaveValue(
    "incorrect local password",
  );
  await expect(page.locator("nav")).toHaveCount(0);
  await unlockVault(page);
  await page.reload();
  await expect(page.getByLabel("本地密码", { exact: true })).toBeVisible();
  await expect(page.locator("nav")).toHaveCount(0);
  await unlockVault(page);
});

test("更改本地口令后拒绝旧口令，新口令可在重载后解锁", async ({ page }) => {
  const changed = "Changed E2E local passphrase 2026";
  await setAuth(page);
  await page.getByRole("link", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: /^账号与安全/ }).click();
  await page.getByRole("button", { name: "更改本地密码", exact: true }).click();
  await page.getByLabel("本地密码", { exact: true }).fill(changed);
  await page.getByLabel("再次输入本地密码").fill(changed);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "本地密码已更改" })).toContainText(
    "本地密码已更改",
  );
  await page.getByRole("button", { name: "锁定", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "锁定", exact: true }).click();
  await page.getByLabel("本地密码", { exact: true }).fill(TEST_LOCAL_PASSWORD);
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("尚未解锁");
  await unlockVault(page, changed);
  await page.reload();
  await unlockVault(page, changed);
});

for (const width of [1280, 320]) {
  test(`账号与安全在 ${width}px 使用一致且有间距的保护卡片`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await setAuth(page);
    await page.getByRole("link", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: /^账号与安全/ }).click();

    const vault = page.locator("section").filter({
      has: page.getByRole("heading", { name: "本地保险库", exact: true }),
    });
    const encryption = page.getByRole("region", { name: "端到端加密" });
    await expect(vault).toBeVisible();
    await expect(encryption).toBeVisible();
    for (const property of ["border-top-width", "border-top-color", "border-radius", "padding"]) {
      const expected = await encryption.evaluate(
        (card, name) => getComputedStyle(card).getPropertyValue(name),
        property,
      );
      await expect(vault).toHaveCSS(property, expected);
    }
    const first = (await vault.boundingBox())!;
    const next = (await encryption.boundingBox())!;
    expect(next.y - (first.y + first.height)).toBeGreaterThanOrEqual(12);
    expect(next.width).toBeCloseTo(first.width, 1);
    expect(first.x + first.width).toBeLessThanOrEqual(width);
  });
}
