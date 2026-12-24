/** E2EE门面：工作副本计算，身份/棘轮/草稿/消息/预览统一持久化后才发布结果。 */
import {
  fetchPreKeyBundle,
  fetchPreKeyCount,
  uploadKeys,
  type RemotePreKeyBundle,
} from "../api/e2ee";
import { mapMessage, parseEncryptedContent } from "../api/chat";
import { fromBase64, toBase64, utf8ToBytes, bytesToUtf8 } from "./primitives";
import {
  buildPublicBundle,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  initiateX3DH,
  respondX3DH,
  type PublicPreKeyBundle,
} from "./x3dh";
import {
  decryptMessage,
  encryptMessage,
  initSessionAsReceiver,
  initSessionAsSender,
  safetyNumber,
  type SessionState,
} from "./doubleRatchet";
import {
  consumeOneTimePreKey,
  isE2EEEnabled,
  loadKeyMaterial,
  loadSession,
  saveKeyMaterial,
  saveSession,
  setE2EEEnabled,
  deleteSession,
  type LocalKeyMaterial,
} from "./keyStore";
import { getOutbox, listOutbox, prepareOutboxWrite } from "../localdb/outbox";
import { getMessage, getRetentionFloor, prepareMessageWrite } from "../localdb/messages";
import { mergeHistoryMessage } from "../vault/history";
import { getConversation, prepareConversationPreview } from "../localdb/conversations";
import { readProtectedRow } from "../localdb/db";
import { prepareDraftSend, type DraftSendToken } from "../localdb/composerDrafts";
import { VaultError, type PreparedWrite, type VaultContext } from "../vault/types";
import { commitVaultBatch, withVaultWrite } from "../vault/writer";
import { assertVaultCurrent } from "../vault/runtime";
import type { ChatMessage } from "../store/messageStore";
import type { ClientFrames, ServerFrames } from "../ws/chatSocket";

const OTK_BATCH = 100;
const OTK_LOW_WATER = 20;
/** 精确发送意图；不在加密接口内发送网络帧。 */
export interface SendIntent {
  context: VaultContext;
  draft: ChatMessage;
  peerId?: string;
  composerDraft?: DraftSendToken;
  payload: ClientFrames["message.send"];
}
/** 既有线上密文格式，来源/可用性标记只保留在本机投影。 */
export interface E2EEContent {
  type: "e2ee";
  ratchet_key: string;
  n: number;
  pn: number;
  nonce: string;
  ciphertext: string;
  identity_key?: string;
  ephemeral_key?: string;
  otk_id?: number;
}
function toProtocolBundle(remote: RemotePreKeyBundle): PublicPreKeyBundle {
  return {
    identityDHPublicKey: fromBase64(remote.identity_dh_public_key),
    identitySignPublicKey: fromBase64(remote.identity_sign_public_key),
    signedPreKeyId: remote.signed_prekey_id,
    signedPreKeyPublic: fromBase64(remote.signed_prekey_public),
    signedPreKeySignature: fromBase64(remote.signed_prekey_signature),
    oneTimePreKeyId: remote.one_time_prekey_id,
    oneTimePreKeyPublic: remote.one_time_prekey_public
      ? fromBase64(remote.one_time_prekey_public)
      : undefined,
  };
}
function publicRequest(material: LocalKeyMaterial, ids: readonly number[]) {
  const pub = buildPublicBundle(material.identity, material.signedPreKey);
  return {
    identity_dh_public_key: toBase64(pub.identityDHPublicKey),
    identity_sign_public_key: toBase64(pub.identitySignPublicKey),
    signed_prekey_id: pub.signedPreKeyId,
    signed_prekey_public: toBase64(pub.signedPreKeyPublic),
    signed_prekey_signature: toBase64(pub.signedPreKeySignature),
    ...(ids.length
      ? {
          one_time_prekeys: material.oneTimePreKeys
            .filter((key) => ids.includes(key.id))
            .map((key) => ({ key_id: key.id, public_key: toBase64(key.keyPair.publicKey) })),
        }
      : {}),
  };
}
const PUBLICATION_MS = 15_000;
function publicationPending(material: LocalKeyMaterial): boolean {
  const expiresAt = material.publication?.expiresAt;
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now() + PUBLICATION_MS) throw new VaultError("corrupt");
  return expiresAt > Date.now();
}
/** 网络返回后只清本批标记，重读材料保留请求期间已经消费的 OTK。 */
async function finishPublication(
  ctx: VaultContext,
  ids: readonly number[],
  expiresAt: number,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const material = await loadKeyMaterial(ctx);
    if (!material) throw new VaultError("corrupt");
    const publication = material.publication;
    if (publication?.expiresAt !== expiresAt || !publication.ids.every((id) => ids.includes(id)))
      return;
    delete material.publication;
    await commitVaultBatch(lease, [await saveKeyMaterial(lease, material)]);
  });
}
/** 身份只在确实缺失时生成；含OTK请求发前标attempted，重启不重复发布同编号。 */
export async function initE2EE(ctx: VaultContext): Promise<LocalKeyMaterial> {
  const prepared = await withVaultWrite(ctx, async (lease) => {
    let material = await loadKeyMaterial(ctx);
    let ids: number[] = [];
    const expiresAt = Date.now() + PUBLICATION_MS;
    if (!material) {
      const identity = generateIdentityKeyPair();
      const oneTimePreKeys = generateOneTimePreKeys(1, OTK_BATCH);
      ids = oneTimePreKeys.map((key) => key.id);
      material = {
        identity,
        signedPreKey: generateSignedPreKey(identity, 1),
        oneTimePreKeys,
        nextOneTimeKeyId: OTK_BATCH + 1,
        publication: { ids, attempted: true, expiresAt },
      };
      await commitVaultBatch(lease, [await saveKeyMaterial(lease, material)]);
    }
    return { request: publicRequest(material, ids), ids, expiresAt };
  });
  assertVaultCurrent(ctx);
  // 失败仍保留 attempted 与私钥；再次初始化仅重试幂等身份公钥。
  const result = await uploadKeys(prepared.request);
  assertVaultCurrent(ctx);
  if (
    !result ||
    result.uploaded !== true ||
    !Number.isSafeInteger(result.one_time_prekeys_remaining) ||
    result.one_time_prekeys_remaining < 0
  )
    throw new VaultError("unavailable");
  if (prepared.ids.length) await finishPublication(ctx, prepared.ids, prepared.expiresAt);
  const material = await loadKeyMaterial(ctx);
  if (!material) throw new VaultError("corrupt");
  return material;
}
/** 单个有界发布意图协调补充，过期/响应丢失只发布新编号，旧私钥保留。 */
export async function replenishOneTimeKeys(ctx: VaultContext): Promise<number> {
  const initial = await loadKeyMaterial(ctx);
  if (!initial) return 0;
  if (publicationPending(initial)) throw new VaultError("busy");
  const count = await fetchPreKeyCount();
  assertVaultCurrent(ctx);
  const remaining = count?.remaining;
  if (!Number.isSafeInteger(remaining) || remaining < 0) throw new VaultError("unavailable");
  if (remaining >= OTK_LOW_WATER) return remaining;
  const prepared = await withVaultWrite(ctx, async (lease) => {
    const material = await loadKeyMaterial(ctx);
    if (!material) throw new VaultError("corrupt");
    if (publicationPending(material)) throw new VaultError("busy");
    if (!Number.isSafeInteger(material.nextOneTimeKeyId + OTK_BATCH))
      throw new VaultError("corrupt");
    const fresh = generateOneTimePreKeys(material.nextOneTimeKeyId, OTK_BATCH);
    material.oneTimePreKeys.push(...fresh);
    material.nextOneTimeKeyId += OTK_BATCH;
    const ids = fresh.map((key) => key.id);
    const expiresAt = Date.now() + PUBLICATION_MS;
    material.publication = { ids, attempted: true, expiresAt };
    await commitVaultBatch(lease, [await saveKeyMaterial(lease, material)]);
    return { request: publicRequest(material, ids), ids, expiresAt };
  });
  assertVaultCurrent(ctx);
  const result = await uploadKeys(prepared.request);
  assertVaultCurrent(ctx);
  if (
    !result ||
    result.uploaded !== true ||
    !Number.isSafeInteger(result.one_time_prekeys_remaining) ||
    result.one_time_prekeys_remaining < 0
  )
    throw new VaultError("unavailable");
  await finishPublication(ctx, prepared.ids, prepared.expiresAt);
  return result.one_time_prekeys_remaining;
}
function durableDraft(
  draft: ChatMessage,
  ctx: VaultContext,
  transport: "plain" | "e2ee",
): ChatMessage {
  const result = { ...draft, senderId: ctx.userId, transport, availability: "decrypted" as const };
  for (const field of ["image", "file", "voice", "video"] as const) {
    const media = result[field];
    if (!media) continue;
    const stored = { ...media };
    delete stored.localUrl;
    Object.assign(result, { [field]: stored });
  }
  return result;
}
/** 精确payload与草稿、棘轮和预览提交后返回；重复意图不重新加密。 */
export async function encryptFor(intent: SendIntent): Promise<ClientFrames["message.send"]> {
  const { context: ctx, draft, peerId } = intent;
  if (
    draft.clientMsgId !== intent.payload.client_msg_id ||
    draft.conversationId !== intent.payload.conversation_id
  )
    throw new VaultError("conflict");
  const prepare = (remote?: RemotePreKeyBundle | null) =>
    withVaultWrite(ctx, async (lease) => {
      const acknowledged = await readProtectedRow<{ messageId: string; conversationId: string }>(
        ctx,
        "meta",
        `acknowledged:${intent.payload.client_msg_id}`,
      );
      if (acknowledged) {
        if (!acknowledged.value.messageId || typeof acknowledged.value.messageId !== "string")
          throw new VaultError("corrupt");
        if (acknowledged.value.conversationId !== draft.conversationId)
          throw new VaultError("conflict");
        // 已确认意图只走调用方取消路径，不再推进棘轮或重建待发队列。
        return intent.payload;
      }
      const previous = await getOutbox(ctx, intent.payload.client_msg_id);
      if (previous && previous.conversationId !== draft.conversationId)
        throw new VaultError("conflict");
      if (previous?.payload !== null && previous?.payload !== undefined)
        return previous.payload as ClientFrames["message.send"];
      const payload = JSON.parse(JSON.stringify(intent.payload)) as ClientFrames["message.send"];
      const writes: PreparedWrite[] = [];
      if (peerId && payload.content.type === "text" && (await isE2EEEnabled(ctx))) {
        const material = await loadKeyMaterial(ctx);
        if (!material) throw new VaultError("corrupt");
        let session = await loadSession(ctx, peerId);
        let header: Pick<E2EEContent, "identity_key" | "ephemeral_key" | "otk_id"> | undefined;
        if (!session) {
          if (remote === undefined) return null;
          if (remote) {
            const bundle = toProtocolBundle(remote);
            const x3dh = initiateX3DH(material.identity, bundle);
            session = initSessionAsSender(x3dh.sharedKey, bundle.signedPreKeyPublic);
            header = {
              identity_key: toBase64(material.identity.dhKeyPair.publicKey),
              ephemeral_key: toBase64(x3dh.ephemeralPublicKey),
              ...(x3dh.usedOneTimePreKeyId === undefined
                ? {}
                : { otk_id: x3dh.usedOneTimePreKeyId }),
            };
          }
        }
        if (session) {
          const encrypted = encryptMessage(session, utf8ToBytes(payload.content.text));
          payload.content = {
            type: "e2ee",
            ratchet_key: encrypted.ratchetKey,
            n: encrypted.n,
            pn: encrypted.pn,
            nonce: encrypted.nonce,
            ciphertext: encrypted.ciphertext,
            ...header,
          };
          writes.push(await saveSession(lease, peerId, session));
        }
      }
      const storedDraft = durableDraft(
        { ...(previous?.draft as ChatMessage | undefined), ...draft },
        ctx,
        payload.content.type === "e2ee" ? "e2ee" : "plain",
      );
      writes.push(
        await prepareOutboxWrite(lease, {
          ...previous,
          clientMsgId: payload.client_msg_id,
          conversationId: payload.conversation_id,
          payload,
          draft: storedDraft,
          createdAt: previous?.createdAt ?? draft.createdAtMs ?? Date.now(),
          status: "pending",
          attempts: previous?.attempts ?? 0,
          ...(previous?.vaultFile ? { vaultFile: previous.vaultFile } : {}),
        }),
      );
      const preview = await prepareConversationPreview(lease, [storedDraft]);
      if (preview) writes.push(preview);
      // 待发失败时不能先清输入，只有同一事务接管正文后才收起原稿。
      if (intent.composerDraft) {
        const consumed = await prepareDraftSend(
          lease,
          draft.conversationId,
          payload.client_msg_id,
          intent.composerDraft,
        );
        if (consumed) writes.push(consumed);
      }
      await commitVaultBatch(lease, writes);
      return payload;
    });
  const ready = await prepare();
  if (ready) return ready;
  const remote = await fetchPreKeyBundle(peerId!);
  assertVaultCurrent(ctx);
  return (await prepare(remote))!;
}
function projection(ctx: VaultContext, frame: ServerFrames["message.receive"]): ChatMessage {
  const types: Record<string, number> = {
    text: 1,
    image: 2,
    file: 3,
    voice: 4,
    video: 5,
    system: 6,
    e2ee: 7,
    sticker: 8,
  };
  return {
    ...mapMessage(
      {
        id: frame.message_id,
        conversation_id: frame.conversation_id,
        sender_id: frame.sender_id,
        sender_nickname: frame.sender_nickname,
        sender_avatar_url: frame.sender_avatar_url,
        seq: frame.seq,
        message_type: types[frame.content.type] ?? 1,
        content: JSON.stringify(frame.content),
        status: 0,
        created_at: new Date(frame.timestamp).toISOString(),
        client_msg_id: frame.client_msg_id,
        reply_to_id: frame.reply_to_id,
        mentions: frame.mentions,
      },
      ctx.userId,
    ),
    clientMsgId: frame.client_msg_id,
  };
}
/** 去重在不可逆解密之前；认证成功后一次提交OTK/session/正文/预览和连续水位。 */
export async function decryptFrom(
  ctx: VaultContext,
  frame: ServerFrames["message.receive"],
): Promise<ChatMessage> {
  return withVaultWrite(ctx, async (lease) => {
    const known = await getMessage(ctx, frame.message_id);
    if (known) {
      const message = known.dto as ChatMessage;
      if (
        message.senderId !== frame.sender_id ||
        known.conversationId !== frame.conversation_id ||
        known.seq !== frame.seq
      )
        throw new VaultError("corrupt");
    }
    let message = projection(ctx, frame);
    const conversation = await getConversation(ctx, frame.conversation_id);
    const revoked = await readProtectedRow(
      ctx,
      "meta",
      `revoked-conversation:${frame.conversation_id}`,
    );
    const recalled = await readProtectedRow(ctx, "meta", `recalled:${frame.message_id}`);
    const floor = await readProtectedRow<number>(ctx, "meta", `cleared:${frame.conversation_id}`);
    if (floor && (!Number.isSafeInteger(floor.value) || floor.value < 0))
      throw new VaultError("corrupt");
    if (
      revoked ||
      recalled ||
      frame.seq <= Math.max(conversation?.clearedBeforeSeq ?? 0, floor?.value ?? 0) ||
      frame.seq <= (await getRetentionFloor(ctx, frame.conversation_id))
    )
      return {
        ...message,
        text: undefined,
        encryptedContent: undefined,
        recalled: true,
        availability: "unavailable",
      };
    const writes: PreparedWrite[] = [];
    const reusable =
      known &&
      ((known.dto as ChatMessage).availability === "decrypted" ||
        (known.dto as ChatMessage).recalled ||
        ((known.dto as ChatMessage).transport === "legacy-unknown" &&
          (known.dto as ChatMessage).text !== undefined));
    if (reusable) message = mergeHistoryMessage(known.dto as ChatMessage, message, 0)!;
    if (frame.content.type === "e2ee" && !reusable) {
      const own =
        frame.sender_id === ctx.userId && frame.client_msg_id
          ? await getOutbox(ctx, frame.client_msg_id)
          : null;
      if (own && own.conversationId === frame.conversation_id && own.draft)
        message = { ...message, text: (own.draft as ChatMessage).text, availability: "decrypted" };
      else if (frame.sender_id !== ctx.userId) {
        const material = await loadKeyMaterial(ctx);
        let session = await loadSession(ctx, frame.sender_id);
        const content = parseEncryptedContent(JSON.stringify(frame.content));
        if (material && content) {
          let changedMaterial = false;
          try {
            if (!session) {
              if (!content.identity_key || !content.ephemeral_key)
                throw new Error("missing header");
              const otk =
                content.otk_id === undefined
                  ? undefined
                  : consumeOneTimePreKey(material, content.otk_id);
              if (content.otk_id !== undefined && !otk) throw new Error("missing otk");
              const shared = respondX3DH(
                material.identity,
                material.signedPreKey,
                fromBase64(content.identity_key),
                fromBase64(content.ephemeral_key),
                otk,
              );
              session = initSessionAsReceiver(shared, material.signedPreKey.keyPair);
              changedMaterial = otk !== undefined;
            }
            const plain = decryptMessage(session, {
              ratchetKey: content.ratchet_key,
              n: content.n,
              pn: content.pn,
              nonce: content.nonce,
              ciphertext: content.ciphertext,
            });
            message = { ...message, text: bytesToUtf8(plain), availability: "decrypted" };
            if (changedMaterial) writes.push(await saveKeyMaterial(lease, material));
            writes.push(await saveSession(lease, frame.sender_id, session));
          } catch (error) {
            if (error instanceof VaultError) throw error;
            // 仅协议认证失败保留不可用原帧；工作副本不提交，也不前进连续水位。
            message = { ...message, text: undefined, availability: "unavailable" };
          }
        }
      }
    }
    const mediaKeys = [
      message.image?.key,
      message.file?.key,
      message.voice?.key,
      message.video?.key,
      message.video?.thumbKey,
    ].filter((key): key is string => typeof key === "string" && key.length > 0);
    writes.push(
      await prepareMessageWrite(lease, {
        id: message.id,
        conversationId: message.conversationId,
        seq: frame.seq,
        dto: message,
        mediaKeys,
      }),
    );
    const preview = await prepareConversationPreview(lease, [message]);
    if (preview) writes.push(preview);
    await commitVaultBatch(lease, writes);
    return message;
  });
}
/** 状态查询只有解锁ctx可调用，locked不映射false。 */
export function isEnabled(ctx: VaultContext): Promise<boolean> {
  return isE2EEEnabled(ctx);
}
/** 开启先确保身份发布，再保存传输开关。 */
export async function enableE2EE(ctx: VaultContext): Promise<void> {
  await initE2EE(ctx);
  await setE2EEEnabled(ctx, true);
}
/** 关闭只改开关，身份与本机历史保留。 */
export function disableE2EE(ctx: VaultContext): Promise<void> {
  return setE2EEEnabled(ctx, false);
}
/** 认证解析session后才作为已建会话显示。 */
export async function hasSession(ctx: VaultContext, peerId: string): Promise<boolean> {
  return (await loadSession(ctx, peerId)) !== null;
}
/** 有待发密文拒绝重置，避免同一clientId在新棘轮重新加密。 */
export async function resetSession(ctx: VaultContext, peerId: string): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    if (
      (await listOutbox(ctx)).some(
        (row) => (row.payload as ClientFrames["message.send"] | null)?.content.type === "e2ee",
      )
    )
      throw new VaultError("conflict");
    if (await loadSession(ctx, peerId))
      await commitVaultBatch(lease, [await deleteSession(lease, peerId)]);
  });
}
/** 不持久化远端秘密，只用已认证本机身份计算安全指纹。 */
export async function computeSafetyNumber(
  ctx: VaultContext,
  peerId: string,
): Promise<string | null> {
  const material = await loadKeyMaterial(ctx);
  if (!material) return null;
  const remote = await fetchPreKeyBundle(peerId);
  if (!remote) return null;
  return safetyNumber(
    material.identity.dhKeyPair.publicKey,
    fromBase64(remote.identity_dh_public_key),
  );
}
/** 解锁后读取本机身份公钥。 */
export async function myIdentityPublicKey(ctx: VaultContext): Promise<string | null> {
  const material = await loadKeyMaterial(ctx);
  return material ? toBase64(material.identity.dhKeyPair.publicKey) : null;
}
export type { SessionState };
