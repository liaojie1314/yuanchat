import { beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64, type NativeWrapper } from "@yuanchat/shared";
import { nativeVaultProvider } from "../vault/provider";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), label: "main" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: ipc.label }),
}));

const vault = { serverScope: "a".repeat(64), userId: "alice", vaultId: "b".repeat(32) };
const wrapper = { kind: "native", provider: "keyring", format: 1 } as const;
const master = new Uint8Array(32).fill(42);
beforeEach(() => {
  ipc.invoke.mockReset();
  ipc.label = "main";
});

describe("原生保险库 IPC 适配", () => {
  it("创建只传 vault 引用，系统返回值以严格 Base64 解码", async () => {
    ipc.invoke.mockResolvedValue({ master: toBase64(master), wrapper });
    expect(await nativeVaultProvider.create(vault)).toEqual({ master, wrapper });
    expect(ipc.invoke).toHaveBeenCalledWith("local_vault_create", { vault });
  });

  it("Android 包裹字段往返为字节，IPC 中仍使用字符串", async () => {
    const android: NativeWrapper = {
      kind: "native",
      provider: "android-keystore",
      format: 1,
      nonce: new Uint8Array(12).fill(2),
      ciphertext: new Uint8Array(48).fill(3),
    };
    const wire = {
      ...android,
      nonce: toBase64(android.nonce),
      ciphertext: toBase64(android.ciphertext),
    };
    ipc.invoke.mockResolvedValueOnce({ master: toBase64(master), wrapper: wire });
    expect(await nativeVaultProvider.create(vault)).toEqual({ master, wrapper: android });
    ipc.invoke.mockResolvedValueOnce(toBase64(master));
    expect(await nativeVaultProvider.unlock(vault, android)).toEqual(master);
    expect(ipc.invoke).toHaveBeenLastCalledWith("local_vault_unlock", { vault, wrapper: wire });
  });

  it.each(["search", "call-qa", "auth-qa"])("%s 窗口不调用密钥命令", async (label) => {
    ipc.label = label;
    await expect(nativeVaultProvider.create(vault)).rejects.toMatchObject({ code: "unavailable" });
    await expect(nativeVaultProvider.unlock(vault, wrapper)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it.each(["", "A".repeat(44), "AA==\n", "AB==", toBase64(new Uint8Array(33))])(
    "拒绝无效 master 编码 %s",
    async (encoded) => {
      ipc.invoke.mockResolvedValue({ master: encoded, wrapper });
      await expect(nativeVaultProvider.create(vault)).rejects.toMatchObject({ code: "corrupt" });
    },
  );

  it.each([
    { ...wrapper, service: "other-service" },
    { ...wrapper, nonce: "" },
    { ...wrapper, format: 2 },
    { ...wrapper, provider: "mock" },
    { ...wrapper, provider: "android-keystore", nonce: "", ciphertext: "" },
  ])("拒绝非合同的系统包裹", async (invalid) => {
    ipc.invoke.mockResolvedValue({ master: toBase64(master), wrapper: invalid });
    await expect(nativeVaultProvider.create(vault)).rejects.toMatchObject({ code: "corrupt" });
  });

  it("错误只保留固定类别，系统路径和原始响应不进入应用错误", async () => {
    ipc.invoke.mockRejectedValue({ code: "busy", details: "/private/system/key" });
    await expect(nativeVaultProvider.create(vault)).rejects.toMatchObject({
      code: "busy",
      message: "busy",
    });
    ipc.invoke.mockRejectedValue(new Error("credential service secret response"));
    await expect(nativeVaultProvider.create(vault)).rejects.toMatchObject({
      code: "unavailable",
      message: "unavailable",
    });
  });
});
