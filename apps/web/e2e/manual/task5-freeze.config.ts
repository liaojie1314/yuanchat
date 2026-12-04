/** 冻结接管的独立验收配置，不由默认演示 E2E 自动收录。 */
import { defineConfig, devices } from "@playwright/test";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Task5 manual configuration requires ${name}`);
  return value;
}

const origin = required("TASK5_DEV_ORIGIN");
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin))
  throw new Error("Task5 requires an explicitly prepared loopback dev origin");
// 在runner启动browser之前拒绝缺失的专用账号配置；不输出凭据值。
for (const key of [
  "TASK5_LOGIN_ID",
  "TASK5_LOGIN_PASSWORD",
  "TASK5_LOCAL_PASSWORD",
  "TASK5_CONVERSATION_LABEL",
  "TASK5_CONVERSATION_ID",
  "TASK5_FREEZE_CDP_URL",
])
  required(key);

export default defineConfig({
  testDir: ".",
  testMatch: "**/task5-vault-freeze.probe.ts",
  fullyParallel: false,
  forbidOnly: true,
  workers: 1,
  retries: 0,
  // 手动真实场景：账号/两页解锁与启动45s + 原租约条件17s + 真ACK/旧写检查20s + 清理8s。
  // 此90s仅属于manual freeze，不改变完整E2E、单测或生产lease的原预算。
  timeout: 90_000,
  globalTimeout: 200_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  outputDir: required("TASK5_QA_DIR") + "/freeze-results",
  use: { baseURL: origin, locale: "zh-CN", screenshot: "only-on-failure", trace: "off" },
  // 没有webServer：root必须先显式启动VITE_ENABLE_MOCK=false真实dev，不能自动复用mock。
  projects: [{ name: "chromium-task5-freeze", use: { ...devices["Desktop Chrome"] } }],
});
