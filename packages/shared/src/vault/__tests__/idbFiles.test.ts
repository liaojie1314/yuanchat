import { afterEach, beforeEach, expect, it } from "vitest";
import { getVaultFileStorage, readVaultFile, setVaultFileStorage, stageVaultFile } from "../chunks";
import { getVaultHandle } from "../runtime";
import { reqDone, txDone } from "../../localdb/db";
import { makeTestVault, resetTestStorage } from "./fixtures";

beforeEach(() => {
  resetTestStorage();
  setVaultFileStorage(null);
});
afterEach(resetTestStorage);
const file = { fileId: "c".repeat(32), generation: "d".repeat(32) };
it("Web 默认分块只落密文且完成后不可追加，整个文件认证读回", async () => {
  const ctx = await makeTestVault();
  const bytes = new TextEncoder().encode("fixture-only private bytes");
  const manifest = await stageVaultFile(ctx, file, bytes);
  expect(await readVaultFile(ctx, manifest)).toEqual(bytes);
  await expect(getVaultFileStorage().write(ctx, file, 1, new Uint8Array(30))).rejects.toMatchObject(
    { code: "conflict" },
  );
  const tx = getVaultHandle(ctx).db.transaction("vaultChunks");
  const done = txDone(tx);
  const rows = await reqDone(tx.objectStore("vaultChunks").getAll());
  await done;
  expect(JSON.stringify(rows)).not.toContain("private bytes");
});
it.each(["missing", "extra", "changed"])("Web manifest 拒绝 %s 块而不清理材料", async (kind) => {
  const ctx = await makeTestVault();
  const manifest = await stageVaultFile(ctx, file, new Uint8Array([2, 4, 6]));
  const tx = getVaultHandle(ctx).db.transaction("vaultChunks", "readwrite");
  const done = txDone(tx);
  const store = tx.objectStore("vaultChunks");
  const key = `${file.fileId}:${file.generation}:0`;
  if (kind === "missing") store.delete(key);
  else if (kind === "extra")
    store.put({ key: `${file.fileId}:${file.generation}:100`, sealed: new Uint8Array(30) });
  else {
    const row = await reqDone(store.get(key));
    row.sealed[20] ^= 1;
    store.put(row);
  }
  await done;
  await expect(readVaultFile(ctx, manifest)).rejects.toMatchObject({ code: "corrupt" });
  const check = getVaultHandle(ctx).db.transaction("vaultChunks");
  const checked = txDone(check);
  expect(await reqDone(check.objectStore("vaultChunks").count())).toBeGreaterThan(0);
  await checked;
});
