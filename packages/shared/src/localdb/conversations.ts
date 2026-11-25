/** 会话投影只读取认证封套，更新与水位可由同一租约原子提交。 */
import { jsonProjection, readProtectedRow, readProtectedRows } from "./db";
import type { LocalConversationRow } from "./types";
import { mapConversation, type ConversationDTO } from "../api/chat";
import type { ChatMessage } from "../store/messageStore";
import type { Conversation } from "../store/conversationStore";
import { VaultError, type PreparedWrite, type VaultContext, type VaultLease } from "../vault/types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  withVaultWrite,
} from "../vault/writer";
import { advanceWatermark } from "./messages";
import { previewBodyOf } from "../utils/messagePreview";

function normalized(row: LocalConversationRow): LocalConversationRow {
  const dto = row.dto as Record<string, unknown>;
  if (!dto || typeof dto !== "object" || dto.id !== row.id) throw new VaultError("corrupt");
  if (dto.type === 1 || dto.type === 2)
    return { ...row, dto: mapConversation(dto as unknown as ConversationDTO) };
  if (dto.type !== "private" && dto.type !== "group") throw new VaultError("corrupt");
  return row;
}
/** 读取已认证会话；迁入明确的旧网络DTO时才映射，不二次映射生产快照。 */
export async function getConversation(
  ctx: VaultContext,
  id: string,
): Promise<LocalConversationRow | null> {
  const row = await readProtectedRow<LocalConversationRow>(ctx, "conversations", id);
  return row ? normalized(row.value) : null;
}
/** 按既有时间索引降序读取，不把错误当空列表。 */
export async function listConversations(ctx: VaultContext): Promise<LocalConversationRow[]> {
  return (
    await readProtectedRows<LocalConversationRow>(ctx, "conversations", {
      index: "by_updated",
      direction: "prev",
    })
  ).map(normalized);
}
/** 只准备一行会话封套，提交归外层事务所有者。 */
export async function prepareConversationWrite(
  lease: VaultLease,
  row: LocalConversationRow,
): Promise<PreparedWrite> {
  const old = await readProtectedRow(lease.context, "conversations", row.id);
  return prepareVaultWrite(
    lease.context,
    { store: "conversations", key: row.id, index: { updatedAt: row.updatedAt } },
    jsonProjection(row),
    old?.revision ?? null,
  );
}
/** 只准备已认证会话删除；缺行不构造幽灵记录。 */
export async function prepareConversationDelete(
  lease: VaultLease,
  id: string,
): Promise<PreparedWrite | null> {
  const old = await readProtectedRow<LocalConversationRow>(lease.context, "conversations", id);
  return old
    ? prepareVaultDelete(
        lease.context,
        { store: "conversations", key: id, index: { updatedAt: old.value.updatedAt } },
        old.revision,
      )
    : null;
}
/** 共用消息预览与连续水位；来源变化不得借用上一条可读正文。 */
export async function prepareConversationPreview(
  lease: VaultLease,
  messages: readonly ChatMessage[],
): Promise<PreparedWrite | null> {
  if (!messages.length) return null;
  const ctx = lease.context;
  const id = messages[0].conversationId;
  if (messages.some((message) => message.conversationId !== id)) throw new VaultError("corrupt");
  const existing = await getConversation(ctx, id);
  if (!existing) return null;
  const dto = existing.dto as Conversation;
  const next = { ...existing, dto: { ...dto } };
  for (const message of messages) {
    if (message.seq !== undefined && message.seq <= existing.clearedBeforeSeq) continue;
    if (message.seq !== undefined && (message.availability !== "unavailable" || message.recalled))
      next.maxSeq = advanceWatermark(next.maxSeq, message.seq).next;
    const oldSeq = next.previewSeq ?? dto.lastSeq ?? 0;
    if (message.seq !== undefined && message.seq < oldSeq) continue;
    const same = next.previewMessageId === message.id && next.previewSeq === message.seq;
    if (!(same && message.availability === "unavailable")) {
      next.dto.lastMessage = message.recalled
        ? undefined
        : previewBodyOf(message.kind, message.text);
      next.dto.lastTime = message.time;
      next.previewMessageId = message.id;
      next.previewSeq = message.seq;
    }
    if (message.seq !== undefined) next.dto.lastSeq = Math.max(next.dto.lastSeq ?? 0, message.seq);
    next.updatedAt = Math.max(next.updatedAt, message.createdAtMs ?? Date.now());
  }
  return prepareConversationWrite(lease, next);
}
/** 批量会话写入在同一fenced提交中完成。 */
export async function putConversations(
  ctx: VaultContext,
  rows: LocalConversationRow[],
): Promise<void> {
  if (!rows.length) return;
  await withVaultWrite(ctx, async (lease) =>
    commitVaultBatch(
      lease,
      await Promise.all(rows.map((row) => prepareConversationWrite(lease, row))),
    ),
  );
}
/** 整表替换采用认证删除与写集合，不执行裸clear。 */
export async function replaceConversations(
  ctx: VaultContext,
  rows: LocalConversationRow[],
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const keep = new Set(rows.map((row) => row.id));
    const writes = await Promise.all(rows.map((row) => prepareConversationWrite(lease, row)));
    for (const old of await listConversations(ctx)) {
      if (!keep.has(old.id)) {
        const deletion = await prepareConversationDelete(lease, old.id);
        if (deletion) writes.push(deletion);
      }
    }
    if (writes.length) await commitVaultBatch(lease, writes);
  });
}
/** 同一租约内修补已有行，不创建半截会话。 */
export async function patchConversation(
  ctx: VaultContext,
  id: string,
  patch: Partial<LocalConversationRow>,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const current = await getConversation(ctx, id);
    if (current)
      await commitVaultBatch(lease, [
        await prepareConversationWrite(lease, { ...current, ...patch, id }),
      ]);
  });
}
/** 批量删除会话封套，消息/媒体关联由同步层同一提交组织。 */
export async function deleteConversations(ctx: VaultContext, ids: string[]): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const writes = (
      await Promise.all(ids.map((id) => prepareConversationDelete(lease, id)))
    ).filter((value): value is PreparedWrite => value !== null);
    if (writes.length) await commitVaultBatch(lease, writes);
  });
}
