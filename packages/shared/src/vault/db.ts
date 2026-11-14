import { reqDone, txDone } from "../localdb/db";
import { assertVaultRef } from "./codec";
import {
  VaultError,
  type RowAddress,
  type SealedValue,
  type SensitiveStore,
  type VaultRef,
} from "./types";

/** 受保护 JSON 行所在的固定 stores；控制与分块另走专用事务。 */
export const SENSITIVE_STORES: readonly SensitiveStore[] = [
  "messages",
  "conversations",
  "outbox",
  "media",
  "meta",
  "keys",
  "legacyArchive",
];
/** 仅内部存储层使用的完整 schema。 */
export const VAULT_STORES = [...SENSITIVE_STORES, "vaultControl", "vaultChunks", "capabilities"];
/** 保留现有投影主键，新 keys 行使用 id。 */
export const VAULT_PRIMARY_KEYS: Record<SensitiveStore, string> = {
  messages: "id",
  conversations: "id",
  outbox: "clientMsgId",
  media: "objectKey",
  meta: "key",
  keys: "id",
  legacyArchive: "key",
};
const publicIndexes: Record<SensitiveStore, readonly string[]> = {
  messages: ["conversationId", "seq"],
  conversations: ["updatedAt"],
  outbox: ["createdAt"],
  media: ["bytes", "lastAccessAt"],
  meta: [],
  keys: [],
  legacyArchive: [],
};
/** 认证生命周期的固定地址，不允许普通业务覆盖。 */
export const LIFECYCLE_ADDRESS: RowAddress = { store: "meta", key: "lifecycle", index: {} };
/** 认证的内容清理水位，让未完成迁移区分正常退休与无故丢失的目标。 */
export const CONTENT_CLEAR_ADDRESS: RowAddress = {
  store: "legacyArchive",
  key: "content-cleared",
  index: {},
};

/** 影响会话隔离与内容清理的认证状态。 */
export interface VaultLifecycle {
  activeSessionId: string;
  projectionEpoch: number;
  lockEpoch: number;
  phase: "preparing" | "migrating" | "ready";
}
/** 公开协调字段不能代替 lifecycle 的认证副本。 */
export interface VaultControl extends VaultLifecycle {
  key: "state";
  vaultId: string;
  owner: string;
  fence: number;
  expiresAt: number;
}
/** 公开索引与认证封套组成的磁盘行。 */
export interface VaultRow {
  revision: number;
  sealed: SealedValue;
  [index: string]: unknown;
}

/** 只允许 schema 所需公开索引，防止敏感字段被误放到未加密的 index。 */
export function assertVaultAddress(address: RowAddress): void {
  if (!address || !SENSITIVE_STORES.includes(address.store)) throw new VaultError("corrupt");
  assertVaultString(address.key);
  if (
    !address.index ||
    typeof address.index !== "object" ||
    Array.isArray(address.index) ||
    Object.getOwnPropertySymbols(address.index).length
  )
    throw new VaultError("corrupt");
  const fields = Object.keys(address.index);
  if (fields.sort().join(",") !== [...publicIndexes[address.store]].sort().join(","))
    throw new VaultError("corrupt");
  for (const field of fields) {
    const value = address.index[field];
    if (field === "conversationId") assertVaultString(value);
    else assertVaultCounter(value);
  }
}

/** 将底层异常限制为稳定错误码，不泄漏浏览器或密钥详情。 */
export function storageError(error: unknown): VaultError {
  if (error instanceof VaultError) return error;
  const name = error && typeof error === "object" && "name" in error ? error.name : "";
  return new VaultError(
    name === "QuotaExceededError"
      ? "quota"
      : name === "VersionError"
        ? "unsupported-version"
        : "unavailable",
  );
}

/** 验证公开 ID 与索引字符串上限。 */
export function assertVaultString(value: unknown, allowEmpty = false): asserts value is string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && !value) ||
    new TextEncoder().encode(value).length > 1024
  )
    throw new VaultError("corrupt");
}

/** 验证非负安全整数，避免 epoch/fence 溢出后失去单调性。 */
export function assertVaultCounter(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new VaultError("corrupt");
}

/** 校验有界控制行；其会话镜像仍须在解锁后认证。 */
export function parseVaultControl(raw: unknown, ref: VaultRef): VaultControl {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new VaultError("corrupt");
  const value = raw as VaultControl;
  if (
    Object.keys(value).sort().join(",") !==
      "activeSessionId,expiresAt,fence,key,lockEpoch,owner,phase,projectionEpoch,vaultId" ||
    value.key !== "state" ||
    value.vaultId !== ref.vaultId ||
    !["preparing", "migrating", "ready"].includes(value.phase)
  )
    throw new VaultError("corrupt");
  assertVaultString(value.owner, true);
  assertVaultString(value.activeSessionId, true);
  for (const n of [value.fence, value.expiresAt, value.projectionEpoch, value.lockEpoch])
    assertVaultCounter(n);
  if (new TextEncoder().encode(JSON.stringify(value)).length > 16 * 1024)
    throw new VaultError("corrupt");
  return value;
}

/** 新库按服务器与账号隔离，绝不落入旧库的删除恢复路径。 */
export function vaultDbName(ref: VaultRef): string {
  assertVaultRef(ref);
  return `yuanchat-vault-v1:${ref.serverScope}:${ref.userId}`;
}

/** 打开独立连接；blocked/高版本/不可用都保留原库并抛类型化错误。 */
export function openVaultDb(ref: VaultRef): Promise<IDBDatabase> {
  const name = vaultDbName(ref);
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: IDBOpenDBRequest;
    try {
      if (typeof indexedDB === "undefined" || !indexedDB) throw new VaultError("unavailable");
      request = indexedDB.open(name, 1);
    } catch (error) {
      reject(storageError(error));
      return;
    }
    request.onupgradeneeded = () => {
      // blocked 以后即使旧连接关闭，也不能让已失败的操作偷偷升级。
      if (settled) {
        request.transaction?.abort();
        return;
      }
      const db = request.result;
      for (const name of VAULT_STORES)
        db.createObjectStore(name, {
          keyPath: SENSITIVE_STORES.includes(name as SensitiveStore)
            ? VAULT_PRIMARY_KEYS[name as SensitiveStore]
            : "key",
        });
      const tx = request.transaction!;
      tx.objectStore("messages").createIndex("by_conv_seq", ["conversationId", "seq"]);
      tx.objectStore("conversations").createIndex("by_updated", "updatedAt");
      tx.objectStore("outbox").createIndex("by_created", "createdAt");
      tx.objectStore("media").createIndex("by_access", "lastAccessAt");
    };
    request.onblocked = () => {
      settled = true;
      reject(new VaultError("busy"));
    };
    request.onerror = () => {
      settled = true;
      reject(storageError(request.error));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

/** 一次只读事务捕获控制、认证副本和可选业务行，事务结束后再解密。 */
export async function readVaultSnapshot(
  db: IDBDatabase,
  address?: RowAddress,
): Promise<{ control: unknown; lifecycle: unknown; row: unknown }> {
  try {
    const tx = db.transaction(
      Array.from(new Set(["vaultControl", "meta", ...(address ? [address.store] : [])])),
    );
    const done = txDone(tx);
    const requests = [
      reqDone(tx.objectStore("vaultControl").get("state")),
      reqDone(tx.objectStore("meta").get("lifecycle")),
      address
        ? reqDone(tx.objectStore(address.store).get(address.key))
        : Promise.resolve(undefined),
    ];
    // 先安装完成/失败处理，避免某个请求先失败产生未处理拒绝。
    const [values] = await Promise.all([Promise.all(requests), done]);
    return { control: values[0], lifecycle: values[1], row: values[2] };
  } catch (error) {
    throw storageError(error);
  }
}

/** 比较已认证快照与提交事务中的行，防止 revision 未变的磁盘改写。 */
export function sameVaultRow(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const a = left as VaultRow;
  const b = right as VaultRow;
  const keys = Object.keys(a).sort();
  if (keys.join(",") !== Object.keys(b).sort().join(",")) return false;
  if (
    !a.sealed ||
    !b.sealed ||
    a.sealed.format !== b.sealed.format ||
    a.sealed.vaultId !== b.sealed.vaultId
  )
    return false;
  if (Object.keys(a.sealed).sort().join(",") !== Object.keys(b.sealed).sort().join(","))
    return false;
  for (const part of ["nonce", "ciphertext"] as const) {
    const x = a.sealed[part],
      y = b.sealed[part];
    if (
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.length !== y.length ||
      !x.every((v, i) => v === y[i])
    )
      return false;
  }
  return keys.filter((key) => key !== "sealed").every((key) => a[key] === b[key]);
}

/** 从行重新得到全部公开索引；codec 负责允许字段及字节边界。 */
export function addressOfRow(store: SensitiveStore, row: VaultRow): RowAddress {
  const index: Record<string, string | number> = {};
  for (const key of Object.keys(row)) {
    if ([VAULT_PRIMARY_KEYS[store], "revision", "sealed"].includes(key)) continue;
    const value = row[key];
    if (typeof value !== "string" && typeof value !== "number") throw new VaultError("corrupt");
    index[key] = value;
  }
  const key = row[VAULT_PRIMARY_KEYS[store]];
  assertVaultString(key);
  const address = { store, key, index };
  assertVaultAddress(address);
  return address;
}
