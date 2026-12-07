import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readVaultRow,
  prepareVaultWrite,
  prepareVaultDelete,
  withVaultWrite,
  commitVaultBatch,
  renewVaultLease,
} from "../writer";
import type { RowAddress, VaultLease } from "../types";
import {
  changeRawRow,
  deferred,
  expireTestLease,
  makeTestRuntime,
  makeTestVault,
  readRawRow,
  resetTestStorage,
  TEST_PASSWORD,
} from "./fixtures";

const sample: RowAddress = { store: "meta", key: "sample", index: {} };
beforeEach(resetTestStorage);
afterEach(resetTestStorage);

describe("保险库事务与生命周期", () => {
  it("next:null 删除只接受本租约内已认证且匹配 revision 的行", async () => {
    const ctx = await makeTestVault();
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "delete me", null)]),
    );
    await withVaultWrite(ctx, async (lease) => {
      const current = await readVaultRow(ctx, sample);
      await commitVaultBatch(lease, [
        { address: sample, expectedRevision: current!.revision, next: null },
      ]);
    });
    expect(await readVaultRow(ctx, sample)).toBeNull();
  });
  it("更新排序索引时认证旧行，再以新索引封套提交", async () => {
    const ctx = await makeTestVault();
    const before: RowAddress = { store: "conversations", key: "conv", index: { updatedAt: 1 } };
    const after: RowAddress = { ...before, index: { updatedAt: 2 } };
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, before, { preview: "first" }, null)]),
    );
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, after, { preview: "second" }, 1)]),
    );
    expect((await readVaultRow(ctx, after))?.value).toEqual({ preview: "second" });
    expect(await readRawRow(ctx, "conversations", "conv")).toMatchObject({
      id: "conv",
      updatedAt: 2,
      revision: 2,
    });
  });

  it("写入前出现 quota 时整批回滚，旧密钥仍可读取", async () => {
    const ctx = await makeTestVault();
    const key: RowAddress = { store: "keys", key: "peer", index: {} };
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, key, { chain: 0 }, null)]),
    );
    await withVaultWrite(ctx, async (lease) => {
      const writes = [
        await prepareVaultWrite(ctx, key, { chain: 1 }, 1),
        await prepareVaultWrite(ctx, sample, "not committed", null),
      ];
      const { IDBObjectStore: FakeStore } = await import("fake-indexeddb");
      const original = FakeStore.prototype.put;
      const spy = vi.spyOn(FakeStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        if (this.name === "meta" && value.key === "sample")
          throw new DOMException("test quota", "QuotaExceededError");
        return original.call(this, value, key);
      });
      try {
        await expect(commitVaultBatch(lease, writes)).rejects.toMatchObject({ code: "quota" });
      } finally {
        spy.mockRestore();
      }
    });
    expect((await readVaultRow(ctx, key))?.value).toEqual({ chain: 0 });
    expect(await readVaultRow(ctx, sample)).toBeNull();
  });

  it("只能写必要公开索引，主键与内容不能伪装成 index", async () => {
    const ctx = await makeTestVault();
    const indexes: Record<string, string | number>[] = [
      { text: "plaintext" },
      { key: "override" },
      { revision: 3 },
    ];
    for (const index of indexes) {
      await expect(
        prepareVaultWrite(ctx, { ...sample, index }, "value", null),
      ).rejects.toMatchObject({ code: "corrupt" });
    }
    expect(await readVaultRow(ctx, sample)).toBeNull();
  });

  it("事务准备后篡改 lifecycle 镜像不能绕过提交边界", async () => {
    const ctx = await makeTestVault();
    await withVaultWrite(ctx, async (lease) => {
      const write = await prepareVaultWrite(ctx, sample, "blocked", null);
      await changeRawRow(ctx, "vaultControl", "state", (row) => {
        row.projectionEpoch = 99;
      });
      await expect(commitVaultBatch(lease, [write])).rejects.toMatchObject({ code: "stale" });
    });
    expect(await readRawRow(ctx, "meta", "sample")).toBeUndefined();
  });

  it("准备后只篡改公开 phase 也不能让事务忽略认证镜像", async () => {
    const ctx = await makeTestVault();
    await withVaultWrite(ctx, async (lease) => {
      const write = await prepareVaultWrite(ctx, sample, "blocked", null);
      await changeRawRow(ctx, "vaultControl", "state", (row) => {
        row.phase = "migrating";
      });
      await expect(commitVaultBatch(lease, [write])).rejects.toMatchObject({ code: "corrupt" });
    });
    expect(await readRawRow(ctx, "meta", "sample")).toBeUndefined();
  });

  it("同一 revision 的两个提交只有一个成功且磁盘没有正文", async () => {
    const ctx = await makeTestVault();
    const other = await makeTestVault();
    const first = await prepareVaultWrite(ctx, sample, { text: "隐私哨兵" }, null);
    const second = await prepareVaultWrite(other, sample, { text: "覆盖" }, null);
    await withVaultWrite(ctx, (lease) => commitVaultBatch(lease, [first]));
    await expect(
      withVaultWrite(other, (lease) => commitVaultBatch(lease, [second])),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(JSON.stringify(await readRawRow(ctx, "meta", "sample"))).not.toContain("隐私哨兵");
    expect((await readVaultRow<{ text: string }>(ctx, sample))?.value.text).toBe("隐私哨兵");
  });

  it("活跃写者每五秒续租，但超过期限且未接管也不可复活", async () => {
    const ctx = await makeTestVault();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const entered = deferred<VaultLease>();
    const resume = deferred();
    const pending = withVaultWrite(ctx, async (lease) => {
      entered.resolve(lease);
      await resume.promise;
    });
    const failure = expect(pending).rejects.toMatchObject({ code: "stale" });
    const lease = await entered.promise;
    const first = (await readRawRow(ctx, "vaultControl", "state")) as { expiresAt: number };
    await vi.advanceTimersByTimeAsync(5000);
    const renewed = (await readRawRow(ctx, "vaultControl", "state")) as { expiresAt: number };
    expect(renewed.expiresAt).toBe(first.expiresAt + 5000);
    vi.setSystemTime(renewed.expiresAt);
    await expect(renewVaultLease(lease)).rejects.toMatchObject({ code: "stale" });
    resume.resolve();
    await failure;
  });

  it.each([
    ["renew", "memory"],
    ["commit", "memory"],
    ["renew", "disk"],
    ["commit", "disk"],
  ] as const)("%s 观察到 %s 租约过期后，墙钟回拨也不能复活", async (operation, expiry) => {
    const ctx = await makeTestVault();
    const reader = await makeTestVault();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const origin = Date.now();
    const entered = deferred<VaultLease>();
    const resume = deferred();
    const pending = withVaultWrite(ctx, async (lease) => {
      entered.resolve(lease);
      await resume.promise;
    }).catch((error: unknown) => error);
    const lease = await entered.promise;
    const write = await prepareVaultWrite(ctx, sample, "must-not-land", null);
    const resultOf = (task: Promise<void>) =>
      task.then(
        () => "accepted",
        (error: { code: string }) => error.code,
      );
    try {
      if (expiry === "disk") {
        // 模拟磁盘期限早于本地快照，确保事务内的期限检查也永久撤销租约。
        await changeRawRow(ctx, "vaultControl", "state", (row) => {
          row.expiresAt = origin + 1000;
        });
      }
      vi.setSystemTime(origin + (expiry === "disk" ? 2000 : 16_000));
      const first = await resultOf(
        operation === "renew" ? renewVaultLease(lease) : commitVaultBatch(lease, [write]),
      );
      vi.setSystemTime(origin);
      const renewal = await resultOf(renewVaultLease(lease));
      const commit = await resultOf(commitVaultBatch(lease, [write]));
      expect({
        first,
        renewal,
        commit,
        aborted: lease.signal.aborted,
        persisted: (await readVaultRow(reader, sample)) !== null,
      }).toEqual({
        first: "stale",
        renewal: "stale",
        commit: "stale",
        aborted: true,
        persisted: false,
      });
    } finally {
      resume.resolve();
      await pending;
    }
  });

  it("后一个行冲突时整笔消息与密钥更新均不提交", async () => {
    const ctx = await makeTestVault();
    const key: RowAddress = { store: "keys", key: "peer", index: {} };
    const writes = [
      await prepareVaultWrite(ctx, key, { chain: 1 }, null),
      await prepareVaultWrite(ctx, sample, "loser", null),
    ];
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "winner", null)]),
    );
    await expect(
      withVaultWrite(ctx, (lease) => commitVaultBatch(lease, writes)),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await readVaultRow(ctx, key)).toBeNull();
    expect((await readVaultRow(ctx, sample))?.value).toBe("winner");
  });

  it.each([true, false, "mixed"])(
    "冻结 A 保持连接时 B 过期接管，A 不可续租或提交：Web Locks=%s",
    async (webLocks) => {
      const request = vi.fn();
      vi.stubGlobal("navigator", webLocks ? { locks: { request } } : {});
      const a = await makeTestVault();
      const b = await makeTestVault();
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const entered = deferred<VaultLease>();
      const resume = deferred();
      const stale = await prepareVaultWrite(a, sample, "stale", null);
      const task = withVaultWrite(a, async (lease) => {
        entered.resolve(lease);
        await resume.promise;
        await commitVaultBatch(lease, [stale]);
      });
      const failure = expect(task).rejects.toMatchObject({ code: "stale" });
      const oldLease = await entered.promise;
      await expect(withVaultWrite(b, async () => undefined)).rejects.toMatchObject({
        code: "busy",
      });
      expireTestLease();
      if (webLocks === "mixed") vi.stubGlobal("navigator", {});
      await withVaultWrite(b, async (lease) =>
        commitVaultBatch(lease, [await prepareVaultWrite(b, sample, "new owner", null)]),
      );
      await expect(renewVaultLease(oldLease)).rejects.toMatchObject({ code: "stale" });
      resume.resolve();
      await failure;
      expect((await readVaultRow(b, sample))?.value).toBe("new owner");
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("同页工作 FIFO；读而未写的依赖也参与 CAS", async () => {
    const ctx = await makeTestVault();
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        withVaultWrite(ctx, async () => {
          order.push(n);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
    await withVaultWrite(ctx, async (lease) => {
      await readVaultRow(ctx, sample);
      // 模拟磁盘在计算期间改变已读取依赖，不能只核对待写行。
      const other = await prepareVaultWrite(
        ctx,
        { store: "keys", key: "peer", index: {} },
        1,
        null,
      );
      const row = await prepareVaultWrite(ctx, sample, "external", null);
      const db = await import("../db").then((m) => m.openVaultDb(ctx));
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("meta", "readwrite");
        tx.objectStore("meta").put({
          key: sample.key,
          revision: row.next!.revision,
          sealed: row.next!.sealed,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      await expect(commitVaultBatch(lease, [other])).rejects.toMatchObject({ code: "conflict" });
    });
  });

  it("锁定失效旧上下文并保留磁盘，其他标签也不能继续读取", async () => {
    const runtime = makeTestRuntime();
    const a = await makeTestVault({ runtime });
    const b = await makeTestVault();
    await withVaultWrite(a, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(a, sample, "retained", null)]),
    );
    await runtime.lockVault();
    expect(runtime.getVaultSnapshot().phase).toBe("locked");
    await expect(readVaultRow(a, sample)).rejects.toMatchObject({ code: "stale" });
    await expect(readVaultRow(b, sample)).rejects.toMatchObject({ code: "stale" });
    expect(await readRawRow(a, "meta", "sample")).toBeDefined();
    expect(await runtime.openVaultSession(a, "session-a", TEST_PASSWORD)).toBe("ready");
    expect((await readVaultRow(runtime.currentVault(), sample))?.value).toBe("retained");
  });

  it("普通结束只清内容保留密钥，旧 session 不能清理新登录", async () => {
    const aRuntime = makeTestRuntime();
    const a = await makeTestVault({ runtime: aRuntime });
    const key: RowAddress = { store: "keys", key: "identity", index: {} };
    await withVaultWrite(a, async (lease) =>
      commitVaultBatch(lease, [
        await prepareVaultWrite(a, sample, "old", null),
        await prepareVaultWrite(a, key, "identity", null),
      ]),
    );
    await aRuntime.endVaultSession(a);
    expect(await readRawRow(a, "meta", "sample")).toBeUndefined();
    expect(await readRawRow(a, "keys", "identity")).toBeDefined();
    const b = await makeTestVault({ sessionId: "session-b" });
    await withVaultWrite(b, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(b, sample, "new", null)]),
    );
    await expect(aRuntime.endVaultSession(a)).rejects.toMatchObject({ code: "stale" });
    expect((await readVaultRow(b, sample))?.value).toBe("new");
  });

  it("公开 activeSessionId 被改写时不得清理内容或接管", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "retain corrupt", null)]),
    );
    await changeRawRow(ctx, "vaultControl", "state", (row) => {
      row.activeSessionId = "forged";
    });
    await expect(runtime.endVaultSession(ctx)).rejects.toMatchObject({ code: "corrupt" });
    expect(await readRawRow(ctx, "meta", "sample")).toBeDefined();
    const other = makeTestRuntime();
    expect(await other.openVaultSession(ctx, "new", TEST_PASSWORD)).toBe("corrupt");
    expect(await readRawRow(ctx, "meta", "sample")).toBeDefined();
  });

  it("已改写密文不能借仅 revision 删除", async () => {
    const ctx = await makeTestVault();
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, sample, "retain", null)]),
    );
    await changeRawRow(ctx, "meta", "sample", (row) => {
      const sealed = row.sealed as { ciphertext: Uint8Array };
      sealed.ciphertext[0] ^= 1;
    });
    await expect(prepareVaultDelete(ctx, sample, 1)).rejects.toMatchObject({ code: "corrupt" });
    expect(await readRawRow(ctx, "meta", "sample")).toBeDefined();
  });
});
