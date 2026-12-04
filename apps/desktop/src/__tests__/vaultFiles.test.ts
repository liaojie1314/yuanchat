// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64 } from "@yuanchat/shared";
import { nativeVaultFiles } from "../vault/files";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), label: "main" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: ipc.label }),
}));
const vault = { serverScope: "a".repeat(64), userId: "alice", vaultId: "b".repeat(32) };
const file = { fileId: "c".repeat(32), generation: "d".repeat(32) };
beforeEach(() => {
  ipc.invoke.mockReset();
  ipc.label = "main";
});

describe("原生密文分块 IPC", () => {
  it("最大块采用 Base64，完整 JSON 加上包装余量仍低于 1 MiB", async () => {
    const sealed = new Uint8Array(512 * 1024 + 29).fill(7);
    await nativeVaultFiles.write(vault, file, 0, sealed);
    const [command, args] = ipc.invoke.mock.calls[0];
    expect(command).toBe("local_vault_file_write");
    expect(args).toEqual({ vault, file, index: 0, data: toBase64(sealed) });
    const wireBytes = new TextEncoder().encode(JSON.stringify({ command, payload: args })).length;
    expect(wireBytes + 4096).toBeLessThan(1024 * 1024);
    ipc.invoke.mockResolvedValueOnce(args.data);
    expect(await nativeVaultFiles.read(vault, file, 0)).toEqual(sealed);
  });

  it("create/finish/readManifest/remove 只携带固定引用和密文", async () => {
    const manifest = new Uint8Array(120).fill(4);
    await nativeVaultFiles.create(vault, file);
    await nativeVaultFiles.finish(vault, file, manifest);
    ipc.invoke.mockResolvedValueOnce(toBase64(manifest));
    expect(await nativeVaultFiles.readManifest(vault, file)).toEqual(manifest);
    await nativeVaultFiles.remove(vault, file);
    expect(ipc.invoke.mock.calls).toEqual([
      ["local_vault_file_create", { vault, file }],
      ["local_vault_file_finish", { vault, file, data: toBase64(manifest) }],
      ["local_vault_file_read_manifest", { vault, file }],
      ["local_vault_file_remove", { vault, file }],
    ]);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])("拒绝非法块号 %s", async (index) => {
    await expect(nativeVaultFiles.read(vault, file, index)).rejects.toMatchObject({
      code: "corrupt",
    });
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it("写入/读取超限块及超大元数据都被拒绝", async () => {
    await expect(
      nativeVaultFiles.write(vault, file, 0, new Uint8Array(512 * 1024 + 65)),
    ).rejects.toMatchObject({ code: "corrupt" });
    await expect(
      nativeVaultFiles.create({ ...vault, userId: "界".repeat(512 * 1024) }, file),
    ).rejects.toMatchObject({ code: "corrupt" });
    expect(ipc.invoke).not.toHaveBeenCalled();
    ipc.invoke.mockResolvedValue("A".repeat(1024 * 1024));
    await expect(nativeVaultFiles.read(vault, file, 0)).rejects.toMatchObject({ code: "corrupt" });
  });

  it.each(["search", "call-qa", "auth-qa"])("%s 窗口无法使用文件能力", async (label) => {
    ipc.label = label;
    await expect(nativeVaultFiles.remove(vault, file)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});

// 旧明文源接口不接受任意目录，隔离操作不携带当前账号或保险库引用。
describe("旧 outbox 迁移 IPC", () => {
  it.each(["lock", "retire"] as const)(
    "删除 guard 等待期间 %s 后不会派发原生删除",
    async (operation) => {
      const { nativeLegacyFiles } = await import("../vault/files");
      const { legacyDigest } = await import("@yuanchat/shared/vault/legacySources");
      const { withVaultWrite, vaultDeletionGuard } =
        await import("../../../../packages/shared/src/vault/writer");
      const { makeTestRuntime, makeTestVault, resetTestStorage, deferred } =
        await import("../../../../packages/shared/src/vault/__tests__/fixtures");
      resetTestStorage();
      try {
        const runtime = makeTestRuntime();
        const ctx = await makeTestVault({ runtime });
        const checked = deferred();
        const resume = deferred();
        const file = { id: legacyDigest("draft"), name: "draft", bytes: 2, sha256: "a".repeat(64) };
        const removal = withVaultWrite(ctx, (lease) => {
          const guard = vaultDeletionGuard(lease);
          return nativeLegacyFiles.remove(file, {
            check: async () => {
              await guard.check();
              checked.resolve();
              await resume.promise;
            },
            assertCurrent: guard.assertCurrent,
          });
        });
        const rejection = expect(removal).rejects.toMatchObject({ code: "stale" });
        await checked.promise;
        if (operation === "lock") await runtime.lockVault();
        else await runtime.endVaultSession(ctx);
        resume.resolve();
        await rejection;
        expect(ipc.invoke).not.toHaveBeenCalled();
      } finally {
        resetTestStorage();
      }
    },
  );

  it("只以受限文件描述读取、条件删除和应用级隔离，单次小于 1 MiB", async () => {
    const { nativeLegacyFiles } = await import("../vault/files");
    const { legacyDigest } = await import("@yuanchat/shared/vault/legacySources");
    const file = {
      id: legacyDigest("draft-报告.txt"),
      name: "draft-报告.txt",
      bytes: 512 * 1024,
      sha256: "a".repeat(64),
    };
    ipc.invoke.mockResolvedValueOnce({ files: [file], next: null });
    expect(await nativeLegacyFiles.list()).toEqual({ files: [file], next: null });
    ipc.invoke.mockResolvedValueOnce(toBase64(new Uint8Array(512 * 1024)));
    expect((await nativeLegacyFiles.read(file, 0)).length).toBe(512 * 1024);
    ipc.invoke.mockResolvedValueOnce(false);
    expect(
      await nativeLegacyFiles.remove(file, {
        check: async () => undefined,
        assertCurrent: () => undefined,
      }),
    ).toBe(false);
    ipc.invoke.mockResolvedValueOnce(true);
    expect(await nativeLegacyFiles.quarantine(file)).toBe(true);
    ipc.invoke.mockResolvedValueOnce(true);
    await nativeLegacyFiles.verifyQuarantine(file.id);
    expect(ipc.invoke.mock.calls.map((args) => args[0])).toEqual([
      "local_vault_legacy_list",
      "local_vault_legacy_read",
      "local_vault_legacy_remove",
      "local_vault_legacy_quarantine",
      "local_vault_quarantine_verify",
    ]);
    expect(ipc.invoke.mock.calls[3][1]).toEqual({ file });
    expect(ipc.invoke.mock.calls[4][1]).toEqual({ id: file.id });
    expect(
      new TextEncoder().encode(JSON.stringify(toBase64(new Uint8Array(512 * 1024)))).length + 4096,
    ).toBeLessThan(1024 * 1024);
  });
  it("拒绝越界文件、伪造摘要标识、非法页和辅助窗", async () => {
    const { nativeLegacyFiles } = await import("../vault/files");
    const { legacyDigest } = await import("@yuanchat/shared/vault/legacySources");
    const file = { id: legacyDigest("safe"), name: "safe", bytes: 2, sha256: "a".repeat(64) };
    await expect(nativeLegacyFiles.read({ ...file, name: "../outside" }, 0)).rejects.toMatchObject({
      code: "corrupt",
    });
    await expect(nativeLegacyFiles.read(file, 3)).rejects.toMatchObject({ code: "corrupt" });
    await expect(nativeLegacyFiles.verifyQuarantine("../outside")).rejects.toMatchObject({
      code: "corrupt",
    });
    expect(ipc.invoke).not.toHaveBeenCalled();
    ipc.invoke.mockResolvedValueOnce({ files: [file, file], next: null });
    await expect(nativeLegacyFiles.list()).rejects.toMatchObject({ code: "corrupt" });
    ipc.label = "search";
    await expect(nativeLegacyFiles.quarantine(file)).rejects.toMatchObject({ code: "unavailable" });
  });
});
