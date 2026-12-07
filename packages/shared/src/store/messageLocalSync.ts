/**
 * `ChatMessage` 与本地库行之间的适配。
 *
 * 放在 store 侧而不是 localdb 侧：依赖方向是 store → localdb，
 * 反过来让 localdb 认识 ChatMessage 会成环。
 */
import { fetchMessagesAfter } from "../api/chat";
import {
  getMessage,
  getRetentionFloor,
  listMessagesDesc,
  maxStoredSeq,
  advanceWatermark,
  getConversation,
  pruneConversation,
  prepareMessageWrite,
  prepareMessageDeletes,
  prepareConversationWrite,
  prepareConversationPreview,
  drainMediaCleanup,
  RETENTION_PER_CONV,
} from "../localdb";
import type { LocalMessageRow } from "../localdb";
import { mergeHistoryMessage } from "../vault/history";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../vault/writer";
import { VaultError, type PreparedWrite, type VaultContext, type VaultLease } from "../vault/types";
import { useMessageStore, type ChatMessage } from "./messageStore";
import { decryptFrom } from "../crypto/e2eeManager";
import { getVaultSnapshot, assertVaultCurrent } from "../vault/runtime";
import { LIFECYCLE_ADDRESS } from "../vault/db";
import type { Conversation } from "./conversationStore";

/**
 * 抽出该消息引用的对象存储 key。
 *
 * 撤回与保留窗口淘汰要靠它决定删哪些 blob，**视频必须连封面 thumbKey 一起给**
 * ——只删本体会留下一个能被渲染命中的孤儿封面。
 * 缺 key 的媒体消息返回空数组，不能产出空字符串（那会去删 key 为空的行）。
 */
export function mediaKeysOf(m: ChatMessage): string[] {
  const keys: string[] = [];
  const push = (k?: string) => {
    if (typeof k === "string" && k !== "") keys.push(k);
  };
  if (m.image) push(m.image.key);
  if (m.file) push(m.file.key);
  if (m.voice) push(m.voice.key);
  if (m.video) {
    push(m.video.key);
    push(m.video.thumbKey);
  }
  // **刻意不含 sticker**：贴纸对象是内容寻址去重的**共享**资源，同一个 key
  // 被大量消息、收藏面板与表情选择器共用。把它算进「这条消息的 blob」，
  // 撤回一条贴纸消息就会删掉别处仍在渲染的那张图。贴纸缓存的回收交给
  // LRU 配额淘汰，不绑消息生命周期。
  return keys;
}

/** 去掉一个媒体载荷里的 localUrl（blob: URL 刷新后即失效，存下来是死链）。 */
function stripLocalUrl<T extends { localUrl?: string }>(payload: T | undefined): T | undefined {
  if (payload === undefined) return undefined;
  const copy = { ...payload };
  delete copy.localUrl;
  return copy;
}

/**
 * 把内存消息转成可落盘的行。
 *
 * 剥掉两类瞬态字段：blob: 形式的 localUrl（刷新即失效），以及
 * sending/failed 状态（属 outbox 职责，已确认消息一律按 sent 存）。
 * 四种媒体载荷都带 localUrl，**一个都不能漏**——漏掉的那种读回来就是
 * 一条指向已失效 blob 的死链，气泡会拿它当真源去渲染。
 */
export function localRowOf(m: ChatMessage): LocalMessageRow {
  const persisted: ChatMessage = {
    ...m,
    status: "sent",
    image: stripLocalUrl(m.image),
    file: stripLocalUrl(m.file),
    voice: stripLocalUrl(m.voice),
    video: stripLocalUrl(m.video),
  };
  delete persisted.vaultFile;
  delete persisted.uploadMimeType;
  return {
    id: m.id,
    conversationId: m.conversationId,
    seq: typeof m.seq === "number" ? m.seq : 0,
    dto: persisted,
    mediaKeys: mediaKeysOf(m),
  };
}

/** 把本地行读回成内存消息。 */
export function chatMessageOf(row: LocalMessageRow): ChatMessage {
  return row.dto as ChatMessage;
}

/** 每轮补齐拉取的条数，与服务端 limit 上限 100 留有余量。 */
export const RECONCILE_PAGE = 50;

/** 补齐循环的硬上限轮数。 */
export const RECONCILE_MAX_ROUNDS = 20;

/** 自动同步受淘汰水位保护；显式服务器历史仅允许旧明文暂存。 */
export type HistoryMode = "automatic" | "explicit";

/** 为同一会话准备历史合并、消息与预览；调用方负责一次提交，不嵌套 writer。 */
export async function preparePersistedMessages(
  lease: VaultLease,
  convId: string,
  msgs: readonly ChatMessage[],
  mode: HistoryMode = "automatic",
): Promise<PreparedWrite[]> {
  const ctx = lease.context;
  const conv = await getConversation(ctx, convId);
  const revoked = await readVaultRow(ctx, {
    store: "meta",
    key: `revoked-conversation:${convId}`,
    index: {},
  });
  if (revoked) return [];
  const cleared = await readVaultRow<number>(ctx, {
    store: "meta",
    key: `cleared:${convId}`,
    index: {},
  });
  if (cleared && (!Number.isSafeInteger(cleared.value) || cleared.value < 0))
    throw new VaultError("corrupt");
  const floor = Math.max(conv?.clearedBeforeSeq ?? 0, cleared?.value ?? 0);
  const retention = await getRetentionFloor(ctx, convId);
  const unique = new Map<string, ChatMessage>();
  for (const m of msgs) {
    if (m.conversationId !== convId) throw new VaultError("conflict");
    if (typeof m.seq === "number" && m.seq > 0) unique.set(m.id, m);
  }
  const writes: PreparedWrite[] = [];
  const merged: ChatMessage[] = [];
  let replacedMedia = false;
  for (const m of [...unique.values()].sort((a, b) => a.seq! - b.seq!)) {
    if (m.seq! <= retention && (mode !== "explicit" || m.transport === "e2ee")) continue;
    const old = await getMessage(ctx, m.id);
    if (
      old &&
      (old.conversationId !== convId ||
        old.seq !== m.seq ||
        (old.dto as ChatMessage).senderId !== m.senderId)
    )
      throw new VaultError("conflict");
    const revokedMessage = await readVaultRow(ctx, {
      store: "meta",
      key: `recalled:${m.id}`,
      index: {},
    });
    const incoming = revokedMessage ? { ...m, recalled: true } : m;
    let next = mergeHistoryMessage(old ? chatMessageOf(old) : null, incoming, floor);
    if (!next) continue;
    if (next.recalled) {
      next = recalledProjection(next);
    }
    if (old?.mediaKeys.length) replacedMedia = true;
    merged.push(next);
    writes.push(await prepareMessageWrite(lease, localRowOf(next)));
  }
  if (replacedMedia)
    writes.push(...(await prepareMessageDeletes(lease, [], merged.map(localRowOf))));
  const preview = await prepareConversationPreview(lease, merged);
  if (preview) writes.push(preview);
  return writes;
}

/** 已确认历史、预览和连续水位同批写入；任何保险库失败向调用方报告。 */
export async function persistMessages(
  ctx: VaultContext,
  convId: string,
  msgs: ChatMessage[],
  mode: HistoryMode = "automatic",
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, await preparePersistedMessages(lease, convId, msgs, mode));
  });
  await drainMediaCleanup(ctx);
}

/** 历史与增量补齐共同按序去重、认证，再发布受保护提交的真实投影。 */
export async function persistHistoryPage(
  ctx: VaultContext,
  convId: string,
  messages: ChatMessage[],
  mode: HistoryMode,
): Promise<ChatMessage[]> {
  const ordered = [...messages].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const accepted: ChatMessage[] = [];
  for (const message of ordered) {
    if (message.conversationId !== convId) throw new VaultError("conflict");
    if (
      message.encryptedContent &&
      message.availability === "unavailable" &&
      !message.recalled &&
      message.seq !== undefined &&
      message.senderId
    ) {
      const authenticated = await decryptFrom(ctx, {
        message_id: message.id,
        conversation_id: convId,
        sender_id: message.senderId,
        sender_nickname: message.senderName ?? "",
        sender_avatar_url: message.senderAvatarUrl,
        seq: message.seq,
        timestamp: message.createdAtMs ?? Date.now(),
        client_msg_id: message.clientMsgId,
        content: message.encryptedContent,
        reply_to_id: message.replyToId,
        mentions: message.mentions,
      });
      accepted.push(mergeHistoryMessage(authenticated, message, 0)!);
    } else accepted.push(message);
  }
  await persistMessages(ctx, convId, accepted, mode);
  const stored: ChatMessage[] = [];
  for (const message of accepted) {
    const row = await getMessage(ctx, message.id);
    if (row) stored.push(chatMessageOf(row));
  }
  await readVaultRow(ctx, LIFECYCLE_ADDRESS);
  assertVaultCurrent(ctx);
  return stored;
}

/** 认证成功才水合最近消息，真正无数据返回空数组，损坏或锁定不伪装为空。 */
export async function hydrateMessages(
  ctx: VaultContext,
  convId: string,
  limit = RECONCILE_PAGE,
): Promise<ChatMessage[]> {
  return (await listMessagesDesc(ctx, convId, 0, limit)).map(chatMessageOf);
}

/** 连续水位只推进相邻序号；发现空洞返回 true，持久失败不能伪装为无空洞。 */
export async function noteIncoming(
  ctx: VaultContext,
  convId: string,
  seq: number,
): Promise<boolean> {
  return withVaultWrite(ctx, async (lease) => {
    const conv = await getConversation(ctx, convId);
    if (!conv) return false;
    const latest = (await listMessagesDesc(ctx, convId, seq + 1, 1))[0];
    if (
      (latest?.seq === seq && (latest.dto as ChatMessage).availability === "unavailable") ||
      seq <= (await getRetentionFloor(ctx, convId))
    )
      return false;
    const { next, gap } = advanceWatermark(conv.maxSeq, seq);
    if (next !== conv.maxSeq)
      await commitVaultBatch(lease, [
        await prepareConversationWrite(lease, { ...conv, maxSeq: next }),
      ]);
    return gap;
  });
}

/** 有界补齐网络历史；网络错误保留已补部分，保险库错误中止并向上报告。 */
export async function reconcileConversation(
  ctx: VaultContext,
  convId: string,
  selfUserId: string,
): Promise<ChatMessage[]> {
  const conv = await getConversation(ctx, convId);
  let cursor = Math.max(conv?.maxSeq ?? 0, conv?.clearedBeforeSeq ?? 0);
  const collected: ChatMessage[] = [];
  for (let round = 0; round < RECONCILE_MAX_ROUNDS; round++) {
    let page: { messages: ChatMessage[]; hasMore: boolean };
    try {
      page = await fetchMessagesAfter(ctx, convId, cursor, RECONCILE_PAGE, selfUserId);
    } catch (error) {
      if (error instanceof VaultError) throw error;
      break;
    }
    if (!page.messages.length) break;
    const stored = await persistHistoryPage(ctx, convId, page.messages, "automatic");
    collected.push(...stored);
    if (getVaultSnapshot().context === ctx && useMessageStore.getState().messagesByConv[convId]) {
      for (const message of stored) useMessageStore.getState().receiveMessage(message);
    }
    const last = page.messages[page.messages.length - 1];
    const next = last.seq ?? cursor;
    if (next <= cursor) break;
    cursor = next;
    if (!page.hasMore || collected.length >= RETENTION_PER_CONV) break;
  }
  return collected;
}

/** 撤回终态不保留正文、密文或媒体引用；记录身份仍在，迟到历史不能复活。 */
function recalledProjection(m: ChatMessage): ChatMessage {
  return {
    ...m,
    recalled: true,
    text: undefined,
    recalledText: undefined,
    encryptedContent: undefined,
    image: undefined,
    file: undefined,
    voice: undefined,
    video: undefined,
    sticker: undefined,
    quote: undefined,
    availability: "unavailable",
  };
}

/** 撤回、媒体关联回收与预览同事务；未水合过的消息也保存受保护撤回标记。 */
export async function replayRecall(ctx: VaultContext, messageId: string): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const old = await getMessage(ctx, messageId);
    const address = { store: "meta" as const, key: `recalled:${messageId}`, index: {} };
    const marker = await readVaultRow(ctx, address);
    const writes = [await prepareVaultWrite(ctx, address, true, marker?.revision ?? null)];
    if (old) {
      const recalled = recalledProjection(chatMessageOf(old));
      writes.push(
        ...(await prepareMessageDeletes(lease, [messageId])).filter(
          (w) =>
            w.address.store !== "messages" &&
            !(w.address.store === "meta" && w.address.key.startsWith("acknowledged:")),
        ),
      );
      writes.push(await prepareMessageWrite(lease, localRowOf(recalled)));
      const preview = await prepareConversationPreview(lease, [recalled]);
      if (preview) writes.push(preview);
    }
    await commitVaultBatch(lease, writes);
  });
  await drainMediaCleanup(ctx);
}

/** 编辑保留身份/seq，拒绝旧编辑覆盖新版本，也不复活已撤回正文。 */
export async function replayEdit(
  ctx: VaultContext,
  messageId: string,
  text: string,
  editCount: number,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const row = await getMessage(ctx, messageId);
    if (!row) return;
    const current = chatMessageOf(row);
    if (current.recalled || editCount <= (current.editCount ?? 0)) return;
    const next = { ...current, text, edited: true, editCount };
    const writes = [await prepareMessageWrite(lease, localRowOf(next))];
    const preview = await prepareConversationPreview(lease, [next]);
    if (preview) writes.push(preview);
    await commitVaultBatch(lease, writes);
  });
}

/** 分页认证某会话所有投影，迁移遗留超过保留窗口时也不漏掉清理目标。 */
export async function allLocalMessages(
  ctx: VaultContext,
  convId: string,
): Promise<LocalMessageRow[]> {
  const all: LocalMessageRow[] = [];
  let before = 0;
  for (;;) {
    const page = await listMessagesDesc(ctx, convId, before, RETENTION_PER_CONV);
    all.push(...page);
    if (page.length < RETENTION_PER_CONV) return all;
    const next = page[0].seq;
    if (next <= 0 || (before > 0 && next >= before)) throw new VaultError("corrupt");
    before = next;
  }
}

/** 清空消息、媒体和水位同批提交，防止后续补齐复活已清正文。 */
export async function replayClear(ctx: VaultContext, convId: string): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const conv = await getConversation(ctx, convId);
    const rows = await allLocalMessages(ctx, convId);
    const watermark = Math.max(
      await maxStoredSeq(ctx, convId),
      conv?.maxSeq ?? 0,
      conv?.clearedBeforeSeq ?? 0,
      (conv?.dto as Conversation | undefined)?.lastSeq ?? 0,
    );
    const writes = await prepareMessageDeletes(
      lease,
      rows.map((r) => r.id),
    );
    const address = { store: "meta" as const, key: `cleared:${convId}`, index: {} };
    const cleared = await readVaultRow<number>(ctx, address);
    if (cleared && (!Number.isSafeInteger(cleared.value) || cleared.value < 0))
      throw new VaultError("corrupt");
    writes.push(
      await prepareVaultWrite(
        ctx,
        address,
        Math.max(watermark, cleared?.value ?? 0),
        cleared?.revision ?? null,
      ),
    );
    if (conv)
      writes.push(
        await prepareConversationWrite(lease, {
          ...conv,
          maxSeq: Math.max(conv.maxSeq, watermark),
          clearedBeforeSeq: watermark,
          previewMessageId: undefined,
          previewSeq: undefined,
          dto: { ...(conv.dto as Conversation), lastMessage: undefined },
        }),
      );
    await commitVaultBatch(lease, writes);
  });
  await drainMediaCleanup(ctx);
}

/** 离开会话才淘汰保留窗口；回收错误向调用方报告，不改在线时间线。 */
export async function pruneOnLeave(ctx: VaultContext, convId: string): Promise<void> {
  await pruneConversation(ctx, convId);
}
