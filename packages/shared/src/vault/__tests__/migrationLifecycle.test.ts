import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deriveVaultScope } from "../codec";
import { readVaultFile } from "../chunks";
import { getVaultHandle } from "../runtime";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import {
  legacyDigest,
  legacySourceId,
  openLegacyDb,
  setLegacyCacheSource,
  setLegacyNativeFiles,
  type LegacySource,
} from "../legacySources";
import {
  migrateLegacySources,
  prepareLegacyMigration,
  setMigrationCheckpointForTests,
} from "../migration";
import { reqDone, txDone } from "../../localdb/db";
import { VaultError, type ChunkManifest } from "../types";
import { makeTestRuntime, resetTestStorage, seedLegacySources, TEST_PASSWORD } from "./fixtures";

beforeEach(() => {
  resetTestStorage();
  localStorage.clear();
});
afterEach(() => {
  setMigrationCheckpointForTests();
  setLegacyCacheSource(null);
  setLegacyNativeFiles(null);
  vi.restoreAllMocks();
  resetTestStorage();
});

it.each(["lock", "retire"] as const)(
  "旧 L1 开库 await 期间 %s 后不能派发源删除",
  async (operation) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    const source = await seedLegacySources(scope, 1);
    const runtime = makeTestRuntime();
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "old",
      source.decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    let armed = false,
      interrupted = false;
    const original = indexedDB.open.bind(indexedDB);
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      const request = original(name, version);
      if (name === "yuanchat-l1-alice" && armed && !interrupted) {
        interrupted = true;
        let listener: IDBOpenDBRequest["onsuccess"];
        Object.defineProperty(request, "onsuccess", {
          get: () => async (event: Event) => {
            if (operation === "lock") await runtime.lockVault();
            else await runtime.endVaultSession(ctx);
            listener?.call(request, event);
          },
          set: (value) => {
            listener = value;
          },
        });
      }
      return request;
    });
    setMigrationCheckpointForTests((stage) => {
      if (stage === "before-source-delete") armed = true;
    });
    await expect(migrateLegacySources(ctx, source.decisions)).rejects.toMatchObject({
      code: "stale",
    });
    spy.mockRestore();
    expect(interrupted).toBe(true);
    const db = (await openLegacyDb("alice"))!;
    const tx = db.transaction("conversations");
    const done = txDone(tx);
    expect(await reqDone(tx.objectStore("conversations").count())).toBe(1);
    await done;
    db.close();
    setMigrationCheckpointForTests();
    const next = await prepareLegacyMigration(
      runtime,
      scope,
      "new",
      source.decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    expect((await migrateLegacySources(next, source.decisions)).complete).toBe(true);
  },
);

it.each(["lock", "retire"] as const)(
  "localStorage 源比较触发 %s 时同步删除仍被拒绝",
  async (operation) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    await seedLegacySources(scope, 1);
    const runtime = makeTestRuntime();
    const decisions = [
      { sourceId: legacySourceId(scope, "e2ee-localStorage"), action: "import" as const },
    ];
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "old",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    let armed = false;
    let retirement: Promise<void> | undefined;
    const original = localStorage.getItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, "getItem").mockImplementation((key) => {
      if (armed && !retirement && key.endsWith(":identity"))
        retirement = operation === "lock" ? runtime.lockVault() : runtime.endVaultSession(ctx);
      return original(key);
    });
    setMigrationCheckpointForTests((stage) => {
      if (stage === "before-source-delete") armed = true;
    });
    await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "stale" });
    await retirement;
    spy.mockRestore();
    expect(original("yuanchat-e2ee:alice:identity")).not.toBeNull();
  },
);

it.each(["api-cache", "native-outbox"] as const)(
  "%s 的异步源校验完成前退休，guard 阻止最终删除",
  async (kind: LegacySource["kind"]) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    const runtime = makeTestRuntime();
    let exists = true;
    let deleted = false;
    const decisions = [{ sourceId: legacySourceId(scope, kind), action: "archive" as const }];
    let retire = async () => {};
    if (kind === "api-cache")
      setLegacyCacheSource({
        checkClients: async () => {},
        async *entries() {
          if (exists)
            yield { key: "response", store: kind, raw: "old response", value: "old response" };
        },
        remove: async (_entry, guard) => {
          await retire();
          await guard.check();
          guard.assertCurrent();
          deleted = true;
          exists = false;
          return true;
        },
      });
    else {
      const file = {
        id: legacyDigest("orphan"),
        name: "orphan",
        bytes: 1,
        sha256: legacyDigest(new Uint8Array([1])),
      };
      setLegacyNativeFiles({
        list: async () => ({ files: exists ? [file] : [], next: null }),
        read: async () => new Uint8Array([1]),
        quarantine: async () => true,
        verifyQuarantine: async () => {},
        remove: async (_file, guard) => {
          await retire();
          await guard.check();
          guard.assertCurrent();
          deleted = true;
          exists = false;
          return true;
        },
      });
    }
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "old",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    retire = () => runtime.endVaultSession(ctx);
    await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "stale" });
    expect(exists).toBe(true);
    expect(deleted).toBe(false);
  },
);

// 保留真实的超限归档，迁移、登出和再次解锁都会认证完整分块。
it("超过 JSON 上限的归档跨普通登出保留完整字节，正常消息与媒体块照常清除", async () => {
  const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
  const source = await seedLegacySources(scope, 1);
  const runtime = makeTestRuntime();
  const raw = "x".repeat(4 * 1024 * 1024 + 17);
  let exists = true;
  const entry = { key: "archive", store: "api-cache", raw, value: raw };
  setLegacyCacheSource({
    checkClients: async () => {},
    async *entries() {
      if (exists) yield entry;
    },
    remove: async (_entry, guard) => {
      await guard.check();
      guard.assertCurrent();
      exists = false;
      return true;
    },
  });
  const sourceId = legacySourceId(scope, "api-cache");
  const decisions = [...source.decisions, { sourceId, action: "archive" as const }];
  const ctx = await prepareLegacyMigration(
    runtime,
    scope,
    "old",
    decisions,
    { oldWritersClosed: true },
    TEST_PASSWORD,
  );
  expect((await migrateLegacySources(ctx, decisions)).complete).toBe(true);
  const archiveAddress = {
    store: "legacyArchive" as const,
    key: `legacy:${sourceId}:${legacyDigest(JSON.stringify([entry.store, entry.key]))}`,
    index: {},
  };
  const archived = (await readVaultRow<{ manifest: ChunkManifest }>(ctx, archiveAddress))!.value;
  const media = (await readVaultRow<{ manifest: ChunkManifest }>(ctx, {
    store: "media",
    key: "media-test",
    index: { bytes: 4, lastAccessAt: 1 },
  }))!.value;
  expect(new TextDecoder().decode(await readVaultFile(ctx, archived.manifest))).toBe(raw);
  await runtime.endVaultSession(ctx);
  expect(await runtime.openVaultSession(scope, "new", TEST_PASSWORD)).toBe("ready");
  const next = runtime.currentVault();
  expect(new TextDecoder().decode(await readVaultFile(next, archived.manifest))).toBe(raw);
  expect(exists).toBe(false);
  expect(
    await readVaultRow(next, {
      store: "messages",
      key: "m-0001",
      index: { conversationId: "conv", seq: 1 },
    }),
  ).toBeNull();
  await expect(readVaultFile(next, media.manifest)).rejects.toMatchObject({ code: "corrupt" });
  const tx = getVaultHandle(next).db.transaction("vaultChunks");
  const done = txDone(tx);
  const keys = await reqDone(tx.objectStore("vaultChunks").getAllKeys());
  await done;
  expect(
    keys.every((key) =>
      String(key).startsWith(`${archived.manifest.fileId}:${archived.manifest.generation}:`),
    ),
  ).toBe(true);
  const again = await prepareLegacyMigration(
    runtime,
    scope,
    "new",
    decisions,
    { oldWritersClosed: true },
    TEST_PASSWORD,
  );
  expect((await migrateLegacySources(again, decisions)).complete).toBe(true);
}, 30_000);

it("封存引用认证失败时不执行选择性清理", async () => {
  const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
  const runtime = makeTestRuntime();
  await runtime.openVaultSession(scope, "old", TEST_PASSWORD);
  const ctx = runtime.currentVault();
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [
      await prepareVaultWrite(
        ctx,
        { store: "messages", key: "m", index: { conversationId: "conv", seq: 1 } },
        { text: "keep" },
        null,
      ),
      await prepareVaultWrite(
        ctx,
        { store: "legacyArchive", key: "broken", index: {} },
        { raw: "archive" },
        null,
      ),
    ]);
  });
  const tx = getVaultHandle(ctx).db.transaction("legacyArchive", "readwrite");
  const done = txDone(tx);
  const row = await reqDone(tx.objectStore("legacyArchive").get("broken"));
  row.sealed.ciphertext[0] ^= 1;
  tx.objectStore("legacyArchive").put(row);
  await done;
  await expect(runtime.endVaultSession(ctx)).rejects.toBeInstanceOf(VaultError);
  const { readRawRow } = await import("./fixtures");
  expect(await readRawRow(ctx, "messages", "m")).toBeDefined();
});

it.each(["before-dispatch", "in-flight"] as const)(
  "媒体源删除 %s 退休后恢复，不留下已清除内容的临时块",
  async (moment) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    await seedLegacySources(scope, 1);
    localStorage.clear();
    const db = (await openLegacyDb("alice"))!;
    const tx = db.transaction(["conversations", "messages", "outbox", "meta"], "readwrite");
    const done = txDone(tx);
    for (const store of ["conversations", "messages", "outbox", "meta"])
      tx.objectStore(store).clear();
    await done;
    db.close();
    const runtime = makeTestRuntime();
    const decisions = [{ sourceId: legacySourceId(scope, "l1"), action: "import" as const }];
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "old",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    let retirement: Promise<void> | undefined;
    const { IDBObjectStore } = await import("fake-indexeddb");
    const remove = IDBObjectStore.prototype.delete;
    const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
      this: IDBObjectStore,
      key,
    ) {
      const request = remove.call(this, key);
      if (moment === "in-flight" && this.name === "media" && !retirement)
        retirement = runtime.endVaultSession(ctx);
      return request;
    });
    setMigrationCheckpointForTests(async (stage) => {
      if (stage === "before-source-delete" && moment === "before-dispatch") {
        retirement = runtime.endVaultSession(ctx);
        await retirement;
      }
    });
    await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "stale" });
    await retirement;
    spy.mockRestore();
    setMigrationCheckpointForTests();
    const next = await prepareLegacyMigration(
      runtime,
      scope,
      "new",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    expect((await migrateLegacySources(next, decisions)).complete).toBe(true);
    const media = await readVaultRow<{ manifest: ChunkManifest }>(next, {
      store: "media",
      key: "media-test",
      index: { bytes: 4, lastAccessAt: 1 },
    });
    if (moment === "before-dispatch") {
      expect(Array.from(await readVaultFile(next, media!.value.manifest))).toEqual([1, 2, 3, 4]);
    } else {
      expect(media).toBeNull();
      const tx = getVaultHandle(next).db.transaction("vaultChunks");
      const done = txDone(tx);
      expect(await reqDone(tx.objectStore("vaultChunks").count())).toBe(0);
      await done;
    }
  },
);

it.each(["before-dispatch", "in-flight"] as const)(
  "已知原生附件 %s 退休，恢复清理 helper 与普通密文块",
  async (moment) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    const source = await seedLegacySources(scope, 1);
    const bytes = new Uint8Array([7, 8, 9]);
    const file = {
      id: legacyDigest("draft-1-报告.txt"),
      name: "draft-1-报告.txt",
      bytes: bytes.length,
      sha256: legacyDigest(bytes),
    };
    let exists = true;
    let quarantined = false;
    const runtime = makeTestRuntime();
    let retire = async () => {};
    setLegacyNativeFiles({
      list: async () => ({ files: exists ? [file] : [], next: null }),
      read: async () => bytes.slice(),
      quarantine: async () => {
        quarantined = true;
        return true;
      },
      verifyQuarantine: async () => {
        expect(quarantined).toBe(true);
      },
      remove: async (_file, guard) => {
        if (moment === "before-dispatch") await retire();
        await guard.check();
        guard.assertCurrent();
        // 模拟已经进入系统的删除命令，退休不能撤销已派发的单次操作。
        if (moment === "in-flight") await retire();
        exists = false;
        return true;
      },
    });
    const decisions = [
      ...source.decisions,
      { sourceId: legacySourceId(scope, "native-outbox"), action: "import" as const },
    ];
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "old",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    retire = () => runtime.endVaultSession(ctx);
    await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "stale" });
    expect(exists).toBe(moment === "before-dispatch");
    expect(quarantined).toBe(false);
    retire = async () => {};
    const next = await prepareLegacyMigration(
      runtime,
      scope,
      "new",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    expect((await migrateLegacySources(next, decisions)).complete).toBe(true);
    expect(quarantined).toBe(moment === "before-dispatch");
    expect(
      await readVaultRow(next, {
        store: "legacyArchive",
        key: `migration-native:${file.id}`,
        index: {},
      }),
    ).toBeNull();
    expect(
      await readVaultRow(next, { store: "outbox", key: "draft-1", index: { createdAt: 1 } }),
    ).toBeNull();
    const tx = getVaultHandle(next).db.transaction("vaultChunks");
    const done = txDone(tx);
    expect(await reqDone(tx.objectStore("vaultChunks").count())).toBe(0);
    await done;
  },
);

it.each(["lock", "retire"] as const)(
  "其他运行时 %s 的持久 epoch 阻止旧迁移删除身份",
  async (operation) => {
    const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
    await seedLegacySources(scope, 1);
    const runtime = makeTestRuntime();
    const decisions = [
      { sourceId: legacySourceId(scope, "e2ee-localStorage"), action: "import" as const },
    ];
    const ctx = await prepareLegacyMigration(
      runtime,
      scope,
      "same",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    const other = makeTestRuntime();
    const otherCtx = await prepareLegacyMigration(
      other,
      scope,
      "same",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    setMigrationCheckpointForTests(async (stage) => {
      if (stage === "before-source-delete") {
        if (operation === "lock") await other.lockVault();
        else await other.endVaultSession(otherCtx);
      }
    });
    await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "stale" });
    expect(localStorage.getItem("yuanchat-e2ee:alice:identity")).not.toBeNull();
  },
);

it("归档快照之后同条记录改变，清理事务 CAS 拒绝且保留普通内容", async () => {
  const scope = await deriveVaultScope("https://lifecycle.test/api", "alice");
  const runtime = makeTestRuntime();
  await runtime.openVaultSession(scope, "old", TEST_PASSWORD);
  const ctx = runtime.currentVault();
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [
      await prepareVaultWrite(
        ctx,
        { store: "legacyArchive", key: "archive", index: {} },
        { raw: "old" },
        null,
      ),
      await prepareVaultWrite(
        ctx,
        { store: "messages", key: "keep", index: { conversationId: "conv", seq: 1 } },
        { text: "keep" },
        null,
      ),
    ]);
  });
  const { readRawRow } = await import("./fixtures");
  const row = (await readRawRow(ctx, "legacyArchive", "archive")) as {
    sealed: { ciphertext: Uint8Array };
  };
  row.sealed.ciphertext[0] ^= 1;
  const { IDBDatabase } = await import("fake-indexeddb");
  const transaction = IDBDatabase.prototype.transaction;
  let changed = false;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    stores,
    mode,
    options,
  ) {
    if (
      !changed &&
      Array.isArray(stores) &&
      stores.includes("vaultChunks") &&
      mode === "readwrite"
    ) {
      changed = true;
      // 在退休快照完成与清理事务创建之间排入另一写者的修改，行数保持不变。
      transaction.call(this, "legacyArchive", "readwrite").objectStore("legacyArchive").put(row);
    }
    return transaction.call(this, stores, mode, options);
  });
  await expect(runtime.endVaultSession(ctx)).rejects.toMatchObject({ code: "conflict" });
  expect(changed).toBe(true);
  expect(await readRawRow(ctx, "messages", "keep")).toBeDefined();
});
