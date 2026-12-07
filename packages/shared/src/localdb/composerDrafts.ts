import type { DraftSnapshot, DraftVersion } from "../api/drafts";
import { createVaultId } from "../vault/codec";
import { jsonProjection } from "./db";
import type { PreparedWrite, VaultContext, VaultLease } from "../vault/types";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../vault/writer";

/** 只扫描本地输入草稿，不与待发消息正文共用记录。 */
export const COMPOSER_DRAFT_PREFIX = "composer-draft:";

/** 未与服务端确认的文本和起始版本。多个标签下按编辑者保留候选。 */
export interface DraftEdit {
  id: string;
  owner: string;
  text: string;
  base?: DraftVersion;
}

/** 发送时捕获的本地编辑和云版本，用于条件消费。 */
export interface DraftSendToken {
  editId?: string;
  owner?: string;
  version?: DraftVersion;
}

/** 已交给待发队列的草稿，只有收到消息确认后才能清除匹配的云版本。 */
export interface DraftSend extends DraftSendToken {
  clientMsgId: string;
  acknowledged?: boolean;
}

/** 输入、云快照和待清意图全部用同一个受保护行保存。 */
export interface ComposerDraft {
  snapshot?: DraftSnapshot;
  edits: DraftEdit[];
  sends: DraftSend[];
}

const EMPTY: ComposerDraft = { edits: [], sends: [] };
const address = (id: string) => ({
  store: "meta" as const,
  key: COMPOSER_DRAFT_PREFIX + id,
  index: {},
});

/** 使用已支持旧 WebView 的随机字节生成服务端可接受的操作 UUID。 */
export function newDraftMutationId(): string {
  const hex = createVaultId();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/** 成员代次和修订号均相同才可覆盖。 */
export function sameDraftVersion(left?: DraftVersion, right?: DraftVersion): boolean {
  return !!left && !!right && left.memberId === right.memberId && left.revision === right.revision;
}

/** 从快照中提取不含正文的版本游标。 */
export function draftVersion(snapshot?: DraftSnapshot): DraftVersion | undefined {
  return snapshot && { memberId: snapshot.memberId, revision: snapshot.revision };
}

/** 原稿来自已见版本，或发出时匹配当前仍在途的本机草稿写入。 */
export function matchesSentDraft(send: DraftSendToken, snapshot?: DraftSnapshot): boolean {
  return (
    !!snapshot &&
    (sameDraftVersion(send.version, snapshot) ||
      (!!send.editId && send.editId === snapshot.mutationId))
  );
}

/** 同一标签优先续写自己的候选，新连接可恢复最近的未确认输入。 */
export function activeDraftEdit(row: ComposerDraft, owner: string): DraftEdit | undefined {
  return row.edits.find((edit) => edit.owner === owner) ?? row.edits[row.edits.length - 1];
}

/** 远端版本在发送之后的确认窗口内不回填已消费的原稿。 */
export function draftText(row: ComposerDraft, owner: string): string {
  return (
    activeDraftEdit(row, owner)?.text ??
    (row.sends.some((send) => matchesSentDraft(send, row.snapshot))
      ? ""
      : (row.snapshot?.text ?? ""))
  );
}

/** 只合并同代次的更新版本。云资格取消时保留已在本机显示的草稿。 */
export function mergeDraftSnapshot(row: ComposerDraft, snapshot: DraftSnapshot): ComposerDraft {
  if (snapshot.memberId === row.snapshot?.memberId && snapshot.revision < row.snapshot.revision)
    return row;
  const local = row.edits.filter((edit) => edit.id !== snapshot.mutationId);
  if (!snapshot.cloudAllowed && local.length === 0) {
    const retained = draftText(row, "");
    if (retained) local.push({ id: newDraftMutationId(), owner: "", text: retained });
  }
  return { snapshot, edits: local, sends: snapshot.cloudAllowed ? row.sends : [] };
}

/** 从保险库读取当前会话的已认证输入状态。 */
export async function readComposerDraft(ctx: VaultContext, id: string): Promise<ComposerDraft> {
  return (await readVaultRow<ComposerDraft>(ctx, address(id)))?.value ?? EMPTY;
}

/** 在既有写租约内准备条件变更，供独立写入与待发队列事务共享。 */
async function prepareChange(
  lease: VaultLease,
  id: string,
  change: (row: ComposerDraft) => ComposerDraft,
): Promise<{ row: ComposerDraft; write?: PreparedWrite }> {
  const key = address(id);
  const current = await readVaultRow<ComposerDraft>(lease.context, key);
  const previous = current?.value ?? EMPTY;
  const next = change(previous);
  if (next === previous) return { row: previous };
  // 封装协议允许缺省属性，但保险库只接受规范化 JSON。
  const row = jsonProjection(next);
  const write = await prepareVaultWrite(lease.context, key, row, current?.revision ?? null);
  return { row, write };
}

/** 串行写入单个会话的输入记录；云网络操作在租约之外执行。 */
export function updateComposerDraft(
  ctx: VaultContext,
  id: string,
  change: (row: ComposerDraft) => ComposerDraft,
): Promise<ComposerDraft> {
  return withVaultWrite(ctx, async (lease) => {
    const { row, write } = await prepareChange(lease, id, change);
    if (write) await commitVaultBatch(lease, [write]);
    return row;
  });
}

/** 在待发消息提交的同一事务中收起原稿与登记后续清除意图。 */
export async function prepareDraftSend(
  lease: VaultLease,
  id: string,
  clientMsgId: string,
  token: DraftSendToken,
): Promise<PreparedWrite | undefined> {
  const { write } = await prepareChange(lease, id, (row) => {
    const edits = row.edits.filter((edit) => edit.id !== token.editId);
    // 点击后若上行先完成，本地候选已被合并，但同一操作仍可由云端操作 ID 识别。
    if (edits.length === row.edits.length && !matchesSentDraft(token, row.snapshot)) return row;
    return {
      ...row,
      edits,
      sends: row.snapshot?.cloudAllowed ? [...row.sends, { ...token, clientMsgId }] : row.sends,
    };
  });
  return write;
}

/** 确认必须关联本机的 clientMsgId，其他设备的新稿不受旧 ACK 影响。 */
export async function prepareDraftAck(
  lease: VaultLease,
  id: string,
  clientMsgId: string,
): Promise<PreparedWrite | undefined> {
  const { write } = await prepareChange(lease, id, (row) => {
    if (!row.sends.some((send) => send.clientMsgId === clientMsgId && !send.acknowledged))
      return row;
    return {
      ...row,
      sends: row.sends.map((send) =>
        send.clientMsgId === clientMsgId ? { ...send, acknowledged: true } : send,
      ),
    };
  });
  return write;
}
