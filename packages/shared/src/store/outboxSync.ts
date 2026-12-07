/** 发送队列、确认与原生附件的受保护提交；outbox 是唯一持久重发来源。 */
import {
  listOutbox,
  getMessage,
  expireOutbox,
  listMeta,
  prepareOutboxWrite,
  prepareOutboxDelete,
  type OutboxRow,
} from "../localdb";
import { encryptFor, type SendIntent } from "../crypto/e2eeManager";
import { preparePersistedMessages } from "./messageLocalSync";
import { getNativeVaultProvider } from "../vault/nativeProvider";
import { createVaultId } from "../vault/codec";
import { getVaultFileStorage, stageVaultFile, readVaultFile } from "../vault/chunks";
import { assertVaultCurrent } from "../vault/runtime";
import {
  commitVaultBatch,
  prepareVaultDelete,
  prepareVaultWrite,
  readVaultRow,
  renewVaultLease,
  withVaultWrite,
} from "../vault/writer";
import {
  VaultError,
  type ChunkManifest,
  type PreparedWrite,
  type VaultContext,
  type VaultFileRef,
  type VaultLease,
} from "../vault/types";
import type { ChatMessage } from "./messageStore";
import { prepareDraftAck } from "../localdb/composerDrafts";

/** 原生草稿只保存认证 manifest 引用，Web 附件继续使用现有内存来源。 */
type UploadDraft = ChatMessage & { vaultFile?: ChunkManifest };
type ClaimedOutbox = OutboxRow & {
  sendClaim?: { owner: string; fence: number; expiresAt: number };
};
type StagedFile = {
  clientMsgId: string;
  conversationId: string;
  fileName: string;
  mime: string;
  fileRef: VaultFileRef;
  state: "writing" | "ready" | "cleanup";
  manifest?: ChunkManifest;
};
const SEND_LEASE_MS = 15_000;

/** 文本和附件草稿均去掉瞬态 URL，重启后显式显示 failed。 */
function draftOf(message: UploadDraft): UploadDraft {
  return {
    ...message,
    seq: undefined,
    status: "failed",
    file: message.file ? { ...message.file, localUrl: undefined } : undefined,
    image: message.image ? { ...message.image, localUrl: undefined } : undefined,
    voice: message.voice ? { ...message.voice, localUrl: undefined } : undefined,
    video: message.video ? { ...message.video, localUrl: undefined } : undefined,
  };
}

function fileAddress(clientMsgId: string) {
  return { store: "meta" as const, key: `outbox-file:${clientMsgId}`, index: {} };
}

/** 文件代次及归属来自认证记录；文件名不参与路径构造。 */
function checkedFile(value: unknown, clientMsgId?: string): StagedFile {
  if (!value || typeof value !== "object") throw new VaultError("corrupt");
  const row = value as StagedFile;
  if (
    typeof row.clientMsgId !== "string" ||
    !row.clientMsgId ||
    (clientMsgId !== undefined && row.clientMsgId !== clientMsgId) ||
    typeof row.conversationId !== "string" ||
    !row.conversationId ||
    typeof row.fileName !== "string" ||
    typeof row.mime !== "string" ||
    !["writing", "ready", "cleanup"].includes(row.state) ||
    !row.fileRef ||
    !/^[a-f0-9]{32}$/.test(row.fileRef.fileId) ||
    !/^[a-f0-9]{32}$/.test(row.fileRef.generation)
  )
    throw new VaultError("corrupt");
  if (
    row.manifest &&
    (row.manifest.fileId !== row.fileRef.fileId ||
      row.manifest.generation !== row.fileRef.generation)
  )
    throw new VaultError("corrupt");
  if (row.state === "ready" && !row.manifest) throw new VaultError("corrupt");
  return row;
}

/** 发送前一次提交精确 payload、草稿、预览和传输状态；不重复取得写租约。 */
export function enqueueSend(intent: SendIntent): Promise<SendIntent["payload"]> {
  return encryptFor(intent);
}

/** 在现有租约中只准备附件清理意图，必须与对应 ACK/删除同批提交。 */
async function prepareFileCleanup(
  lease: VaultLease,
  clientMsgId: string,
): Promise<PreparedWrite | null> {
  const address = fileAddress(clientMsgId);
  const row = await readVaultRow(lease.context, address);
  if (row) {
    const value = checkedFile(row.value, clientMsgId);
    return prepareVaultWrite(lease.context, address, { ...value, state: "cleanup" }, row.revision);
  }
  const pending = (await listOutbox(lease.context)).find((r) => r.clientMsgId === clientMsgId);
  const draft = pending?.draft as UploadDraft | undefined;
  const file = draft?.vaultFile ?? pending?.vaultFile;
  if (!pending || !file) return null;
  const value: StagedFile = {
    clientMsgId,
    conversationId: pending.conversationId,
    fileName:
      draft?.file?.name ??
      draft?.video?.name ??
      (draft?.kind === "voice" ? STAGED_VOICE_NAME : STAGED_IMAGE_NAME),
    mime: draft?.uploadMimeType ?? "application/octet-stream",
    fileRef: file,
    manifest: file,
    state: "cleanup",
  };
  return prepareVaultWrite(lease.context, address, checkedFile(value, clientMsgId), null);
}

/** ACK 的正文、预览、出队和文件清理意图同批；重复 ACK 仍保留确认正文。 */
export async function settleSend(
  ctx: VaultContext,
  clientMsgId: string,
  confirmed: ChatMessage,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const pending = (await listOutbox(ctx)).find((r) => r.clientMsgId === clientMsgId);
    if (pending && pending.conversationId !== confirmed.conversationId)
      throw new VaultError("conflict");
    const stored = await getMessage(ctx, confirmed.id);
    const sameStored =
      stored &&
      stored.conversationId === confirmed.conversationId &&
      stored.seq === confirmed.seq &&
      (stored.dto as ChatMessage).senderId === confirmed.senderId;
    const draft = (pending?.draft ?? (sameStored ? stored.dto : undefined)) as
      | UploadDraft
      | undefined;
    const complete =
      draft && !confirmed.recalled
        ? {
            ...draft,
            ...confirmed,
            clientMsgId,
            text: confirmed.text ?? draft.text,
            transport: confirmed.transport ?? draft.transport,
            availability: confirmed.availability ?? draft.availability,
          }
        : { ...confirmed, clientMsgId };
    const writes = await preparePersistedMessages(lease, confirmed.conversationId, [complete]);
    const removal = await prepareOutboxDelete(lease, clientMsgId);
    if (removal) writes.push(removal);
    if (pending && draft?.kind === "text") {
      const draftAck = await prepareDraftAck(lease, confirmed.conversationId, clientMsgId);
      if (draftAck) writes.push(draftAck);
    }
    const cleanup = await prepareFileCleanup(lease, clientMsgId);
    if (cleanup) writes.push(cleanup);
    // ACK与发送准备可竞争；已确认意图不能被迟到enqueue重新建成待发。
    const address = { store: "meta" as const, key: `acknowledged:${clientMsgId}`, index: {} };
    const acknowledged = await readVaultRow<{ messageId: string; conversationId: string }>(
      ctx,
      address,
    );
    if (
      acknowledged &&
      (acknowledged.value.messageId !== confirmed.id ||
        acknowledged.value.conversationId !== confirmed.conversationId)
    )
      throw new VaultError("conflict");
    writes.push(
      await prepareVaultWrite(
        ctx,
        address,
        { messageId: confirmed.id, conversationId: confirmed.conversationId },
        acknowledged?.revision ?? null,
      ),
    );
    await commitVaultBatch(lease, writes);
  });
  await drainOutboxFileCleanup(ctx, clientMsgId);
}

/** 串行 fenced 领取已存帧，持久领取后才发送；失败停止本轮，绝不重算密文。 */
export async function flushOutbox(
  ctx: VaultContext,
  send: (payload: unknown) => boolean,
): Promise<{ sent: number; left: number }> {
  await expireOutbox(ctx, Date.now());
  const rows = (await listOutbox(ctx)).filter((r) => r.status !== "expired" && r.payload !== null);
  let sent = 0;
  for (const candidate of rows) {
    const outcome = await withVaultWrite(ctx, async (lease) => {
      const current = (await listOutbox(ctx)).find(
        (r) => r.clientMsgId === candidate.clientMsgId,
      ) as ClaimedOutbox | undefined;
      if (!current || current.payload === null || current.status === "expired") return "skip";
      if (current.sendClaim && current.sendClaim.expiresAt > Date.now()) return "skip";
      if (
        await readVaultRow(ctx, {
          store: "meta",
          key: `revoked-conversation:${current.conversationId}`,
          index: {},
        })
      )
        return "skip";
      const claimed: ClaimedOutbox = {
        ...current,
        status: "sending",
        attempts: current.attempts + 1,
        sendClaim: {
          owner: lease.owner,
          fence: lease.fence,
          expiresAt: Date.now() + SEND_LEASE_MS,
        },
      };
      await commitVaultBatch(lease, [await prepareOutboxWrite(lease, claimed)]);
      // 跨标签锁定/换号也须在网络副作用之前查持久 fence。
      await renewVaultLease(lease);
      assertVaultCurrent(ctx);
      if (send(claimed.payload)) return "sent";
      const failed: ClaimedOutbox = { ...claimed, status: "failed", sendClaim: undefined };
      await commitVaultBatch(lease, [await prepareOutboxWrite(lease, failed)]);
      return "stop";
    });
    if (outcome === "sent") sent++;
    if (outcome === "stop") break;
  }
  return { sent, left: rows.length - sent };
}

/** 冷启动恢复受保护草稿，不把只剩密文的旧行伪装为空文本。 */
export async function restoreOutbox(ctx: VaultContext): Promise<ChatMessage[]> {
  const rows = await listOutbox(ctx);
  return rows.flatMap((row): ChatMessage[] => {
    const draft = row.draft as UploadDraft | undefined;
    if (draft)
      return [
        {
          ...draftOf({ ...draft, vaultFile: draft.vaultFile ?? row.vaultFile }),
          id: row.clientMsgId,
          clientMsgId: row.clientMsgId,
          conversationId: row.conversationId,
        },
      ];
    const payload = row.payload as { content?: { type?: string; text?: string } } | null;
    if (payload?.content?.type !== "text" || typeof payload.content.text !== "string") return [];
    return [
      {
        id: row.clientMsgId,
        clientMsgId: row.clientMsgId,
        conversationId: row.conversationId,
        kind: "text",
        isSelf: true,
        text: payload.content.text,
        time: "",
        status: "failed",
      },
    ];
  });
}

/** 图片压缩后的原生草稿名，仅保存在密封资料中。 */
export const STAGED_IMAGE_NAME = "img";
/** 语音原生草稿名，保留原上传 MIME。 */
export const STAGED_VOICE_NAME = "voice.webm";

/** 先持久 writing 意图，再写认证分块，最后同批发布可恢复 draft 与 ready 引用。 */
export async function stageOutboxFile(
  ctx: VaultContext,
  clientMsgId: string,
  bytes: Uint8Array,
  fileName: string,
  mime: string,
  message?: ChatMessage,
): Promise<void> {
  await readVaultRow(ctx, { store: "meta", key: "lifecycle", index: {} });
  if (!getNativeVaultProvider()) return;
  if (!message || message.conversationId === "" || !(bytes instanceof Uint8Array))
    throw new VaultError("corrupt");
  const address = fileAddress(clientMsgId);
  const file = { fileId: createVaultId(), generation: createVaultId() };
  const intent: StagedFile = {
    clientMsgId,
    conversationId: message.conversationId,
    fileName,
    mime,
    fileRef: file,
    state: "writing",
  };
  await withVaultWrite(ctx, async (lease) => {
    const pending = (await listOutbox(ctx)).find((r) => r.clientMsgId === clientMsgId);
    if (pending && pending.payload !== null) throw new VaultError("conflict");
    const prior = await readVaultRow(ctx, address);
    if (prior) {
      const previous = checkedFile(prior.value, clientMsgId);
      if (previous.state === "ready") {
        const saved = await readVaultFile(ctx, previous.manifest!);
        try {
          if (
            previous.fileName !== fileName ||
            previous.mime !== mime ||
            saved.length !== bytes.length ||
            !saved.every((b, i) => b === bytes[i])
          )
            throw new VaultError("conflict");
          return;
        } finally {
          saved.fill(0);
        }
      }
      // 中断的旧代次先清理，不能覆盖唯一清理记录后留下不可追踪副本。
      await renewVaultLease(lease);
      await getVaultFileStorage().remove(ctx, previous.fileRef);
      await renewVaultLease(lease);
    }
    await commitVaultBatch(lease, [
      await prepareVaultWrite(ctx, address, intent, prior?.revision ?? null),
    ]);
    const manifest = await stageVaultFile(ctx, file, bytes);
    const verified = await readVaultFile(ctx, manifest);
    verified.fill(0);
    const current = await readVaultRow(ctx, address);
    if (!current) throw new VaultError("conflict");
    const value = checkedFile(current.value, clientMsgId);
    if (
      value.state !== "writing" ||
      value.fileRef.fileId !== file.fileId ||
      value.fileRef.generation !== file.generation
    )
      throw new VaultError("conflict");
    const draft: UploadDraft = {
      ...draftOf(message),
      clientMsgId,
      uploadMimeType: mime,
      vaultFile: manifest,
    };
    await commitVaultBatch(lease, [
      await prepareOutboxWrite(lease, {
        clientMsgId,
        conversationId: message.conversationId,
        payload: null,
        draft,
        vaultFile: manifest,
        createdAt: pending?.createdAt ?? message.createdAtMs ?? Date.now(),
        status: "pending",
        attempts: pending?.attempts ?? 0,
      }),
      await prepareVaultWrite(
        ctx,
        address,
        { ...intent, state: "ready", manifest },
        current.revision,
      ),
    ]);
  });
}

/** 只能从认证草稿的 manifest 读全文件；任何损坏都禁止回落旧平铺文件。 */
export async function readStagedOutboxFile(
  ctx: VaultContext,
  clientMsgId: string,
  fileName: string,
): Promise<Uint8Array> {
  const row = (await listOutbox(ctx)).find((r) => r.clientMsgId === clientMsgId);
  const draft = row?.draft as UploadDraft | undefined;
  const record = await readVaultRow(ctx, fileAddress(clientMsgId));
  const manifest = draft?.vaultFile ?? row?.vaultFile;
  if (!manifest || !draft || !row) throw new VaultError("unavailable");
  if (record) {
    const value = checkedFile(record.value, clientMsgId);
    if (
      value.state !== "ready" ||
      value.fileName !== fileName ||
      value.conversationId !== row.conversationId ||
      JSON.stringify(manifest) !== JSON.stringify(value.manifest)
    )
      throw new VaultError("corrupt");
  } else {
    // 迁移完成的旧出站副本已密封在行内，不要求新journal，也不能回落旧平铺文件。
    const expectedName =
      draft.file?.name ??
      draft.video?.name ??
      (draft.kind === "voice" ? STAGED_VOICE_NAME : STAGED_IMAGE_NAME);
    if (fileName !== expectedName) throw new VaultError("corrupt");
  }
  return readVaultFile(ctx, manifest);
}

/** 显式清理只处理已认证的自有代次，失败保留清理意图供下次重试。 */
export async function clearStagedOutboxFile(
  ctx: VaultContext,
  clientMsgId: string,
  _fileName: string,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    const cleanup = await prepareFileCleanup(lease, clientMsgId);
    if (cleanup) await commitVaultBatch(lease, [cleanup]);
  });
  await drainOutboxFileCleanup(ctx, clientMsgId);
}

/** 成员访问撤销复用现有租约，同时撤销待发帧并登记附件清理。 */
export async function prepareForgetOutbox(
  lease: VaultLease,
  conversationIds: readonly string[],
): Promise<PreparedWrite[]> {
  const ctx = lease.context;
  const ids = new Set(conversationIds);
  const writes: PreparedWrite[] = [];
  const cleanupIds = new Set<string>();
  for (const row of await listOutbox(ctx)) {
    if (!ids.has(row.conversationId)) continue;
    const deletion = await prepareOutboxDelete(lease, row.clientMsgId);
    if (deletion) writes.push(deletion);
    cleanupIds.add(row.clientMsgId);
  }
  for (const row of await listMeta(ctx, "outbox-file:")) {
    const file = checkedFile(row.value);
    if (ids.has(file.conversationId)) cleanupIds.add(file.clientMsgId);
  }
  for (const id of cleanupIds) {
    const cleanup = await prepareFileCleanup(lease, id);
    if (cleanup) writes.push(cleanup);
  }
  return writes;
}

/** ACK 已成功时副本删除失败不回退发送；journal 保留，后续解锁/重连可重试。 */
export async function drainOutboxFileCleanup(
  ctx: VaultContext,
  clientMsgId?: string,
): Promise<number> {
  let removed = clientMsgId === undefined ? await drainLifecycleFiles(ctx) : 0;
  const entries =
    clientMsgId === undefined
      ? await listMeta(ctx, "outbox-file:")
      : [
          {
            key: fileAddress(clientMsgId).key,
            value: (await readVaultRow(ctx, fileAddress(clientMsgId)))?.value,
          },
        ];
  for (const entry of entries) {
    if (entry.value === undefined) continue;
    const candidate = checkedFile(entry.value);
    if (candidate.state === "ready") continue;
    const done = await withVaultWrite(ctx, async (lease) => {
      const address = fileAddress(candidate.clientMsgId);
      const current = await readVaultRow(ctx, address);
      if (!current) return false;
      const value = checkedFile(current.value, candidate.clientMsgId);
      if (
        value.state === "ready" ||
        value.fileRef.generation !== candidate.fileRef.generation ||
        value.fileRef.fileId !== candidate.fileRef.fileId
      )
        return false;
      await renewVaultLease(lease);
      try {
        await getVaultFileStorage().remove(ctx, value.fileRef);
      } catch {
        // 文件清理是已提交 ACK 的后续工作，记录仍在，下一次 drain 会重试。
        return false;
      }
      await renewVaultLease(lease);
      await commitVaultBatch(lease, [await prepareVaultDelete(ctx, address, current.revision)]);
      return true;
    });
    if (done) removed++;
  }
  return removed;
}

/** 生命周期清理记录与清内容同批产生；重开后只能删除其中认证过的旧代次。 */
async function drainLifecycleFiles(ctx: VaultContext): Promise<number> {
  const address = { store: "meta" as const, key: "cleanup", index: {} };
  const initial = await readVaultRow<{ files: VaultFileRef[] }>(ctx, address);
  if (!initial) return 0;
  if (!initial.value || !Array.isArray(initial.value.files)) throw new VaultError("corrupt");
  let removed = 0;
  for (const file of initial.value.files) {
    if (
      !file ||
      typeof file.fileId !== "string" ||
      typeof file.generation !== "string" ||
      !/^[a-f0-9]{32}$/.test(file.fileId) ||
      !/^[a-f0-9]{32}$/.test(file.generation)
    )
      throw new VaultError("corrupt");
    const done = await withVaultWrite(ctx, async (lease) => {
      const current = await readVaultRow<{ files: VaultFileRef[] }>(ctx, address);
      if (!current) return false;
      if (!Array.isArray(current.value?.files)) throw new VaultError("corrupt");
      if (
        !current.value.files.some(
          (f) => f.fileId === file.fileId && f.generation === file.generation,
        )
      )
        return false;
      await renewVaultLease(lease);
      try {
        await getVaultFileStorage().remove(ctx, file);
      } catch {
        return false; // 已撤销内容，清理记录保留供下次重试，不复活原内容。
      }
      await renewVaultLease(lease);
      const files = current.value.files.filter(
        (f) => f.fileId !== file.fileId || f.generation !== file.generation,
      );
      await commitVaultBatch(lease, [
        files.length
          ? await prepareVaultWrite(ctx, address, { files }, current.revision)
          : await prepareVaultDelete(ctx, address, current.revision),
      ]);
      return true;
    });
    if (done) removed++;
  }
  if (!initial.value.files.length) {
    await withVaultWrite(ctx, async (lease) => {
      const current = await readVaultRow<{ files: VaultFileRef[] }>(ctx, address);
      if (current && Array.isArray(current.value.files) && !current.value.files.length)
        await commitVaultBatch(lease, [await prepareVaultDelete(ctx, address, current.revision)]);
    });
  }
  return removed;
}

/**
 * 从字节魔数嗅探图片 MIME（发送时落盘的副本只存了字节，mime 没有单独落）。
 *
 * 覆盖 sendImage 实际可能产生的全部类型：compressImage 只产出 jpeg/png
 * （gif 原样透传），其余按 filenameForBlob 的默认口径回 image/jpeg。
 */
export function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length < 4) return "image/jpeg";
  // JPEG：FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // PNG：89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  // GIF：GIF8（87a / 89a 两个版本）
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  // WEBP：RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes.length >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  return "image/jpeg";
}
