import { sha256 } from "@noble/hashes/sha2.js";
import { decrypt, encrypt, randomBytes, utf8ToBytes } from "../crypto/primitives";
import {
  VaultError,
  type RowAddress,
  type SealedValue,
  type VaultRef,
  type VaultScope,
} from "./types";

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const stores = new Set([
  "messages",
  "conversations",
  "outbox",
  "media",
  "meta",
  "keys",
  "legacyArchive",
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

/** 主键与索引文本只作身份使用，拒绝空值和无界输入。 */
function validText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1024 &&
    utf8ToBytes(value).length <= 1024
  );
}

/** 只接受能完整保留字段的数据对象，防止 JSON 序列化静默抹掉内容。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** 统一限制身份格式，不能依赖 TypeScript 阻挡磁盘中的非法元数据。 */
export function assertVaultRef(ref: VaultRef): void {
  if (
    !ref ||
    typeof ref.serverScope !== "string" ||
    typeof ref.vaultId !== "string" ||
    !/^[a-f0-9]{64}$/.test(ref.serverScope) ||
    !/^[a-f0-9]{32}$/.test(ref.vaultId) ||
    !validText(ref.userId)
  ) {
    throw new VaultError("corrupt");
  }
}

/** 安全随机源不可用时失败，不生成固定 nonce、标识或明文替代品。 */
export function vaultRandomBytes(length: number): Uint8Array {
  try {
    return randomBytes(length);
  } catch {
    throw new VaultError("unavailable");
  }
}

/** 为新保险库生成独立随机标识；不会复用传输身份或登录令牌。 */
export function createVaultId(): string {
  return Array.from(vaultRandomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 将规范化 REST 基址散列为服务作用域，保留协议、端口和路径差异。 */
export async function deriveVaultScope(apiBase: string, userId: string): Promise<VaultScope> {
  try {
    if (!validText(userId)) throw new VaultError("unavailable");
    const base = apiBase || (typeof location !== "undefined" ? location.origin : "");
    const url = new URL(base);
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#")
    ) {
      throw new VaultError("unavailable");
    }
    const canonical = url.origin + url.pathname.replace(/\/+$/, "");
    // 公开作用域散列不依赖原生开发 WebView 未必提供的 SubtleCrypto。
    const digest: Uint8Array = sha256(utf8ToBytes(canonical));
    return {
      serverScope: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
      userId,
    };
  } catch {
    throw new VaultError("unavailable");
  }
}

/** 稳定 AAD 绑定每个身份字段和索引；对象插入顺序不会改变认证结果。 */
function aad(ref: VaultRef, address: RowAddress, revision: number): Uint8Array {
  assertVaultRef(ref);
  if (
    !address ||
    !stores.has(address.store) ||
    !validText(address.key) ||
    !isPlainObject(address.index) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new VaultError("corrupt");
  }
  const pairs = Object.entries(address.index).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    pairs.length > 16 ||
    pairs.some(
      ([key, value]) =>
        !validText(key) ||
        (typeof value === "number" ? !Number.isSafeInteger(value) : !validText(value)),
    )
  ) {
    throw new VaultError("corrupt");
  }
  const encoded = utf8ToBytes(
    JSON.stringify([
      "yuanchat-vault",
      1,
      ref.serverScope,
      ref.userId,
      ref.vaultId,
      address.store,
      address.key,
      pairs,
      revision,
    ]),
  );
  if (encoded.length > 16 * 1024) throw new VaultError("corrupt");
  return encoded;
}

/** JSON 只保留有限深度的普通数据；不把 undefined、循环或类实例悄悄改写。 */
function assertJson(value: unknown, seen = new Set<object>(), depth = 0): void {
  if (depth > 64) throw new VaultError("corrupt");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (
    typeof value !== "object" ||
    (!Array.isArray(value) && !isPlainObject(value)) ||
    seen.has(value)
  ) {
    throw new VaultError("corrupt");
  }
  const keys = Object.keys(value);
  const names = Object.getOwnPropertyNames(value);
  if (
    Object.getOwnPropertySymbols(value).length ||
    names.length !== keys.length + (Array.isArray(value) ? 1 : 0)
  )
    throw new VaultError("corrupt");
  if (
    Array.isArray(value) &&
    (keys.length !== value.length || keys.some((key, i) => key !== String(i)))
  )
    throw new VaultError("corrupt");
  seen.add(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!("value" in descriptor)) throw new VaultError("corrupt");
    assertJson(descriptor.value, seen, depth + 1);
  }
  seen.delete(value);
}

/** 加密一条有界 JSON 记录；计算在 IDB 事务之外完成，调用方另行提交版本。 */
export function sealJson(
  ref: VaultRef,
  master: Uint8Array,
  address: RowAddress,
  revision: number,
  value: unknown,
): SealedValue {
  if (!(master instanceof Uint8Array) || master.length !== 32) throw new VaultError("corrupt");
  const associated = aad(ref, address, revision);
  assertJson(value);
  const plaintext = utf8ToBytes(JSON.stringify(value));
  try {
    if (plaintext.length > MAX_JSON_BYTES) throw new VaultError("corrupt");
    try {
      return { format: 1, vaultId: ref.vaultId, ...encrypt(master, plaintext, associated) };
    } catch {
      throw new VaultError("unavailable");
    }
  } finally {
    plaintext.fill(0);
  }
}

/** 验证封套及 AAD 后才解析正文；损坏不降为 null、空内容或明文读取。 */
export function openJson<T>(
  ref: VaultRef,
  master: Uint8Array,
  address: RowAddress,
  revision: number,
  sealed: unknown,
): T {
  if (!(master instanceof Uint8Array) || master.length !== 32) throw new VaultError("corrupt");
  const associated = aad(ref, address, revision);
  if (!isPlainObject(sealed)) throw new VaultError("corrupt");
  if (Number.isSafeInteger(sealed.format) && (sealed.format as number) > 1)
    throw new VaultError("unsupported-version");
  if (
    sealed.format !== 1 ||
    sealed.vaultId !== ref.vaultId ||
    Object.keys(sealed).sort().join(",") !== "ciphertext,format,nonce,vaultId" ||
    !(sealed.nonce instanceof Uint8Array) ||
    sealed.nonce.length !== 12 ||
    !(sealed.ciphertext instanceof Uint8Array) ||
    sealed.ciphertext.length < 16 ||
    sealed.ciphertext.length > MAX_JSON_BYTES + 16
  ) {
    throw new VaultError("corrupt");
  }
  let plaintext: Uint8Array | undefined;
  try {
    plaintext = decrypt(master, sealed.nonce, sealed.ciphertext, associated);
    const value: unknown = JSON.parse(decoder.decode(plaintext));
    assertJson(value);
    return value as T;
  } catch {
    throw new VaultError("corrupt");
  } finally {
    plaintext?.fill(0);
  }
}
