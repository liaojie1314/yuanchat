import { IDBObjectStore as FakeStore } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getVaultHandle, defaultVaultRuntime } from "../runtime";
import { withVaultWrite, commitVaultBatch, prepareVaultWrite, readVaultRow } from "../writer";
import type { VaultContext, VaultLease } from "../types";
import {
  deferred,
  makeTestRuntime,
  makeTestVault,
  readRawRow,
  resetTestStorage,
  TEST_PASSWORD,
} from "./fixtures";
import { clearChatMemory } from "../../store/resetStores";
import { clearMessageTimers, useMessageStore } from "../../store/messageStore";

beforeEach(() => {
  defaultVaultRuntime.close();
  resetTestStorage();
});
afterEach(() => {
  clearMessageTimers();
  defaultVaultRuntime.close();
  vi.restoreAllMocks();
  resetTestStorage();
});

/** 独立连接核对自有租约释放，不用已失效句柄读取内存状态。 */
async function control(ctx: VaultContext) {
  return (await readRawRow(ctx, "vaultControl", "state")) as {
    owner: string;
    fence: number;
    expiresAt: number;
    activeSessionId: string;
    lockEpoch: number;
  };
}

it("正常关闭立即擦主密钥、撤销活动与排队工作，并及时释放自有租约", async () => {
  const runtime = makeTestRuntime();
  const ctx = await makeTestVault({ runtime });
  const master = getVaultHandle(ctx).master;
  const started = deferred();
  const resume = deferred();
  let captured!: VaultLease;
  const running = withVaultWrite(ctx, async (lease) => {
    captured = lease;
    started.resolve();
    await resume.promise;
  });
  await started.promise;
  const before = await control(ctx);
  const nextWork = vi.fn();
  const queued = withVaultWrite(ctx, nextWork).catch((error: unknown) => error);
  runtime.close();
  expect(master.every((byte) => byte === 0)).toBe(true);
  expect(captured.signal.aborted).toBe(true);
  expect(runtime.getVaultSnapshot().phase).toBe("locked");
  resume.resolve();
  await expect(running).rejects.toMatchObject({ code: "stale" });
  expect(await queued).toMatchObject({ code: "stale" });
  expect(nextWork).not.toHaveBeenCalled();
  expect(await control(ctx)).toEqual({ ...before, owner: "", expiresAt: 0 });
  const next = makeTestRuntime();
  expect(await next.openVaultSession(ctx, ctx.sessionId, TEST_PASSWORD)).toBe("ready");
  await expect(withVaultWrite(next.currentVault(), async () => undefined)).resolves.toBeUndefined();
});

it.each(["before-commit", "after-commit"] as const)(
  "取得租约%s时关闭，尚未返回lease也不能留下owner",
  async (timing) => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    const before = await control(ctx);
    const original = FakeStore.prototype.put;
    let closed = false;
    vi.spyOn(FakeStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      const request = original.call(this, value, key);
      if (!closed && this.name === "vaultControl" && value.key === "state" && value.owner) {
        closed = true;
        if (timing === "before-commit") runtime.close();
        else this.transaction.addEventListener("complete", () => runtime.close(), { once: true });
      }
      return request;
    });
    const work = vi.fn();
    await expect(withVaultWrite(ctx, work)).rejects.toMatchObject({ code: "stale" });
    expect(closed).toBe(true);
    expect(work).not.toHaveBeenCalled();
    const after = await control(ctx);
    expect(after).toEqual({ ...before, fence: before.fence + 1, owner: "", expiresAt: 0 });
  },
);

it("旧工作迟到finally不能释放接管者的新owner或清新会话内存", async () => {
  const runtime = makeTestRuntime();
  const ctx = await makeTestVault({ runtime });
  const started = deferred();
  const oldResume = deferred();
  const old = withVaultWrite(ctx, async () => {
    started.resolve();
    await oldResume.promise;
  }).catch((error: unknown) => error);
  await started.promise;
  runtime.close();
  const successor = makeTestRuntime();
  await successor.openVaultSession(ctx, "new-session", TEST_PASSWORD);
  const fresh = successor.currentVault();
  const nextStarted = deferred();
  const nextResume = deferred();
  const next = withVaultWrite(fresh, async () => {
    nextStarted.resolve();
    await nextResume.promise;
  });
  await nextStarted.promise;
  const sentinel = await control(fresh);
  useMessageStore.setState({ composerInsert: "新会话草稿" });
  oldResume.resolve();
  expect(await old).toMatchObject({ code: "stale" });
  expect(await control(fresh)).toEqual(sentinel);
  expect(sentinel.owner).not.toBe("");
  expect(useMessageStore.getState().composerInsert).toBe("新会话草稿");
  nextResume.resolve();
  await next;
});

it("关闭另一handle不能释放仍运行或冻结的holder，冻结租约仍按15秒回收", async () => {
  const ctx = await makeTestVault();
  const otherRuntime = makeTestRuntime();
  const other = await makeTestVault({ runtime: otherRuntime });
  const started = deferred();
  const resume = deferred();
  const running = withVaultWrite(ctx, async () => {
    started.resolve();
    await resume.promise;
  }).catch((error: unknown) => error);
  await started.promise;
  const held = await control(ctx);
  otherRuntime.close();
  expect(await control(ctx)).toEqual(held);
  expect(held.expiresAt - Date.now()).toBeGreaterThan(14_000);
  const next = await makeTestVault();
  await expect(withVaultWrite(next, async () => undefined)).rejects.toMatchObject({ code: "busy" });
  vi.spyOn(Date, "now").mockReturnValue(held.expiresAt + 1);
  await expect(withVaultWrite(next, async () => undefined)).resolves.toBeUndefined();
  resume.resolve();
  expect(await running).toMatchObject({ code: "stale" });
  expect(await control(other)).toMatchObject({ owner: "", fence: held.fence + 1 });
});

it("清聊天内存同时清回填正文和旧定时器，保留保险库持久数据", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  const address = { store: "meta" as const, key: "retained", index: {} };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [await prepareVaultWrite(ctx, address, "持久数据", null)]);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  useMessageStore.setState({ composerInsert: "待回填旧正文" });
  useMessageStore.getState().setTyping("conversation", "旧联系人");
  clearChatMemory();
  expect(useMessageStore.getState().composerInsert).toBeNull();
  useMessageStore.setState({ typingByConv: { conversation: "新联系人" } });
  vi.advanceTimersByTime(20_000);
  expect(useMessageStore.getState().typingByConv.conversation).toBe("新联系人");
  vi.useRealTimers();
  expect((await readVaultRow(ctx, address))?.value).toBe("持久数据");
});
