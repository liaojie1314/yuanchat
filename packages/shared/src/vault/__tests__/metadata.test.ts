import { beforeEach, expect, it } from "vitest";
import { makeTestVault, readRawRow, resetTestStorage } from "./fixtures";
import { commitVaultBatch, prepareVaultWrite, withVaultWrite } from "../writer";
import { legacyDigest } from "../legacySources";

beforeEach(resetTestStorage);

it("旧散列 meta 中的下载记录可读，更新后只保留新密封记录", async () => {
  const ctx = await makeTestVault();
  const { readVaultMetadata, updateVaultMetadata } = await import("../metadata");
  const address = {
    store: "meta" as const,
    key: `legacy-meta:${legacyDigest("download:test")}`,
    index: {},
  };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [
      await prepareVaultWrite(ctx, address, { key: "download:test", value: ["旧文件路径"] }, null),
    ]);
  });
  expect(await readVaultMetadata(ctx, "download:test")).toEqual(["旧文件路径"]);
  await updateVaultMetadata<string[]>(ctx, "download:test", (previous) => [
    "新文件路径",
    ...previous!,
  ]);
  expect(await readVaultMetadata(ctx, "download:test")).toEqual(["新文件路径", "旧文件路径"]);
  expect(await readRawRow(ctx, "meta", address.key)).toBeUndefined();
  const raw = await readRawRow(ctx, "meta", "download:test");
  expect(JSON.stringify(raw)).not.toContain("文件路径");
});

it("认证失败或已锁定的 meta 不能被当作缺失，再覆盖成空下载记录", async () => {
  const ctx = await makeTestVault();
  const { readVaultMetadata } = await import("../metadata");
  const { getVaultHandle } = await import("../runtime");
  getVaultHandle(ctx).master.fill(0);
  await expect(readVaultMetadata(ctx, "download:test")).rejects.toMatchObject({ code: "corrupt" });
});
