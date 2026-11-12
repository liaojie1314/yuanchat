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
