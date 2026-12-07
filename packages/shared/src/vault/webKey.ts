import { utf8ToBytes } from "../crypto/primitives";
import { assertVaultRef, vaultRandomBytes } from "./codec";
import { VaultError, type VaultRef, type WebWrapper } from "./types";

/** 必须有原生 WebCrypto；不能退回明文保存或弱口令摘要。 */
function subtleCrypto(): SubtleCrypto {
  if (typeof crypto === "undefined" || !crypto.subtle) throw new VaultError("unavailable");
  return crypto.subtle;
}

/** 保留口令原字符；拒绝会被 UTF-8 编码隐式替换的孤立代理项。 */
function passwordBytes(password: string, initial: boolean): Uint8Array {
  if (typeof password !== "string" || password.length === 0 || password.length > 1024)
    throw new VaultError("locked");
  let characters = 0;
  for (let i = 0; i < password.length; i++, characters++) {
    const code = password.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = password.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new VaultError("locked");
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new VaultError("locked");
    }
  }
  const bytes = utf8ToBytes(password);
  if ((initial && characters < 12) || bytes.length > 1024) {
    bytes.fill(0);
    throw new VaultError("locked");
  }
  return bytes;
}

/** 参数与作用域一起参与认证，不能把包裹后的 master 移用到另一账号。 */
function wrapperAad(ref: VaultRef, salt: Uint8Array): Uint8Array {
  assertVaultRef(ref);
  return utf8ToBytes(
    JSON.stringify([
      "yuanchat-vault-master",
      1,
      "web",
      ref.serverScope,
      ref.userId,
      ref.vaultId,
      "PBKDF2-SHA256",
      600000,
      Array.from(salt),
    ]),
  );
}

/** 只在内存中派生不可导出的 KEK，输入字节在平台调用结束后尽力清零。 */
async function deriveKek(password: string, salt: Uint8Array, initial: boolean): Promise<CryptoKey> {
  const subtle = subtleCrypto();
  const bytes = passwordBytes(password, initial);
  try {
    const material = await subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } catch {
    throw new VaultError("unavailable");
  } finally {
    bytes.fill(0);
  }
}

/** 公开头必须先校验并复制，不能执行磁盘提供的无界 KDF 工作量。 */
function checkedWrapper(value: unknown): WebWrapper {
  if (value === null || typeof value !== "object") throw new VaultError("corrupt");
  const wrapper = value as Partial<WebWrapper>;
  if (Number.isSafeInteger(wrapper.format) && (wrapper.format as number) > 1)
    throw new VaultError("unsupported-version");
  if (
    Object.keys(wrapper).sort().join(",") !== "ciphertext,format,iterations,kdf,kind,nonce,salt" ||
    wrapper.kind !== "web" ||
    wrapper.format !== 1 ||
    wrapper.kdf !== "PBKDF2-SHA256" ||
    wrapper.iterations !== 600000 ||
    !(wrapper.salt instanceof Uint8Array) ||
    wrapper.salt.length !== 16 ||
    !(wrapper.nonce instanceof Uint8Array) ||
    wrapper.nonce.length !== 12 ||
    !(wrapper.ciphertext instanceof Uint8Array) ||
    wrapper.ciphertext.length !== 48
  ) {
    throw new VaultError("corrupt");
  }
  return {
    kind: "web",
    format: 1,
    kdf: "PBKDF2-SHA256",
    iterations: 600000,
    salt: wrapper.salt.slice(),
    nonce: wrapper.nonce.slice(),
    ciphertext: wrapper.ciphertext.slice(),
  };
}

/** 随机生成独立 master 并用本地口令包裹；失败时不返回未保护的密钥。 */
export async function createWebMaster(
  ref: VaultRef,
  password: string,
): Promise<{ master: Uint8Array; wrapper: WebWrapper }> {
  assertVaultRef(ref);
  subtleCrypto();
  const master = vaultRandomBytes(32);
  try {
    const wrapper = await rewrapWebMaster(ref, master, password);
    return { master, wrapper };
  } catch (error) {
    master.fill(0);
    throw error;
  }
}

/** 校验并解包已有 master；错误口令与认证位损坏都保持锁定，不改写封套。 */
export async function unwrapWebMaster(
  ref: VaultRef,
  password: string,
  value: unknown,
): Promise<Uint8Array> {
  assertVaultRef(ref);
  const wrapper = checkedWrapper(value);
  const associated = wrapperAad(ref, wrapper.salt);
  const kek = await deriveKek(password, wrapper.salt, false);
  try {
    return new Uint8Array(
      await subtleCrypto().decrypt(
        { name: "AES-GCM", iv: wrapper.nonce, additionalData: associated, tagLength: 128 },
        kek,
        wrapper.ciphertext,
      ),
    );
  } catch {
    throw new VaultError("locked");
  }
}

/** 改本地口令只创建新包裹；调用方读回确认后原子替换，原 master 保持不变。 */
export async function rewrapWebMaster(
  ref: VaultRef,
  master: Uint8Array,
  password: string,
): Promise<WebWrapper> {
  assertVaultRef(ref);
  if (!(master instanceof Uint8Array) || master.length !== 32) throw new VaultError("corrupt");
  const salt = vaultRandomBytes(16);
  const nonce = vaultRandomBytes(12);
  const associated = wrapperAad(ref, salt);
  const kek = await deriveKek(password, salt, true);
  try {
    const ciphertext = new Uint8Array(
      await subtleCrypto().encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: associated, tagLength: 128 },
        kek,
        master,
      ),
    );
    return {
      kind: "web",
      format: 1,
      kdf: "PBKDF2-SHA256",
      iterations: 600000,
      salt,
      nonce,
      ciphertext,
    };
  } catch {
    throw new VaultError("unavailable");
  }
}
