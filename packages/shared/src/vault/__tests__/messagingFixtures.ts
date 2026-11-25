import { IDBObjectStore as FakeStore } from "fake-indexeddb";
import { vi } from "vitest";
import type { RemotePreKeyBundle } from "../../api/e2ee";
import {
  buildPublicBundle,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  initiateX3DH,
} from "../../crypto/x3dh";
import type { SendIntent } from "../../crypto/e2eeManager";
import type { LocalKeyMaterial } from "../../crypto/keyStore";
import {
  deserializeSession,
  encryptMessage,
  initSessionAsSender,
  serializeSession,
  type SerializedSession,
} from "../../crypto/doubleRatchet";
import { toBase64, utf8ToBytes } from "../../crypto/primitives";
import type { ClientFrames, ServerFrames } from "../../ws/chatSocket";
import type { LocalConversationRow } from "../../localdb/types";
import type { RowAddress, VaultContext } from "../types";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import { makeTestRuntime, makeTestVault, TEST_PASSWORD } from "./fixtures";

const runtimes = new WeakMap<VaultContext, ReturnType<typeof makeTestRuntime>>();
export const TEST_CONVERSATION_ID = "vault-atomic-conversation";
export const TEST_TIMESTAMP = Date.parse("2026-11-24T08:00:00Z");

/** 使用迁移层既定地址，独立观察认证后的状态。 */
export function keyAddress(key: string): RowAddress {
  return { store: "keys", key, index: {} };
}

/** 用真实身份和既有持久格式预置受保护密钥，不替代待测业务函数。 */
async function seedIdentity(ctx: VaultContext, material: LocalKeyMaterial): Promise<void> {
  const stored = {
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
  };
  const conversation: LocalConversationRow = {
    id: TEST_CONVERSATION_ID,
    dto: {
      id: TEST_CONVERSATION_ID,
      type: "private",
      name: ctx.userId === "alice" ? "Bob" : "Alice",
      peerId: ctx.userId === "alice" ? "bob" : "alice",
      unreadCount: 0,
      isMuted: false,
      lastSeq: 0,
    },
    maxSeq: 0,
    clearedBeforeSeq: 0,
    updatedAt: TEST_TIMESTAMP,
  };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [
      await prepareVaultWrite(ctx, keyAddress("identity"), stored, null),
      await prepareVaultWrite(ctx, keyAddress("enabled"), true, null),
      await prepareVaultWrite(
        ctx,
        { store: "conversations", key: conversation.id, index: { updatedAt: TEST_TIMESTAMP } },
        conversation,
        null,
      ),
    ]);
  });
}

function material(): LocalKeyMaterial {
  const identity = generateIdentityKeyPair();
  return {
    identity,
    signedPreKey: generateSignedPreKey(identity, 1),
    oneTimePreKeys: generateOneTimePreKeys(1, 2),
    nextOneTimeKeyId: 3,
  };
}

/** 两套真实 X3DH 身份、独立运行时及真实 fake-indexeddb 连接。 */
export async function makeE2eePair() {
  const aliceRuntime = makeTestRuntime();
  const bobRuntime = makeTestRuntime();
  const alice = await makeTestVault({ runtime: aliceRuntime, userId: "alice", sessionId: "a" });
  const bob = await makeTestVault({ runtime: bobRuntime, userId: "bob", sessionId: "b" });
  runtimes.set(alice, aliceRuntime);
  runtimes.set(bob, bobRuntime);
  const aliceMaterial = material();
  const bobMaterial = material();
  await seedIdentity(alice, aliceMaterial);
  await seedIdentity(bob, bobMaterial);
  const publicBundle = {
    ...buildPublicBundle(bobMaterial.identity, bobMaterial.signedPreKey),
    oneTimePreKeyId: bobMaterial.oneTimePreKeys[0].id,
    oneTimePreKeyPublic: bobMaterial.oneTimePreKeys[0].keyPair.publicKey,
  };
  const remoteBundle: RemotePreKeyBundle = {
    identity_dh_public_key: toBase64(publicBundle.identityDHPublicKey),
    identity_sign_public_key: toBase64(publicBundle.identitySignPublicKey),
    signed_prekey_id: publicBundle.signedPreKeyId,
    signed_prekey_public: toBase64(publicBundle.signedPreKeyPublic),
    signed_prekey_signature: toBase64(publicBundle.signedPreKeySignature),
    one_time_prekey_id: publicBundle.oneTimePreKeyId,
    one_time_prekey_public: toBase64(publicBundle.oneTimePreKeyPublic),
  };
  return {
    alice,
    bob,
    aliceMaterial,
    bobMaterial,
    remoteBundle,
    makeIntent(text: string, id: string): SendIntent {
      return {
        context: alice,
        peerId: "bob",
        draft: {
          id,
          clientMsgId: id,
          conversationId: TEST_CONVERSATION_ID,
          kind: "text",
          isSelf: true,
          senderId: "alice",
          text,
          status: "sending",
          time: "16:00",
          createdAtMs: TEST_TIMESTAMP,
        },
        payload: {
          client_msg_id: id,
          conversation_id: TEST_CONVERSATION_ID,
          content: { type: "text", text },
        },
      };
    },
    deliver(payload: ClientFrames["message.send"], seq = 1): ServerFrames["message.receive"] {
      return {
        message_id: `server-${payload.client_msg_id}`,
        conversation_id: TEST_CONVERSATION_ID,
        client_msg_id: payload.client_msg_id,
        sender_id: "alice",
        sender_nickname: "Alice",
        content: payload.content,
        seq,
        timestamp: TEST_TIMESTAMP,
      };
    },
    firstCipher(text: string, id = "independent-first"): ClientFrames["message.send"] {
      // 接收回归不依赖待测发送函数，避免其错误阻挡独立接收验证。
      const x3dh = initiateX3DH(aliceMaterial.identity, publicBundle);
      const session = initSessionAsSender(x3dh.sharedKey, publicBundle.signedPreKeyPublic);
      const message = encryptMessage(session, utf8ToBytes(text));
      return {
        conversation_id: TEST_CONVERSATION_ID,
        client_msg_id: id,
        content: {
          type: "e2ee",
          identity_key: toBase64(aliceMaterial.identity.dhKeyPair.publicKey),
          ephemeral_key: toBase64(x3dh.ephemeralPublicKey),
          otk_id: x3dh.usedOneTimePreKeyId,
          ratchet_key: message.ratchetKey,
          n: message.n,
          pn: message.pn,
          nonce: message.nonce,
          ciphertext: message.ciphertext,
        },
      };
    },
  };
}

/** 关闭原运行时并复用同一包装重新解锁，清除原 JS 工作材料。 */
export async function reloadTestVault(ctx: VaultContext): Promise<VaultContext> {
  const runtime = runtimes.get(ctx);
  if (!runtime) throw new Error("test context runtime not registered");
  runtime.close();
  const next = makeTestRuntime();
  if ((await next.openVaultSession(ctx, ctx.sessionId, TEST_PASSWORD)) !== "ready")
    throw new Error("test reload did not unlock");
  const reopened = next.currentVault();
  runtimes.set(reopened, next);
  return reopened;
}

/** 从独立认证读取比较棘轮快照，不依赖待测 keyStore 的读取结果。 */
export async function readSessionBytes(ctx: VaultContext, peerId: string): Promise<string | null> {
  const row = await readVaultRow<SerializedSession>(ctx, keyAddress(`session:${peerId}`));
  return row ? JSON.stringify(serializeSession(deserializeSession(row.value))) : null;
}

/** 只让指定测试行的底层 put 失败，其余真实事务行为保持不变。 */
export function failStoreWrite(store: string, key: string): () => void {
  const original = FakeStore.prototype.put;
  const spy = vi.spyOn(FakeStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    suppliedKey,
  ) {
    const primaryKey = value.id ?? value.clientMsgId ?? value.objectKey ?? value.key;
    if (this.name === store && primaryKey === key)
      throw new DOMException("isolated test quota", "QuotaExceededError");
    return original.call(this, value, suppliedKey);
  });
  return () => spy.mockRestore();
}
