import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveVaultScope } from "../codec";
import {
  claimLegacySources,
  inspectLegacySources,
  legacyEntries,
  legacySourceId,
  openLegacyDb,
  setLegacyCacheSource,
  setLegacyNativeFiles,
} from "../legacySources";
import { prepareVaultRef } from "../runtime";
import { resetTestStorage, seedLegacySources } from "./fixtures";
import { reqDone, txDone } from "../../localdb/db";

beforeEach(() => {
  resetTestStorage();
  localStorage.clear();
});
afterEach(() => {
  setLegacyCacheSource(null);
  setLegacyNativeFiles(null);
  resetTestStorage();
});
describe("旧来源认领", () => {
  it("读取不存在的旧库不会创建空旧库", async () => {
    expect(await openLegacyDb("absent")).toBeNull();
    expect(await indexedDB.databases()).toEqual([]);
  });
  it("已存在的 v1 空库外壳不阻止来源检查，且不被删除", async () => {
    const scope = await deriveVaultScope("https://one.test/api", "shell");
    const name = "yuanchat-l1-shell";
    (await reqDone(indexedDB.open(name, 1))).close();

    await expect(inspectLegacySources(scope)).resolves.toEqual([]);
    expect(await indexedDB.databases()).toContainEqual({ name, version: 1 });
  });
  it("只缺部分对象仓库的 v1 旧库仍拒绝读取并保留数据", async () => {
    const name = "yuanchat-l1-partial";
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("messages").put("标记", "1");
    (await reqDone(request)).close();

    await expect(openLegacyDb("partial")).rejects.toMatchObject({ code: "unsupported-version" });
    const db = await reqDone(indexedDB.open(name));
    expect(await reqDone(db.transaction("messages").objectStore("messages").get("1"))).toBe("标记");
    db.close();
  });
  it("只有 userId 不推断服务器归属，清单不泄漏原值", async () => {
    const scope = await deriveVaultScope("https://one.test/api", "alice");
    await seedLegacySources(scope, 1);
    const db = (await openLegacyDb(scope.userId))!;
    const tx = db.transaction("meta", "readwrite");
    const done = txDone(tx);
    tx.objectStore("meta").delete("serverScope");
    await done;
    db.close();
    const sources = await inspectLegacySources(scope);
    expect(sources.every((s) => s.ownership === "unclaimed")).toBe(true);
    expect(JSON.stringify(sources)).not.toMatch(/秘密|报告|identity|\.test/);
  });
  it("两个服务器争同一来源，唯一 claim 冲突不会转交", async () => {
    const a = await deriveVaultScope("https://one.test/api", "alice");
    const b = await deriveVaultScope("https://two.test/api", "alice");
    await seedLegacySources(a, 1);
    const da = [{ sourceId: legacySourceId(a, "e2ee-localStorage"), action: "import" as const }];
    const ra = await prepareVaultRef(a);
    const rb = await prepareVaultRef(b);
    const results = await Promise.allSettled([
      claimLegacySources(ra, da, { oldWritersClosed: true }),
      claimLegacySources(rb, da, { oldWritersClosed: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(localStorage.getItem("yuanchat-e2ee:alice:identity")).not.toBeNull();
  });
  it("未关闭旧写者或不响应的 Web 页面阻止认领", async () => {
    const scope = await deriveVaultScope("https://one.test/api", "alice");
    const source = await seedLegacySources(scope, 1);
    const ref = await prepareVaultRef(scope);
    await expect(
      claimLegacySources(ref, source.decisions, { oldWritersClosed: false }),
    ).rejects.toMatchObject({ code: "busy" });
    const check = vi.fn().mockRejectedValue(new Error("legacy page"));
    await expect(
      claimLegacySources(ref, source.decisions, { oldWritersClosed: true, checkWebClients: check }),
    ).rejects.toThrow("legacy page");
    expect(check).toHaveBeenCalledOnce();
  });
  it("旧 schema 高版本保留全部数据，不走删库降级", async () => {
    const scope = await deriveVaultScope("https://one.test/api", "alice");
    await seedLegacySources(scope, 1);
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open("yuanchat-l1-alice", 2);
      r.onsuccess = () => {
        r.result.close();
        resolve();
      };
      r.onerror = () => reject(r.error);
    });
    await expect(inspectLegacySources(scope)).rejects.toMatchObject({
      code: "unsupported-version",
    });
    expect((await indexedDB.databases()).find((d) => d.name === "yuanchat-l1-alice")?.version).toBe(
      2,
    );
  });
  it("旧源逐页读取包含全部五 stores", async () => {
    const scope = await deriveVaultScope("https://one.test/api", "alice");
    await seedLegacySources(scope, 51);
    const rows = [];
    for await (const row of legacyEntries(scope, "l1")) rows.push(row);
    expect(rows.filter((r) => r.store === "messages")).toHaveLength(51);
    const db = (await openLegacyDb("alice"))!;
    const tx = db.transaction("messages");
    const done = txDone(tx);
    expect(await reqDone(tx.objectStore("messages").count())).toBe(51);
    await done;
    db.close();
  });
});

it("控制库 blocked 时保留旧源，不等待后又偷偷开始认领", async () => {
  const scope = await deriveVaultScope("https://blocked.test/api", "alice");
  const source = await seedLegacySources(scope, 1);
  const ref = await prepareVaultRef(scope);
  const original = indexedDB.open.bind(indexedDB);
  const request = {} as IDBOpenDBRequest;
  const open = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    if (name !== "yuanchat-vault-migrations-v1") return original(name, version);
    setTimeout(
      () => request.onblocked?.call(request, new Event("blocked") as IDBVersionChangeEvent),
      0,
    );
    return request;
  });
  await expect(
    claimLegacySources(ref, source.decisions, { oldWritersClosed: true }),
  ).rejects.toMatchObject({ code: "busy" });
  open.mockRestore();
  expect(localStorage.getItem("yuanchat-e2ee:alice:identity")).toBe(source.identity);
  expect((await inspectLegacySources(scope)).find((s) => s.kind === "l1")?.records).toBe(6);
});
