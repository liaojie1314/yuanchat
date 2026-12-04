/** 真实冻结接管验收，只由独立配置显式收录，不运行演示账号或模拟回执。 */
import { chromium, expect, test as base, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { unlockVault } from "../fixtures/auth.fixture";
import { LoginPage } from "../pages/LoginPage";
import { matchesAcknowledgedMessage, matchesSentMessage } from "../adapters/proofCorrelation";

type PublicProbe = {
  control(): Promise<{
    owner: string;
    fence: number;
    expiresAt: number;
    vaultId: string;
    now: number;
  }>;
  counters(): { activeTransactions: number; webLocksPresent: boolean; webLockCalls: number };
  startup(): {
    ready: boolean;
    activeId: string | null;
    historyPublished: boolean;
    historyComplete: boolean;
    socketOpen: boolean;
    pendingClientDrafts: number;
  };
  primeUiBaseline(marker: string): void;
  arm(): Promise<{
    owner: string;
    fence: number;
    expiresAt: number;
    vaultId: string;
    activeTransactions: number;
  }>;
  resume(): Promise<{ renew: string; commit: string; outer: string; aborted: boolean }>;
  uiProof(): Promise<{
    conversationId: string;
    id: string;
    clientMsgId: string;
    seq: number;
    semanticDigest: string;
    bodyMatches: true;
  } | null>;
  staleMarkerExists(): Promise<boolean>;
};
declare global {
  interface Window {
    __task5VaultFreezeProbe: PublicProbe;
    __task5SafetyCounters: {
      snapshot(): { activeTransactions: number; webLocksPresent: boolean; webLockCalls: number };
      resetLocks(): void;
    };
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}; use only the dedicated Task5 account`);
  return value;
}

// Playwright默认focus模拟会让后台页保持visible；专用原生浏览器使用真实窗口生命周期。
const test = base.extend({
  context: async ({ browserName }, provideContext) => {
    if (browserName !== "chromium") throw new Error("dedicated Chromium required");
    const endpoint = required("TASK5_FREEZE_CDP_URL");
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint))
      throw new Error("explicit dedicated local Chromium CDP endpoint required");
    const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    if (browser.contexts().length !== 1) throw new Error("dedicated default context required");
    try {
      await provideContext(browser.contexts()[0]);
    } finally {
      await browser.close();
    }
  },
});

/** 启用的只有真实平台转发spy；未修改IDB请求/事务/计时器/生产函数的结果。 */
async function installObservation(page: Page, locksPresent: boolean): Promise<void> {
  await page.addInitScript(
    ({ locksPresent }) => {
      const active = new Set<IDBTransaction>();
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (
        ...args: Parameters<IDBDatabase["transaction"]>
      ) {
        const tx = Reflect.apply(transaction, this, args) as IDBTransaction;
        active.add(tx);
        tx.addEventListener("complete", () => active.delete(tx), { once: true });
        tx.addEventListener("abort", () => active.delete(tx), { once: true });
        return tx;
      };
      let calls = 0;
      if (locksPresent) {
        const locks = navigator.locks;
        if (!locks || typeof locks.request !== "function")
          throw new Error("real Chromium Web Locks missing");
        const request = locks.request;
        Object.defineProperty(locks, "request", {
          configurable: true,
          value: function (...args: unknown[]) {
            calls++;
            return Reflect.apply(request, locks, args);
          },
        });
      } else {
        // 独立能力缺失案例；不伪造已支持API的语义，也不修改应用检测函数。
        Object.defineProperty(Navigator.prototype, "locks", {
          configurable: true,
          get: () => undefined,
        });
      }
      Object.defineProperty(window, "__task5SafetyCounters", {
        configurable: true,
        value: Object.freeze({
          snapshot: () => ({
            activeTransactions: active.size,
            webLocksPresent: !!navigator.locks,
            webLockCalls: calls,
          }),
          resetLocks: () => {
            calls = 0;
          },
        }),
      });
    },
    { locksPresent },
  );
}

/** 只记录WS协议元数据，既不保存frame正文，也不保存服务器认证token。 */
function observeWs(page: Page) {
  const sends: Array<{ conversationId: string; cid: string; contentType: string }> = [];
  const acks: Array<{ conversationId: string; cid: string; id: string; seq: number }> = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.type === "message.send")
          sends.push({
            conversationId: frame.payload.conversation_id,
            cid: frame.payload.client_msg_id,
            contentType: frame.payload.content?.type,
          });
      } catch {
        /* ping/binary/unrelated帧不作为验收证据。 */
      }
    });
    socket.on("framereceived", ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.type === "message.ack")
          acks.push({
            conversationId: frame.payload.conversation_id,
            cid: frame.payload.client_msg_id,
            id: frame.payload.message_id,
            seq: frame.payload.seq,
          });
      } catch {
        /* 不将原帧写到日志。 */
      }
    });
  });
  return { sends, acks };
}

async function attachProbe(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const moduleUrl = "/e2e/adapters/vault-freeze.ts";
    const adapter = await import(/* @vite-ignore */ moduleUrl);
    adapter.installTask5VaultFreezeProbe();
  });
}

/** 当前ConversationItem无aria-label，姓名span之外还含时间/预览，不能按整按钮姓名exact匹配。 */
async function openConversation(page: Page, name: string): Promise<void> {
  // 当前仓库无E2E ChatPage helper；复用已有openConversation模式，并收紧到实际内层姓名。
  const row = page.getByRole("button").filter({ has: page.getByText(name, { exact: true }) });
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(page.locator("textarea").first()).toBeVisible();
}

for (const locksPresent of [true, false]) {
  test(`实际冻结A未关闭，B过期接管，Web Locks=${locksPresent}`, async ({ context }) => {
    const origin = required("TASK5_DEV_ORIGIN");
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin))
      throw new Error("explicit loopback dev origin required");
    const a = await context.newPage();
    a.setDefaultTimeout(10_000);
    const pages = [a];
    let cdpA: Awaited<ReturnType<typeof context.newCDPSession>> | undefined;
    let frozen = false;
    try {
      await installObservation(a, locksPresent);
      await test.step("A 在前台登录并设置或解锁保险库", async () => {
        await a.bringToFront();
        await a.goto(origin + "/login");
        // 重跑时持久化浏览器可能仍有真实认证会话。
        const login = new LoginPage(a);
        await expect(
          login.yuanchatIdInput.or(a.getByRole("heading", { name: "本地保险库" })).first(),
        ).toBeVisible();
        if (await login.yuanchatIdInput.isVisible())
          await login.login(required("TASK5_LOGIN_ID"), required("TASK5_LOGIN_PASSWORD"));
        await unlockVault(a, required("TASK5_LOCAL_PASSWORD"));
        await attachProbe(a);
        await openConversation(a, required("TASK5_CONVERSATION_LABEL"));
      });
      // 同一浏览器上下文共享认证会话，B 仍经正式表单独立解锁。
      const b = await context.newPage();
      pages.push(b);
      b.setDefaultTimeout(10_000);
      await installObservation(b, locksPresent);
      const ws = observeWs(b);
      await test.step("B 在前台独立解锁保险库", async () => {
        await b.bringToFront();
        await b.goto(origin + "/chat");
        await unlockVault(b, required("TASK5_LOCAL_PASSWORD"));
        await attachProbe(b);
        await openConversation(b, required("TASK5_CONVERSATION_LABEL"));
      });
      cdpA = await context.newCDPSession(a);
      for (const page of [a, b]) {
        // hasMoreByConv在loadHistory的persistHistoryPage完成后才发布，不拿textarea当加载结束。
        await expect
          .poll(() => page.evaluate(() => window.__task5VaultFreezeProbe.startup()), {
            timeout: 20_000,
          })
          .toMatchObject({
            ready: true,
            activeId: required("TASK5_CONVERSATION_ID"),
            historyPublished: true,
            historyComplete: true,
            socketOpen: true,
            pendingClientDrafts: 0,
          });
      }
      if (locksPresent) {
        for (const page of [a, b]) {
          // 校准spy确实调用真实LockManager；释放后清零，验收窗口严格要求0。
          await page.evaluate(async () => {
            await navigator.locks.request("task5-spy-calibration", () => undefined);
          });
          expect(
            (await page.evaluate(() => window.__task5SafetyCounters.snapshot())).webLockCalls,
          ).toBe(1);
          await page.evaluate(() => window.__task5SafetyCounters.resetLocks());
        }
      }
      const marker = "VAULT_FREEZE_UI_" + randomUUID();
      const bubble = b.locator("[data-msg-id]").getByText(marker, { exact: true });
      const timeOrigins = await Promise.all(
        pages.map((page) => page.evaluate(() => performance.timeOrigin)),
      );
      await b.evaluate((value) => window.__task5VaultFreezeProbe.primeUiBaseline(value), marker);
      // arm前再次核对两页状态，不能让第二页打开时的真实REST/持久化落在冻结窗口里。
      for (const page of [a, b]) {
        await expect
          .poll(() => page.evaluate(() => window.__task5VaultFreezeProbe.startup()))
          .toMatchObject({ ready: true, activeId: required("TASK5_CONVERSATION_ID") });
      }
      const held = await a.evaluate(() => window.__task5VaultFreezeProbe.arm());
      expect(held.activeTransactions).toBe(0);
      expect((await b.evaluate(() => window.__task5VaultFreezeProbe.control())).vaultId).toBe(
        held.vaultId,
      );
      await b.bringToFront();
      await expect.poll(() => a.evaluate(() => document.visibilityState)).toBe("hidden");
      const visibility = await a.evaluate(() => document.visibilityState);
      await cdpA.send("Page.setWebLifecycleState", { state: "frozen" });
      frozen = true;
      expect(a.isClosed()).toBe(false);
      const frameId = (await cdpA.send("Page.getFrameTree")).frameTree.frame.id;
      expect(frameId).toBeTruthy();
      console.info(
        JSON.stringify({
          stage: "frozen",
          locksPresent,
          held,
          visibility,
          frameId,
          closed: a.isClosed(),
        }),
      );

      // 只轮询真实持久期限，不修改时钟、不sleep15s、不关闭A或清owner。
      await expect
        .poll(
          async () => {
            const control = await b.evaluate(() => window.__task5VaultFreezeProbe.control());
            if (
              control.owner !== held.owner ||
              control.fence !== held.fence ||
              control.expiresAt !== held.expiresAt
            )
              throw new Error(
                "frozen holder changed/renewed before the B write; " +
                  JSON.stringify({
                    held,
                    control,
                    changed: (["owner", "fence", "expiresAt"] as const).filter(
                      (key) => control[key] !== held[key],
                    ),
                    frameId,
                    closed: a.isClosed(),
                  }),
              );
            return control.now >= control.expiresAt;
          },
          { timeout: 17_000 },
        )
        .toBe(true);
      await b.locator("textarea").first().fill(marker);
      await b.getByRole("button", { name: "发送", exact: true }).click();
      await expect(bubble).toBeVisible();
      await expect
        .poll(() => b.evaluate(() => window.__task5VaultFreezeProbe.uiProof()))
        .not.toBeNull();
      const before = (await b.evaluate(() => window.__task5VaultFreezeProbe.uiProof()))!;
      expect(before.conversationId).toBe(required("TASK5_CONVERSATION_ID"));
      await expect.poll(() => ws.sends.some((sent) => matchesSentMessage(before, sent))).toBe(true);
      await expect
        .poll(() => ws.acks.some((ack) => matchesAcknowledgedMessage(before, ack)))
        .toBe(true);
      expect(
        (await b.evaluate(() => window.__task5VaultFreezeProbe.control())).fence,
      ).toBeGreaterThan(held.fence);
      expect(a.isClosed()).toBe(false);

      await cdpA.send("Page.setWebLifecycleState", { state: "active" });
      frozen = false;
      const oldWriter = await a.evaluate(async () => {
        const result = await window.__task5VaultFreezeProbe.resume();
        // 取同一执行上下文的计数。退役或刷新后的计数属于另一份页面。
        return {
          result,
          timeOrigin: performance.timeOrigin,
          observed: window.__task5SafetyCounters.snapshot(),
        };
      });
      expect(oldWriter.result).toEqual({
        renew: "stale",
        commit: "stale",
        outer: "stale",
        aborted: true,
      });
      expect(await b.evaluate(() => window.__task5VaultFreezeProbe.staleMarkerExists())).toBe(
        false,
      );
      const after = (await b.evaluate(() => window.__task5VaultFreezeProbe.uiProof()))!;
      expect(after).toEqual(before);
      await expect(bubble).toBeVisible();
      const newWriter = await b.evaluate(() => ({
        timeOrigin: performance.timeOrigin,
        observed: window.__task5SafetyCounters.snapshot(),
      }));
      for (const [index, { timeOrigin, observed }] of [oldWriter, newWriter].entries()) {
        expect(timeOrigin, index === 0 ? "原持有页" : "接管页").toBe(timeOrigins[index]);
        expect(observed.webLocksPresent).toBe(locksPresent);
        expect(observed.webLockCalls).toBe(0);
      }
      console.info(JSON.stringify({ stage: "verified", locksPresent, seq: before.seq }));
    } finally {
      // 失败清理发生在结论之后；close不承担冻结接管的任何证明。
      if (frozen) await cdpA?.send("Page.setWebLifecycleState", { state: "active" });
      try {
        await a.evaluate(() => window.__task5VaultFreezeProbe?.resume());
      } catch {
        // 页面关闭或尚未持有租约时没有仍待恢复的操作。
      }
      await Promise.allSettled([...pages.map((page) => page.close()), cdpA?.detach()]);
    }
  });
}
