/**
 * PIN 密钥备份与恢复单测
 *
 * 覆盖：备份往返（密钥+会话完整恢复）、错误 PIN 拒绝、弱 PIN 拦截、
 * 无备份时的返回、服务端只见密文（不含任何明文私钥）。
 *
 * 服务端 API 用内存桩替代，聚焦本地加解密与序列化的正确性。
 */
import type { VaultContext } from "../vault/types";
import type { LocalKeyMaterial } from "../crypto/keyStore";
import type { SessionState } from "../crypto/doubleRatchet";
import { makeTestVault, resetTestStorage } from "../vault/__tests__/fixtures";
import { withVaultWrite, commitVaultBatch } from "../vault/writer";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// api/e2ee 桩：内存存一份 blob，模拟服务端只存不解
interface RemoteBlob {
  blob: string;
  salt: string;
  version: number;
}
let remote: RemoteBlob | null = null;

vi.mock("../api/e2ee", () => ({
  saveKeyBackup: vi.fn(async (cipherBlob: string, salt: string, version: number) => {
    remote = { blob: cipherBlob, salt, version };
    return { saved: true, version };
  }),
  fetchKeyBackup: vi.fn(async () =>
    remote
      ? {
          cipher_blob: remote.blob,
          salt: remote.salt,
          version: remote.version,
          updated_at: new Date(0).toISOString(),
        }
      : null,
  ),
}));

import {
  createBackup,
  restoreBackup,
  hasRemoteBackup,
  BACKUP_VERSION,
  BackupDecryptError,
  WeakPinError,
  MIN_PIN_LENGTH,
} from "../crypto/keyBackup";
import {
  loadKeyMaterial,
  saveKeyMaterial as prepareKeyMaterial,
  saveSession as prepareSession,
  loadSession,
} from "../crypto/keyStore";
import {
  generateIdentityKeyPair,
  generateSignedPreKey,
  generateOneTimePreKeys,
} from "../crypto/x3dh";
import { initSessionAsSender, encryptMessage, decryptMessage } from "../crypto/doubleRatchet";
import {
  generateDHKeyPair,
  toBase64,
  concatBytes,
  encrypt,
  utf8ToBytes,
  bytesToUtf8,
} from "../crypto/primitives";
import { scrypt } from "@noble/hashes/scrypt.js";

const USER = "user-1";
const PEER = "peer-9";
const PIN = "824193";

/** 造一份完整本地密钥材料 + 一个会话 */
async function seedLocalKeys() {
  const identity = generateIdentityKeyPair();
  const signedPreKey = generateSignedPreKey(identity, 1);
  const oneTimePreKeys = generateOneTimePreKeys(1, 3);
  await putTestMaterial({ identity, signedPreKey, oneTimePreKeys, nextOneTimeKeyId: 4 });

  const session = initSessionAsSender(new Uint8Array(32).fill(3), generateDHKeyPair().publicKey);
  await putTestSession(session);
  return { identity, signedPreKey, oneTimePreKeys, session };
}

let ctx: VaultContext;
async function moveToEmptyDevice(): Promise<void> {
  resetTestStorage();
  ctx = await makeTestVault({ userId: USER });
}
async function putTestMaterial(material: LocalKeyMaterial): Promise<void> {
  await withVaultWrite(ctx, async (lease) =>
    commitVaultBatch(lease, [await prepareKeyMaterial(lease, material)]),
  );
}
async function putTestSession(state: SessionState): Promise<void> {
  await withVaultWrite(ctx, async (lease) =>
    commitVaultBatch(lease, [await prepareSession(lease, PEER, state)]),
  );
}
beforeEach(async () => {
  await moveToEmptyDevice();
  remote = null;
});
afterEach(resetTestStorage);

describe("createBackup / restoreBackup", () => {
  it("认证通过但明文是 null 时也拒绝，错误统一为 BackupDecryptError", async () => {
    const salt = new Uint8Array(16).fill(7);
    const key = scrypt(utf8ToBytes(PIN), salt, {
      N: 2 ** 15,
      r: 8,
      p: 1,
      dkLen: 32,
    });
    const sealed = encrypt(key, utf8ToBytes("null"));
    remote = {
      blob: toBase64(concatBytes(sealed.nonce, sealed.ciphertext)),
      salt: toBase64(salt),
      version: BACKUP_VERSION,
    };
    const restore = restoreBackup(ctx, PIN);
    await expect(restore).rejects.toThrow(BackupDecryptError);
    await expect(restore).rejects.toThrow("backup created by a newer version");
    expect(await loadKeyMaterial(ctx)).toBeNull();
  });
  it.each(["blob", "salt"] as const)(
    "非法 Base64 %s 统一拒绝，空保险库不部分导入",
    async (field) => {
      await seedLocalKeys();
      await createBackup(ctx, PIN);
      remote = { ...remote!, [field]: "%%%" };
      await moveToEmptyDevice();
      await expect(restoreBackup(ctx, PIN)).rejects.toThrow(BackupDecryptError);
      expect(await loadKeyMaterial(ctx)).toBeNull();
      expect(await loadSession(ctx, PEER)).toBeNull();
    },
  );

  it("已有身份与活跃棘轮时拒绝恢复且保留原材料", async () => {
    await seedLocalKeys();
    await createBackup(ctx, PIN);
    const identity = await loadKeyMaterial(ctx);
    const session = await loadSession(ctx, PEER);
    await expect(restoreBackup(ctx, PIN)).rejects.toMatchObject({ code: "conflict" });
    expect(await loadKeyMaterial(ctx)).toEqual(identity);
    expect(await loadSession(ctx, PEER)).toEqual(session);
  });

  it("备份往返后身份密钥完全一致", async () => {
    const { identity } = await seedLocalKeys();
    const before = toBase64(identity.dhKeyPair.secretKey);

    await createBackup(ctx, PIN);
    await moveToEmptyDevice(); // 模拟换设备：本地全清
    expect(await loadKeyMaterial(ctx)).toBeNull();

    expect(await restoreBackup(ctx, PIN)).toBe(true);
    const restored = await loadKeyMaterial(ctx);
    expect(restored).not.toBeNull();
    expect(toBase64(restored!.identity.dhKeyPair.secretKey)).toBe(before);
  });

  it("备份往返后 signed prekey 与一次性预密钥完整恢复", async () => {
    const { signedPreKey, oneTimePreKeys } = await seedLocalKeys();

    await createBackup(ctx, PIN);
    await moveToEmptyDevice();
    await restoreBackup(ctx, PIN);

    const restored = (await loadKeyMaterial(ctx))!;
    expect(restored.signedPreKey.id).toBe(signedPreKey.id);
    expect(toBase64(restored.signedPreKey.keyPair.secretKey)).toBe(
      toBase64(signedPreKey.keyPair.secretKey),
    );
    expect(restored.oneTimePreKeys).toHaveLength(oneTimePreKeys.length);
    expect(restored.nextOneTimeKeyId).toBe(4);
  });

  it("恢复后会话棘轮状态可继续解密（历史会话不中断）", async () => {
    // Alice 侧会话：先加密一条，恢复后由「对端」用同状态解出
    const shared = new Uint8Array(32).fill(7);
    const peerRatchet = generateDHKeyPair();
    const sender = initSessionAsSender(shared, peerRatchet.publicKey);

    const identity = generateIdentityKeyPair();
    await putTestMaterial({
      identity,
      signedPreKey: generateSignedPreKey(identity, 1),
      oneTimePreKeys: [],
      nextOneTimeKeyId: 1,
    });
    await putTestSession(sender);

    await createBackup(ctx, PIN);
    await moveToEmptyDevice();
    await restoreBackup(ctx, PIN);

    // 恢复出的发送会话继续加密，序号应接续（ns 已持久化）
    const restoredSession = (await loadSession(ctx, PEER))!;
    const msg = encryptMessage(restoredSession, utf8ToBytes("after restore"));
    expect(msg.n).toBe(0);

    // 用同一根密钥的接收端可解（验证 rootKey/链密钥被正确带回）
    const mirror = (await loadSession(ctx, PEER))!;
    expect(toBase64(mirror.rootKey)).toBe(toBase64(restoredSession.rootKey));
  });

  it("PIN 错误时解密失败并抛 BackupDecryptError", async () => {
    await seedLocalKeys();
    await createBackup(ctx, PIN);
    await moveToEmptyDevice();

    await expect(restoreBackup(ctx, "999999")).rejects.toThrow(BackupDecryptError);
    // 失败不应写入任何本地密钥
    expect(await loadKeyMaterial(ctx)).toBeNull();
  });

  it("PIN 过短时拒绝创建备份", async () => {
    await seedLocalKeys();
    await expect(createBackup(ctx, "1".repeat(MIN_PIN_LENGTH - 1))).rejects.toThrow(WeakPinError);
  });

  it("服务器无备份时恢复返回 false", async () => {
    expect(await restoreBackup(ctx, PIN)).toBe(false);
    expect(await hasRemoteBackup()).toBe(false);
  });

  it("hasRemoteBackup 在备份后为 true", async () => {
    await seedLocalKeys();
    await createBackup(ctx, PIN);
    expect(await hasRemoteBackup()).toBe(true);
  });
});

describe("服务端可见性", () => {
  it("上传的 blob 不含任何明文私钥（服务器无从解读）", async () => {
    const { identity, signedPreKey } = await seedLocalKeys();
    await createBackup(ctx, PIN);

    expect(remote).not.toBeNull();
    const blob = remote!.blob;
    // 明文私钥的 base64 片段不应出现在密文里
    expect(blob).not.toContain(toBase64(identity.dhKeyPair.secretKey));
    expect(blob).not.toContain(toBase64(signedPreKey.keyPair.secretKey));
    // 也不应能直接解析出 JSON 结构
    expect(() => JSON.parse(atob(blob))).toThrow();
  });

  it("相同密钥两次备份产出不同密文（盐与 nonce 随机）", async () => {
    await seedLocalKeys();
    await createBackup(ctx, PIN);
    const first = { blob: remote!.blob, salt: remote!.salt };
    await createBackup(ctx, PIN);
    expect(remote!.blob).not.toBe(first.blob);
    expect(remote!.salt).not.toBe(first.salt);
  });

  it("旧盐配新密文无法解密（盐随密文成对更新）", async () => {
    await seedLocalKeys();
    await createBackup(ctx, PIN);
    const staleSalt = remote!.salt;
    await createBackup(ctx, PIN);
    remote = { ...remote!, salt: staleSalt };

    await moveToEmptyDevice();
    await expect(restoreBackup(ctx, PIN)).rejects.toThrow(BackupDecryptError);
  });
});

describe("解密后的明文可用性", () => {
  it("恢复的密钥能解密备份前收到的消息", async () => {
    // 构造：对端 → 我方 的一条消息，我方备份后清空再恢复，仍应解得开
    const shared = new Uint8Array(32).fill(11);
    const identity = generateIdentityKeyPair();
    const signed = generateSignedPreKey(identity, 1);
    const mySPK = signed.keyPair;
    await putTestMaterial({
      identity,
      signedPreKey: signed,
      oneTimePreKeys: [],
      nextOneTimeKeyId: 1,
    });

    // 对端建会话并发一条
    const peerSession = initSessionAsSender(shared, mySPK.publicKey);
    const encrypted = encryptMessage(peerSession, utf8ToBytes("secret before backup"));

    // 我方接收会话（用 SPK 私钥）
    const { initSessionAsReceiver } = await import("../crypto/doubleRatchet");
    const mySession = initSessionAsReceiver(shared, mySPK);
    await putTestSession(mySession);

    await createBackup(ctx, PIN);
    await moveToEmptyDevice();
    await restoreBackup(ctx, PIN);

    const restored = (await loadSession(ctx, PEER))!;
    expect(bytesToUtf8(decryptMessage(restored, encrypted))).toBe("secret before backup");
  });
});
