import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveVaultScope } from "../codec";
import { openVaultDb, vaultDbName } from "../db";
import * as vaultDb from "../db";
import * as localDbRequests from "../../localdb/db";
import { getVaultHandle } from "../runtime";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import type { RowAddress } from "../types";
import {
  changeRawRow,
  deferred,
  makeTestRuntime,
  makeTestVault,
  readRawRow,
  resetTestStorage,
  TEST_PASSWORD,
} from "./fixtures";

const sample: RowAddress = { store: "meta", key: "sample", index: {} };
beforeEach(resetTestStorage);
afterEach(() => {
  vi.restoreAllMocks();
  resetTestStorage();
});

describe("保险库初始化与密码生命周期", () => {
  it("同步订阅全部打开阶段，锁定通知前已撤销原上下文，退订后不再通知", async () => {
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://vault.test/api", "subscribed");
    const phases: string[] = [];
    const exposedFields: string[][] = [];
    let revokedBeforeNotice = false;
    const previous: { context?: ReturnType<typeof runtime.currentVault> } = {};
    const stop = runtime.subscribe((snapshot) => {
      phases.push(snapshot.phase);
      exposedFields.push(Object.keys(snapshot).sort());
      if (snapshot.phase === "locked" && previous.context) {
        try {
          getVaultHandle(previous.context);
        } catch (error) {
          revokedBeforeNotice = (error as { code: string }).code === "stale";
        }
      }
    });
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("unconfigured");
    expect(await runtime.openVaultSession(scope, "session-a", TEST_PASSWORD)).toBe("ready");
    previous.context = runtime.currentVault();
    const locking = runtime.lockVault();
    expect(phases[phases.length - 1]).toBe("locked");
    expect(revokedBeforeNotice).toBe(true);
    await locking;
    expect(phases).toEqual([
      "locked",
      "preparing",
      "unconfigured",
      "locked",
      "preparing",
      "ready",
      "locked",
    ]);
    expect(
      exposedFields.every(
        (fields) => fields.join(",") === "phase" || fields.join(",") === "context,phase",
      ),
    ).toBe(true);
    stop();
    runtime.close();
    expect(phases).toHaveLength(7);
  });

  it("观察者抛错或修改快照不能阻断其他观察者与状态失效", async () => {
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://vault.test/api", "observer-error");
    const changed = vi.fn();
    runtime.subscribe((snapshot) => {
      snapshot.phase = "corrupt";
      throw new Error("observer failed");
    });
    runtime.subscribe(changed);
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("unconfigured");
    expect(runtime.getVaultSnapshot().phase).toBe("unconfigured");
    expect(changed.mock.calls.map(([snapshot]) => snapshot.phase)).toEqual([
      "locked",
      "preparing",
      "unconfigured",
    ]);
  });

  it("订阅回调开启新会话时，旧打开不能借用新 generation 发布 ready", async () => {
    const runtime = makeTestRuntime();
    const a = await deriveVaultScope("https://vault.test/api", "old-opening");
    const b = await deriveVaultScope("https://vault.test/api", "new-opening");
    let started = false;
    let replacement: ReturnType<typeof runtime.openVaultSession> | undefined;
    runtime.subscribe((snapshot) => {
      if (snapshot.phase === "locked" && !started) {
        started = true;
        replacement = runtime.openVaultSession(b, "session-b", TEST_PASSWORD);
      }
    });
    await expect(runtime.openVaultSession(a, "session-a", TEST_PASSWORD)).rejects.toMatchObject({
      code: "stale",
    });
    expect(await replacement).toBe("ready");
    expect(runtime.currentVault().userId).toBe("new-opening");
  });

  it("初始化 fence 溢出时保留 preparing 控制且不提交 wrapper 或 lifecycle", async () => {
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://vault.test/api", "overflow");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("unconfigured");
    // 原始读取夹具只按 scope 打开独立连接，不依赖运行时上下文。
    const rawRef = {
      ...scope,
      vaultId: "0".repeat(32),
      sessionId: "session-a",
      runtimeEpoch: 0,
      projectionEpoch: 0,
      lockEpoch: 0,
    };
    await changeRawRow(rawRef, "vaultControl", "state", (row) => {
      row.fence = Number.MAX_SAFE_INTEGER;
    });
    const before = await readRawRow(rawRef, "vaultControl", "state");
    expect(await runtime.openVaultSession(scope, "session-a", TEST_PASSWORD)).toBe("corrupt");
    expect(await readRawRow(rawRef, "vaultControl", "state")).toEqual(before);
    expect(await readRawRow(rawRef, "vaultControl", "wrapper")).toBeUndefined();
    expect(await readRawRow(rawRef, "meta", "lifecycle")).toBeUndefined();
  });

  it.each([
    ["lock", "read"],
    ["end", "read"],
    ["lock", "commit"],
    ["end", "commit"],
  ] as const)(
    "%s 的 %s I/O 延迟不能无限保留清理 master，迟到响应不触碰新会话",
    async (action, stage) => {
      const runtime = makeTestRuntime();
      const ctx = await makeTestVault({ runtime });
      const previous = getVaultHandle(ctx);
      const master = previous.master;
      const close = vi.spyOn(previous.db, "close");
      const transaction = vi.spyOn(previous.db, "transaction");
      const entered = deferred();
      const resume = deferred();
      const delivered = deferred();
      if (stage === "read") {
        const read = vaultDb.readVaultSnapshot;
        vi.spyOn(vaultDb, "readVaultSnapshot").mockImplementationOnce(async (...args) => {
          const result = await read(...args);
          entered.resolve();
          await resume.promise;
          delivered.resolve();
          return result;
        });
      } else {
        const done = localDbRequests.txDone;
        let delayed = false;
        vi.spyOn(localDbRequests, "txDone").mockImplementation(async (tx) => {
          await done(tx);
          // 等待真实写事务已经完成，只延迟完成信号的交付，不伪造数据。
          if (!delayed && tx.mode === "readwrite") {
            delayed = true;
            entered.resolve();
            await resume.promise;
            delivered.resolve();
          }
        });
      }
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      let settled = false;
      const pending = action === "lock" ? runtime.lockVault() : runtime.endVaultSession(ctx);
      const outcome = pending.then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      try {
        expect(() => getVaultHandle(ctx)).toThrow("stale");
        expect(runtime.getVaultSnapshot().phase).toBe("locked");
        await entered.promise;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(settled).toBe(true);
        expect(await outcome).toMatchObject({ code: "stale" });
        expect(master.every((byte) => byte === 0)).toBe(true);
        expect(close).toHaveBeenCalledOnce();
        expect(await runtime.openVaultSession(ctx, "session-new", TEST_PASSWORD)).toBe("ready");
        const current = runtime.currentVault();
        await withVaultWrite(current, async (lease) =>
          commitVaultBatch(lease, [
            await prepareVaultWrite(current, sample, "new-session-kept", null),
          ]),
        );
        const oldTransactionCount = transaction.mock.calls.length;
        resume.resolve();
        await delivered.promise;
        expect((await readVaultRow(current, sample))?.value).toBe("new-session-kept");
        expect(transaction).toHaveBeenCalledTimes(oldTransactionCount);
        expect(runtime.currentVault()).toBe(current);
      } finally {
        resume.resolve();
        await outcome;
      }
    },
  );

  it.each(["lock", "new-session"])("真实 KDF 迟到不能恢复已经失效的运行时：%s", async (action) => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    runtime.close();
    const entered = deferred();
    const resume = deferred();
    const original = crypto.subtle.deriveKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "deriveKey").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      entered.resolve();
      await resume.promise;
      return result;
    });
    const pending = runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD);
    const failure = expect(pending).rejects.toMatchObject({ code: "stale" });
    await entered.promise;
    if (action === "lock") await runtime.lockVault();
    else expect(await runtime.openVaultSession(ctx, "session-new", TEST_PASSWORD)).toBe("ready");
    resume.resolve();
    await failure;
    expect(runtime.getVaultSnapshot().phase).toBe(action === "lock" ? "locked" : "ready");
    if (action === "new-session") expect(runtime.currentVault().sessionId).toBe("session-new");
  });

  it("其他标签在密码派生期间锁定时，迟到解锁也失效", async () => {
    const locking = makeTestRuntime();
    const ctx = await makeTestVault({ runtime: locking });
    const runtime = makeTestRuntime();
    const entered = deferred();
    const resume = deferred();
    const original = crypto.subtle.deriveKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "deriveKey").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      entered.resolve();
      await resume.promise;
      return result;
    });
    const pending = runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD);
    const failure = expect(pending).rejects.toMatchObject({ code: "stale" });
    await entered.promise;
    await locking.lockVault();
    resume.resolve();
    await failure;
    expect(() => runtime.currentVault()).toThrow("locked");
  });

  it("错误密码保留 wrapper 与内容，正确密码仍可解锁", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "retained", null)]),
    );
    const wrapper = await readRawRow(ctx, "vaultControl", "wrapper");
    await runtime.lockVault();
    expect(await runtime.openVaultSession(ctx, "session-a", "wrong-password")).toBe("locked");
    expect(runtime.getVaultSnapshot().error).toBe("locked");
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(wrapper);
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("ready");
    expect((await readVaultRow(runtime.currentVault(), sample))?.value).toBe("retained");
  });

  it("改口令不改变消息或 master；失败不覆盖旧 wrapper", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "same master", null)]),
    );
    const before = await readRawRow(ctx, "meta", "sample");
    const oldWrapper = await readRawRow(ctx, "vaultControl", "wrapper");
    await expect(runtime.changeVaultPassword(ctx, "short")).rejects.toMatchObject({
      code: "locked",
    });
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(oldWrapper);
    await runtime.changeVaultPassword(ctx, "new-long-local-password");
    expect(await readRawRow(ctx, "meta", "sample")).toEqual(before);
    await runtime.lockVault();
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("locked");
    expect(await runtime.openVaultSession(ctx, "session-a", "new-long-local-password")).toBe(
      "ready",
    );
    expect((await readVaultRow(runtime.currentVault(), sample))?.value).toBe("same master");
  });

  it("preparing/migrating 不会在重开时自动变成 ready", async () => {
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://vault.test/api", "migrating");
    expect(
      await runtime.openVaultSession(scope, "migration", TEST_PASSWORD, { phase: "migrating" }),
    ).toBe("migrating");
    const ctx = runtime.getVaultSnapshot().context!;
    expect(() => runtime.currentVault()).toThrow("locked");
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "preserve staged", null)]),
    );
    runtime.close();
    expect(await runtime.openVaultSession(scope, "new-login", TEST_PASSWORD)).toBe("migrating");
    expect((await readVaultRow(runtime.getVaultSnapshot().context!, sample))?.value).toBe(
      "preserve staged",
    );
  });

  it("不同服务器与账号对应不同数据库，不能互读密文", async () => {
    const a = await makeTestVault();
    const b = await makeTestVault({ userId: "bob" });
    const c = await makeTestVault({ serverBase: "https://another.test/api" });
    await withVaultWrite(a, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(a, sample, "private", null)]),
    );
    expect(await readVaultRow(b, sample)).toBeNull();
    expect(await readVaultRow(c, sample)).toBeNull();
    expect(new Set([vaultDbName(a), vaultDbName(b), vaultDbName(c)]).size).toBe(3);
  });

  it("缺 wrapper 且已有密文时拒绝重建 master", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    runtime.close();
    const db = await openVaultDb(ctx);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vaultControl", "readwrite");
      tx.objectStore("vaultControl").delete("wrapper");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("unavailable");
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toBeUndefined();
    expect(await readRawRow(ctx, "meta", "lifecycle")).toBeDefined();
  });

  it("损坏认证 lifecycle 或镜像 epoch 不允许 ready", async () => {
    const ctx = await makeTestVault();
    await changeRawRow(ctx, "vaultControl", "state", (row) => {
      row.lockEpoch = Number.MAX_SAFE_INTEGER + 1;
    });
    const runtime = makeTestRuntime();
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("corrupt");
    expect(await readRawRow(ctx, "meta", "lifecycle")).toBeDefined();
  });
});

describe("独立 IDB schema 与失败保留", () => {
  it("新 schema 保留四个查询索引及所需 stores", async () => {
    const ctx = await makeTestVault();
    const db = await openVaultDb(ctx);
    expect(Array.from(db.objectStoreNames)).toEqual(
      expect.arrayContaining([
        "messages",
        "conversations",
        "outbox",
        "media",
        "keys",
        "meta",
        "vaultControl",
        "vaultChunks",
        "legacyArchive",
        "capabilities",
      ]),
    );
    const tx = db.transaction(["messages", "conversations", "outbox", "media"]);
    expect(tx.objectStore("messages").index("by_conv_seq").keyPath).toEqual([
      "conversationId",
      "seq",
    ]);
    expect(tx.objectStore("conversations").index("by_updated").keyPath).toBe("updatedAt");
    expect(tx.objectStore("outbox").index("by_created").keyPath).toBe("createdAt");
    expect(tx.objectStore("media").index("by_access").keyPath).toBe("lastAccessAt");
    db.close();
  });

  it("VersionError 保留高版本数据库，不调用 deleteDatabase", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    runtime.close();
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(vaultDbName(ctx), 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    upgraded.close();
    const deletion = vi.spyOn(indexedDB, "deleteDatabase");
    await expect(openVaultDb(ctx)).rejects.toMatchObject({ code: "unsupported-version" });
    expect(deletion).not.toHaveBeenCalled();
  });

  it("IDB 不可用不降级成明文或空水合", async () => {
    const scope = await deriveVaultScope("https://vault.test/api", "unavailable");
    vi.stubGlobal("indexedDB", undefined);
    const runtime = makeTestRuntime();
    expect(await runtime.openVaultSession(scope, "session", TEST_PASSWORD)).toBe("unavailable");
    expect(runtime.getVaultSnapshot().error).toBe("unavailable");
    expect(() => runtime.currentVault()).toThrow("locked");
  });
});
