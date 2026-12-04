/**
 * 本地消息库的开库、升级与 Promise 包装。
 *
 * 旧 L1 仅供来源迁移读取；业务记录只通过已解锁保险库的认证入口存取。
 * 打开失败保留原库，不以删库或明文回落掩盖错误。
 */
import { addressOfRow, storageError, type VaultRow } from "../vault/db";
import { getVaultHandle } from "../vault/runtime";
import { readAuthenticatedLifecycle, readVaultRow } from "../vault/writer";
import { VaultError, type SensitiveStore, type VaultContext, type Versioned } from "../vault/types";

/** 旧来源库的固定 schema 版本；新业务由独立保险库 schema 承载。 */
export const SCHEMA_VERSION = 1;

/** 会话投影表名。 */
export const STORE_CONVERSATIONS = "conversations";
/** 消息投影表名。 */
export const STORE_MESSAGES = "messages";
/** 待发意图表名。 */
export const STORE_OUTBOX = "outbox";
/** 媒体引用表名。 */
export const STORE_MEDIA = "media";
/** 元数据表名。 */
export const STORE_META = "meta";

/**
 * 按账号推导旧来源库名；新业务不再写入这一用户标识库。
 */
export function dbNameOf(userId: string): string {
  return "yuanchat-l1-" + userId;
}

/** 把 IDBRequest 包成 Promise */
export function reqDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * 等待事务提交完成（写入后必须等它，否则读可能看不到刚写的数据）。
 *
 * **事务存活的铁律**：IDB 事务在「请求队列空了且控制权回到事件循环」时自动提交。
 * `await reqDone(...)` 的 resolve 发生在微任务里，微任务在本轮事件循环结束前排空，
 * 因此**在同一事务内串 `await reqDone(...)` 再发下一个请求是安全的**。
 *
 * 但 **绝不能在打开的事务里 await 任何非 IDB 请求的东西**（`fetch`、`setTimeout`、
 * `crypto.subtle`……）—— 那会让控制权真正回到事件循环，事务当即提交，
 * 后续请求抛 `TransactionInactiveError`。本模块所有事务内代码都只 await `reqDone`。
 */
export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** 在 upgrade 事务里建齐 store 与索引（幂等：已存在则跳过） */
function createStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE_CONVERSATIONS)) {
    const s = db.createObjectStore(STORE_CONVERSATIONS, { keyPath: "id" });
    s.createIndex("by_updated", "updatedAt");
  }
  if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
    const s = db.createObjectStore(STORE_MESSAGES, { keyPath: "id" });
    // 复合索引：会话内按 seq 翻页的唯一入口
    s.createIndex("by_conv_seq", ["conversationId", "seq"]);
  }
  if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
    const s = db.createObjectStore(STORE_OUTBOX, { keyPath: "clientMsgId" });
    s.createIndex("by_created", "createdAt");
  }
  if (!db.objectStoreNames.contains(STORE_MEDIA)) {
    const s = db.createObjectStore(STORE_MEDIA, { keyPath: "objectKey" });
    s.createIndex("by_access", "lastAccessAt");
  }
  if (!db.objectStoreNames.contains(STORE_META)) {
    db.createObjectStore(STORE_META, { keyPath: "key" });
  }
}

/** 删库；失败静默（库不存在也算成功） */
export function deleteLocalDb(userId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(dbNameOf(userId));
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 真正执行一次 open，成功返回 db，任何失败返回 null */
function tryOpen(name: string): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name, SCHEMA_VERSION);
    } catch {
      // 隐私模式 / 企业策略禁用 IDB 时 open 会直接抛
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => createStores(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

/**
 * 打开旧账号来源库，仅供迁移与兼容夹具使用。
 *
 * 失败返回 `null`，不删库重建。新业务通过认证的 VaultContext 存取，不能据此明文降级。
 */
export async function openLocalDb(userId: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined" || indexedDB === null) return null;
  const name = dbNameOf(userId);
  const db = await tryOpen(name);
  if (db !== null) return db;
  return null;
}

/** 验证当前磁盘生命周期；缺行同样不能绕过锁定或换号。 */
async function activeDb(ctx: VaultContext): Promise<IDBDatabase> {
  const handle = getVaultHandle(ctx);
  const { control } = await readAuthenticatedLifecycle(handle);
  if (
    control.activeSessionId !== ctx.sessionId ||
    control.projectionEpoch !== ctx.projectionEpoch ||
    control.lockEpoch !== ctx.lockEpoch ||
    control.phase !== "ready"
  )
    throw new VaultError("stale");
  return handle.db;
}

/** 按键读认证后的原业务值；公开索引不能替代正文认证。 */
export async function readProtectedRow<T>(
  ctx: VaultContext,
  store: SensitiveStore,
  key: string,
): Promise<Versioned<T> | null> {
  const db = await activeDb(ctx);
  const tx = db.transaction(store);
  const done = txDone(tx);
  try {
    const raw = await reqDone<VaultRow | undefined>(tx.objectStore(store).get(key));
    await done;
    if (!raw) {
      await activeDb(ctx);
      return null;
    }
    return await readVaultRow<T>(ctx, addressOfRow(store, raw));
  } catch (error) {
    await done.catch(() => undefined);
    throw storageError(error);
  }
}

/** 用既有索引有界捕获地址，再在事务外认证；writer 中的读取参与同一 CAS。 */
async function readProtectedEntries<T>(
  ctx: VaultContext,
  store: SensitiveStore,
  options: {
    index?: string;
    range?: IDBKeyRange;
    direction?: IDBCursorDirection;
    limit?: number;
  } = {},
): Promise<Array<{ key: string; value: T }>> {
  const db = await activeDb(ctx);
  const tx = db.transaction(store);
  const done = txDone(tx);
  const source = options.index ? tx.objectStore(store).index(options.index) : tx.objectStore(store);
  const addresses: ReturnType<typeof addressOfRow>[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const req = source.openCursor(options.range, options.direction ?? "next");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || addresses.length >= (options.limit ?? Number.MAX_SAFE_INTEGER)) {
          resolve();
          return;
        }
        try {
          addresses.push(addressOfRow(store, cursor.value));
          cursor.continue();
        } catch (error) {
          reject(error);
        }
      };
    });
    await done;
    const rows: Array<{ key: string; value: T }> = [];
    for (const address of addresses) {
      const value = await readVaultRow<T>(ctx, address);
      if (value) rows.push({ key: address.key, value: value.value });
    }
    await activeDb(ctx);
    return rows;
  } catch (error) {
    await done.catch(() => undefined);
    throw storageError(error);
  }
}

/** 根据既有索引读取认证后的业务行，错误不伪装成空集合。 */
export async function readProtectedRows<T>(
  ctx: VaultContext,
  store: SensitiveStore,
  options: {
    index?: string;
    range?: IDBKeyRange;
    direction?: IDBCursorDirection;
    limit?: number;
  } = {},
): Promise<T[]> {
  return (await readProtectedEntries<T>(ctx, store, options)).map((entry) => entry.value);
}

/** 查询加密meta的真实键和值，用于已出队文件的持久化清理任务。 */
export function listMeta(
  ctx: VaultContext,
  prefix: string,
): Promise<Array<{ key: string; value: unknown }>> {
  return readProtectedEntries(ctx, "meta", { range: IDBKeyRange.bound(prefix, prefix + "\uffff") });
}

/** 只扫描指定受保护前缀，身份/棘轮列举不依赖明文localStorage。 */
export function listProtectedEntries<T>(
  ctx: VaultContext,
  store: SensitiveStore,
  prefix: string,
): Promise<Array<{ key: string; value: T }>> {
  return readProtectedEntries(ctx, store, { range: IDBKeyRange.bound(prefix, prefix + "\uffff") });
}

/** 保留原JSON业务形状，只省略可选undefined字段；非法类型/循环不降级成null。 */
export function jsonProjection<T>(value: T): T {
  const seen = new Set<object>();
  const convert = (input: unknown): unknown => {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (!input || typeof input !== "object" || seen.has(input)) throw new VaultError("corrupt");
    seen.add(input);
    try {
      if (Array.isArray(input)) return input.map(convert);
      if (
        Object.getPrototypeOf(input) !== Object.prototype &&
        Object.getPrototypeOf(input) !== null
      )
        throw new VaultError("corrupt");
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(input))
        if (item !== undefined) result[key] = convert(item);
      return result;
    } finally {
      seen.delete(input);
    }
  };
  return convert(value) as T;
}
