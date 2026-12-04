import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveVaultScope } from "../codec";
import { readVaultFile, setVaultFileStorage } from "../chunks";
import {
  inspectLegacySources,
  legacyDigest,
  legacyEntries,
  legacySourceId,
  openLegacyDb,
  setLegacyCacheSource,
  setLegacyNativeFiles,
  type LegacyNativeFile,
} from "../legacySources";
import {
  migrateLegacySources,
  prepareLegacyMigration,
  setMigrationCheckpointForTests,
  type MigrationStage,
} from "../migration";
import { prepareVaultRef, getVaultHandle } from "../runtime";
import { readVaultRow } from "../writer";
import { setNativeVaultProvider } from "../nativeProvider";
import { VaultError, type ChunkManifest } from "../types";
import {
  failMigrationOnce,
  legacyIdentityExists,
  makeTestRuntime,
  protectedIdentityBytes,
  resetTestStorage,
  seedLegacySources,
  TEST_PASSWORD,
} from "./fixtures";
import { reqDone, txDone } from "../../localdb/db";

beforeEach(() => {
  resetTestStorage();
  localStorage.clear();
});
afterEach(() => {
  setMigrationCheckpointForTests();
  setNativeVaultProvider(null);
  setVaultFileStorage(null);
  setLegacyCacheSource(null);
  setLegacyNativeFiles(null);
  vi.restoreAllMocks();
  resetTestStorage();
});
async function fixture(count = 3) {
  const scope = await deriveVaultScope("https://migration.test/api", "alice");
  const source = await seedLegacySources(scope, count);
  const runtime = makeTestRuntime();
  return {
    scope,
    source,
    runtime,
    open: () =>
      prepareLegacyMigration(
        runtime,
        scope,
        "session-a",
        source.decisions,
        { oldWritersClosed: true },
        TEST_PASSWORD,
      ),
  };
}
async function countOld(userId: string): Promise<number> {
  const db = (await openLegacyDb(userId))!;
  const tx = db.transaction("messages");
  const done = txDone(tx);
  const count = await reqDone(tx.objectStore("messages").count());
  await done;
  db.close();
  return count;
}

describe("可恢复的本地保险库迁移", () => {
  it.each(["web", "native"] as const)(
    "%s 从无 master 且消息/身份/旧附件齐全建立首个 master，501 消息不淘汰",
    async (protection) => {
      const f = await fixture(501);
      const bytes = new TextEncoder().encode("私有附件唯一字节");
      const file: LegacyNativeFile = {
        id: legacyDigest("draft-1-报告.txt"),
        name: "draft-1-报告.txt",
        bytes: bytes.length,
        sha256: legacyDigest(bytes),
      };
      let exists = true;
      setLegacyNativeFiles({
        verifyQuarantine: async () => undefined,
        list: async () => ({ files: exists ? [file] : [], next: null }),
        read: async (_f, offset) => bytes.slice(offset, offset + 512 * 1024),
        remove: async () => {
          exists = false;
          return true;
        },
        quarantine: async () => {
          throw new Error("known draft must not quarantine");
        },
      });
      f.source.decisions.push({
        sourceId: legacySourceId(f.scope, "native-outbox"),
        action: "import",
      });
      if (protection === "native") {
        const masters = new Map<string, Uint8Array>();
        setNativeVaultProvider({
          create: async (ref) => {
            expect(exists).toBe(true);
            expect(legacyIdentityExists(f.scope)).toBe(true);
            expect(await countOld("alice")).toBe(501);
            const master = masters.get(ref.vaultId) ?? crypto.getRandomValues(new Uint8Array(32));
            masters.set(ref.vaultId, master);
            return {
              master: master.slice(),
              wrapper: { kind: "native", provider: "keyring", format: 1 },
            };
          },
          unlock: async (ref) => {
            const master = masters.get(ref.vaultId);
            if (!master) throw new VaultError("unavailable");
            return master.slice();
          },
        });
      }
      const before = await inspectLegacySources(f.scope);
      expect(await indexedDB.databases()).toEqual(
        expect.not.arrayContaining([
          expect.objectContaining({ name: expect.stringContaining("yuanchat-vault-v1") }),
        ]),
      );
      setMigrationCheckpointForTests(async (stage) => {
        if (stage === "prepare") {
          expect(await inspectLegacySources(f.scope)).toEqual(before);
          expect(legacyIdentityExists(f.scope)).toBe(true);
          expect(exists).toBe(true);
        }
      });
      const ctx = await f.open();
      expect(await countOld("alice")).toBe(501);
      expect(legacyIdentityExists(f.scope)).toBe(true);
      const report = await migrateLegacySources(ctx, f.source.decisions);
      expect(report).toEqual({ complete: true, remainingSourceIds: [] });
      expect(exists).toBe(false);
      expect(await protectedIdentityBytes(ctx)).toBe(f.source.identity);
      const tx = getVaultHandle(ctx).db.transaction("messages");
      const done = txDone(tx);
      expect(await reqDone(tx.objectStore("messages").count())).toBe(501);
      await done;
      expect(
        (
          await readVaultRow<{ maxSeq: number }>(ctx, {
            store: "conversations",
            key: "conv",
            index: { updatedAt: 42 },
          })
        )?.value.maxSeq,
      ).toBe(501);
      const outbox = (await readVaultRow<{
        payload: null;
        status: string;
        vaultFile: ChunkManifest;
      }>(ctx, { store: "outbox", key: "draft-1", index: { createdAt: 1 } }))!.value;
      expect(outbox.payload).toBeNull();
      expect(outbox.status).toBe("expired");
      expect(await readVaultFile(ctx, outbox.vaultFile)).toEqual(bytes);
    },
    // 501 条记录逐条加密、读回和写入迁移日志，覆盖率并行运行会放大事务耗时。
    60_000,
  );
  it.each<MigrationStage>([
    "prepare",
    "target-write",
    "verify",
    "before-source-delete",
    "source-delete",
    "file-finish",
    "finalize",
  ])("%s 中断后重入使用相同目标及身份", async (stage) => {
    const f = await fixture();
    const ref = await prepareVaultRef(f.scope);
    await failMigrationOnce(stage);
    if (stage === "prepare") await expect(f.open()).rejects.toBeDefined();
    else {
      const ctx = await f.open();
      await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toBeDefined();
    }
    setMigrationCheckpointForTests();
    const ctx = await f.open();
    expect(ctx.vaultId).toBe(ref.vaultId);
    expect(await migrateLegacySources(ctx, f.source.decisions)).toEqual({
      complete: true,
      remainingSourceIds: [],
    });
    expect(await protectedIdentityBytes(ctx)).toBe(f.source.identity);
  });
  it.each(["broken-json", "bad-length"])("损坏身份 %s 原字节被封存且源保留", async (kind) => {
    const f = await fixture();
    const key = "yuanchat-e2ee:alice:identity";
    localStorage.setItem(
      key,
      kind === "broken-json"
        ? "{broken"
        : JSON.stringify({ ...JSON.parse(f.source.identity), identityDHSec: "YQ==" }),
    );
    const raw = localStorage.getItem(key);
    const ctx = await f.open();
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
      code: "corrupt",
    });
    expect(localStorage.getItem(key)).toBe(raw);
    expect(await protectedIdentityBytes(ctx)).toBeNull();
    expect(f.runtime.getVaultSnapshot().phase).toBe("corrupt");
  });
  it("源值在目标验证后改变时拒绝删除", async () => {
    const f = await fixture();
    const ctx = await f.open();
    let changed = false;
    setMigrationCheckpointForTests(async (stage) => {
      if (!changed && stage === "before-source-delete") {
        changed = true;
        const db = (await openLegacyDb("alice"))!;
        const tx = db.transaction("conversations", "readwrite");
        const done = txDone(tx);
        const row = await reqDone(tx.objectStore("conversations").get("conv"));
        tx.objectStore("conversations").put({ ...row, dto: { last_message: "changed" } });
        await done;
        db.close();
      }
    });
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await countOld("alice")).toBe(3);
    expect(legacyIdentityExists(f.scope)).toBe(true);
    setMigrationCheckpointForTests();
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("已建目标密文后丢失系统钥匙不会创建新 master，并保留两边", async () => {
    const f = await fixture();
    let master: Uint8Array | null = new Uint8Array(32).fill(9);
    const create = vi.fn(async () => ({
      master: master!.slice(),
      wrapper: { kind: "native" as const, provider: "keyring" as const, format: 1 as const },
    }));
    setNativeVaultProvider({
      create,
      unlock: async () => {
        if (!master) throw new VaultError("unavailable");
        return master.slice();
      },
    });
    const ctx = await f.open();
    await failMigrationOnce("target-write");
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toBeDefined();
    const ref = await prepareVaultRef(f.scope);
    master = null;
    setMigrationCheckpointForTests();
    await expect(f.open()).rejects.toMatchObject({ code: "unavailable" });
    expect(f.runtime.getVaultSnapshot().phase).toBe("unavailable");
    expect(create).toHaveBeenCalledOnce();
    expect((await prepareVaultRef(f.scope)).vaultId).toBe(ref.vaultId);
    expect(await countOld("alice")).toBe(3);
    expect(legacyIdentityExists(f.scope)).toBe(true);
  });
  it("超过 JSON 上限的旧响应用分块封存，不截断字节", async () => {
    const f = await fixture(1);
    const body = "私".repeat(1500000);
    const entry = { key: "api-test", store: "api-cache", raw: body, value: body };
    let exists = true;
    setLegacyCacheSource({
      async *entries() {
        if (exists) yield entry;
      },
      checkClients: async () => undefined,
      remove: async () => {
        exists = false;
        return true;
      },
    });
    const decisions = [
      ...f.source.decisions,
      { sourceId: legacySourceId(f.scope, "api-cache"), action: "archive" as const },
    ];
    const ctx = await prepareLegacyMigration(
      f.runtime,
      f.scope,
      "session-a",
      decisions,
      { oldWritersClosed: true },
      TEST_PASSWORD,
    );
    expect((await migrateLegacySources(ctx, decisions)).complete).toBe(true);
    expect(exists).toBe(false);
    expect(await inspectLegacySources(f.scope)).toEqual([]);
  }, 30000);
  it("未确认来源不能直接用 ready 上下文迁移", async () => {
    const f = await fixture();
    await f.runtime.openVaultSession(f.scope, "session-a", TEST_PASSWORD);
    await expect(
      migrateLegacySources(f.runtime.currentVault(), f.source.decisions),
    ).rejects.toMatchObject({ code: "source-unclaimed" });
    const rows = [];
    for await (const row of legacyEntries(f.scope, "l1")) rows.push(row);
    expect(rows.length).toBeGreaterThan(3);
  });
});

describe("迁移故障和元数据边界", () => {
  it("写目标配额不足保留原消息、身份和已固定 claim", async () => {
    const f = await fixture();
    const ctx = await f.open();
    const { IDBObjectStore } = await import("fake-indexeddb");
    const original = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === "conversations" && (value as { sealed?: unknown })?.sealed)
        throw new DOMException("quota", "QuotaExceededError");
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    });
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
      code: "quota",
    });
    expect(await countOld("alice")).toBe(3);
    expect(legacyIdentityExists(f.scope)).toBe(true);
    spy.mockRestore();
    expect((await migrateLegacySources(ctx, f.source.decisions)).complete).toBe(true);
  });
  it("下载元数据主键含地址和原名时磁盘只保留摘要，正文和值都密封", async () => {
    const f = await fixture();
    const key = 'download-file:"https://old.test/api":/home/秘密报告.txt';
    const db = (await openLegacyDb("alice"))!;
    const write = db.transaction("meta", "readwrite");
    const written = txDone(write);
    write
      .objectStore("meta")
      .put({ key, value: { name: "秘密报告.txt", savedPath: "/home/秘密报告.txt" } });
    await written;
    db.close();
    const ctx = await f.open();
    await migrateLegacySources(ctx, f.source.decisions);
    const tx = getVaultHandle(ctx).db.transaction("meta");
    const done = txDone(tx);
    const rows = await reqDone(tx.objectStore("meta").getAll());
    await done;
    expect(JSON.stringify(rows)).not.toMatch(/秘密|old.test|\/home/);
    expect(
      (
        await readVaultRow<{ key: string; value: unknown }>(ctx, {
          store: "meta",
          key: `legacy-meta:${legacyDigest(key)}`,
          index: {},
        })
      )?.value.key,
    ).toBe(key);
  });
  it("源文件删除失败报告未完成，重试复用相同保护指针", async () => {
    const f = await fixture();
    const bytes = new Uint8Array([7, 8]);
    const file = {
      id: legacyDigest("draft-1-报告.txt"),
      name: "draft-1-报告.txt",
      bytes: 2,
      sha256: legacyDigest(bytes),
    };
    let exists = true;
    let removeAllowed = false;
    setLegacyNativeFiles({
      verifyQuarantine: async () => undefined,
      list: async () => ({ files: exists ? [file] : [], next: null }),
      read: async () => bytes,
      remove: async () => {
        if (!removeAllowed) return false;
        exists = false;
        return true;
      },
      quarantine: async () => {
        throw new Error("known file");
      },
    });
    f.source.decisions.push({
      sourceId: legacySourceId(f.scope, "native-outbox"),
      action: "import",
    });
    const ctx = await f.open();
    const first = await migrateLegacySources(ctx, f.source.decisions);
    expect(first.complete).toBe(false);
    expect(exists).toBe(true);
    const target = { store: "outbox" as const, key: "draft-1", index: { createdAt: 1 } };
    const before = await readVaultRow(ctx, target);
    removeAllowed = true;
    expect((await migrateLegacySources(ctx, f.source.decisions)).complete).toBe(true);
    expect(await readVaultRow(ctx, target)).toEqual(before);
  });
  it("锁定的旧上下文不能在 chunk 读失败后删除文件或回退", async () => {
    const f = await fixture();
    const ctx = await f.open();
    await f.runtime.lockVault();
    await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
      code: "stale",
    });
    expect(await countOld("alice")).toBe(3);
  });
  it("未知原生文件只调用独立隔离能力，不进入当前聊天投影", async () => {
    const f = await fixture();
    const file = {
      id: legacyDigest("orphan-secret.bin"),
      name: "orphan-secret.bin",
      bytes: 5,
      sha256: legacyDigest(new Uint8Array(5)),
    };
    let exists = true;
    const quarantine = vi.fn(async () => true);
    setLegacyNativeFiles({
      verifyQuarantine: async () => undefined,
      list: async () => ({ files: exists ? [file] : [], next: null }),
      read: async () => {
        throw new Error("unknown file must stay native");
      },
      remove: async () => {
        exists = false;
        return true;
      },
      quarantine,
    });
    f.source.decisions.push({
      sourceId: legacySourceId(f.scope, "native-outbox"),
      action: "archive",
    });
    const ctx = await f.open();
    expect((await migrateLegacySources(ctx, f.source.decisions)).complete).toBe(true);
    expect(quarantine).toHaveBeenCalledWith(file);
    const archived = await readVaultRow(ctx, {
      store: "legacyArchive",
      key: `legacy-native:${file.id}`,
      index: {},
    });
    expect(JSON.stringify(archived)).not.toContain("orphan-secret");
  });
});

it("目标身份已被新链路使用时重入不覆盖，并保留尚未清理的旧身份", async () => {
  const f = await fixture();
  const decisions = f.source.decisions.filter((d) => d.sourceId.startsWith("e2ee-localStorage:"));
  const ctx = await prepareLegacyMigration(
    f.runtime,
    f.scope,
    "session-a",
    decisions,
    { oldWritersClosed: true },
    TEST_PASSWORD,
  );
  await failMigrationOnce("before-source-delete");
  await expect(migrateLegacySources(ctx, decisions)).rejects.toBeDefined();
  setMigrationCheckpointForTests();
  const { withVaultWrite, commitVaultBatch, prepareVaultWrite } = await import("../writer");
  const address = { store: "keys" as const, key: "identity", index: {} };
  const prior = (await readVaultRow<Record<string, unknown>>(ctx, address))!;
  const changed = { ...prior.value, signedPreKeyId: 77 };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [await prepareVaultWrite(ctx, address, changed, prior.revision)]);
  });
  await expect(migrateLegacySources(ctx, decisions)).rejects.toMatchObject({ code: "conflict" });
  expect((await readVaultRow(ctx, address))?.value).toEqual(changed);
  expect(localStorage.getItem("yuanchat-e2ee:alice:identity")).toBe(f.source.identity);
});

it("原生隔离副本认证失败保留未知明文，不能只相信完成返回值", async () => {
  const f = await fixture();
  const file = {
    id: legacyDigest("unknown.bin"),
    name: "unknown.bin",
    bytes: 1,
    sha256: legacyDigest(new Uint8Array([1])),
  };
  let exists = true;
  setLegacyNativeFiles({
    list: async () => ({ files: exists ? [file] : [], next: null }),
    read: async () => new Uint8Array([1]),
    quarantine: async () => true,
    verifyQuarantine: async () => {
      throw new VaultError("corrupt");
    },
    remove: async () => {
      exists = false;
      return true;
    },
  });
  f.source.decisions.push({
    sourceId: legacySourceId(f.scope, "native-outbox"),
    action: "archive",
  });
  const ctx = await f.open();
  await expect(migrateLegacySources(ctx, f.source.decisions)).rejects.toMatchObject({
    code: "corrupt",
  });
  expect(exists).toBe(true);
  expect(f.runtime.getVaultSnapshot().phase).toBe("corrupt");
});
