/**
 * 密钥备份与恢复（PIN 加密）
 *
 * @description
 * 换设备/清缓存后要恢复历史会话，必须把密钥带走。做法：
 *   PIN --scrypt(salt)--> KEK --AES-GCM--> 加密密钥包 --上传--> 服务器
 *
 * 服务器只拿到密文与盐，**不知道 PIN**，因此无法解密——这是 E2EE
 * 承诺「服务器端无明文」的关键一环。
 *
 * scrypt 参数选 N=2^15/r=8/p=1：约 32MB 内存、数百毫秒，
 * 对 4-6 位 PIN 的暴力破解构成实质成本，同时移动端仍可接受。
 *
 * ⚠️ 局限：PIN 熵很低。攻击者若同时拿到服务器上的备份密文，
 * 离线爆破 6 位数字 PIN 仍是可行的（约 10^6 次 scrypt）。
 * 因此 UI 应引导用户使用较长的 PIN/口令，并提示这一点。
 */
import type { VaultContext } from "../vault/types";
import { VaultError } from "../vault/types";
import { assertVaultCurrent } from "../vault/runtime";
import { withVaultWrite, commitVaultBatch } from "../vault/writer";
import { listOutbox } from "../localdb/outbox";
import { scrypt } from "@noble/hashes/scrypt.js";
import { fetchKeyBackup, saveKeyBackup } from "../api/e2ee";
import {
  concatBytes,
  decrypt,
  encrypt,
  fromBase64,
  randomBytes,
  toBase64,
  utf8ToBytes,
  bytesToUtf8,
  KEY_LEN,
  NONCE_LEN,
} from "./primitives";
import {
  loadKeyMaterial,
  loadSession,
  saveKeyMaterial,
  saveSession,
  listSessionPeers,
  serializeKeyMaterial,
  deserializeKeyMaterial,
  validatedSession,
  type LocalKeyMaterial,
} from "./keyStore";
import { serializeSession, type SerializedSession } from "./doubleRatchet";

/** scrypt 代价参数（改动会导致旧备份无法解密，故随 version 一同记录） */
const SCRYPT_PARAMS = { N: 2 ** 15, r: 8, p: 1, dkLen: KEY_LEN };
const SALT_LEN = 16;
/** 备份格式版本：将来改参数或结构时递增 */
export const BACKUP_VERSION = 1;

/** 备份包明文结构 */
interface BackupPayload {
  version: number;
  identity: {
    dhPub: string;
    dhSec: string;
    signPub: string;
    signSec: string;
  };
  signedPreKey: { id: number; pub: string; sec: string; signature: string };
  oneTimePreKeys: Array<{ id: number; pub: string; sec: string }>;
  nextOneTimeKeyId: number;
  /** 各会话棘轮状态：恢复后历史加密消息仍可解 */
  sessions: Array<{ peerId: string; state: SerializedSession }>;
}

/** PIN + 盐 → 加密密钥 */
function deriveKEK(pin: string, salt: Uint8Array): Uint8Array {
  return scrypt(utf8ToBytes(pin), salt, SCRYPT_PARAMS);
}

async function buildPayload(ctx: VaultContext, material: LocalKeyMaterial): Promise<BackupPayload> {
  const sessions: BackupPayload["sessions"] = [];
  for (const peerId of await listSessionPeers(ctx)) {
    const state = await loadSession(ctx, peerId);
    if (state) sessions.push({ peerId, state: serializeSession(state) });
  }

  return {
    version: BACKUP_VERSION,
    identity: {
      dhPub: toBase64(material.identity.dhKeyPair.publicKey),
      dhSec: toBase64(material.identity.dhKeyPair.secretKey),
      signPub: toBase64(material.identity.signKeyPair.publicKey),
      signSec: toBase64(material.identity.signKeyPair.secretKey),
    },
    signedPreKey: {
      id: material.signedPreKey.id,
      pub: toBase64(material.signedPreKey.keyPair.publicKey),
      sec: toBase64(material.signedPreKey.keyPair.secretKey),
      signature: toBase64(material.signedPreKey.signature),
    },
    oneTimePreKeys: material.oneTimePreKeys.map((k) => ({
      id: k.id,
      pub: toBase64(k.keyPair.publicKey),
      sec: toBase64(k.keyPair.secretKey),
    })),
    nextOneTimeKeyId: material.nextOneTimeKeyId,
    sessions,
  };
}

/** PIN 太短：熵不足以抵抗离线爆破 */
export class WeakPinError extends Error {
  constructor(message = "pin too short") {
    super(message);
    this.name = "WeakPinError";
  }
}

/** 备份解密失败：PIN 错误或数据损坏 */
export class BackupDecryptError extends Error {
  constructor(message = "backup decryption failed (wrong PIN?)") {
    super(message);
    this.name = "BackupDecryptError";
  }
}

/** PIN 最小长度 */
export const MIN_PIN_LENGTH = 6;

/**
 * 创建备份并上传：本地密钥 + 全部会话 → PIN 加密 → 服务器。
 *
 * @throws WeakPinError PIN 长度不足
 */
export async function createBackup(ctx: VaultContext, pin: string): Promise<void> {
  if (pin.length < MIN_PIN_LENGTH) throw new WeakPinError();

  const snapshot = await withVaultWrite(ctx, async () => {
    const material = await loadKeyMaterial(ctx);
    if (!material) throw new VaultError("conflict");
    return buildPayload(ctx, material);
  });

  const salt = randomBytes(SALT_LEN);
  const kek = deriveKEK(pin, salt);
  const plaintext = utf8ToBytes(JSON.stringify(snapshot));
  const { nonce, ciphertext } = encrypt(kek, plaintext);

  // blob = nonce || ciphertext（单字段传输，解密端按固定长度切分）
  assertVaultCurrent(ctx);
  await saveKeyBackup(toBase64(concatBytes(nonce, ciphertext)), toBase64(salt), BACKUP_VERSION);
}

/**
 * 从服务器恢复备份：拉密文 → PIN 解密 → 写回本地。
 *
 * @returns false 表示服务器没有备份
 * @throws BackupDecryptError PIN 错误或数据损坏
 */
export async function restoreBackup(ctx: VaultContext, pin: string): Promise<boolean> {
  if (pin.length < MIN_PIN_LENGTH) throw new WeakPinError();
  assertVaultCurrent(ctx);
  const remote = await fetchKeyBackup();
  assertVaultCurrent(ctx);
  if (!remote) return false;

  let payload: BackupPayload;
  try {
    if (remote.version !== BACKUP_VERSION) throw new BackupDecryptError();
    const blob = fromBase64(remote.cipher_blob);
    const salt = fromBase64(remote.salt);
    if (
      salt.length !== SALT_LEN ||
      toBase64(salt) !== remote.salt ||
      blob.length < NONCE_LEN + 16 ||
      toBase64(blob) !== remote.cipher_blob
    )
      throw new BackupDecryptError();
    const nonce = blob.slice(0, NONCE_LEN);
    const ciphertext = blob.slice(NONCE_LEN);
    const kek = deriveKEK(pin, salt);
    payload = JSON.parse(bytesToUtf8(decrypt(kek, nonce, ciphertext))) as BackupPayload;
  } catch {
    // GCM 认证失败（PIN 错）或 JSON 损坏，都归为同一类失败，
    // 不泄露「PIN 对但数据坏」这类信息
    throw new BackupDecryptError();
  }

  if (!payload || payload.version !== BACKUP_VERSION) {
    throw new BackupDecryptError("backup created by a newer version");
  }

  let material: LocalKeyMaterial;
  const sessions: Array<{ peerId: string; state: ReturnType<typeof validatedSession> }> = [];
  try {
    material = deserializeKeyMaterial({
      identityDHPub: payload.identity.dhPub,
      identityDHSec: payload.identity.dhSec,
      identitySignPub: payload.identity.signPub,
      identitySignSec: payload.identity.signSec,
      signedPreKeyId: payload.signedPreKey.id,
      signedPreKeyPub: payload.signedPreKey.pub,
      signedPreKeySec: payload.signedPreKey.sec,
      signedPreKeySignature: payload.signedPreKey.signature,
      oneTimePreKeys: payload.oneTimePreKeys,
      nextOneTimeKeyId: payload.nextOneTimeKeyId,
    });
    // 再序列化验证结构，导入不携带非备份字段或发布中的临时状态。
    serializeKeyMaterial(material);
    if (!Array.isArray(payload.sessions)) throw new BackupDecryptError();
    const seen = new Set<string>();
    for (const session of payload.sessions) {
      if (
        typeof session.peerId !== "string" ||
        !session.peerId ||
        utf8ToBytes(session.peerId).length > 1024 ||
        seen.has(session.peerId)
      )
        throw new BackupDecryptError();
      seen.add(session.peerId);
      sessions.push({ peerId: session.peerId, state: validatedSession(session.state) });
    }
  } catch {
    throw new BackupDecryptError();
  }
  await withVaultWrite(ctx, async (lease) => {
    if (
      (await loadKeyMaterial(ctx)) ||
      (await listSessionPeers(ctx)).length ||
      (await listOutbox(ctx)).some(
        (row) => (row.payload as { content?: { type?: string } } | null)?.content?.type === "e2ee",
      )
    )
      throw new VaultError("conflict");
    const writes = [await saveKeyMaterial(lease, material)];
    for (const session of sessions)
      writes.push(await saveSession(lease, session.peerId, session.state));
    await commitVaultBatch(lease, writes);
  });

  return true;
}

/** 服务器上是否已有备份（引导用户设置 PIN 时判断） */
export async function hasRemoteBackup(): Promise<boolean> {
  return (await fetchKeyBackup()) !== null;
}
