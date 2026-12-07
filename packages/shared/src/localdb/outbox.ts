/** 待发精确载荷和草稿均加密存储，确认与出队属于同一提交。 */
import { jsonProjection, readProtectedRow, readProtectedRows } from "./db";
import type { OutboxRow, OutboxStatus, LocalMessageRow } from "./types";
import { VaultError, type PreparedWrite, type VaultContext, type VaultLease } from "../vault/types";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  withVaultWrite,
} from "../vault/writer";
import { prepareMessageWrite } from "./messages";
import { prepareConversationPreview } from "./conversations";
import type { ChatMessage } from "../store/messageStore";

/** 超期只改状态，不删除用户可见的失败草稿。 */
export const OUTBOX_EXPIRE_MS = 24 * 3600 * 1000;
/** 认证读取精确出站行，缺行才返回null。 */
export async function getOutbox(ctx: VaultContext, clientMsgId: string): Promise<OutboxRow | null> {
  return (await readProtectedRow<OutboxRow>(ctx, "outbox", clientMsgId))?.value ?? null;
}
/** 准备出站封套，不内部commit，以便与棘轮/预览同批。 */
export async function prepareOutboxWrite(
  lease: VaultLease,
  row: OutboxRow,
): Promise<PreparedWrite> {
  if (
    !row.clientMsgId ||
    !row.conversationId ||
    !Number.isSafeInteger(row.createdAt) ||
    row.createdAt < 0
  )
    throw new VaultError("corrupt");
  const old = await readProtectedRow(lease.context, "outbox", row.clientMsgId);
  return prepareVaultWrite(
    lease.context,
    { store: "outbox", key: row.clientMsgId, index: { createdAt: row.createdAt } },
    jsonProjection(row),
    old?.revision ?? null,
  );
}
/** 只准备当前已认证的出队写集合，缺行幂等。 */
export async function prepareOutboxDelete(
  lease: VaultLease,
  id: string,
): Promise<PreparedWrite | null> {
  const old = await readProtectedRow<OutboxRow>(lease.context, "outbox", id);
  return old
    ? prepareVaultDelete(
        lease.context,
        { store: "outbox", key: id, index: { createdAt: old.value.createdAt } },
        old.revision,
      )
    : null;
}
/** 单独入队也需完整认证提交，失败向上传递。 */
export async function enqueueOutbox(ctx: VaultContext, row: OutboxRow): Promise<void> {
  await withVaultWrite(ctx, async (lease) =>
    commitVaultBatch(lease, [await prepareOutboxWrite(lease, row)]),
  );
}
/** 出站按原创建时间串行恢复，不自动补发payload=null的附件草稿。 */
export async function listOutbox(ctx: VaultContext, convId?: string): Promise<OutboxRow[]> {
  const rows = await readProtectedRows<OutboxRow>(ctx, "outbox", { index: "by_created" });
  return convId === undefined ? rows : rows.filter((row) => row.conversationId === convId);
}
/** 状态和尝试次数在同一租约中更新。 */
export async function markOutbox(
  ctx: VaultContext,
  id: string,
  status: OutboxStatus,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const old = await getOutbox(ctx, id);
    if (old)
      await commitVaultBatch(lease, [
        await prepareOutboxWrite(lease, { ...old, status, attempts: old.attempts + 1 }),
      ]);
  });
}
/** 消息、出队与预览一次提交；磁盘副本清理由外层的持久任务组织。 */
export async function settleOutbox(
  ctx: VaultContext,
  id: string,
  confirmed: LocalMessageRow,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const writes = [await prepareMessageWrite(lease, confirmed)];
    const deletion = await prepareOutboxDelete(lease, id);
    if (deletion) writes.push(deletion);
    const preview = await prepareConversationPreview(lease, [confirmed.dto as ChatMessage]);
    if (preview) writes.push(preview);
    await commitVaultBatch(lease, writes);
  });
}
/** 24小时过期保持草稿和原始payload，不删除也不重加密。 */
export async function expireOutbox(ctx: VaultContext, nowMs: number): Promise<number> {
  return withVaultWrite(ctx, async (lease) => {
    const stale = (await listOutbox(ctx)).filter(
      (row) =>
        (row.status === "pending" || row.status === "failed") &&
        nowMs - row.createdAt > OUTBOX_EXPIRE_MS,
    );
    if (stale.length)
      await commitVaultBatch(
        lease,
        await Promise.all(
          stale.map((row) => prepareOutboxWrite(lease, { ...row, status: "expired" })),
        ),
      );
    return stale.length;
  });
}
/** 明确丢弃当前草稿，附件清理任务由同步层同时准备。 */
export async function dropOutbox(ctx: VaultContext, id: string): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const deletion = await prepareOutboxDelete(lease, id);
    if (deletion) await commitVaultBatch(lease, [deletion]);
  });
}
