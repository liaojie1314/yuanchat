import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { readVaultFile, setVaultFileStorage, stageVaultFile } from "../chunks";
import { VaultError, type VaultFileRef, type VaultFileStorage, type VaultRef } from "../types";
import { deferred, makeTestRuntime, makeTestVault, resetTestStorage } from "./fixtures";

const CHUNK_BYTES = 512 * 1024;
const file: VaultFileRef = { fileId: "1".repeat(32), generation: "2".repeat(32) };

/** 内存密文存储实现完成后不可改写的契约；篡改由测试直接改 Map 完成。 */
function memoryFiles() {
  const files = new Map<string, { chunks: Map<number, Uint8Array>; manifest?: Uint8Array }>();
  const address = (ref: VaultRef, part: VaultFileRef) =>
    JSON.stringify([ref.serverScope, ref.userId, ref.vaultId, part.fileId, part.generation]);
  const get = (ref: VaultRef, part: VaultFileRef) => {
    const value = files.get(address(ref, part));
    if (!value) throw new VaultError("corrupt");
    return value;
  };
  const storage: VaultFileStorage = {
    create: vi.fn(async (ref, part) => {
      const key = address(ref, part);
      if (files.has(key)) throw new VaultError("conflict");
      files.set(key, { chunks: new Map() });
    }),
    write: vi.fn(async (ref, part, index, bytes) => {
      const item = get(ref, part);
      if (item.manifest || item.chunks.has(index)) throw new VaultError("conflict");
      item.chunks.set(index, bytes.slice());
    }),
    read: vi.fn(async (ref, part, index) => {
      const bytes = get(ref, part).chunks.get(index);
      if (!bytes) throw new VaultError("corrupt");
      return bytes.slice();
    }),
    readManifest: vi.fn(async (ref, part) => {
      const bytes = get(ref, part).manifest;
      if (!bytes) throw new VaultError("corrupt");
      return bytes.slice();
    }),
    finish: vi.fn(async (ref, part, bytes) => {
      const item = get(ref, part);
      if (item.manifest) throw new VaultError("conflict");
      item.manifest = bytes.slice();
    }),
    remove: vi.fn(async (ref, part) => {
      files.delete(address(ref, part));
    }),
  };
  return { storage, files, get };
}

beforeEach(resetTestStorage);
afterEach(() => {
  setVaultFileStorage(null);
  vi.restoreAllMocks();
  resetTestStorage();
});

describe("认证分块文件", () => {
  it.each([0, 1, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 2 * 1024 * 1024 + 1])(
    "%i 字节通过真实加密完整读回，每次存储只收到有界密文",
    async (size) => {
      const ctx = await makeTestVault();
      const { storage } = memoryFiles();
      setVaultFileStorage(storage);
      const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
      const manifest = await stageVaultFile(ctx, file, bytes);
      expect(manifest).toMatchObject({
        ...file,
        plainBytes: size,
        chunkBytes: CHUNK_BYTES,
        count: Math.ceil(size / CHUNK_BYTES),
      });
      expect(manifest.sha256).toBe(
        Array.from(sha256(bytes), (b) => b.toString(16).padStart(2, "0")).join(""),
      );
      expect(sha256(await readVaultFile(ctx, manifest))).toEqual(sha256(bytes));
      const writes = vi.mocked(storage.write).mock.calls;
      expect(writes).toHaveLength(manifest.count);
      for (const [, , , sealed] of writes) {
        expect(sealed.length).toBeGreaterThanOrEqual(29);
        expect(sealed.length).toBeLessThanOrEqual(CHUNK_BYTES + 29);
      }
      if (manifest.count)
        expect(vi.mocked(storage.readManifest).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(storage.read).mock.invocationCallOrder[0],
        );
    },
  );

  it.each(["flip", "swap", "duplicate", "truncate", "append", "manifest"])(
    "拒绝 %s 篡改，不交付部分明文",
    async (tamper) => {
      const ctx = await makeTestVault();
      const { storage, files } = memoryFiles();
      setVaultFileStorage(storage);
      // 前两块长度和正文完全相同，必须靠索引 AAD 拒绝交换，不能只靠长度或总摘要。
      const manifest = await stageVaultFile(ctx, file, new Uint8Array(2 * CHUNK_BYTES + 3).fill(7));
      const raw = [...files.values()][0];
      const first = raw.chunks.get(0)!;
      const second = raw.chunks.get(1)!;
      if (tamper === "flip") first[20] ^= 1;
      if (tamper === "swap") {
        raw.chunks.set(0, second);
        raw.chunks.set(1, first);
      }
      if (tamper === "duplicate") raw.chunks.set(1, first.slice());
      if (tamper === "truncate") raw.chunks.delete(1);
      if (tamper === "append") raw.chunks.set(1, new Uint8Array([...second, 0]));
      if (tamper === "manifest") raw.manifest![20] ^= 1;
      await expect(readVaultFile(ctx, manifest)).rejects.toMatchObject({ code: "corrupt" });
      if (tamper === "manifest") expect(storage.read).not.toHaveBeenCalled();
      expect(storage.remove).not.toHaveBeenCalled();
    },
  );

  it.each(["plainBytes", "count", "sha256"])("拒绝调用方伪造 manifest 的 %s", async (field) => {
    const ctx = await makeTestVault();
    const { storage } = memoryFiles();
    setVaultFileStorage(storage);
    const manifest = await stageVaultFile(ctx, file, new Uint8Array(9));
    const forged = { ...manifest, [field]: field === "sha256" ? "0".repeat(64) : 99 };
    await expect(readVaultFile(ctx, forged)).rejects.toMatchObject({ code: "corrupt" });
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("不能把同一密文 generation 搬到另一账号、服务器或文件 id", async () => {
    const ctx = await makeTestVault();
    const other = await makeTestVault({ userId: "bob" });
    const otherServer = await makeTestVault({ serverBase: "https://other.test/api" });
    const { storage } = memoryFiles();
    setVaultFileStorage(storage);
    const manifest = await stageVaultFile(ctx, file, new Uint8Array(19).fill(4));
    const readManifest = storage.readManifest;
    const read = storage.read;
    storage.readManifest = vi.fn(async () => readManifest(ctx, file));
    storage.read = vi.fn(async (_ref, _file, index) => read(ctx, file, index));
    await expect(readVaultFile(other, manifest)).rejects.toMatchObject({ code: "corrupt" });
    await expect(readVaultFile(otherServer, manifest)).rejects.toMatchObject({ code: "corrupt" });
    await expect(readVaultFile(ctx, { ...manifest, fileId: "a".repeat(32) })).rejects.toMatchObject(
      { code: "corrupt" },
    );
    await expect(
      readVaultFile(ctx, { ...manifest, generation: "f".repeat(32) }),
    ).rejects.toMatchObject({ code: "corrupt" });
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("重用已存在 generation 的失败不会删除已有文件", async () => {
    const ctx = await makeTestVault();
    const { storage } = memoryFiles();
    setVaultFileStorage(storage);
    const manifest = await stageVaultFile(ctx, file, new Uint8Array([1, 2, 3]));
    await expect(stageVaultFile(ctx, file, new Uint8Array([4]))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(storage.remove).not.toHaveBeenCalled();
    expect(await readVaultFile(ctx, manifest)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("写入期间锁定只清理本次 generation，其他文件不受影响", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    const { storage, files } = memoryFiles();
    setVaultFileStorage(storage);
    const kept = await stageVaultFile(ctx, file, new Uint8Array([1]));
    const write = storage.write;
    const entered = deferred();
    const resume = deferred();
    storage.write = vi.fn(async (...args: Parameters<VaultFileStorage["write"]>) => {
      await write(...args);
      entered.resolve();
      await resume.promise;
    });
    const next = { ...file, generation: "3".repeat(32) };
    const pending = stageVaultFile(ctx, next, new Uint8Array(CHUNK_BYTES + 1));
    const failed = expect(pending).rejects.toMatchObject({ code: "stale" });
    await entered.promise;
    await runtime.lockVault();
    resume.resolve();
    await failed;
    expect(storage.finish).toHaveBeenCalledTimes(1);
    expect(storage.remove).toHaveBeenCalledTimes(1);
    expect(vi.mocked(storage.remove).mock.calls[0][1]).toEqual(next);
    expect(files.size).toBe(1);
    expect(kept.generation).toBe(file.generation);
  });

  it("另一标签锁定时，已返回的文件 I/O 也不能交付明文", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    const { storage } = memoryFiles();
    setVaultFileStorage(storage);
    const manifest = await stageVaultFile(ctx, file, new Uint8Array([1, 2]));
    const second = makeTestRuntime();
    await makeTestVault({ runtime: second });
    const read = storage.read;
    storage.read = vi.fn(async (...args: Parameters<VaultFileStorage["read"]>) => {
      const bytes = await read(...args);
      await second.lockVault();
      return bytes;
    });
    await expect(readVaultFile(ctx, manifest)).rejects.toMatchObject({ code: "stale" });
  });
});
