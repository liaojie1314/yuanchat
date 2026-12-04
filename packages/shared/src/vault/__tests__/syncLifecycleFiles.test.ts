import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stageVaultFile, readVaultFile, setVaultFileStorage } from "../chunks";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import { drainOutboxFileCleanup } from "../../store/outboxSync";
import type { ChunkManifest, VaultContext, VaultFileStorage } from "../types";
import {
  makeTestRuntime,
  makeTestVault,
  resetTestStorage,
  changeRawRow,
  readRawRow,
} from "./fixtures";

/** 专用密文存储，不使用文件名/目录访问，也不替代待测codec。 */
function files() {
  const disk = new Map<string, Uint8Array>();
  let failRemove = false;
  const key = (file: { fileId: string; generation: string }, suffix: number | string) =>
    `${file.fileId}:${file.generation}:${suffix}`;
  const storage: VaultFileStorage = {
    create: async () => undefined,
    write: async (_ctx, file, index, bytes) => {
      disk.set(key(file, index), bytes.slice());
    },
    finish: async (_ctx, file, bytes) => {
      disk.set(key(file, "manifest"), bytes.slice());
    },
    read: async (_ctx, file, index) => {
      const hit = disk.get(key(file, index));
      if (!hit) throw new Error("missing");
      return hit.slice();
    },
    readManifest: async (_ctx, file) => {
      const hit = disk.get(key(file, "manifest"));
      if (!hit) throw new Error("missing");
      return hit.slice();
    },
    remove: vi.fn(async (_ctx, file) => {
      if (failRemove) throw new Error("busy");
      for (const id of disk.keys())
        if (id.startsWith(`${file.fileId}:${file.generation}:`)) disk.delete(id);
    }),
  };
  setVaultFileStorage(storage);
  return {
    disk,
    storage,
    fail: (value: boolean) => {
      failRemove = value;
    },
  };
}
const meta = (key: string) => ({ store: "meta" as const, key, index: {} });

beforeEach(resetTestStorage);
afterEach(() => {
  setVaultFileStorage(null);
  resetTestStorage();
  vi.restoreAllMocks();
});

/** 用真实密封行和分块预置所有已存在的文件来源。 */
async function seed(ctx: VaultContext) {
  const manifests: ChunkManifest[] = [];
  for (const value of ["1", "2", "3", "4", "5", "6"]) {
    manifests.push(
      await stageVaultFile(
        ctx,
        { fileId: value.repeat(32), generation: value.repeat(32) },
        new Uint8Array([Number(value)]),
      ),
    );
  }
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [
      await prepareVaultWrite(
        ctx,
        { store: "outbox", key: "draft", index: { createdAt: 1 } },
        {
          clientMsgId: "draft",
          conversationId: "conv",
          payload: null,
          vaultFile: manifests[0],
          draft: { vaultFile: manifests[0] },
          createdAt: 1,
          status: "pending",
          attempts: 0,
        },
        null,
      ),
      await prepareVaultWrite(
        ctx,
        { store: "media", key: "media", index: { bytes: 1, lastAccessAt: 1 } },
        {
          objectKey: "media",
          manifest: manifests[1],
          bytes: 1,
          lastAccessAt: 1,
          mimeType: "image/png",
        },
        null,
      ),
      await prepareVaultWrite(
        ctx,
        meta("outbox-file:writing"),
        {
          clientMsgId: "writing",
          conversationId: "conv",
          fileName: "原文件.txt",
          mime: "text/plain",
          state: "writing",
          fileRef: manifests[2],
        },
        null,
      ),
      await prepareVaultWrite(ctx, meta("media-cleanup:old"), { file: manifests[3] }, null),
      await prepareVaultWrite(ctx, meta("cleanup"), { files: [manifests[4], manifests[5]] }, null),
      // 档案仍引用的代次不能进入普通内容清理。
      await prepareVaultWrite(
        ctx,
        { store: "legacyArchive", key: "archive", index: {} },
        { manifest: manifests[5] },
        null,
      ),
      await prepareVaultWrite(ctx, meta("recalled:message"), true, null),
    ]);
  });
  return manifests;
}

describe("退出内容与原生文件清理的一次提交", () => {
  it("新session清内容时原子收集五类文件来源，保留档案代次", async () => {
    const runtime = makeTestRuntime();
    const old = await makeTestVault({ runtime, sessionId: "old" });
    const disk = files();
    const manifests = await seed(old);
    const fresh = await makeTestVault({ runtime, sessionId: "fresh" });
    expect(await readRawRow(fresh, "outbox", "draft")).toBeUndefined();
    expect(await readRawRow(fresh, "media", "media")).toBeUndefined();
    const cleanup = await readVaultRow<{ files: unknown[] }>(fresh, meta("cleanup"));
    expect(cleanup?.value.files).toHaveLength(5);
    expect(JSON.stringify(await readRawRow(fresh, "meta", "cleanup"))).not.toContain(
      manifests[0].fileId,
    );
    expect(await drainOutboxFileCleanup(fresh)).toBe(5);
    expect(await readVaultRow(fresh, meta("cleanup"))).toBeNull();
    expect(disk.disk.size).toBe(2);
    expect(await readVaultFile(fresh, manifests[5])).toEqual(new Uint8Array([6]));
  });
  it("原生清理失败保留固定journal，重试不复活内容", async () => {
    const runtime = makeTestRuntime();
    const old = await makeTestVault({ runtime, sessionId: "old" });
    const disk = files();
    await seed(old);
    const fresh = await makeTestVault({ runtime, sessionId: "fresh" });
    disk.fail(true);
    expect(await drainOutboxFileCleanup(fresh)).toBe(0);
    expect(
      (await readVaultRow<{ files: unknown[] }>(fresh, meta("cleanup")))?.value.files,
    ).toHaveLength(5);
    expect(await readRawRow(fresh, "outbox", "draft")).toBeUndefined();
    disk.fail(false);
    expect(await drainOutboxFileCleanup(fresh)).toBe(5);
  });
  it("坏文件引用来源认证失败时保留旧内容，不先清行再丢清理记录", async () => {
    const runtime = makeTestRuntime();
    const old = await makeTestVault({ runtime, sessionId: "old" });
    files();
    await seed(old);
    await changeRawRow(old, "outbox", "draft", (row) => {
      const sealed = row.sealed as { ciphertext: Uint8Array };
      sealed.ciphertext[0] ^= 1;
    });
    const before = await readRawRow(old, "outbox", "draft");
    await expect(makeTestVault({ runtime, sessionId: "fresh" })).rejects.toThrow();
    expect(await readRawRow(old, "outbox", "draft")).toEqual(before);
    expect(await readRawRow(old, "media", "media")).toBeDefined();
  });
});
