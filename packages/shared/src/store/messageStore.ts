/**
 * 消息状态管理 Store
 *
 * @description
 * 管理每个会话内的消息流。消息按会话 ID 分桶存储（messagesByConv），
 * 支持文本 / 图片 / 文件 / 语音 / 视频 / 系统消息，以及 IM 的完整状态机：
 *
 *   sending（发送中）→ sent（已送达）→ read（已读）
 *                    ↘ failed（失败，可点击重试）
 *
 * 数据来源分两种模式（由 useChatBootstrap 决定）：
 * - 真实模式：REST 拉历史（loadHistory/loadMore），WebSocket 收发
 *   （sendText → message.send，ack/receive/read/typing 帧驱动状态）
 * - Mock 模式：setMockMode(true) 后 sendText 走 setTimeout 模拟回执，
 *   demo 数据由 mocks/demoData.ts 注入
 */
import { create } from "zustand";
import i18n from "@yuanchat/design-system/i18n";
import {
  fetchMessages,
  dateKeyOf,
  formatFileMeta,
  formatMessageTime,
  pseudoWave,
} from "../api/chat";
import { compressImage, extractVideoMeta, getUploadUrl, uploadToTicket } from "../api/files";
import type { VideoMeta } from "../api/files";
import { ApiError } from "../api/client";
import { asServerMessageId, chatSocket } from "../ws/chatSocket";
import type { ClientFrames } from "../ws/chatSocket";
import { type E2EEContent } from "../crypto/e2eeManager";
import type { DraftSendToken } from "../localdb/composerDrafts";
import { changeComposerDraft, reloadComposerDraft, waitComposerDraftWrite } from "./draftStore";
import type { ChunkManifest, VaultContext } from "../vault/types";
import { currentVault, assertVaultCurrent } from "../vault/runtime";
import { readVaultRow } from "../vault/writer";
import { LIFECYCLE_ADDRESS } from "../vault/db";
import { mergeHistoryMessage } from "../vault/history";
import { getMessage } from "../localdb/messages";
import { getOutbox } from "../localdb/outbox";
import { reportVaultFailure } from "./localStoreLifecycle";
import { useConversationStore } from "./conversationStore";
import {
  persistHistoryPage as commitHistoryPage,
  hydrateMessages,
  replayRecall,
  replayEdit,
  replayClear,
} from "./messageLocalSync";
import {
  enqueueSend,
  readStagedOutboxFile,
  settleSend,
  sniffImageMime,
  stageOutboxFile,
  STAGED_IMAGE_NAME,
  STAGED_VOICE_NAME,
} from "./outboxSync";
import { showToast } from "./toastStore";

/** 消息在气泡里呈现的内容类别 */
export type ChatMessageKind = "text" | "image" | "file" | "voice" | "system" | "sticker" | "video";

/** 发送状态机（仅自己发出的消息有意义） */
export type ChatMessageStatus = "sending" | "sent" | "read" | "failed";

/** 被引用消息的摘要（嵌在气泡内的 quote 块） */
export interface QuoteRef {
  /** 被引用消息的服务端 ID（点击时可 emit scroll 到源消息） */
  messageId?: string;
  senderName: string;
  excerpt: string;
}

/** @提及目标（Composer 收集，随 message.send 提交给后端） */
export interface MentionRef {
  /** 用户 ID */
  id: string;
  /** 昵称（渲染 token 用，接收端只需重新 lookup） */
  name: string;
}

/** 表情回应聚合项，如 👍 x2 */
export interface Reaction {
  emoji: string;
  count: number;
  /** 我是否参与了该回应（高亮显示） */
  mine?: boolean;
}

/** 文件消息载荷 */
export interface FilePayload {
  name: string;
  /** 展示用大小文案，如 "3.2 MB" */
  size: string;
  /** 扩展名标签，如 "PDF" */
  ext: string;
  /** 对象存储 key，收到/确认后据此签下载 URL */
  key?: string;
  /** 本地 blob URL，上传期间保留供失败重试 */
  localUrl?: string;
}

/** 语音消息载荷 */
export interface VoicePayload {
  /** 时长（秒） */
  seconds: number;
  /** 波形采样高度（px 值数组，仅供展示） */
  wave: number[];
  /** 对象存储 key，播放时据此签下载 URL */
  key?: string;
  /** 本地 blob URL，上传期间保留供重试/即时回放 */
  localUrl?: string;
}

/** 视频消息载荷（服务端不转码：时长/宽高/缩略图全部由客户端产出并落库） */
export interface VideoPayload {
  /** 时长（秒） */
  duration: number;
  /** 像素尺寸（气泡等比占位，防 CLS；乐观插入时为 0，回填后为真实值） */
  width: number;
  height: number;
  /** 视频对象存储 key，播放时据此签下载 URL */
  key?: string;
  /** 缩略图对象 key（气泡 poster，不随消息流下载原视频） */
  thumbKey?: string;
  /** 展示用大小文案，如 "3.2 MB" */
  size?: string;
  /** 原始文件名 */
  name?: string;
  /** 本地 blob URL，上传期间即可预览播放，也供失败重试取回字节 */
  localUrl?: string;
}

/** 聊天消息（UI 层结构，与后端 Message 实体分离，由 api/chat.ts 映射） */
export interface ChatMessage {
  id: string;
  conversationId: string;
  kind: ChatMessageKind;
  /** 本地结构化传输来源，不作为新字段发送给服务器。 */
  transport?: "plain" | "e2ee" | "legacy-unknown";
  /** 真实正文的可用性；提示文案由界面翻译，不能保存成正文。 */
  availability?: "decrypted" | "unavailable";
  /** 尚未成功解密的原传输内容，随受保护投影保存以便同一接收链处理。 */
  encryptedContent?: E2EEContent;
  /** 已认证的本地附件副本；文件名和随机代次只在受保护草稿中保存。 */
  vaultFile?: ChunkManifest;
  /** 本地附件的上传 MIME，随出站草稿保留，重试从磁盘重建时使用。 */
  uploadMimeType?: string;
  /** 是否自己发送（决定气泡左右与配色） */
  isSelf: boolean;
  /** 发送者昵称（群聊接收方气泡上方显示） */
  senderName?: string;
  /** 发送者用户 ID（点头像查看资料用；本地乐观条目不带，自己的资料走设置页） */
  senderId?: string;
  /** 当前资料未知时使用的发送者头像快照；null 表示未设置头像。 */
  senderAvatarUrl?: string | null;
  /** 文本内容（text / system 消息） */
  text?: string;
  /**
   * 图片消息载荷：width/height 为像素尺寸（气泡等比占位，防加载抖动）。
   * - key：对象存储 key，收到/确认后据此签下载 URL 渲染
   * - localUrl：本地 blob URL，上传期间直接预览（确认后可继续沿用，避免闪烁）
   */
  image?: { width: number; height: number; key?: string; localUrl?: string };
  file?: FilePayload;
  voice?: VoicePayload;
  video?: VideoPayload;
  /**
   * 贴纸消息载荷：width/height 为像素尺寸（固定小尺寸渲染）。
   * - stickerId：贴纸 ID（关联 stickers 表）
   * - key：对象存储 key（签下载 URL 渲染）
   */
  sticker?: { stickerId?: string; key?: string; width: number; height: number };
  /**
   * 通话记录载荷（仅 `kind === "system"`）。
   *
   * 服务端把它放在系统消息的 `content.call` 里，同时保留兜底 `text`：
   * 有 `call` 就按 `result` 走 i18n 渲染（图标 + 本地化文案 + mm:ss），
   * 没有就沿用 `text` —— 老版本客户端因此不会白屏。
   * `result ∈ {answered, missed, rejected, canceled, busy}`，非 answered 时
   * `duration` 为 0。
   */
  call?: { media: "audio" | "video"; result: string; duration: number };
  quote?: QuoteRef;
  reactions?: Reaction[];
  /** @提及的用户 ID 列表（渲染时高亮相应昵称段） */
  mentions?: string[];
  /** 引用消息的服务端 ID（reply_to_id）：可能与 quote.messageId 重复，
   * quote 是"发送时的 UI 快照"，reply_to_id 是"服务端真源"，两者独立以便惰性拉取 */
  replyToId?: string;
  /** HH:mm 时间标签 */
  time: string;
  /** 本地日期键（YYYY-MM-DD），用于消息按日分组与日期分隔线 */
  dateKey?: string;
  status?: ChatMessageStatus;
  /**
   * 发送失败的原因（i18n key），仅 status 为 failed 时有值。
   *
   * @remarks
   * 没有它的时候，气泡只能一律显示「发送失败，点按重试」—— 可「文件类型不支持」
   * 这类失败重试一万次也不会成功，用户就会一直点下去（线上实测反馈）。
   * 有了原因才能把永久失败和可重试失败区分开，见 {@link isPermanentFailure}。
   */
  failReason?: string;
  edited?: boolean;
  /** 累计编辑次数：>0 时「已编辑」角标可点开历史 */
  editCount?: number;
  /** 已撤回：气泡渲染灰字系统占位，忽略 kind/text */
  recalled?: boolean;
  /** 撤回前的原文本（仅本端自己的 text 消息保留，供「重新编辑」回填） */
  recalledText?: string;
  /** 撤回发生时刻（epoch ms），重新编辑 5 分钟窗口判定用 */
  recalledAtMs?: number;
  /** 服务端分配的会话内序列号（已读进度比对用） */
  seq?: number;
  /** 消息创建时间（epoch ms），用于撤回 2 分钟窗口的客户端判定 */
  createdAtMs?: number;
  /** 客户端幂等 ID（ack 匹配 / 重试复用） */
  clientMsgId?: string;
}

interface MessageState {
  /** 会话 ID → 消息列表（时间升序） */
  messagesByConv: Record<string, ChatMessage[]>;
  /** 会话 ID → 是否还有更早的历史消息 */
  hasMoreByConv: Record<string, boolean>;
  /** 正在输入中的联系人名（会话 ID → 名字，undefined 表示无人输入） */
  typingByConv: Record<string, string | undefined>;
  /** 正在引用回复的消息（composer 上方的引用条） */
  replyingTo: ChatMessage | null;
  setReplyingTo: (msg: ChatMessage | null) => void;
  /** 待回填输入框的文本（撤回重新编辑）；Composer 消费后置回 null */
  composerInsert: string | null;
  setComposerInsert: (text: string | null) => void;
  /** 首次加载会话历史（已有消息时跳过） */
  loadHistory: (conversationId: string) => Promise<void>;
  /** 向上翻页加载更早的历史 */
  loadMore: (conversationId: string) => Promise<void>;
  /** 发送一条文本消息，返回消息 ID；mentions/quote 一并提交给后端 */
  sendText: (
    conversationId: string,
    text: string,
    opts?: ComposerSendOptions & { quote?: QuoteRef; mentions?: MentionRef[] },
  ) => string;
  /**
   * 发送一张图片：本地压缩 → 乐观插入（本地预览）→ 申请上传 URL → 直传 → WS image 帧。
   * 任一步失败置该消息为 failed（可点击重试，走 retrySend 重跑整个流程）。
   */
  sendImage: (conversationId: string, file: Blob) => Promise<void>;
  /**
   * 发送一个文件：乐观插入（文件名/大小/扩展名）→ 申请上传 URL → 直传 → WS file 帧。
   * 无压缩步骤；localUrl 保留供失败重试取回字节。
   */
  sendFile: (conversationId: string, file: File) => Promise<void>;
  /** 发送一段语音：乐观插入（伪波形）→ 直传 webm → WS voice 帧 */
  sendVoice: (conversationId: string, blob: Blob, duration: number) => Promise<void>;
  /** 发送视频：乐观插入 → 读元数据+抽帧 → 双次直传（视频/缩略图）→ WS video 帧 */
  sendVideo: (conversationId: string, file: File) => Promise<void>;
  /** 发送贴纸消息：乐观插入 sending 状态，通过 WS 发送 */
  sendSticker: (
    conversationId: string,
    sticker: { id: string; objectKey: string; width: number; height: number },
  ) => void;
  /** 重试发送失败的消息（复用原 client_msg_id；图片则从 localUrl 重传） */
  retrySend: (conversationId: string, messageId: string) => void;
  /** WebSocket message.receive：追加新消息（自动按 clientMsgId 去重自己的回显） */
  receiveMessage: (msg: ChatMessage) => void;
  /** WebSocket message.ack：本地乐观消息 → sent（补 seq / 服务端时间 / 服务端 id） */
  applyAck: (
    clientMsgId: string,
    messageId: string,
    convId: string,
    seq: number,
    timestamp: number,
  ) => Promise<void>;
  /** 按会话的已读水位同步本账号已送达的气泡。 */
  applyRead: (convId: string, seq: number) => void;
  /**
   * WebSocket message.recalled：把目标消息翻成撤回占位（清空 text）。
   * 非乐观更新——本端与他端都只在收到帧后调用，保证双端一致。
   * @param operatorName 撤回操作者昵称（预留给调用方拼列表预览，store 内不用）
   */
  applyRecall: (convId: string, messageId: string, operatorName: string) => Promise<void>;
  /**
   * WebSocket message.edited：就地替换一条消息的正文。
   *
   * @param convId - 会话 id
   * @param messageId - 服务端消息 id
   * @param text - 编辑后正文
   * @param editCount - 服务端累计编辑次数，供角标判断能否点开历史
   * @remarks 不做乐观翻转 —— 与 applyRecall 同姿态：本端保存后也等帧回来才更新，
   *   保证多端与收件人看到的时序一致。未命中的 id 原样返回，不产生新引用。
   */
  applyEdited: (
    convId: string,
    messageId: string,
    text: string,
    editCount: number,
  ) => Promise<void>;
  /**
   * WebSocket message.reaction：更新消息的 emoji 回应聚合。
   * @param mine 仅当操作者是自己时传 reacted（true/false）；他人操作传 undefined 保持原 mine
   */
  applyReaction: (
    convId: string,
    messageId: string,
    emoji: string,
    count: number,
    mine: boolean | undefined,
  ) => void;
  /** typing 帧：显示"正在输入"，4 秒无后续自动清除 */
  setTyping: (convId: string, name: string) => void;
  /** 更新消息状态（重试 / 回执） */
  setStatus: (
    conversationId: string,
    messageId: string,
    status: ChatMessageStatus,
    /** 仅 status 为 failed 时有意义：失败原因的 i18n key，见 ChatMessage.failReason */
    failReason?: string,
  ) => void;
  /**
   * WS error 帧（如 BLOCKED）按 clientMsgId 定位乐观消息并翻 failed。
   * 找不到目标（如重连后 store 已清）静默忽略。
   */
  failByClientMsgId: (clientMsgId: string) => void;
  /** 搜索跳转后高亮的消息 ID（2 秒后 ChatWindow 自动清除） */
  highlightMsgId: string | null;
  setHighlightMsgId: (id: string | null) => void;
  /**
   * 跳转到历史消息：若消息不在当前列表则拉取该 seq 附近的历史并替换当前列表，
   * 然后设置 highlightMsgId 触发 ChatWindow 滚动定位。
   */
  seekToMessage: (convId: string, msgId: string, seq: number) => Promise<void>;
  /**
   * 单侧清空聊天记录（本人清空后本地即时生效，服务端已确认无需帧驱动）。
   * 清空后该会话置为空列表，且不再有更早历史可翻页。
   */
  clearConversation: (convId: string) => Promise<void>;
}

// ========================================
// 模块内部状态（不进 Zustand，避免无谓渲染）
// ========================================

/** Mock 模式开关：true 时 sendText 用 setTimeout 模拟回执（无后端演示用） */
let mockMode = false;

export function setMessageMockMode(on: boolean) {
  mockMode = on;
}

/** 客户端消息 ID：时间戳 + 随机段，进程内唯一即可 */
let counter = 0;
function newClientMsgId(): string {
  counter += 1;
  return (
    "c" + Date.now().toString(36) + "-" + counter + "-" + Math.random().toString(36).slice(2, 8)
  );
}

/** clientMsgId → ack 超时定时器 */
const ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** convId → typing 清除定时器 */
const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

const ACK_TIMEOUT_MS = 5000;
const TYPING_CLEAR_MS = 4000;

/**
 * 撤回后可重新编辑的时间窗口（5 分钟）。
 *
 * @remarks 与 `utils/messageActions` 的 `EDIT_WINDOW_MS`（消息编辑窗口）同值，
 *   两者刻意各自定义（utils 不依赖 store），相等性由 `messageEdit.test.ts` 锁住。
 */
export const RE_EDIT_WINDOW_MS = 5 * 60_000;

const now = () =>
  new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

const PAGE_SIZE = 30;

/**
 * 取该会话「除自己外最落后的已读水位」。
 *
 * 拉历史时用它如实判定自己发的消息读没读 —— 以前历史一律标成已读，
 * 刷新一次全变双勾，和对方看没看无关。
 */
function othersReadSeqOf(conversationId: string): number {
  return (
    useConversationStore.getState().conversations.find((c) => c.id === conversationId)
      ?.othersMinReadSeq ?? 0
  );
}

/** 消息流与交互状态；持久副作用在认证提交后发布。 */
export const useMessageStore = create<MessageState>()((set, get) => ({
  messagesByConv: {},
  hasMoreByConv: {},
  typingByConv: {},
  replyingTo: null,
  composerInsert: null,
  highlightMsgId: null,

  setReplyingTo: (msg) => set({ replyingTo: msg }),

  setComposerInsert: (text) => set({ composerInsert: text }),

  setHighlightMsgId: (id) => set({ highlightMsgId: id }),

  seekToMessage: async (convId, msgId, seq) => {
    if (mockMode) {
      set({ highlightMsgId: msgId });
      return;
    }
    const ctx = currentVault();
    const version = beginHistory(convId);
    try {
      if (!(get().messagesByConv[convId] ?? []).some((message) => message.id === msgId)) {
        const page = await fetchMessages(
          ctx,
          convId,
          seq + 1,
          PAGE_SIZE,
          ctx.userId,
          othersReadSeqOf(convId),
        );
        const stored = await persistHistoryPage(ctx, convId, page.messages);
        await assertMessageContext(ctx);
        if (!historyCurrent(convId, version)) return;
        set((state) => ({
          messagesByConv: {
            ...state.messagesByConv,
            [convId]: mergeVisible(
              convId,
              stored,
              (state.messagesByConv[convId] ?? []).filter((message) => message.seq === undefined),
            ),
          },
          hasMoreByConv: { ...state.hasMoreByConv, [convId]: page.hasMore },
        }));
      }
      assertVaultCurrent(ctx);
      if (historyCurrent(convId, version)) set({ highlightMsgId: msgId });
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },
  loadHistory: async (conversationId) => {
    if (mockMode) return;
    const ctx = currentVault();
    const version = beginHistory(conversationId);
    if ((get().messagesByConv[conversationId] ?? []).some((message) => message.seq !== undefined))
      return;
    try {
      const local = await hydrateMessages(ctx, conversationId);
      await assertMessageContext(ctx);
      if (!historyCurrent(conversationId, version)) return;
      if (local.length)
        set((state) => ({
          messagesByConv: {
            ...state.messagesByConv,
            [conversationId]: mergeVisible(
              conversationId,
              local,
              state.messagesByConv[conversationId] ?? [],
            ),
          },
        }));
      const page = await fetchMessages(
        ctx,
        conversationId,
        0,
        PAGE_SIZE,
        ctx.userId,
        othersReadSeqOf(conversationId),
      );
      const stored = await persistHistoryPage(ctx, conversationId, page.messages);
      await assertMessageContext(ctx);
      if (!historyCurrent(conversationId, version)) return;
      set((state) => ({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: mergeVisible(
            conversationId,
            stored,
            state.messagesByConv[conversationId] ?? [],
          ),
        },
        hasMoreByConv: { ...state.hasMoreByConv, [conversationId]: page.hasMore },
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },
  loadMore: async (conversationId) => {
    if (mockMode) return;
    const ctx = currentVault();
    const version = beginHistory(conversationId);
    const oldest = (get().messagesByConv[conversationId] ?? []).find(
      (message) => message.seq !== undefined,
    );
    if (!oldest?.seq) return;
    try {
      const page = await fetchMessages(
        ctx,
        conversationId,
        oldest.seq,
        PAGE_SIZE,
        ctx.userId,
        othersReadSeqOf(conversationId),
      );
      const stored = await persistHistoryPage(ctx, conversationId, page.messages);
      await assertMessageContext(ctx);
      if (!historyCurrent(conversationId, version)) return;
      set((state) => ({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: mergeVisible(
            conversationId,
            stored,
            state.messagesByConv[conversationId] ?? [],
          ),
        },
        hasMoreByConv: { ...state.hasMoreByConv, [conversationId]: page.hasMore },
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },

  sendText: (conversationId, text, opts) => {
    const clientMsgId = newClientMsgId();
    const quote = opts?.quote;
    const mentions = opts?.mentions;
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "text",
      isSelf: true,
      text,
      quote,
      replyToId: quote?.messageId,
      mentions: mentions && mentions.length > 0 ? mentions.map((m) => m.id) : undefined,
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      if (opts?.onQueued) {
        changeComposerDraft(conversationId, "");
        opts.onQueued(true);
      }
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 700);
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "read"), 1600);
      return clientMsgId;
    }

    dispatchSend(currentVault(), conversationId, text, clientMsgId, get, {
      replyToId: quote?.messageId,
      mentionIds: mentions?.map((m) => m.id),
      composerDraft: opts?.composerDraft,
      onQueued: opts?.onQueued,
    });
    return clientMsgId;
  },

  sendImage: async (conversationId, file) => {
    const ctx = currentVault();
    // 1. 压缩（gif 原样透传）；失败则不插入乐观消息（无法渲染无图气泡）
    let compressed: { blob: Blob; width: number; height: number };
    try {
      compressed = await compressImage(file);
      await assertMessageContext(ctx);
    } catch {
      return;
    }
    const { blob, width, height } = compressed;

    // 2. 乐观插入：本地 blob URL 立即预览，状态 sending
    const clientMsgId = newClientMsgId();
    const localUrl = URL.createObjectURL(blob);
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "image",
      uploadMimeType: blob.type,
      isSelf: true,
      image: { width, height, localUrl },
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 700);
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "read"), 1600);
      return;
    }

    try {
      await stagePreparedFile(ctx, clientMsgId, blob, STAGED_IMAGE_NAME, blob.type, msg);
      await dispatchImageSend(ctx, conversationId, blob, width, height, clientMsgId, get);
    } catch (error) {
      failOperation(ctx, conversationId, clientMsgId, error, get);
    }
  },

  sendFile: async (conversationId, file) => {
    const ctx = currentVault();
    const clientMsgId = newClientMsgId();
    const localUrl = URL.createObjectURL(file);
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "file",
      uploadMimeType: file.type,
      isSelf: true,
      file: { name: file.name, ...formatFileMeta(file.name, file.size), localUrl },
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 700);
      return;
    }

    try {
      await stagePreparedFile(ctx, clientMsgId, file, file.name, file.type, msg);
      await dispatchFileSend(ctx, conversationId, file, clientMsgId, get);
    } catch (error) {
      failOperation(ctx, conversationId, clientMsgId, error, get);
    }
  },

  sendVoice: async (conversationId, blob, duration) => {
    const ctx = currentVault();
    const clientMsgId = newClientMsgId();
    const localUrl = URL.createObjectURL(blob);
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "voice",
      uploadMimeType: blob.type,
      isSelf: true,
      voice: { seconds: duration, wave: pseudoWave(duration), localUrl },
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 700);
      return;
    }

    try {
      await stagePreparedFile(ctx, clientMsgId, blob, STAGED_VOICE_NAME, blob.type, msg);
      await dispatchVoiceSend(ctx, conversationId, blob, duration, clientMsgId, get);
    } catch (error) {
      failOperation(ctx, conversationId, clientMsgId, error, get);
    }
  },

  sendVideo: async (conversationId, file) => {
    const ctx = currentVault();
    const clientMsgId = newClientMsgId();
    // 乐观插入：宽高/时长此刻还未读出（元数据解码在 dispatch 里），
    // 先用 localUrl 占位——气泡据它渲染灰底 + 播放钮，点开即可播本地文件
    const localUrl = URL.createObjectURL(file);
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "video",
      uploadMimeType: file.type || "video/mp4",
      isSelf: true,
      video: {
        duration: 0,
        width: 0,
        height: 0,
        name: file.name,
        size: formatFileMeta(file.name, file.size).size,
        localUrl,
      },
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 700);
      return;
    }

    try {
      await stagePreparedFile(ctx, clientMsgId, file, file.name, msg.uploadMimeType!, msg);
      await dispatchVideoSend(ctx, conversationId, file, clientMsgId, get);
    } catch (error) {
      failOperation(ctx, conversationId, clientMsgId, error, get);
    }
  },

  sendSticker: (conversationId, sticker) => {
    const clientMsgId = newClientMsgId();
    const msg: ChatMessage = {
      id: clientMsgId,
      conversationId,
      kind: "sticker",
      isSelf: true,
      sticker: {
        stickerId: sticker.id,
        key: sticker.objectKey,
        width: sticker.width,
        height: sticker.height,
      },
      time: now(),
      dateKey: dateKeyOf(new Date()),
      createdAtMs: Date.now(),
      status: "sending",
      clientMsgId,
    };
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: [...(s.messagesByConv[conversationId] ?? []), msg],
      },
      replyingTo: null,
    }));

    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, clientMsgId, "sent"), 500);
      return;
    }

    void dispatchStickerSend(
      currentVault(),
      conversationId,
      {
        stickerId: sticker.id,
        key: sticker.objectKey,
        width: sticker.width,
        height: sticker.height,
      },
      clientMsgId,
      get,
    );
  },

  retrySend: (conversationId, messageId) => {
    const message = (get().messagesByConv[conversationId] ?? []).find(
      (item) => item.id === messageId,
    );
    if (!message) return;
    get().setStatus(conversationId, messageId, "sending");
    if (mockMode) {
      setTimeout(() => get().setStatus(conversationId, messageId, "sent"), 700);
      return;
    }
    void retryPreparedMessage(currentVault(), message, get);
  },

  receiveMessage: (incoming) => {
    const msg = withReadStatus(incoming, othersReadSeqOf(incoming.conversationId));
    set((s) => {
      const list = s.messagesByConv[msg.conversationId] ?? [];
      // 去重：自己其他入口的回显（clientMsgId）或重复推送（id）
      const dup = list.some(
        (m) => m.id === msg.id || (msg.clientMsgId && m.clientMsgId === msg.clientMsgId),
      );
      if (dup) {
        const old = list.find((m) => m.id === msg.id);
        if (
          !old ||
          old.seq !== msg.seq ||
          old.senderId !== msg.senderId ||
          msg.transport !== "e2ee" ||
          (old.availability !== "unavailable" && old.transport !== "legacy-unknown")
        )
          return s;
        const merged = mergeHistoryMessage(old, msg, 0)!;
        return {
          messagesByConv: {
            ...s.messagesByConv,
            [msg.conversationId]: list.map((m) => (m.id === msg.id ? merged : m)),
          },
        };
      }
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [msg.conversationId]: [...list, msg],
        },
        // 对方发来消息意味着不再"正在输入"
        typingByConv: msg.isSelf
          ? s.typingByConv
          : { ...s.typingByConv, [msg.conversationId]: undefined },
      };
    });
  },

  applyAck: async (clientMsgId, messageId, convId, seq, timestamp) => {
    const ctx = currentVault();
    beginHistory(convId);
    try {
      const pending = await getOutbox(ctx, clientMsgId);
      const stored = await getMessage(ctx, messageId);
      const memory = (get().messagesByConv[convId] ?? []).find(
        (message) => message.clientMsgId === clientMsgId,
      );
      const base = (pending?.draft ?? stored?.dto ?? memory) as ChatMessage | undefined;
      if (!base) return;
      const confirmed: ChatMessage = {
        ...base,
        id: messageId,
        clientMsgId,
        conversationId: convId,
        senderId: ctx.userId,
        isSelf: true,
        status: "sent",
        seq,
        time: formatMessageTime(new Date(timestamp).toISOString()),
        dateKey: dateKeyOf(new Date(timestamp)),
        createdAtMs: timestamp,
        uploadMimeType: undefined,
        vaultFile: undefined,
      };
      await settleSend(ctx, clientMsgId, confirmed);
      if (base.kind === "text")
        void reloadComposerDraft(ctx, convId).catch((error) => reportVaultFailure(error, ctx));
      const actual = await getMessage(ctx, messageId);
      await assertMessageContext(ctx);
      const timer = ackTimers.get(clientMsgId);
      if (timer) clearTimeout(timer);
      ackTimers.delete(clientMsgId);
      if (!actual) return;
      if (memory) {
        revokeLocalPreview(memory.image);
        revokeFileLocalUrl(memory.file);
        revokeVoiceLocalUrl(memory.voice);
        revokeVideoLocalUrl(memory.video);
      }
      set((state) => ({
        messagesByConv: {
          ...state.messagesByConv,
          [convId]: mergeVisible(
            convId,
            [actual.dto as ChatMessage],
            (state.messagesByConv[convId] ?? []).filter(
              (message) => message.clientMsgId !== clientMsgId && message.id !== messageId,
            ),
          ),
        },
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },

  applyRead: (convId, seq) =>
    set((s) => {
      const messages = s.messagesByConv[convId];
      if (!messages) return s;
      const next = messages.map((m) => withReadStatus(m, seq));
      if (next.every((m, index) => m === messages[index])) return s;
      return { messagesByConv: { ...s.messagesByConv, [convId]: next } };
    }),

  applyRecall: async (convId, messageId, _operatorName) => {
    const ctx = currentVault();
    beginHistory(convId);
    try {
      await replayRecall(ctx, messageId);
      await assertMessageContext(ctx);
    } catch (error) {
      reportVaultFailure(error, ctx);
      return;
    }
    set((s) => {
      const list = s.messagesByConv[convId];
      if (!list || !list.some((m) => m.id === messageId)) return s;
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: list.map((m) => {
            if (m.id !== messageId) return m;
            const keepText = m.isSelf && m.kind === "text" && m.text ? m.text : undefined;
            return {
              ...m,
              recalled: true,
              text: undefined,
              ...(keepText ? { recalledText: keepText, recalledAtMs: Date.now() } : {}),
            };
          }),
        },
      };
    });
  },

  applyEdited: async (convId, messageId, text, editCount) => {
    const ctx = currentVault();
    beginHistory(convId);
    try {
      await replayEdit(ctx, messageId, text, editCount);
      const actual = await getMessage(ctx, messageId);
      await assertMessageContext(ctx);
      if (!actual) return;
      set((state) => ({
        messagesByConv: {
          ...state.messagesByConv,
          [convId]: (state.messagesByConv[convId] ?? []).map((message) =>
            message.id === messageId ? (actual.dto as ChatMessage) : message,
          ),
        },
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },

  applyReaction: (convId, messageId, emoji, count, mine) =>
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [convId]: (s.messagesByConv[convId] ?? []).map((m) => {
          if (m.id !== messageId) return m;
          const prev = m.reactions ?? [];
          const existing = prev.find((r) => r.emoji === emoji);
          if (count <= 0) return { ...m, reactions: prev.filter((r) => r.emoji !== emoji) };
          const nextMine = mine === undefined ? (existing?.mine ?? false) : mine;
          const entry = { emoji, count, mine: nextMine };
          // 已存在原位替换（保持展示顺序稳定），否则追加
          return {
            ...m,
            reactions: existing
              ? prev.map((r) => (r.emoji === emoji ? entry : r))
              : [...prev, entry],
          };
        }),
      },
    })),

  setTyping: (convId, name) => {
    const ctx = currentVault();
    const prev = typingTimers.get(convId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      if (typingTimers.get(convId) !== timer) return;
      typingTimers.delete(convId);
      // 旧会话定时器不能清掉新账号同名会话的输入提示。
      if (!contextCurrent(ctx)) return;
      set((s) => ({ typingByConv: { ...s.typingByConv, [convId]: undefined } }));
    }, TYPING_CLEAR_MS);
    typingTimers.set(convId, timer);
    set((s) => ({ typingByConv: { ...s.typingByConv, [convId]: name } }));
  },

  setStatus: (conversationId, messageId, status, failReason) =>
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [conversationId]: (s.messagesByConv[conversationId] ?? []).map((m) =>
          // 翻回非 failed 态（如重试时的 sending）要把上一次的原因清掉，
          // 否则重试成功后气泡上还挂着旧的「不支持的文件类型」
          m.id === messageId
            ? { ...m, status, failReason: status === "failed" ? failReason : undefined }
            : m,
        ),
      },
    })),

  failByClientMsgId: (clientMsgId) => {
    // 先解除 ack 超时（error 帧已是终态，避免超时重复翻 failed）
    const timer = ackTimers.get(clientMsgId);
    if (timer) {
      clearTimeout(timer);
      ackTimers.delete(clientMsgId);
    }
    set((s) => {
      for (const [convId, list] of Object.entries(s.messagesByConv)) {
        if (list.some((m) => m.clientMsgId === clientMsgId)) {
          return {
            messagesByConv: {
              ...s.messagesByConv,
              [convId]: list.map((m) =>
                m.clientMsgId === clientMsgId ? { ...m, status: "failed" as const } : m,
              ),
            },
          };
        }
      }
      return s;
    });
  },

  clearConversation: async (convId) => {
    const ctx = currentVault();
    beginHistory(convId);
    clearing.add(convId);
    try {
      await replayClear(ctx, convId);
      await assertMessageContext(ctx);
      set((state) => ({
        messagesByConv: { ...state.messagesByConv, [convId]: [] },
        hasMoreByConv: { ...state.hasMoreByConv, [convId]: false },
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    } finally {
      clearing.delete(convId);
    }
  },
}));

interface ComposerSendOptions {
  composerDraft?: DraftSendToken;
  onQueued?: (accepted: boolean) => void;
}

/** 经 WebSocket 发出 message.send 并挂 ack 超时（超时 → failed） */
function dispatchSend(
  ctx: VaultContext,
  conversationId: string,
  text: string,
  clientMsgId: string,
  _get: () => MessageState,
  extras?: ComposerSendOptions & { replyToId?: string; mentionIds?: string[] },
) {
  // 帧结构由 ClientFrames["message.send"] 约束（原先是 Record<string, unknown>，
  // 字段名写错/漏字段编译期无人管——reply_to_id 误填 clientMsgId 就是这么漏出去的）。
  const payload: ClientFrames["message.send"] = {
    conversation_id: conversationId,
    content: { type: "text", text },
    client_msg_id: clientMsgId,
  };
  // replyToId 来自被引用消息，而调用方（ChatWindow）已用 isServerConfirmed 闸门
  // 保证它是服务端 id；此处的断言就是那份保证的落点。
  if (extras?.replyToId) payload.reply_to_id = asServerMessageId(extras.replyToId);
  if (extras?.mentionIds && extras.mentionIds.length > 0) payload.mentions = extras.mentionIds;

  void sendWithOutbox(ctx, payload, extras);
}

/** 草稿和精确帧完成认证提交之后才发送，旧账号/锁定/已清空不继续发送。 */
async function sendWithOutbox(
  ctx: VaultContext,
  payload: ClientFrames["message.send"],
  options?: ComposerSendOptions,
): Promise<void> {
  const convId = payload.conversation_id;
  const cid = payload.client_msg_id;
  let accepted = false;
  try {
    if (options?.composerDraft) await waitComposerDraftWrite(ctx, convId);
    await assertMessageContext(ctx);
    const draft = useMessageStore
      .getState()
      .messagesByConv[convId]?.find((message) => message.clientMsgId === cid);
    if (!draft || clearing.has(convId) || draft.status === "sent" || draft.status === "read")
      return;
    const prepared = await enqueueSend({
      context: ctx,
      draft,
      peerId: getPeerId?.(convId),
      composerDraft: options?.composerDraft,
      payload,
    });
    await assertMessageContext(ctx);
    const queued = await getOutbox(ctx, cid);
    await assertMessageContext(ctx);
    if (!queued?.payload) return;
    accepted = true;
    if (options?.composerDraft) await reloadComposerDraft(ctx, convId);
    const current = useMessageStore
      .getState()
      .messagesByConv[convId]?.find((message) => message.clientMsgId === cid);
    if (!current || clearing.has(convId) || current.status === "sent" || current.status === "read")
      return;
    armAckTimeout(ctx, convId, cid, useMessageStore.getState);
    chatSocket.send("message.send", prepared);
  } catch (error) {
    failOperation(ctx, convId, cid, error, useMessageStore.getState);
  } finally {
    options?.onQueued?.(accepted);
  }
}

/**
 * 会话上下文注入（避免 store 直接依赖 authStore/conversationStore 造成循环导入）。
 * 由 useChatBootstrap 在接线时提供；未注入时 E2EE 整体不启用。
 */
let getPeerId: ((conversationId: string) => string | undefined) | null = null;

export function setE2EEContext(
  _selfIdGetter: () => string | undefined,
  peerIdGetter: (conversationId: string) => string | undefined,
) {
  getPeerId = peerIdGetter;
}

/**
 * 图片发送：申请上传 URL → 直传对象存储 → 发 WS image 帧（含对象 key）→ 挂 ack 超时。
 * 上传阶段任一失败置该消息为 failed（可重试）；ack 走既有 applyAck 复用文本回执路径。
 */
async function dispatchImageSend(
  ctx: VaultContext,
  conversationId: string,
  blob: Blob,
  width: number,
  height: number,
  clientMsgId: string,
  get: () => MessageState,
) {
  let key: string;
  try {
    const ticket = await getUploadUrl(filenameForBlob(blob), blob.type, blob.size);
    await assertMessageContext(ctx);
    await uploadToTicket(ticket, blob, blob.type);
    await assertMessageContext(ctx);
    key = ticket.objectKey;
  } catch (e) {
    if (!contextCurrent(ctx)) return;
    reportVaultFailure(e, ctx);
    // 消息可能在上传期间被重试重置为 sending：仅当仍是该乐观条目时翻 failed
    const pending = (get().messagesByConv[conversationId] ?? []).find(
      (m) => m.clientMsgId === clientMsgId,
    );
    // 必须给原因：只翻红不说话，用户无从判断是网络问题还是图片本身的问题；
    // 原因同时钉在气泡上，否则 toast 过去后只剩一个按不动的「重试」
    const reason = uploadErrorKey(e);
    if (pending) get().setStatus(conversationId, pending.id, "failed", reason);
    showToast("error", i18n.t(reason));
    return;
  }

  // 回填对象 key（乐观 → 确认的一部分）：ack 后本地副本失效时可据 key 签下载渲染
  writeBackImageKey(conversationId, clientMsgId, key);

  await sendWithOutbox(ctx, {
    conversation_id: conversationId,
    content: { type: "image", key, width, height, size: blob.size },
    client_msg_id: clientMsgId,
  });
}

/**
 * 撤销图片消息的本地 blob 预览并清除 localUrl。
 *
 * 确认（ack）后本地 object URL 不再需要——新挂载会据 key 签下载渲染，
 * 已挂载的 <img> 早已解码持有位图，撤销 URL 不影响其继续显示（见 MessageImage 的锁存）。
 * 返回去掉 localUrl 的新 image（引用不变的对象不复制），无 localUrl 时原样返回。
 */
function revokeLocalPreview(image: ChatMessage["image"]): ChatMessage["image"] {
  if (!image || !image.localUrl) return image;
  if (typeof URL !== "undefined" && URL.revokeObjectURL) {
    URL.revokeObjectURL(image.localUrl);
  }
  const { localUrl: _dropped, ...rest } = image;
  return rest;
}

/** 文件消息 ack 后撤销本地 blob 并清除 localUrl（与图片同路径） */
function revokeFileLocalUrl(file: ChatMessage["file"]): ChatMessage["file"] {
  if (!file || !file.localUrl) return file;
  if (typeof URL !== "undefined" && URL.revokeObjectURL) {
    URL.revokeObjectURL(file.localUrl);
  }
  const { localUrl: _dropped, ...rest } = file;
  return rest;
}

/** 语音消息 ack 后撤销本地 blob 并清除 localUrl */
function revokeVoiceLocalUrl(voice: ChatMessage["voice"]): ChatMessage["voice"] {
  if (!voice || !voice.localUrl) return voice;
  if (typeof URL !== "undefined" && URL.revokeObjectURL) {
    URL.revokeObjectURL(voice.localUrl);
  }
  const { localUrl: _dropped, ...rest } = voice;
  return rest;
}

/** 视频消息 ack 后撤销本地 blob 并清除 localUrl */
function revokeVideoLocalUrl(video: ChatMessage["video"]): ChatMessage["video"] {
  if (!video || !video.localUrl) return video;
  if (typeof URL !== "undefined" && URL.revokeObjectURL) {
    URL.revokeObjectURL(video.localUrl);
  }
  const { localUrl: _dropped, ...rest } = video;
  return rest;
}

/** 把对象 key 写回乐观图片消息（保留已有 localUrl，二者并存） */
function writeBackImageKey(conversationId: string, clientMsgId: string, key: string) {
  useMessageStore.setState((s) => ({
    messagesByConv: {
      ...s.messagesByConv,
      [conversationId]: (s.messagesByConv[conversationId] ?? []).map((m) =>
        m.clientMsgId === clientMsgId && m.image ? { ...m, image: { ...m.image, key } } : m,
      ),
    },
  }));
}

/**
 * 重试时本地副本已丢失：告知用户，而不是让按钮变成死点击。
 *
 * @remarks
 * 媒体重试要从 blob URL 取回原始字节，而 blob URL 随文档销毁一起失效 ——
 * 安卓上整页跳转、应用被系统回收重进、或只是重进会话拉的历史消息，localUrl 就没了。
 * 原先这几处都是裸 `return`：点一下毫无反应，用户只能反复点（线上就是这么报上来的
 * 「文件上传失败点重试不生效」）。真重试不了就说清楚，让用户重新选文件。
 */
function reportRetryUnavailable(
  conversationId: string,
  messageId: string,
  get: () => MessageState,
): void {
  showToast("error", i18n.t(RETRY_UNAVAILABLE_KEY));
  // 同时钉在气泡上：toast 一闪而过，用户再看到的仍只是「点按重试」
  get().setStatus(conversationId, messageId, "failed", RETRY_UNAVAILABLE_KEY);
}

/** 本地副本失效的文案 key，同时是「不可重试」判据之一 */
const RETRY_UNAVAILABLE_KEY = "chat.media.retryUnavailable";

/**
 * 这些失败重试多少次都不会变：类型不被接受、体积超限、本地副本已没了。
 *
 * @remarks
 * 气泡据此隐藏「重试」入口、只陈述原因。给一个按一万次也不会成功的按钮比不给更糟 ——
 * 线上反馈正是「上传不支持的文件没有提示，用户一直尝试」。
 */
const PERMANENT_FAIL_KEYS: readonly string[] = [
  "chat.file.unsupported",
  "chat.file.tooLarge",
  RETRY_UNAVAILABLE_KEY,
];

/** 该失败是否不可重试（供气泡决定要不要给重试入口） */
export function isPermanentFailure(failReason?: string): boolean {
  return !!failReason && PERMANENT_FAIL_KEYS.includes(failReason);
}

/**
 * 把上传失败的原因映射成提示文案 key。
 *
 * @remarks
 * 图片 / 文件 / 语音共用「申请票据 → 直传对象存储」这一条链路，任一步都可能失败。
 * 原先文件把整个 catch 一律报成「不支持的文件类型」，图片与语音则连 toast 都没有 ——
 * 于是预签名 403、断网、CORS 被拦这些真故障全被说成「格式不对」，排查方向直接跑偏
 * （2026-10-09 生产上就是这样：签名 host 错导致全量 403，用户看到的却是「不支持 pdf」）。
 *
 * 只有服务端明确回 4001 / 4002 时才敢说类型或体积有问题，其余一律归到「上传失败」。
 */
function uploadErrorKey(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 4001) return "chat.file.unsupported";
    if (e.code === 4002) return "chat.file.tooLarge";
  }
  return "chat.media.uploadFailed";
}

/**
 * 文件发送：申请上传 URL → 直传对象存储 → 发 WS file 帧（含对象 key + 原始文件名）。
 * 失败置 failed 并按真实原因 toast（见 {@link uploadErrorKey}）。
 */
async function dispatchFileSend(
  ctx: VaultContext,
  conversationId: string,
  file: File | Blob,
  clientMsgId: string,
  get: () => MessageState,
) {
  const name = file instanceof File ? file.name : "file.bin";
  const contentType = file.type || "application/octet-stream";
  let key: string;
  try {
    const ticket = await getUploadUrl(name, contentType, file.size);
    await assertMessageContext(ctx);
    await uploadToTicket(ticket, file, contentType);
    await assertMessageContext(ctx);
    key = ticket.objectKey;
  } catch (e) {
    if (!contextCurrent(ctx)) return;
    reportVaultFailure(e, ctx);
    const pending = (get().messagesByConv[conversationId] ?? []).find(
      (m) => m.clientMsgId === clientMsgId,
    );
    // 原因一并钉在气泡上：toast 几秒就没了，而「类型不支持」这种失败
    // 重试多少次都一样，气泡必须说清楚并收起重试入口
    const reason = uploadErrorKey(e);
    if (pending) get().setStatus(conversationId, pending.id, "failed", reason);
    showToast("error", i18n.t(reason));
    return;
  }

  // 回填对象 key：ack 后可据 key 签下载
  useMessageStore.setState((s) => ({
    messagesByConv: {
      ...s.messagesByConv,
      [conversationId]: (s.messagesByConv[conversationId] ?? []).map((m) =>
        m.clientMsgId === clientMsgId && m.file ? { ...m, file: { ...m.file, key } } : m,
      ),
    },
  }));

  await sendWithOutbox(ctx, {
    conversation_id: conversationId,
    content: { type: "file", key, name, size: file.size },
    client_msg_id: clientMsgId,
  });
}

/**
 * 语音发送：保留录音容器 MIME → 发 WS voice 帧（key + duration + size）。
 * 失败置 failed；ack 后 revoke localUrl（与图片/文件同路径）。
 */
async function dispatchVoiceSend(
  ctx: VaultContext,
  conversationId: string,
  blob: Blob,
  duration: number,
  clientMsgId: string,
  get: () => MessageState,
) {
  let key: string;
  try {
    // 票据与 PUT 使用容器 base，codec 参数与原始 MIME 仍保留在 Blob/草稿。
    const mime = (blob.type || "audio/webm").split(";")[0].trim().toLowerCase();
    const extension =
      (
        {
          "audio/mp4": "m4a",
          "audio/ogg": "ogg",
          "audio/wav": "wav",
          "audio/mpeg": "mp3",
        } as Record<string, string>
      )[mime] ?? "webm";
    const ticket = await getUploadUrl(`voice.${extension}`, mime, blob.size);
    await assertMessageContext(ctx);
    await uploadToTicket(ticket, blob, mime);
    await assertMessageContext(ctx);
    key = ticket.objectKey;
  } catch (e) {
    if (!contextCurrent(ctx)) return;
    reportVaultFailure(e, ctx);
    const pending = (get().messagesByConv[conversationId] ?? []).find(
      (m) => m.clientMsgId === clientMsgId,
    );
    // 原因一并钉在气泡上：toast 几秒就没了，而「类型不支持」这种失败
    // 重试多少次都一样，气泡必须说清楚并收起重试入口
    const reason = uploadErrorKey(e);
    if (pending) get().setStatus(conversationId, pending.id, "failed", reason);
    showToast("error", i18n.t(reason));
    return;
  }

  useMessageStore.setState((s) => ({
    messagesByConv: {
      ...s.messagesByConv,
      [conversationId]: (s.messagesByConv[conversationId] ?? []).map((m) =>
        m.clientMsgId === clientMsgId && m.voice ? { ...m, voice: { ...m.voice, key } } : m,
      ),
    },
  }));

  await sendWithOutbox(ctx, {
    conversation_id: conversationId,
    content: { type: "voice", key, duration, size: blob.size },
    client_msg_id: clientMsgId,
  });
}

/** 视频体积上限（字节）：与服务端 upload.max_size 默认值一致，超限本地即拦 */
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/** 视频时长上限（秒）：服务端 video 帧只接受 1-120s，超限本地即拦 */
const MAX_VIDEO_DURATION_SEC = 120;

/**
 * 视频发送：体积/时长闸门 → 读元数据+抽帧 → 双次直传（视频 + 缩略图）→ 发 WS video 帧。
 *
 * @remarks
 * - 服务端不转码不抽帧：`duration`/`width`/`height`/`thumb_key` 全由客户端产出，
 *   缺一即 400，故任一步失败都在本地置 failed + toast，绝不发半截帧。
 * - 闸门放在 dispatch 而非 action 里：重试（retrySend）走同一函数，校验不会被绕过。
 * - 视频先传、缩略图后传：帧里两个 key 的取用顺序与之一致，便于对照排查。
 */
async function dispatchVideoSend(
  ctx: VaultContext,
  conversationId: string,
  file: File,
  clientMsgId: string,
  get: () => MessageState,
) {
  /** 置该乐观条目为 failed 并提示（消息可能已被重试重置，故按 clientMsgId 现查） */
  const fail = (messageKey: string) => {
    if (!contextCurrent(ctx)) return;
    const pending = (get().messagesByConv[conversationId] ?? []).find(
      (m) => m.clientMsgId === clientMsgId,
    );
    if (pending) get().setStatus(conversationId, pending.id, "failed", messageKey);
    showToast("error", i18n.t(messageKey));
  };

  if (file.size > MAX_VIDEO_BYTES) {
    fail("chat.video.tooLarge");
    return;
  }

  // 元数据与缩略图（解码在客户端，10s 超时兜底 WebView 不回事件的情形）
  let meta: VideoMeta;
  try {
    meta = await extractVideoMeta(file);
    await assertMessageContext(ctx);
  } catch {
    fail("chat.video.readFailed");
    return;
  }
  if (meta.duration > MAX_VIDEO_DURATION_SEC) {
    fail("chat.video.tooLong");
    return;
  }

  const contentType = file.type || "video/mp4";
  let key: string;
  let thumbKey: string;
  try {
    const videoTicket = await getUploadUrl(file.name, contentType, file.size);
    await assertMessageContext(ctx);
    await uploadToTicket(videoTicket, file, contentType);
    await assertMessageContext(ctx);
    key = videoTicket.objectKey;
    const thumbTicket = await getUploadUrl("thumb.jpg", "image/jpeg", meta.thumbnail.size);
    await assertMessageContext(ctx);
    await uploadToTicket(thumbTicket, meta.thumbnail, "image/jpeg");
    await assertMessageContext(ctx);
    thumbKey = thumbTicket.objectKey;
  } catch {
    fail("chat.video.sendFailed");
    return;
  }

  // 回填对象 key 与真实元数据：ack 后本地 blob 撤销，气泡据 thumbKey/key 签下载
  useMessageStore.setState((s) => ({
    messagesByConv: {
      ...s.messagesByConv,
      [conversationId]: (s.messagesByConv[conversationId] ?? []).map((m) =>
        m.clientMsgId === clientMsgId && m.video
          ? {
              ...m,
              video: {
                ...m.video,
                key,
                thumbKey,
                duration: meta.duration,
                width: meta.width,
                height: meta.height,
              },
            }
          : m,
      ),
    },
  }));

  await sendWithOutbox(ctx, {
    conversation_id: conversationId,
    content: {
      type: "video",
      key,
      thumb_key: thumbKey,
      name: file.name,
      size: file.size,
      duration: meta.duration,
      width: meta.width,
      height: meta.height,
    },
    client_msg_id: clientMsgId,
  });
}

/**
 * 贴纸发送：发 WS sticker 帧（sticker_id + key + 宽高）。
 *
 * @remarks 帧字段必须与服务端 `ws/handler.go` 的 `buildContent` case "sticker" 完全一致
 *   （四项缺一或宽高 ≤ 0 服务端即回 400）。首发与重试共用本函数，避免两处各写一份漂移。
 *   与 image/file/voice 不同，贴纸对象已在存储里，无需上传字节，故为同步函数。
 */
async function dispatchStickerSend(
  ctx: VaultContext,
  conversationId: string,
  sticker: { stickerId: string; key: string; width: number; height: number },
  clientMsgId: string,
  _get: () => MessageState,
) {
  await sendWithOutbox(ctx, {
    conversation_id: conversationId,
    content: {
      type: "sticker",
      sticker_id: sticker.stickerId,
      key: sticker.key,
      width: sticker.width,
      height: sticker.height,
    },
    client_msg_id: clientMsgId,
  });
}

/** 挂 ack 超时定时器：ACK_TIMEOUT_MS 内未收到回执则置 failed */
function armAckTimeout(
  ctx: VaultContext,
  conversationId: string,
  clientMsgId: string,
  get: () => MessageState,
) {
  const previous = ackTimers.get(clientMsgId);
  if (previous) clearTimeout(previous);
  ackTimers.set(
    clientMsgId,
    setTimeout(() => {
      ackTimers.delete(clientMsgId);
      if (!contextCurrent(ctx)) return;
      const list = get().messagesByConv[conversationId] ?? [];
      const pending = list.find((m) => m.clientMsgId === clientMsgId && m.status === "sending");
      if (pending) get().setStatus(conversationId, pending.id, "failed");
    }, ACK_TIMEOUT_MS),
  );
}

/** 由 blob MIME 推断上传文件名（扩展名须小写字母数字，与后端 download 正则自洽） */
function filenameForBlob(blob: Blob): string {
  switch (blob.type) {
    case "image/png":
      return "img.png";
    case "image/gif":
      return "img.gif";
    case "image/webp":
      return "img.webp";
    default:
      return "img.jpg";
  }
}

const historyVersions = new Map<string, number>();
const clearing = new Set<string>();
function beginHistory(convId: string): number {
  const next = (historyVersions.get(convId) ?? 0) + 1;
  historyVersions.set(convId, next);
  return next;
}
function historyCurrent(convId: string, version: number): boolean {
  return historyVersions.get(convId) === version;
}
function contextCurrent(ctx: VaultContext): boolean {
  try {
    assertVaultCurrent(ctx);
    return true;
  } catch {
    return false;
  }
}
async function assertMessageContext(ctx: VaultContext): Promise<void> {
  await readVaultRow(ctx, LIFECYCLE_ADDRESS);
  assertVaultCurrent(ctx);
}
/** 消息行只保存送达，明细视图根据已认证会话水位计算是否已读。 */
function withReadStatus(message: ChatMessage, readSeq: number): ChatMessage {
  if (
    !message.isSelf ||
    message.seq === undefined ||
    (message.status !== "sent" && message.status !== "read")
  )
    return message;
  const status = message.seq <= readSeq ? "read" : "sent";
  return message.status === status ? message : { ...message, status };
}

function mergeVisible(
  convId: string,
  incoming: ChatMessage[],
  current: ChatMessage[],
): ChatMessage[] {
  const result = [...incoming];
  for (const message of current)
    if (
      !result.some(
        (item) =>
          item.id === message.id || (item.clientMsgId && item.clientMsgId === message.clientMsgId),
      )
    )
      result.push(message);
  const readSeq = othersReadSeqOf(convId);
  return result
    .map((message) => withReadStatus(message, readSeq))
    .sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
}
async function persistHistoryPage(
  ctx: VaultContext,
  convId: string,
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  return commitHistoryPage(ctx, convId, messages, "explicit");
}
async function stagePreparedFile(
  ctx: VaultContext,
  id: string,
  blob: Blob,
  name: string,
  mime: string,
  draft: ChatMessage,
): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await assertMessageContext(ctx);
  await stageOutboxFile(ctx, id, bytes, name, mime, draft);
  await assertMessageContext(ctx);
}
function failOperation(
  ctx: VaultContext,
  convId: string,
  cid: string,
  error: unknown,
  get: () => MessageState,
): void {
  if (!contextCurrent(ctx)) return;
  reportVaultFailure(error, ctx);
  if (!contextCurrent(ctx)) return;
  const message = (get().messagesByConv[convId] ?? []).find(
    (item) => item.clientMsgId === cid || item.id === cid,
  );
  if (!message || message.status === "sent" || message.status === "read") return;
  const reason = uploadErrorKey(error);
  get().setStatus(convId, message.id, "failed", reason);
  showToast("error", i18n.t(reason));
}
async function retryPreparedMessage(
  ctx: VaultContext,
  message: ChatMessage,
  get: () => MessageState,
): Promise<void> {
  const cid = message.clientMsgId ?? message.id;
  const convId = message.conversationId;
  try {
    const row = await getOutbox(ctx, cid);
    await assertMessageContext(ctx);
    if (row?.payload) {
      await sendWithOutbox(ctx, row.payload as ClientFrames["message.send"]);
      return;
    }
    if (message.kind === "text") {
      dispatchSend(ctx, convId, message.text ?? "", cid, get, {
        replyToId: message.replyToId,
        mentionIds: message.mentions,
      });
      return;
    }
    if (message.kind === "sticker") {
      const sticker = message.sticker;
      if (sticker?.stickerId && sticker.key)
        await dispatchStickerSend(
          ctx,
          convId,
          {
            stickerId: sticker.stickerId,
            key: sticker.key,
            width: sticker.width,
            height: sticker.height,
          },
          cid,
          get,
        );
      return;
    }
    let blob: Blob;
    const fileName =
      message.file?.name ??
      message.video?.name ??
      (message.kind === "voice" ? STAGED_VOICE_NAME : STAGED_IMAGE_NAME);
    if (row?.vaultFile || message.vaultFile) {
      const bytes = await readStagedOutboxFile(ctx, cid, fileName);
      await assertMessageContext(ctx);
      blob = new Blob([bytes], {
        type:
          message.uploadMimeType ||
          (message.kind === "image"
            ? sniffImageMime(bytes)
            : message.kind === "voice"
              ? "audio/webm"
              : "application/octet-stream"),
      });
    } else {
      const url =
        message.image?.localUrl ??
        message.file?.localUrl ??
        message.voice?.localUrl ??
        message.video?.localUrl;
      if (!url) {
        reportRetryUnavailable(convId, message.id, get);
        return;
      }
      const response = await fetch(url);
      await assertMessageContext(ctx);
      blob = await response.blob();
      await assertMessageContext(ctx);
    }
    if (message.kind === "image" && message.image)
      await dispatchImageSend(
        ctx,
        convId,
        blob,
        message.image.width,
        message.image.height,
        cid,
        get,
      );
    else if (message.kind === "file" && message.file)
      await dispatchFileSend(
        ctx,
        convId,
        new File([blob], message.file.name, { type: message.uploadMimeType || blob.type }),
        cid,
        get,
      );
    else if (message.kind === "voice" && message.voice)
      await dispatchVoiceSend(ctx, convId, blob, message.voice.seconds, cid, get);
    else if (message.kind === "video" && message.video?.name)
      await dispatchVideoSend(
        ctx,
        convId,
        new File([blob], message.video.name, { type: message.uploadMimeType || blob.type }),
        cid,
        get,
      );
  } catch (error) {
    failOperation(ctx, convId, cid, error, get);
  }
}
/** 锁定/退出立即取消消息定时器，旧回调不能改新作用域。 */
export function clearMessageTimers(): void {
  for (const timer of ackTimers.values()) clearTimeout(timer);
  for (const timer of typingTimers.values()) clearTimeout(timer);
  ackTimers.clear();
  typingTimers.clear();
  historyVersions.clear();
  clearing.clear();
}
