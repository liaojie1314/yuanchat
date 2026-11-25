import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitForVaultWriter, withVaultWrite, renewVaultLease } from "../writer";
import {
  changeRawRow,
  deferred,
  makeTestRuntime,
  makeTestVault,
  readRawRow,
  resetTestStorage,
  TEST_PASSWORD,
} from "./fixtures";
import { flushStoreRequests } from "./storeFixtures";
import type { VaultContext, VaultLease } from "../types";

const releases: (() => void)[] = [];
const pendingWork: Promise<unknown>[] = [];
beforeEach(resetTestStorage);
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(pendingWork.splice(0));
  vi.restoreAllMocks();
  resetTestStorage();
});

/** 两个真实运行时共享一份认证库，持有者不靠伪造control得到写权。 */
async function heldWriter() {
  const holderRuntime = makeTestRuntime();
  const holder = await makeTestVault({ runtime: holderRuntime });
  const waiterRuntime = makeTestRuntime();
  const waiter = await makeTestVault({ runtime: waiterRuntime });
  const started = deferred();
  const resume = deferred();
  let lease!: VaultLease;
  const running = withVaultWrite(holder, async (captured) => {
    lease = captured;
    started.resolve();
    await resume.promise;
  }).catch((error: unknown) => error);
  releases.push(() => resume.resolve());
  pendingWork.push(running);
  await started.promise;
  return { holderRuntime, holder, waiterRuntime, waiter, resume, running, lease };
}

/** 只从独立连接核对租约，不把wait的内存返回值当持有者释放证据。 */
async function control(ctx: VaultContext) {
  return (await readRawRow(ctx, "vaultControl", "state")) as {
    owner: string;
    fence: number;
    expiresAt: number;
  };
}

it("短持有者正常释放后等待返回，不取得新租约或修改fence", async () => {
  const fixture = await heldWriter();
  const held = await control(fixture.holder);
  let ready = false;
  const waiting = waitForVaultWriter(fixture.waiter).then(() => {
    ready = true;
  });
  await flushStoreRequests();
  expect(ready).toBe(false);
  expect(await control(fixture.waiter)).toEqual(held);
  fixture.resume.resolve();
  expect(await fixture.running).toBeUndefined();
  await waiting;
  expect(ready).toBe(true);
  expect(await control(fixture.waiter)).toEqual({ ...held, owner: "", expiresAt: 0 });
});

it("冻结租约满15秒可继续进入后续acquire，等待本身不清旧owner", async () => {
  const fixture = await heldWriter();
  const held = await control(fixture.holder);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const waiting = waitForVaultWriter(fixture.waiter);
  await flushStoreRequests();
  await vi.advanceTimersByTimeAsync(15_001);
  await flushStoreRequests();
  await waiting;
  expect(await control(fixture.waiter)).toEqual(held);
  await expect(withVaultWrite(fixture.waiter, async () => undefined)).resolves.toBeUndefined();
  fixture.resume.resolve();
  expect(await fixture.running).toMatchObject({ code: "stale" });
  expect(await control(fixture.waiter)).toMatchObject({ fence: held.fence + 1, owner: "" });
});

it("持有者持续合法续租时按单调时钟有界返回busy，不抢夺仍有效的租约", async () => {
  const fixture = await heldWriter();
  const held = await control(fixture.holder);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const started = performance.now();
  const waiting = waitForVaultWriter(fixture.waiter).catch((error: unknown) => error);
  await flushStoreRequests();
  for (let round = 0; round < 2; round++) {
    await vi.advanceTimersByTimeAsync(5_000);
    await flushStoreRequests();
    await renewVaultLease(fixture.lease);
  }
  await vi.advanceTimersByTimeAsync(5_000);
  await flushStoreRequests();
  expect(await waiting).toMatchObject({ code: "busy" });
  expect(performance.now() - started).toBe(15_000);
  expect(await control(fixture.waiter)).toMatchObject({ owner: held.owner, fence: held.fence });
  expect((await control(fixture.waiter)).expiresAt).toBeGreaterThan(Date.now());
  fixture.resume.resolve();
  expect(await fixture.running).toBeUndefined();
});

it("墙钟回拨不能延长单次等待，仍按performance的15秒上限返回busy", async () => {
  const fixture = await heldWriter();
  const held = await control(fixture.holder);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
  const waiting = waitForVaultWriter(fixture.waiter).catch((error: unknown) => error);
  await flushStoreRequests();
  await vi.advanceTimersByTimeAsync(15_000);
  await flushStoreRequests();
  expect(await waiting).toMatchObject({ code: "busy" });
  expect(await control(fixture.waiter)).toEqual(held);
  fixture.resume.resolve();
  expect(await fixture.running).toBeUndefined();
});

it.each(["close", "persistent-lock", "new-session"] as const)(
  "等待中%s不能发布旧ready或释放其他handle的holder",
  async (action) => {
    const fixture = await heldWriter();
    const held = await control(fixture.holder);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    let published = false;
    const waiting = waitForVaultWriter(fixture.waiter)
      .then(() => {
        published = true;
      })
      .catch((error: unknown) => error);
    await flushStoreRequests();
    if (action === "close") {
      fixture.waiterRuntime.close();
      expect(await control(fixture.holder)).toEqual(held);
    } else if (action === "persistent-lock") await fixture.holderRuntime.lockVault();
    else await fixture.waiterRuntime.openVaultSession(fixture.waiter, "fresh", TEST_PASSWORD);
    await vi.advanceTimersByTimeAsync(50);
    await flushStoreRequests();
    expect(await waiting).toMatchObject({ code: "stale" });
    expect(published).toBe(false);
    fixture.resume.resolve();
    await fixture.running;
  },
);

it("即使owner为空也先认证持久生命周期，坏密文不得当作可进入", async () => {
  const ctx = await makeTestVault();
  await changeRawRow(ctx, "meta", "lifecycle", (row) => {
    const sealed = row.sealed as { ciphertext: Uint8Array };
    sealed.ciphertext[0] ^= 1;
  });
  await expect(waitForVaultWriter(ctx)).rejects.toMatchObject({ code: "corrupt" });
});
