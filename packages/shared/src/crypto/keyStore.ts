/** 身份/prekey/棘轮仅存认证封套；保存函数只准备写集合，不隐式提交。 */
import { x25519, ed25519 } from "@noble/curves/ed25519.js";
import { fromBase64, toBase64, bytesEqual, verify, type KeyPair } from "./primitives";
import type { IdentityKeyPair, OneTimePreKey, SignedPreKey } from "./x3dh";
import {
  deserializeSession,
  serializeSession,
  type SerializedSession,
  type SessionState,
} from "./doubleRatchet";
import { jsonProjection, listProtectedEntries, readProtectedRow } from "../localdb/db";
import { VaultError, type PreparedWrite, type VaultContext, type VaultLease } from "../vault/types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  withVaultWrite,
} from "../vault/writer";

/** 保持旧来源及备份可识别的稳定序列化字段。 */
export interface StoredIdentity {
  identityDHPub: string;
  identityDHSec: string;
  identitySignPub: string;
  identitySignSec: string;
  signedPreKeyId: number;
  signedPreKeyPub: string;
  signedPreKeySec: string;
  signedPreKeySignature: string;
  oneTimePreKeys: Array<{ id: number; pub: string; sec: string }>;
  nextOneTimeKeyId: number;
  publication?: { ids: number[]; attempted: boolean; expiresAt?: number };
}
/** 本机工作副本；每次读取重新解码，失败不能固化已推进的状态。 */
export interface LocalKeyMaterial {
  identity: IdentityKeyPair;
  signedPreKey: SignedPreKey;
  oneTimePreKeys: OneTimePreKey[];
  nextOneTimeKeyId: number;
  publication?: { ids: number[]; attempted: boolean; expiresAt?: number };
}
const address = (key: string) => ({ store: "keys" as const, key, index: {} });
function counter(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new VaultError("corrupt");
}
function bytes(value: string, length = 32): Uint8Array {
  try {
    const result = fromBase64(value);
    if (result.length !== length || toBase64(result) !== value) throw new Error();
    return result;
  } catch {
    throw new VaultError("corrupt");
  }
}
function pair(publicKey: string, secretKey: string, signing = false): KeyPair {
  const result = { publicKey: bytes(publicKey), secretKey: bytes(secretKey) };
  const derived = signing
    ? ed25519.getPublicKey(result.secretKey)
    : x25519.getPublicKey(result.secretKey);
  if (!bytesEqual(derived, result.publicKey)) throw new VaultError("corrupt");
  return result;
}
/** 完整验证身份材料，包括私公钥配对、SPK签名和单调OTK编号。 */
export function deserializeKeyMaterial(value: StoredIdentity): LocalKeyMaterial {
  try {
    if (!value || !Array.isArray(value.oneTimePreKeys)) throw new VaultError("corrupt");
    counter(value.signedPreKeyId);
    counter(value.nextOneTimeKeyId);
    const identity = {
      dhKeyPair: pair(value.identityDHPub, value.identityDHSec),
      signKeyPair: pair(value.identitySignPub, value.identitySignSec, true),
    };
    const signedPreKey = {
      id: value.signedPreKeyId,
      keyPair: pair(value.signedPreKeyPub, value.signedPreKeySec),
      signature: bytes(value.signedPreKeySignature, 64),
    };
    if (
      !verify(
        signedPreKey.signature,
        signedPreKey.keyPair.publicKey,
        identity.signKeyPair.publicKey,
      )
    )
      throw new VaultError("corrupt");
    const seen = new Set<number>();
    const oneTimePreKeys = value.oneTimePreKeys.map((key) => {
      counter(key.id);
      if (seen.has(key.id) || key.id >= value.nextOneTimeKeyId) throw new VaultError("corrupt");
      seen.add(key.id);
      return { id: key.id, keyPair: pair(key.pub, key.sec) };
    });
    if (
      value.publication &&
      (!Array.isArray(value.publication.ids) ||
        typeof value.publication.attempted !== "boolean" ||
        value.publication.ids.some((id) => !seen.has(id)))
    )
      throw new VaultError("corrupt");
    if (value.publication?.expiresAt !== undefined) counter(value.publication.expiresAt);
    return {
      identity,
      signedPreKey,
      oneTimePreKeys,
      nextOneTimeKeyId: value.nextOneTimeKeyId,
      ...(value.publication
        ? {
            publication: {
              ids: [...value.publication.ids],
              attempted: value.publication.attempted,
              ...(value.publication.expiresAt === undefined
                ? {}
                : { expiresAt: value.publication.expiresAt }),
            },
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("corrupt");
  }
}
/** 序列化仍使用已有字段，新增发布标记只属于本机受保护记录。 */
export function serializeKeyMaterial(material: LocalKeyMaterial): StoredIdentity {
  const value: StoredIdentity = {
    identityDHPub: toBase64(material.identity.dhKeyPair.publicKey),
    identityDHSec: toBase64(material.identity.dhKeyPair.secretKey),
    identitySignPub: toBase64(material.identity.signKeyPair.publicKey),
    identitySignSec: toBase64(material.identity.signKeyPair.secretKey),
    signedPreKeyId: material.signedPreKey.id,
    signedPreKeyPub: toBase64(material.signedPreKey.keyPair.publicKey),
    signedPreKeySec: toBase64(material.signedPreKey.keyPair.secretKey),
    signedPreKeySignature: toBase64(material.signedPreKey.signature),
    oneTimePreKeys: material.oneTimePreKeys.map((key) => ({
      id: key.id,
      pub: toBase64(key.keyPair.publicKey),
      sec: toBase64(key.keyPair.secretKey),
    })),
    nextOneTimeKeyId: material.nextOneTimeKeyId,
    ...(material.publication
      ? {
          publication: {
            ids: [...material.publication.ids],
            attempted: material.publication.attempted,
            ...(material.publication.expiresAt === undefined
              ? {}
              : { expiresAt: material.publication.expiresAt }),
          },
        }
      : {}),
  };
  deserializeKeyMaterial(value);
  return value;
}
/** 未初始化才返回null；认证或格式损坏阻止重新生成身份。 */
export async function loadKeyMaterial(ctx: VaultContext): Promise<LocalKeyMaterial | null> {
  const row = await readProtectedRow<StoredIdentity>(ctx, "keys", "identity");
  return row ? deserializeKeyMaterial(row.value) : null;
}
/** 仅准备身份封套，调用方与消息/session一起commit。 */
export async function saveKeyMaterial(
  lease: VaultLease,
  material: LocalKeyMaterial,
): Promise<PreparedWrite> {
  const old = await readProtectedRow(lease.context, "keys", "identity");
  return prepareVaultWrite(
    lease.context,
    address("identity"),
    serializeKeyMaterial(material),
    old?.revision ?? null,
  );
}
/** OTK只从工作副本取出，认证失败不落盘消费。 */
export function consumeOneTimePreKey(
  material: LocalKeyMaterial,
  keyId: number,
): OneTimePreKey | undefined {
  const index = material.oneTimePreKeys.findIndex((key) => key.id === keyId);
  if (index < 0) return undefined;
  const [key] = material.oneTimePreKeys.splice(index, 1);
  if (material.publication)
    material.publication.ids = material.publication.ids.filter((id) => id !== keyId);
  return key;
}
/** 验证持久棘轮及跳过密钥边界，不把坏状态当无会话。 */
export function validatedSession(value: SerializedSession): SessionState {
  try {
    if (!value || !Array.isArray(value.skipped) || value.skipped.length > 1000)
      throw new VaultError("corrupt");
    bytes(value.rootKey);
    pair(value.sendingPub, value.sendingSec);
    for (const key of [value.receivingKey, value.sendChainKey, value.recvChainKey])
      if (key !== undefined) bytes(key);
    counter(value.ns);
    counter(value.nr);
    counter(value.pn);
    const skipped = new Set<string>();
    for (const entry of value.skipped) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        skipped.has(entry[0])
      )
        throw new VaultError("corrupt");
      skipped.add(entry[0]);
      bytes(entry[1]);
    }
    return deserializeSession(value);
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("corrupt");
  }
}
/** 读取独立棘轮工作副本，不存在才返回null。 */
export async function loadSession(ctx: VaultContext, peerId: string): Promise<SessionState | null> {
  const row = await readProtectedRow<SerializedSession>(ctx, "keys", `session:${peerId}`);
  return row ? validatedSession(row.value) : null;
}
/** 只准备棘轮封套，禁止在发送草稿提交前单独推进。 */
export async function saveSession(
  lease: VaultLease,
  peerId: string,
  state: SessionState,
): Promise<PreparedWrite> {
  const key = `session:${peerId}`;
  const old = await readProtectedRow(lease.context, "keys", key);
  const value = jsonProjection(serializeSession(state));
  validatedSession(value);
  return prepareVaultWrite(lease.context, address(key), value, old?.revision ?? null);
}
/** 显式重置只准备已有session删除，身份与可读历史保留。 */
export async function deleteSession(lease: VaultLease, peerId: string): Promise<PreparedWrite> {
  const key = `session:${peerId}`;
  const old = await readProtectedRow(lease.context, "keys", key);
  if (!old) throw new VaultError("conflict");
  return prepareVaultDelete(lease.context, address(key), old.revision);
}
/** 一致快照列举当前peer，备份不能扫描明文localStorage。 */
export async function listSessionPeers(ctx: VaultContext): Promise<string[]> {
  return (await listProtectedEntries<SerializedSession>(ctx, "keys", "session:")).map((entry) => {
    validatedSession(entry.value);
    return entry.key.slice(8);
  });
}
/** 未设置默认关闭；坏开关不能映射false。 */
export async function isE2EEEnabled(ctx: VaultContext): Promise<boolean> {
  const row = await readProtectedRow<boolean>(ctx, "keys", "enabled");
  if (row && typeof row.value !== "boolean") throw new VaultError("corrupt");
  return row?.value ?? false;
}
/** 修改传输开关不删除身份/棘轮；本地记录始终受保护。 */
export async function setE2EEEnabled(ctx: VaultContext, enabled: boolean): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const old = await readProtectedRow(ctx, "keys", "enabled");
    await commitVaultBatch(lease, [
      await prepareVaultWrite(ctx, address("enabled"), enabled, old?.revision ?? null),
    ]);
  });
}
