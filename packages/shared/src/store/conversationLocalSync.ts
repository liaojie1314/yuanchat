/** 会话投影与成员访问撤销的受保护同步，所有写入先准备再一次提交。 */
import {
  listConversations,
  getConversation,
  prepareConversationWrite,
  prepareConversationDelete,
  prepareMessageDeletes,
  drainMediaCleanup,
  listOutbox,
  listMeta,
  getOutbox,
  type LocalConversationRow,
} from "../localdb";
import { allLocalMessages } from "./messageLocalSync";
import { prepareForgetOutbox, drainOutboxFileCleanup } from "./outboxSync";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  readVaultRow,
  withVaultWrite,
} from "../vault/writer";
import type { PreparedWrite, VaultContext, VaultLease } from "../vault/types";
import { VaultError } from "../vault/types";
import type { Conversation } from "./conversationStore";

/** 列表刷新保留本地水位和可证明来自当前最后消息的预览。 */
async function projectedRow(
  ctx: VaultContext,
  conv: Conversation,
  old: LocalConversationRow | null,
): Promise<LocalConversationRow> {
  const previous = old?.dto as Conversation | undefined;
  const currentSeq = previous?.lastSeq ?? 0;
  const incomingSeq = conv.lastSeq ?? 0;
  const confirmedPreview =
    old?.previewMessageId !== undefined && old.previewSeq === Math.max(currentSeq, incomingSeq);
  const pending =
    old?.previewMessageId && old.previewSeq === undefined && incomingSeq <= currentSeq
      ? await getOutbox(ctx, old.previewMessageId)
      : null;
  const keepPreview = confirmedPreview || pending?.conversationId === conv.id;
  // 同一成员数的迟到列表不能覆盖更近的回执。群只剩本人时遵守服务端的空集合水位。
  const othersMinReadSeq =
    conv.type === "group" && conv.memberCount === 1
      ? 0
      : previous?.type === conv.type && previous.memberCount === conv.memberCount
        ? Math.max(previous.othersMinReadSeq ?? 0, conv.othersMinReadSeq ?? 0)
        : conv.othersMinReadSeq;
  return {
    id: conv.id,
    dto: {
      ...conv,
      lastSeq: Math.max(currentSeq, incomingSeq),
      othersMinReadSeq,
      ...(keepPreview ? { lastMessage: previous?.lastMessage, lastTime: previous?.lastTime } : {}),
    },
    maxSeq: old?.maxSeq ?? 0,
    clearedBeforeSeq: old?.clearedBeforeSeq ?? 0,
    previewMessageId: keepPreview ? old?.previewMessageId : undefined,
    previewSeq: keepPreview ? old?.previewSeq : undefined,
    updatedAt: Date.now(),
  };
}

/** 撤销整批会话的消息/媒体、草稿/文件和会话访问，供整表刷新及主动离群共用。 */
async function prepareForgotten(lease: VaultLease, ids: string[]): Promise<PreparedWrite[]> {
  const ctx = lease.context;
  const messageIds: string[] = [];
  for (const id of ids) messageIds.push(...(await allLocalMessages(ctx, id)).map((m) => m.id));
  const writes = await prepareMessageDeletes(lease, messageIds);
  writes.push(...(await prepareForgetOutbox(lease, ids)));
  for (const id of ids) {
    const removal = await prepareConversationDelete(lease, id);
    if (removal) writes.push(removal);
    const address = { store: "meta" as const, key: `revoked-conversation:${id}`, index: {} };
    const marker = await readVaultRow(ctx, address);
    writes.push(await prepareVaultWrite(ctx, address, true, marker?.revision ?? null));
  }
  return writes;
}

/** 完整服务器列表才替换投影；成员移除的历史、待发与访问标记同批撤销。 */
export async function persistConversationList(
  ctx: VaultContext,
  list: Conversation[],
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    if (new Set(list.map((c) => c.id)).size !== list.length) throw new VaultError("conflict");
    const existing = await listConversations(ctx);
    const keep = new Set(list.map((c) => c.id));
    const removed = new Set(existing.filter((r) => !keep.has(r.id)).map((r) => r.id));
    // 草稿可能先于列表水合落盘，完整成员列表也必须撤销这些孤立待发源。
    for (const row of await listOutbox(ctx))
      if (!keep.has(row.conversationId)) removed.add(row.conversationId);
    for (const row of await listMeta(ctx, "outbox-file:")) {
      const value = row.value as { conversationId?: unknown };
      if (!value || typeof value.conversationId !== "string") throw new VaultError("corrupt");
      if (!keep.has(value.conversationId)) removed.add(value.conversationId);
    }
    const writes = await prepareForgotten(lease, [...removed]);
    const previous = new Map(existing.map((r) => [r.id, r]));
    for (const conv of list) {
      writes.push(
        await prepareConversationWrite(
          lease,
          await projectedRow(ctx, conv, previous.get(conv.id) ?? null),
        ),
      );
      const address = { store: "meta" as const, key: `revoked-conversation:${conv.id}`, index: {} };
      const revoked = await readVaultRow(ctx, address);
      if (revoked) writes.push(await prepareVaultDelete(ctx, address, revoked.revision));
    }
    await commitVaultBatch(lease, writes);
  });
  await drainMediaCleanup(ctx);
  await drainOutboxFileCleanup(ctx);
}

/** 只返回已认证会话 DTO，损坏与锁定向上报告。 */
export async function hydrateConversationList(ctx: VaultContext): Promise<Conversation[]> {
  return (await listConversations(ctx)).map((r) => r.dto as Conversation);
}

/** 单条完整会话投影更新；已撤销访问的迟到事件不能重建会话。 */
export async function persistConversationPatch(
  ctx: VaultContext,
  id: string,
  conv: Conversation,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    if (id !== conv.id) throw new VaultError("conflict");
    if (await readVaultRow(ctx, { store: "meta", key: `revoked-conversation:${id}`, index: {} }))
      return;
    const old = await getConversation(ctx, id);
    await commitVaultBatch(lease, [
      await prepareConversationWrite(lease, await projectedRow(ctx, conv, old)),
    ]);
  });
}

/** 主动退群/解散的所有本地访问同事务撤销，迟到历史与 ACK 不能恢复正文。 */
export async function forgetConversation(ctx: VaultContext, id: string): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, await prepareForgotten(lease, [id]));
  });
  await drainMediaCleanup(ctx);
  await drainOutboxFileCleanup(ctx);
}
