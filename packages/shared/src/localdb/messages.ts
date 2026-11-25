/** 已确认消息与撤销关联均通过认证封套和同一写租约。 */
import { jsonProjection, readProtectedRow, readProtectedRows } from "./db";
import type { LocalMessageRow } from "./types";
import type { ChatMessage } from "../store/messageStore";
import { mapMessage, type MessageDTO } from "../api/chat";
import { VaultError, type PreparedWrite, type VaultContext, type VaultLease } from "../vault/types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  withVaultWrite,
} from "../vault/writer";
import { drainMediaCleanup, prepareMediaDeletes } from "./media";

/** 连续确认水位不跨过空洞；见过更高seq不能跳过中间消息。 */
export function advanceWatermark(
  current: number,
  incomingSeq: number,
): { next: number; gap: boolean } {
  if (incomingSeq <= current) return { next: current, gap: false };
  if (incomingSeq === current + 1) return { next: incomingSeq, gap: false };
  return { next: current, gap: true };
}
function normalized(ctx: VaultContext, row: LocalMessageRow): LocalMessageRow {
  const value = row.dto as Record<string, unknown>;
  if (!value || typeof value !== "object" || value.id !== row.id || !Array.isArray(row.mediaKeys))
    throw new VaultError("corrupt");
  const dto =
    typeof value.message_type === "number"
      ? mapMessage(value as unknown as MessageDTO, ctx.userId)
      : (value as unknown as ChatMessage);
  if (dto.conversationId !== row.conversationId || dto.seq !== row.seq)
    throw new VaultError("corrupt");
  return {
    ...row,
    dto: row.protectionOrigin === "legacy-unknown" ? { ...dto, transport: "legacy-unknown" } : dto,
  };
}
/** 只准备认证的消息写入，由调用方与密钥/outbox/预览统一commit。 */
export async function prepareMessageWrite(
  lease: VaultLease,
  row: LocalMessageRow,
): Promise<PreparedWrite> {
  if (!Number.isSafeInteger(row.seq) || row.seq < 0 || !row.id || !row.conversationId)
    throw new VaultError("corrupt");
  const old = await readProtectedRow(lease.context, "messages", row.id);
  return prepareVaultWrite(
    lease.context,
    { store: "messages", key: row.id, index: { conversationId: row.conversationId, seq: row.seq } },
    jsonProjection(row),
    old?.revision ?? null,
  );
}
/** 只准备消息行删除，媒体关联需使用prepareMessageDeletes共同处理。 */
export async function prepareMessageDelete(
  lease: VaultLease,
  id: string,
): Promise<PreparedWrite | null> {
  const old = await readProtectedRow<LocalMessageRow>(lease.context, "messages", id);
  return old
    ? prepareVaultDelete(
        lease.context,
        {
          store: "messages",
          key: id,
          index: { conversationId: old.value.conversationId, seq: old.value.seq },
        },
        old.revision,
      )
    : null;
}
/** 批量消息写入原子完成，不吞掉认证或磁盘错误。 */
export async function putMessages(ctx: VaultContext, rows: LocalMessageRow[]): Promise<void> {
  if (!rows.length) return;
  await withVaultWrite(ctx, async (lease) =>
    commitVaultBatch(lease, await Promise.all(rows.map((row) => prepareMessageWrite(lease, row)))),
  );
}
/** 按既有复合索引取最近一页，结果按seq升序。 */
export async function listMessagesDesc(
  ctx: VaultContext,
  convId: string,
  beforeSeq: number,
  limit: number,
): Promise<LocalMessageRow[]> {
  const upper = beforeSeq > 0 ? beforeSeq - 1 : Number.MAX_SAFE_INTEGER;
  const rows = await readProtectedRows<LocalMessageRow>(ctx, "messages", {
    index: "by_conv_seq",
    range: IDBKeyRange.bound([convId], [convId, upper]),
    direction: "prev",
    limit,
  });
  return rows.map((row) => normalized(ctx, row)).reverse();
}
/** 缺行才返回null，坏封套保留并报错。 */
export async function getMessage(ctx: VaultContext, id: string): Promise<LocalMessageRow | null> {
  const row = await readProtectedRow<LocalMessageRow>(ctx, "messages", id);
  return row ? normalized(ctx, row.value) : null;
}
/** 实际最大seq不同于连续水位，无消息为零。 */
export async function maxStoredSeq(ctx: VaultContext, convId: string): Promise<number> {
  return (await listMessagesDesc(ctx, convId, 0, 1))[0]?.seq ?? 0;
}
/** 既有每会话保留窗口，不扩成永久加密档案。 */
export const RETENTION_PER_CONV = 500;
/** 自动重放不能重新保存已淘汰的消息；显式服务器历史不使用此水位撤销访问。 */
export async function getRetentionFloor(ctx: VaultContext, convId: string): Promise<number> {
  const row = await readProtectedRow<number>(ctx, "meta", `retention:${convId}`);
  if (row && (!Number.isSafeInteger(row.value) || row.value < 0)) throw new VaultError("corrupt");
  return row?.value ?? 0;
}
/** 删除消息仅释放无其他消息引用的媒体，账本与清理任务属于同一提交。 */
export async function prepareMessageDeletes(
  lease: VaultLease,
  ids: readonly string[],
  replacements: readonly LocalMessageRow[] = [],
): Promise<PreparedWrite[]> {
  const deleting = new Set(ids);
  const replacing = new Set(replacements.map((row) => row.id));
  const rows = await readProtectedRows<LocalMessageRow>(lease.context, "messages");
  const retained = new Set(
    [...rows.filter((row) => !deleting.has(row.id) && !replacing.has(row.id)), ...replacements]
      .filter((row) => !(normalized(lease.context, row).dto as ChatMessage).recalled)
      .flatMap((row) => row.mediaKeys),
  );
  const removed = rows.filter((row) => deleting.has(row.id));
  const previous = rows.filter((row) => deleting.has(row.id) || replacing.has(row.id));
  const keys = [...new Set(previous.flatMap((row) => row.mediaKeys))].filter(
    (key) => !retained.has(key),
  );
  const writes = await prepareMediaDeletes(lease, keys);
  for (const row of removed) {
    const deletion = await prepareMessageDelete(lease, row.id);
    if (deletion) writes.push(deletion);
    const cid = (row.dto as ChatMessage).clientMsgId;
    if (cid) {
      const acknowledged = await readProtectedRow(lease.context, "meta", `acknowledged:${cid}`);
      if (acknowledged)
        writes.push(
          await prepareVaultDelete(
            lease.context,
            {
              store: "meta",
              key: `acknowledged:${cid}`,
              index: {},
            },
            acknowledged.revision,
          ),
        );
    }
  }
  return writes;
}
/** 删除提交之后才清自有媒体块；失败保持持久化清理任务。 */
export async function dropMessages(ctx: VaultContext, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await withVaultWrite(ctx, async (lease) => {
    const writes = await prepareMessageDeletes(lease, ids);
    if (writes.length) await commitVaultBatch(lease, writes);
  });
  await drainMediaCleanup(ctx);
}
/** 清空水位以内删除；控制水位由外层同步层和本写集合一起提交。 */
export async function dropMessagesBelowSeq(
  ctx: VaultContext,
  convId: string,
  maxSeqInclusive: number,
): Promise<number> {
  if (maxSeqInclusive <= 0) return 0;
  const rows = await listMessagesDesc(ctx, convId, maxSeqInclusive + 1, Number.MAX_SAFE_INTEGER);
  await dropMessages(
    ctx,
    rows.map((row) => row.id),
  );
  return rows.length;
}
/** 离开会话/冷启动才淘汰，不在翻历史时主动删除刚载入的条目。 */
export async function pruneConversation(ctx: VaultContext, convId: string): Promise<number> {
  const count = await withVaultWrite(ctx, async (lease) => {
    const rows = await listMessagesDesc(ctx, convId, 0, Number.MAX_SAFE_INTEGER);
    const removed = rows.slice(0, Math.max(0, rows.length - RETENTION_PER_CONV));
    if (!removed.length) return 0;
    const key = `retention:${convId}`;
    const old = await readProtectedRow<number>(ctx, "meta", key);
    const floor = Math.max(await getRetentionFloor(ctx, convId), removed[removed.length - 1].seq);
    const writes = await prepareMessageDeletes(
      lease,
      removed.map((row) => row.id),
    );
    writes.push(
      await prepareVaultWrite(ctx, { store: "meta", key, index: {} }, floor, old?.revision ?? null),
    );
    await commitVaultBatch(lease, writes);
    return removed.length;
  });
  await drainMediaCleanup(ctx);
  return count;
}
