import { sha256 } from "@noble/hashes/sha2.js";
import { reqDone, txDone } from "../localdb/db";
import { toBase64 } from "../crypto/primitives";
import { storageError } from "./db";
import { VaultError, type VaultScope, type VaultRef } from "./types";

/** 来源清单只暴露摘要标识、种类、数量与归属。 */
export interface LegacySource {
  id: string;
  kind: "l1" | "e2ee-localStorage" | "api-cache" | "native-outbox";
  ownership: "verified" | "unclaimed" | "conflict";
  records: number;
}
/** 显式导入即确认当前服务器归属；封存不进入聊天。 */
export interface LegacyDecision {
  sourceId: string;
  action: "import" | "archive";
}
/** 文件名只在迁移内存和密封清单中使用。 */
export interface LegacyNativeFile {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
}
/** 每个源适配器在最后一个异步读取之后检查持久授权，并在删除派发前同步核验。 */
export interface LegacyDeleteGuard {
  check(): Promise<void>;
  assertCurrent(): void;
}
/** 原生只提供固定旧 outbox 根的读取、条件删除和独立隔离能力。 */
export interface LegacyNativeFiles {
  list(after?: string): Promise<{ files: LegacyNativeFile[]; next: string | null }>;
  read(file: LegacyNativeFile, offset: number): Promise<Uint8Array>;
  remove(file: LegacyNativeFile, guard: LegacyDeleteGuard): Promise<boolean>;
  quarantine(file: LegacyNativeFile): Promise<boolean>;
  verifyQuarantine(id: string): Promise<void>;
}
/** 旧代码不服从新锁；必须确认关闭，并在生产 Web 校验所有受控页面。 */
export interface LegacyPreconditions {
  oldWritersClosed: boolean;
  checkWebClients?: () => Promise<void>;
}
/** 迁移内存中的原始条目；公开清单从不返回这里的内容。 */
export interface LegacyEntry {
  key: string;
  store: string;
  raw: string;
  value: unknown;
}
/** 页面提供 CacheStorage 适配，shared 不依赖 SW 或 DOM 实现细节。 */
export interface LegacyCacheSource {
  entries(): AsyncIterable<LegacyEntry>;
  remove(entry: LegacyEntry, guard: LegacyDeleteGuard): Promise<boolean>;
  checkClients(): Promise<void>;
}
let native: LegacyNativeFiles | null = null;
let cache: LegacyCacheSource | null = null;
const authorized = new WeakMap<VaultRef, readonly LegacyDecision[]>();
const webChecks = new WeakMap<VaultRef, () => Promise<void>>();
const STORE_NAMES = ["conversations", "messages", "outbox", "media", "meta"];
const CONTROL_DB = "yuanchat-vault-migrations-v1";

/** 固定摘要不包含文件名、URL、正文或密钥。 */
export function legacyDigest(value: string | Uint8Array): string {
  const digest: Uint8Array = sha256(
    typeof value === "string" ? new TextEncoder().encode(value) : value,
  );
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}
/** 用原始 JSON 语义固定字节，IDB 二进制单独编码，不能把它当空对象。 */
export function serializeLegacy(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof ArrayBuffer) return { $legacyBuffer: toBase64(new Uint8Array(item)) };
    if (item instanceof Uint8Array) return { $legacyBytes: toBase64(item) };
    if (
      item &&
      typeof item === "object" &&
      "kind" in item &&
      typeof item.isSameEntry === "function"
    )
      return { $legacyCapability: item.kind, name: item.name };
    return item;
  });
}
/** 仅由原生宿主注入受限文件接口。 */
export function setLegacyNativeFiles(files: LegacyNativeFiles | null): void {
  native = files;
}
/** 仅由 Web 宿主注入旧缓存保护和真实控制握手。 */
export function setLegacyCacheSource(source: LegacyCacheSource | null): void {
  cache = source;
}
/** 内部取得已注入的旧文件能力，缺失不可当作空目录。 */
export function getLegacyNativeFiles(): LegacyNativeFiles {
  if (!native) throw new VaultError("unavailable");
  return native;
}
/** 各来源标识仅依赖旧物理位置，因此不同服务器必争同一个 claim。 */
export function legacySourceId(scope: VaultScope, kind: LegacySource["kind"]): string {
  const location =
    kind === "l1"
      ? `yuanchat-l1-${scope.userId}`
      : kind === "e2ee-localStorage"
        ? `yuanchat-e2ee:${scope.userId}:`
        : kind === "api-cache"
          ? "yuanchat-api-get"
          : "app-private-outbox";
  return `${kind}:${legacyDigest(location)}`;
}

/** 只读取已有旧库；缺失时中止升级，不降级或删除旧库。 */
export function openLegacyDb(userId: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let missing = false,
      settled = false;
    const request = indexedDB.open(`yuanchat-l1-${userId}`);
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction!.abort();
    };
    request.onblocked = () => {
      settled = true;
      reject(new VaultError("busy"));
    };
    request.onerror = () => {
      if (!settled) {
        if (missing) resolve(null);
        else reject(storageError(request.error));
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      // WebKit 的中止探查可能留下无对象仓库的 v1 空壳；这里不改写它。
      if (db.version === 1 && db.objectStoreNames.length === 0) {
        db.close();
        resolve(null);
        return;
      }
      if (db.version !== 1 || STORE_NAMES.some((s) => !db.objectStoreNames.contains(s))) {
        db.close();
        reject(new VaultError("unsupported-version"));
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

/** 每页最多 50 个 JSON 行，媒体一次一条；游标快照离开事务后才做加密。 */
export async function* legacyEntries(
  scope: VaultScope,
  kind: LegacySource["kind"],
): AsyncGenerator<LegacyEntry> {
  if (kind === "l1") {
    const db = await openLegacyDb(scope.userId);
    if (!db) return;
    try {
      for (const store of STORE_NAMES) {
        let after: IDBValidKey | undefined;
        for (;;) {
          const tx = db.transaction(store);
          const done = txDone(tx);
          const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
          const object = tx.objectStore(store);
          const [keys, values] = await Promise.all([
            reqDone(object.getAllKeys(range, store === "media" ? 1 : 50)),
            reqDone(object.getAll(range, store === "media" ? 1 : 50)),
            done,
          ]);
          if (!keys.length) break;
          for (let i = 0; i < keys.length; i++) {
            if (typeof keys[i] !== "string") throw new VaultError("corrupt");
            yield {
              key: keys[i] as string,
              store,
              raw: serializeLegacy(values[i]),
              value: values[i],
            };
          }
          after = keys[keys.length - 1];
        }
      }
    } finally {
      db.close();
    }
  } else if (kind === "e2ee-localStorage") {
    const prefix = `yuanchat-e2ee:${scope.userId}:`;
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter((key): key is string => !!key && key.startsWith(prefix))
      .sort();
    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (raw !== null) yield { key, store: "keys", raw, value: raw };
    }
  } else if (kind === "api-cache") {
    if (cache) yield* cache.entries();
  } else if (native) {
    let after: string | undefined;
    do {
      const page = await native.list(after);
      for (const file of page.files)
        yield { key: file.id, store: "native", raw: serializeLegacy(file), value: file };
      after = page.next ?? undefined;
    } while (after !== undefined);
  }
}

async function controlDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const r = indexedDB.open(CONTROL_DB, 1);
    r.onupgradeneeded = () => {
      if (settled) r.transaction!.abort();
      else r.result.createObjectStore("claims", { keyPath: "id" });
    };
    r.onblocked = () => {
      settled = true;
      reject(new VaultError("busy"));
    };
    r.onerror = () => reject(storageError(r.error));
    r.onsuccess = () => {
      if (settled) r.result.close();
      else {
        r.result.onversionchange = () => r.result.close();
        resolve(r.result);
      }
    };
  });
}

/** 枚举不使用旧读 API 的空值降级；仅 userId 的旧库始终未归属。 */
export async function inspectLegacySources(scope: VaultScope): Promise<LegacySource[]> {
  const db = await controlDb();
  try {
    const result: LegacySource[] = [];
    for (const kind of ["l1", "e2ee-localStorage", "api-cache", "native-outbox"] as const) {
      let records = 0;
      let server: string | undefined;
      for await (const item of legacyEntries(scope, kind)) {
        records++;
        if (kind === "l1" && item.store === "meta" && item.key === "serverScope")
          server = (item.value as { value?: string }).value;
      }
      if (!records) continue;
      const id = legacySourceId(scope, kind);
      const tx = db.transaction("claims");
      const done = txDone(tx);
      const claim = await reqDone(tx.objectStore("claims").get(id));
      await done;
      result.push({
        id,
        kind,
        records,
        ownership:
          claim && (claim.serverScope !== scope.serverScope || claim.userId !== scope.userId)
            ? "conflict"
            : server === undefined
              ? "unclaimed"
              : server === scope.serverScope
                ? "verified"
                : "conflict",
      });
    }
    return result;
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/** 恢复迁移使用原目标已确认的选择；源已删但完成标记未写时仍能继续同一 journal。 */
export async function readClaimedLegacyDecisions(ref: VaultRef): Promise<LegacyDecision[]> {
  const db = await controlDb();
  try {
    const tx = db.transaction("claims");
    const done = txDone(tx);
    const rows = await reqDone(tx.objectStore("claims").getAll());
    await done;
    return rows
      .filter(
        (row) =>
          row.vaultId === ref.vaultId &&
          row.serverScope === ref.serverScope &&
          row.userId === ref.userId,
      )
      .map((row) => {
        if (typeof row.id !== "string" || !["import", "archive"].includes(row.action))
          throw new VaultError("corrupt");
        return { sourceId: row.id, action: row.action as LegacyDecision["action"] };
      });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/** 所有选择在同一短事务 claim，任一冲突不留下部分认领；旧写者检查先于认领。 */
export async function claimLegacySources(
  ref: VaultRef,
  decisions: readonly LegacyDecision[],
  preconditions: LegacyPreconditions,
): Promise<void> {
  if (!preconditions.oldWritersClosed) throw new VaultError("busy");
  if (cache) await cache.checkClients();
  if (preconditions.checkWebClients) await preconditions.checkWebClients();
  const sources = await inspectLegacySources(ref);
  if (new Set(decisions.map((d) => d.sourceId)).size !== decisions.length)
    throw new VaultError("conflict");
  for (const d of decisions) {
    const source = sources.find((s) => s.id === d.sourceId);
    if (!["import", "archive"].includes(d.action)) throw new VaultError("source-unclaimed");
    if (!source) continue;
    if (source.ownership === "conflict" || (source.kind === "api-cache" && d.action !== "archive"))
      throw new VaultError("conflict");
  }
  const db = await controlDb();
  const tx = db.transaction("claims", "readwrite");
  const done = txDone(tx);
  void done.catch(() => undefined);
  try {
    const store = tx.objectStore("claims");
    for (const d of decisions) {
      const old = await reqDone(store.get(d.sourceId));
      if (!old && !sources.some((s) => s.id === d.sourceId))
        throw new VaultError("source-unclaimed");
      if (
        old &&
        (old.vaultId !== ref.vaultId ||
          old.serverScope !== ref.serverScope ||
          old.userId !== ref.userId ||
          old.action !== d.action)
      )
        throw new VaultError("conflict");
      if (!old)
        store.add({
          id: d.sourceId,
          vaultId: ref.vaultId,
          serverScope: ref.serverScope,
          userId: ref.userId,
          action: d.action,
        });
    }
    await done;
    authorized.set(
      ref,
      decisions.map((d) => ({ ...d })),
    );
    const source = cache;
    webChecks.set(ref, async () => {
      if (source) await source.checkClients();
      if (preconditions.checkWebClients) await preconditions.checkWebClients();
    });
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* 事务可能已经中止。 */
    }
    await done.catch(() => undefined);
    throw storageError(error);
  } finally {
    db.close();
  }
}
/** 上下文只在完成本轮前置检查后获准；复制引用或直接调用迁移不能绕过。 */
export function authorizeLegacyContext(ref: VaultRef, ctx: VaultRef): void {
  const decisions = authorized.get(ref);
  if (!decisions || ref.vaultId !== ctx.vaultId) throw new VaultError("conflict");
  authorized.set(ctx, decisions);
  webChecks.set(ctx, webChecks.get(ref)!);
}
/** 最终 ready 前重验控制器和页面版本；迁移期间新打开的旧页面也必须阻断。 */
export async function verifyLegacyWebClients(ctx: VaultRef): Promise<void> {
  const check = webChecks.get(ctx);
  if (!check) throw new VaultError("source-unclaimed");
  await check();
}
/** 逐次迁移校验本轮确认，不让解锁上下文自动成为删源授权。 */
export function assertLegacyAuthorized(ctx: VaultRef, decisions: readonly LegacyDecision[]): void {
  if (JSON.stringify(authorized.get(ctx)) !== JSON.stringify(decisions))
    throw new VaultError("source-unclaimed");
}

/** 目标验证后同事务复查源原值再删除；变更不删，源缺失交迁移 journal 判定。 */
export async function removeLegacyEntry(
  scope: VaultScope,
  kind: LegacySource["kind"],
  entry: LegacyEntry,
  guard: LegacyDeleteGuard,
): Promise<boolean> {
  await guard.check();
  if (kind === "l1") {
    const db = await openLegacyDb(scope.userId);
    if (!db) return false;
    // 句柄身份需异步查询；旧写者已关闭的前提下先核实 capability，再在删除事务复查原始 JSON。
    if (hasCapability(entry.value)) {
      const check = db.transaction(entry.store);
      const checked = txDone(check);
      try {
        const current = await reqDone(check.objectStore(entry.store).get(entry.key));
        await checked;
        await sameCapabilities(entry.value, current);
      } catch (error) {
        db.close();
        throw storageError(error);
      }
    }
    try {
      await guard.check();
    } catch (error) {
      db.close();
      throw error;
    }
    const tx = db.transaction(entry.store, "readwrite");
    const done = txDone(tx);
    void done.catch(() => undefined);
    try {
      const s = tx.objectStore(entry.store);
      const current = await reqDone(s.get(entry.key));
      guard.assertCurrent();
      if (current === undefined || serializeLegacy(current) !== entry.raw)
        throw new VaultError("conflict");
      s.delete(entry.key);
      await done;
      return true;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* 已结束。 */
      }
      await done.catch(() => undefined);
      throw storageError(error);
    } finally {
      db.close();
    }
  }
  if (kind === "e2ee-localStorage") {
    if (localStorage.getItem(entry.key) !== entry.raw) throw new VaultError("conflict");
    guard.assertCurrent();
    localStorage.removeItem(entry.key);
    return localStorage.getItem(entry.key) === null;
  }
  if (kind === "api-cache" && cache) return cache.remove(entry, guard);
  if (kind === "native-outbox" && native)
    return native.remove(entry.value as LegacyNativeFile, guard);
  throw new VaultError("unavailable");
}

function hasCapability(value: unknown): boolean {
  if (
    !value ||
    typeof value !== "object" ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  )
    return false;
  if ("isSameEntry" in value && typeof value.isSameEntry === "function") return true;
  return Object.values(value).some(hasCapability);
}

async function sameCapabilities(expected: unknown, current: unknown): Promise<void> {
  if (!expected || typeof expected !== "object" || !hasCapability(expected)) return;
  if (!current || typeof current !== "object") throw new VaultError("conflict");
  if ("isSameEntry" in expected && typeof expected.isSameEntry === "function") {
    if (!(await expected.isSameEntry(current))) throw new VaultError("conflict");
    return;
  }
  for (const [key, child] of Object.entries(expected))
    await sameCapabilities(child, (current as Record<string, unknown>)[key]);
}
