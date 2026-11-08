import { IDBFactory } from "fake-indexeddb";
import { vi } from "vitest";
import { reqDone, txDone } from "../../localdb/db";
import { deriveVaultScope } from "../codec";
import { openVaultDb } from "../db";
import { createVaultRuntime } from "../runtime";
import type { VaultContext } from "../types";

export const TEST_PASSWORD = "test-only-local-password";
const runtimes: ReturnType<typeof createVaultRuntime>[] = [];

/** 每个用例使用独立 IDB 工厂，不触碰真实库。 */
export function resetTestStorage(): void {
  for (const runtime of runtimes.splice(0)) runtime.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.stubGlobal("indexedDB", new IDBFactory());
}

/** 建立与另一个标签同等隔离的运行时实例。 */
export function makeTestRuntime(): ReturnType<typeof createVaultRuntime> {
  const runtime = createVaultRuntime();
  runtimes.push(runtime);
  return runtime;
}

/** 使用真实密码包装初始化专用测试保险库。 */
export async function makeTestVault(
  options: {
    userId?: string;
    serverBase?: string;
    sessionId?: string;
    runtime?: ReturnType<typeof createVaultRuntime>;
  } = {},
): Promise<VaultContext> {
  const runtime = options.runtime ?? makeTestRuntime();
  const scope = await deriveVaultScope(
    options.serverBase ?? "https://vault.test/api",
    options.userId ?? "alice",
  );
  const phase = await runtime.openVaultSession(
    scope,
    options.sessionId ?? "session-a",
    TEST_PASSWORD,
  );
  if (phase !== "ready") throw new Error(`fixture did not unlock: ${phase}`);
  return runtime.currentVault();
}

/** 仅测试从独立连接读取原始行，随后关闭连接。 */
export async function readRawRow(ctx: VaultContext, store: string, key: string): Promise<unknown> {
  const db = await openVaultDb(ctx);
  try {
    const tx = db.transaction(store);
    const done = txDone(tx);
    const value = await reqDone(tx.objectStore(store).get(key));
    await done;
    return value;
  } finally {
    db.close();
  }
}

/** 模拟离线磁盘改写；不作为生产存取 API。 */
export async function changeRawRow(
  ctx: VaultContext,
  store: string,
  key: string,
  change: (row: Record<string, unknown>) => void,
): Promise<void> {
  const db = await openVaultDb(ctx);
  try {
    const tx = db.transaction(store, "readwrite");
    const done = txDone(tx);
    const row = await reqDone(tx.objectStore(store).get(key));
    change(row);
    tx.objectStore(store).put(row);
    await done;
  } finally {
    db.close();
  }
}

/** 模拟冻结的标签没有执行续租计时器，单纯推进墙钟。 */
export function expireTestLease(): void {
  vi.setSystemTime(Date.now() + 15_001);
}

/** 在事务外暂停真实工作，不关闭连接或释放租约。 */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
