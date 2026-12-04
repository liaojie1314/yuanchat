import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { initLocalStore, closeLocalStore, getMedia } from "../localdb";
import * as localStore from "../localdb";
import { VaultError, type VaultContext } from "../vault/types";
import { openStoreFixture, closeStoreFixture } from "../vault/__tests__/storeFixtures";
import { defaultVaultRuntime } from "../vault/runtime";
import { failStoreWrite } from "../vault/__tests__/messagingFixtures";
import {
  resolveObjectUrl,
  getDownloadUrl,
  __resetDownloadUrlCache,
  __resetObjectUrlInflight,
} from "../api/files";

const apiGet = vi.hoisted(() => vi.fn());
vi.mock("../api/client", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return { ...real, apiGet };
});

/** 记录 fetch 取字节的次数 */
let fetched = 0;
let ctx: VaultContext;

beforeEach(async () => {
  ctx = await openStoreFixture([]);
  await initLocalStore(ctx);
  fetched = 0;
  apiGet.mockReset();
  apiGet.mockImplementation(() =>
    Promise.resolve({ url: "https://minio.local/signed?n=" + Date.now(), expires_in: 900 }),
  );
  __resetDownloadUrlCache();
  __resetObjectUrlInflight();
  vi.stubGlobal("fetch", () => {
    fetched++;
    return Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(64)),
      headers: { get: () => "image/jpeg" },
    });
  });
  vi.stubGlobal("URL", {
    createObjectURL: (b: Blob) => "blob:local/" + b.size,
    revokeObjectURL: () => undefined,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeLocalStore();
  closeStoreFixture();
  vi.unstubAllGlobals();
});

describe("resolveObjectUrl —— 本地优先", () => {
  it("私有对象取字节时强制 no-store", async () => {
    const privateFetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", privateFetch);
    await resolveObjectUrl("images/no-store.jpg");
    expect(privateFetch).toHaveBeenCalledWith(expect.any(String), { cache: "no-store" });
  });

  it.each(["locked", "corrupt", "stale"] as const)(
    "保险库 %s 不能当普通缓存未命中",
    async (code) => {
      vi.spyOn(localStore, "readMediaBlob").mockRejectedValueOnce(new VaultError(code));
      await expect(resolveObjectUrl("images/protected.jpg")).rejects.toMatchObject({ code });
      expect(apiGet).not.toHaveBeenCalled();
      expect(fetched).toBe(0);
    },
  );
  it("首次签 URL 并写入缓存，第二次不再调 download-url", async () => {
    const first = await resolveObjectUrl("images/a.jpg");
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(fetched).toBe(1);
    expect(first).toContain("blob:local/");
    expect(await getMedia(ctx, "images/a.jpg")).not.toBeNull();

    const second = await resolveObjectUrl("images/a.jpg");
    expect(apiGet).toHaveBeenCalledTimes(1); // 没再签
    expect(fetched).toBe(1); // 也没再取字节
    expect(second).toContain("blob:local/");
  });

  it("同 key 并发 8 次只签 1 次 URL（in-flight 去重）", async () => {
    const urls = await Promise.all(
      Array.from({ length: 8 }, () => resolveObjectUrl("images/b.jpg")),
    );
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(fetched).toBe(1);
    expect(new Set(urls).size).toBe(1);
  });

  it("cache=false 时不写本地，清掉签名缓存后必须重新签（视频本体 / 文件走这条）", async () => {
    const a = await resolveObjectUrl("files/movie.mp4", { cache: false });
    // 第二次命中既有的预签名 URL TTL 缓存，不该重签
    await resolveObjectUrl("files/movie.mp4", { cache: false });
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(fetched).toBe(0); // 不缓存就不该去取字节
    expect(await getMedia(ctx, "files/movie.mp4")).toBeNull();

    // TTL 缓存清掉后只能重签 —— 证明它从不读本地库
    __resetDownloadUrlCache();
    const c = await resolveObjectUrl("files/movie.mp4", { cache: false });
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(a).toContain("https://minio.local/signed");
    expect(c).toContain("https://minio.local/signed");
  });

  it("取字节失败时回落到预签名 URL（功能不因缓存失败退化）", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const url = await resolveObjectUrl("images/c.jpg");
    expect(url).toContain("https://minio.local/signed");
  });

  it("纯缓存配额不足可放弃落盘，认证成功的网络字节仍可展示", async () => {
    const restore = failStoreWrite("media", "images/d.jpg");
    try {
      await expect(resolveObjectUrl("images/d.jpg")).resolves.toBe("blob:local/64");
    } finally {
      restore();
    }
    expect(await getMedia(ctx, "images/d.jpg")).toBeNull();
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(fetched).toBe(1);
  });

  it("关闭保险库后拒绝私有缓存读取，不签 URL 或取字节", async () => {
    defaultVaultRuntime.close();
    await expect(resolveObjectUrl("images/e.jpg")).rejects.toMatchObject({ code: "locked" });
    __resetDownloadUrlCache();
    await expect(resolveObjectUrl("images/e.jpg")).rejects.toMatchObject({ code: "locked" });
    expect(apiGet).not.toHaveBeenCalled();
    expect(fetched).toBe(0);
  });
});

describe("getDownloadUrl —— 并发去重", () => {
  it("同 key 并发 8 次只发 1 个请求（§2.7 登记的重复请求债）", async () => {
    const urls = await Promise.all(Array.from({ length: 8 }, () => getDownloadUrl("images/f.jpg")));
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(new Set(urls).size).toBe(1);
  });

  it("签名失败后 in-flight 表要清掉，下一次能重试", async () => {
    apiGet.mockRejectedValueOnce(new Error("500"));
    await expect(getDownloadUrl("images/g.jpg")).rejects.toThrow();
    await expect(getDownloadUrl("images/g.jpg")).resolves.toContain("https://minio.local/signed");
    expect(apiGet).toHaveBeenCalledTimes(2);
  });
});

describe("blob URL 复用", () => {
  it("同 key 多次调用返回同一个 blob URL（虚拟滚动反复挂载不堆 blob）", async () => {
    let created = 0;
    vi.stubGlobal("URL", {
      createObjectURL: () => {
        created++;
        return "blob:local/" + created;
      },
      revokeObjectURL: () => undefined,
    });

    const a = await resolveObjectUrl("images/h.jpg");
    const b = await resolveObjectUrl("images/h.jpg");
    expect(a).toBe(b);
    expect(created).toBe(1);
  });
});
