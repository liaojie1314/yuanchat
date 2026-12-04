/**
 * 认证状态夹具 — 操作 localStorage 中的 Zustand authStore 持久化数据
 *
 * @description
 * Zustand persist 中间件在 store 初始化时从 localStorage 水合状态（仅一次）。
 * 因此必须在页面加载前设置好 localStorage，再通过 reload 让 Zustand 读到正确的值。
 *
 * 使用方法：
 * 1. clearAuth(page) — 导航到 / → 清除 localStorage → reload
 *    页面将显示未登录状态（自动重定向到 /login）
 * 2. seedAuth(page) — 只建立认证态，保留真实保险库入口，供未配置或锁定测试使用
 * 3. setAuth(page) — 建立认证态后通过正式页面设置或解锁本地保险库
 *
 * ⚠️ 必须是页面首次导航（或 reload），确保 Zustand 初始化时读到正确的 localStorage。
 */

import { expect, type Page } from "@playwright/test";

const AUTH_KEY = "yuanchat-auth";
/** 专用测试口令，只输入正式表单，不保存 master 或修改生产运行时。 */
export const TEST_LOCAL_PASSWORD = "E2E local vault passphrase 2026";

const AUTH_PAYLOAD = JSON.stringify({
  state: {
    user: { id: "e2e_user", nickname: "E2E Tester" },
    sessionId: "e2e_auth_session",
    accessToken: "mock_access_token_e2e",
    refreshToken: "mock_refresh_token_e2e",
    isAuthenticated: true,
  },
  version: 0,
});

/**
 * 只建立稳定认证会话，不设置或解锁本地保险库。
 *
 * 导航到 / 建立 origin，写入认证数据，reload 让 Zustand 水合。
 * @param page - 独立测试浏览器页面。
 * @returns 页面重载和认证水合完成。
 */
export async function seedAuth(page: Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(
    ({ key, payload }) => {
      localStorage.setItem(key, payload);
    },
    { key: AUTH_KEY, payload: AUTH_PAYLOAD },
  );
  await page.reload();
}

/**
 * 在正式保险库页面设置或解锁，已解锁页面保持原状。
 * @param page - 当前已建立认证态的页面。
 * @param password - 本轮测试输入的本地口令。
 * @returns 正常主布局可见，不绕过 Gate 或注入运行时。
 */
export async function unlockVault(page: Page, password = TEST_LOCAL_PASSWORD): Promise<void> {
  const nav = page.locator("nav").first();
  const input = page.getByLabel(/^(本地密码|Local password|ローカルパスワード|로컬 비밀번호)$/);
  await expect(input.or(nav).first()).toBeVisible({ timeout: 15000 });
  if (await nav.isVisible()) return;
  await input.fill(password);
  const confirmation = page.getByLabel(
    /^(再次输入本地密码|Confirm local password|ローカルパスワードの確認|로컬 비밀번호 확인)$/,
  );
  if (await confirmation.isVisible()) await confirmation.fill(password);
  await page
    .getByRole("button", {
      name: /^(设置本地保护|Set up local protection|ローカル保護を設定|로컬 보호 설정|解锁|Unlock|ロック解除|잠금 해제)$/,
    })
    .click();
  // 旧页面租约最多等待 15 秒，再为密码派生和 React 挂载留出余量。
  await expect(nav).toBeVisible({ timeout: 20_000 });
}

/**
 * 设置认证态并完成真实本地保护表单，供业务页面回归复用。
 * @param page - 独立测试浏览器页面。
 * @returns 已解锁主布局可见。
 */
export async function setAuth(page: Page): Promise<void> {
  await seedAuth(page);
  await unlockVault(page);
}

/**
 * 完整导航后再次通过正式表单解锁，本地密码不会跨页面装载留在运行时。
 * @param page - 当前已登录的测试页面。
 * @param path - 本站内的目标路由。
 * @returns 目标路由的已解锁主布局可见。
 */
export async function gotoAuthenticated(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await unlockVault(page);
}

/**
 * 清除认证状态
 *
 * 导航到 / 建立 origin，移除认证数据，reload 让 Zustand 水合。
 * 调用后页面停留在未登录状态（自动重定向到 /login）。
 * @param page - 独立测试浏览器页面。
 * @returns 已退出认证态的页面完成重载。
 */
export async function clearAuth(page: Page): Promise<void> {
  await page.goto("/");
  await page.evaluate((key) => {
    localStorage.removeItem(key);
  }, AUTH_KEY);
  await page.reload();
}
