import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeLocalStore, initLocalStore } from "../../localdb/session";
import { API_BASE } from "../../api/client";
import { defaultVaultRuntime } from "../../vault/runtime";
import { makeTestVault, readRawRow, resetTestStorage } from "../../vault/__tests__/fixtures";
import { updateVaultMetadata } from "../../vault/metadata";
import type { VaultContext } from "../../vault/types";
import { __resetFileSink, setFileSink, uniqueFileName } from "../fileSink";
import {
  actOnSavedDownload,
  resetDownloads,
  restoreDownloads,
  refreshDownloads,
  revealDownload,
  startDownload,
  startDownloadFromUrl,
  useDownloadStore,
} from "../downloadStore";

vi.mock("../../api/files", () => ({ getDownloadUrl: async () => "http://localhost/file" }));

let ctx: VaultContext;

/** 重开同一密码包装；换号使用独立账号作用域，不伪造数据库句柄。 */
async function openDownloads(userId = "download-owner"): Promise<void> {
  defaultVaultRuntime.close();
  ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId, serverBase: API_BASE });
  await initLocalStore(ctx);
}

beforeEach(() => {
  defaultVaultRuntime.close();
  resetTestStorage();
  resetDownloads();
});

/** 真实保险库持久化下载结果，网络与下载目录边界使用字节替身。 */
async function completed(user = "download-owner") {
  await openDownloads(user);
  setFileSink({
    read: async () => new Uint8Array([1, 2]),
    save: async () => "/Downloads/a.txt",
    exists: async () => true,
    reveal: vi.fn(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1, 2]))),
  );
  await startDownload("m1", "files/a", "a.txt");
}

afterEach(async () => {
  resetDownloads();
  closeLocalStore();
  defaultVaultRuntime.close();
  __resetFileSink();
  vi.unstubAllGlobals();
  resetTestStorage();
});

it("完成记录在关闭本地库和清空内存后恢复，查看不重新下载", async () => {
  await completed();
  expect(JSON.stringify(await readRawRow(ctx, "meta", "download:m1"))).not.toContain(
    "/Downloads/a.txt",
  );
  resetDownloads();
  closeLocalStore();
  await openDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries.m1).toMatchObject({
    phase: "done",
    savedPath: "/Downloads/a.txt",
  });
  vi.mocked(fetch).mockClear();
  await revealDownload("m1", "files/a", "a.txt");
  expect(fetch).not.toHaveBeenCalled();
});

it("Android 恢复附件位置；打开和另存走独立操作，OTA 文件不进入历史", async () => {
  await completed();
  const exportDownload = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const reveal = vi.fn();
  setFileSink({
    read: async () => new Uint8Array([1, 2]),
    save: async (_: Uint8Array, name: string) => `/Downloads/${name}`,
    exists: async () => true,
    exportDownload,
    reveal,
  });
  resetDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries.m1?.attachment).toBe(true);
  await expect(revealDownload("m1", "files/a", "a.txt")).resolves.toBe("/Downloads/a.txt");
  expect(reveal).not.toHaveBeenCalled();
  await expect(actOnSavedDownload("m1", "export")).resolves.toBe(false);
  await expect(actOnSavedDownload("m1", "export")).resolves.toBe(true);
  expect(exportDownload).toHaveBeenCalledWith("/Downloads/a.txt");
  await expect(actOnSavedDownload("m1", "open")).resolves.toBe(true);
  expect(reveal).toHaveBeenCalledWith("/Downloads/a.txt");
  await startDownloadFromUrl("ota-0.9.0", "http://localhost/file", "app.apk");
  expect(useDownloadStore.getState().entries["ota-0.9.0"]?.attachment).toBeFalsy();
  await expect(actOnSavedDownload("ota-0.9.0", "export")).rejects.toThrow("download.savedMissing");
  resetDownloads();
  await openDownloads("another-owner");
  await restoreDownloads(ctx);
  await expect(actOnSavedDownload("m1", "export")).rejects.toThrow("download.savedMissing");
  expect(exportDownload).toHaveBeenCalledTimes(2);
});

it("重载时确认文件已删除则丢弃完成记录，不恢复成进行中", async () => {
  await completed();
  resetDownloads();
  setFileSink({
    read: async () => new Uint8Array([1, 2]),
    save: vi.fn(),
    exists: async () => false,
  });
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
});

it("恢复时权限失效保留完成记录，不能误判文件被删", async () => {
  await completed();
  resetDownloads();
  setFileSink({
    read: async () => new Uint8Array([1, 2]),
    save: vi.fn(),
    exists: async () => {
      throw new Error("download.directoryPermissionRequired");
    },
  });
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries.m1.phase).toBe("done");
});

it("账号与服务器分别隔离，其他账号和其他服务器的完成记录不恢复", async () => {
  await completed();
  const complete = useDownloadStore.getState().entries.m1;
  resetDownloads();
  await openDownloads("other-owner");
  const otherServer = await makeTestVault({
    userId: "other-owner",
    serverBase: "https://other.example",
  });
  await updateVaultMetadata(otherServer, "download:foreign", () => ({
    phase: "done",
    received: complete.received,
    total: complete.total,
    sha256: complete.sha256,
    savedPath: "/secret/file",
  }));
  // 同一下载字节与真实摘要确实可恢复，不能靠坏摘要把串作用域伪装成隔离通过。
  await restoreDownloads(otherServer);
  expect(useDownloadStore.getState().entries.foreign.savedPath).toBe("/secret/file");
  resetDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
  expect(API_BASE).not.toBe("https://other.example");
  resetDownloads();
  await openDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries.m1.savedPath).toBe("/Downloads/a.txt");
});

it("恢复遇到迟到结果时不能覆盖新账号内存", async () => {
  await completed();
  resetDownloads();
  let finish!: (exists: boolean) => void;
  const exists = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  setFileSink({ read: async () => new Uint8Array([1, 2]), save: vi.fn(), exists });
  const pending = restoreDownloads(ctx).catch((error: unknown) => error);
  await vi.waitFor(() => expect(exists).toHaveBeenCalled());
  resetDownloads();
  await openDownloads("other-owner");
  finish(true);
  expect(await pending).toMatchObject({ code: "stale" });
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
});

it("登出时取消在途写入，旧下载完成后不污染新账号或持久化未完成记录", async () => {
  await openDownloads();
  const previous = ctx;
  let finish!: (path: string) => void;
  const save = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  setFileSink({ read: async () => new Uint8Array([1, 2]), save, remove: vi.fn() });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1]))),
  );
  const pending = startDownload("m1", "files/a", "a.txt");
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  resetDownloads();
  await openDownloads("other-owner");
  finish("/Downloads/a.txt");
  await pending;
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
  expect(await readRawRow(previous, "meta", "download:m1")).toBeUndefined();
});

it("同名同大小文件内容被修改后重新下载，保留用户修改的旧文件", async () => {
  await completed();
  const save = vi.fn(async () => "/Downloads/a (2).txt");
  const remove = vi.fn();
  setFileSink({
    save,
    remove,
    read: async () => new Uint8Array([9, 9]),
    exists: async () => true,
    isCurrentDirectory: async () => true,
    reveal: vi.fn(),
  });
  await revealDownload("m1", "files/a", "a.txt");
  expect(save).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
  expect(useDownloadStore.getState().entries.m1.savedPath).toBe("/Downloads/a (2).txt");
});

it("切换目录后刷新入口允许重新下载，不搬动或删除旧文件", async () => {
  await completed();
  const remove = vi.fn();
  setFileSink({
    save: vi.fn(),
    remove,
    read: async () => new Uint8Array([1, 2]),
    isCurrentDirectory: async () => false,
  });
  await refreshDownloads();
  expect(useDownloadStore.getState().entries).toEqual({});
  expect(remove).not.toHaveBeenCalled();
  resetDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
});

it("没有摘要的旧记录不冒充已核验下载，不删除原文件", async () => {
  await completed();
  await updateVaultMetadata(ctx, "download:m1", () => ({
    phase: "done",
    received: 2,
    total: 2,
    savedPath: "/Downloads/a.txt",
  }));
  resetDownloads();
  await restoreDownloads(ctx);
  expect(useDownloadStore.getState().entries).toEqual({});
});

it("A原文件被改后保存后缀副本，切到B下载再切回A复用正确副本，重启仍保留候选", async () => {
  await openDownloads();
  let directory = "/A";
  const disk = new Map<string, Uint8Array>();
  const reveal = vi.fn();
  const remove = vi.fn();
  setFileSink({
    save: async (bytes, name) => {
      const path = `${directory}/${uniqueFileName(name, (candidate) => disk.has(`${directory}/${candidate}`))}`;
      disk.set(path, bytes.slice());
      return path;
    },
    read: async (path) => disk.get(path)!,
    exists: async (path) => disk.has(path),
    isCurrentDirectory: async (path) => path.startsWith(directory + "/"),
    reveal,
    remove,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1, 2]))),
  );
  await startDownload("m1", "files/a", "a.txt");
  disk.set("/A/a.txt", new Uint8Array([9, 9]));
  await revealDownload("m1", "files/a", "a.txt");
  expect(useDownloadStore.getState().entries.m1.savedPath).toBe("/A/a (2).txt");
  directory = "/B";
  await refreshDownloads();
  expect(useDownloadStore.getState().entries.m1).toBeUndefined();
  await startDownload("m1", "files/a", "a.txt");
  directory = "/A";
  await refreshDownloads();
  expect(useDownloadStore.getState().entries.m1.savedPath).toBe("/A/a (2).txt");
  resetDownloads();
  closeLocalStore();
  await openDownloads();
  await restoreDownloads(ctx);
  await revealDownload("m1", "files/a", "a.txt");
  expect(reveal).toHaveBeenLastCalledWith("/A/a (2).txt");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(disk.get("/A/a.txt")).toEqual(new Uint8Array([9, 9]));
  expect(disk.get("/B/a.txt")).toEqual(new Uint8Array([1, 2]));
  expect(remove).not.toHaveBeenCalled();
});

it("连续切目录时先前目录的迟到校验不能覆盖最新目录入口", async () => {
  await completed();
  useDownloadStore.setState({ entries: {} });
  let finish!: (value: boolean) => void;
  const isCurrentDirectory = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(false);
  setFileSink({ save: vi.fn(), read: async () => new Uint8Array([1, 2]), isCurrentDirectory });
  const previous = refreshDownloads();
  await vi.waitFor(() => expect(isCurrentDirectory).toHaveBeenCalledOnce());
  await refreshDownloads();
  finish(true);
  await previous;
  expect(useDownloadStore.getState().entries).toEqual({});
});
