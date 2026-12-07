import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveVaultScope } from "../codec";
import { setNativeVaultProvider } from "../nativeProvider";
import { VaultError, type NativeVaultProvider, type VaultRef } from "../types";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import {
  deferred,
  makeTestRuntime,
  makeTestVault,
  readRawRow,
  resetTestStorage,
  TEST_PASSWORD,
} from "./fixtures";

/** 测试条目只在进程内保存；不接触真实系统凭据服务。 */
function memoryProvider() {
  const entries = new Map<string, Uint8Array>();
  const address = (ref: VaultRef) => JSON.stringify(ref);
  const provider: NativeVaultProvider = {
    create: vi.fn(async (ref) => {
      const key = address(ref);
      if (!entries.has(key)) entries.set(key, crypto.getRandomValues(new Uint8Array(32)));
      return {
        master: entries.get(key)!.slice(),
        wrapper: { kind: "native", provider: "keyring", format: 1 } as const,
      };
    }),
    unlock: vi.fn(async (ref) => {
      const master = entries.get(address(ref));
      if (!master) throw new VaultError("unavailable");
      return master.slice();
    }),
  };
  return { provider, entries };
}

beforeEach(resetTestStorage);
afterEach(() => {
  setNativeVaultProvider(null);
  vi.restoreAllMocks();
  resetTestStorage();
});

describe("原生主密钥运行时", () => {
  it("无需 Web 密码初始化，锁定和重开使用同一系统条目", async () => {
    const { provider } = memoryProvider();
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("ready");
    const ctx = runtime.currentVault();
    const row = { store: "meta", key: "sample", index: {} } as const;
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, row, "protected", null)]),
    );
    const before = await readRawRow(ctx, "meta", "sample");
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual({
      key: "wrapper",
      value: { kind: "native", provider: "keyring", format: 1 },
    });
    await runtime.lockVault();
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("ready");
    expect((await readVaultRow(runtime.currentVault(), row))?.value).toBe("protected");
    expect(await readRawRow(ctx, "meta", "sample")).toEqual(before);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.unlock).toHaveBeenCalledTimes(2);
  });

  it("系统条目丢失保留所有目标密文和 wrapper，绝不重新 create", async () => {
    const { provider, entries } = memoryProvider();
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    await runtime.openVaultSession(scope, "session-a");
    const ctx = runtime.currentVault();
    const before = await readRawRow(ctx, "meta", "lifecycle");
    const wrapper = await readRawRow(ctx, "vaultControl", "wrapper");
    runtime.close();
    entries.clear();
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("unavailable");
    expect(await readRawRow(ctx, "meta", "lifecycle")).toEqual(before);
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(wrapper);
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it("preparing 创建响应丢失时重用同一 vaultId 和已创建的材料", async () => {
    const { provider, entries } = memoryProvider();
    const create = provider.create;
    provider.create = vi.fn(async (ref) => {
      const result = await create(ref);
      if (vi.mocked(provider.create).mock.calls.length === 1) {
        result.master.fill(0);
        throw new VaultError("unavailable");
      }
      return result;
    });
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("unavailable");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("ready");
    expect(entries.size).toBe(1);
    const calls = vi.mocked(provider.create).mock.calls;
    expect(calls[0][0]).toEqual(calls[1][0]);
  });

  it.each([0, 31, 33])("拒绝系统读回的 %i 字节 master，初始化不能半完成", async (length) => {
    const { provider } = memoryProvider();
    provider.unlock = vi.fn(async () => new Uint8Array(length));
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("corrupt");
    expect(runtime.getVaultSnapshot().context).toBeUndefined();
    // 即便提供本地口令，也不能把这次原生失败转换成 Web 保护。
    expect(await runtime.openVaultSession(scope, "session-a", TEST_PASSWORD)).toBe("corrupt");
  });

  it("同长度但读回不一致也拒绝完成初始化", async () => {
    const { provider } = memoryProvider();
    provider.unlock = vi.fn(async () => new Uint8Array(32));
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    expect(await runtime.openVaultSession(scope, "session-a")).toBe("corrupt");
  });

  it("原生库不允许改成本地口令保护，provider 缺失也不回退", async () => {
    const { provider } = memoryProvider();
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    const wrapper = await readRawRow(ctx, "vaultControl", "wrapper");
    await expect(runtime.changeVaultPassword(ctx, TEST_PASSWORD)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(wrapper);
    runtime.close();
    setNativeVaultProvider(null);
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("unavailable");
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(wrapper);
  });

  it("Web wrapper 不被后来注入的原生 provider 转换或覆盖", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    const wrapper = await readRawRow(ctx, "vaultControl", "wrapper");
    runtime.close();
    const { provider } = memoryProvider();
    setNativeVaultProvider(provider);
    expect(await runtime.openVaultSession(ctx, "session-a", TEST_PASSWORD)).toBe("unavailable");
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.unlock).not.toHaveBeenCalled();
    expect(await readRawRow(ctx, "vaultControl", "wrapper")).toEqual(wrapper);
  });

  it("系统返回迟到时不能重新发布锁定前的 master", async () => {
    const { provider } = memoryProvider();
    const entered = deferred();
    const resume = deferred();
    const create = provider.create;
    let delivered: Uint8Array | undefined;
    provider.create = vi.fn(async (ref) => {
      const result = await create(ref);
      delivered = result.master;
      entered.resolve();
      await resume.promise;
      return result;
    });
    setNativeVaultProvider(provider);
    const runtime = makeTestRuntime();
    const scope = await deriveVaultScope("https://native.test/api", "alice");
    const pending = runtime.openVaultSession(scope, "session-a");
    const rejected = expect(pending).rejects.toMatchObject({ code: "stale" });
    await entered.promise;
    await runtime.lockVault();
    resume.resolve();
    await rejected;
    expect(delivered).toEqual(new Uint8Array(32));
    expect(provider.unlock).not.toHaveBeenCalled();
    expect(runtime.getVaultSnapshot().phase).toBe("locked");
  });
});
