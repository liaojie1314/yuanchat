/**
 * 会话状态管理 Store
 *
 * @description
 * 管理聊天会话列表的全局状态，包括：
 * - 会话列表（conversations）：所有的单聊和群聊
 * - 当前活跃会话（activeId）：用户在哪个聊天窗口中
 * - 未读计数：每个会话的未读消息数量
 * - 会话操作：加载、添加、更新、设置活跃、清理未读
 *
 * 这是 IM 应用最核心的 Store 之一，ChatPage、ConversationList、
 * ChatWindow、ChatDetail 等组件都依赖它。
 *
 * 数据来源：
 * - 真实模式：loadConversations() 拉取 REST 会话列表，
 *   WebSocket 推送经 applyIncoming / applyReadReceipt 增量更新
 * - Mock 模式：useChatBootstrap 注入 demo 数据（mocks/demoData.ts）
 *
 * @see Conversation 查看会话数据结构
 */
import { create } from "zustand";
import { fetchConversations } from "../api/chat";
import { chatSocket } from "../ws/chatSocket";
import { useAuthStore } from "./authStore";
import { useContactStore } from "./contactStore";
import { currentVault, assertVaultCurrent } from "../vault/runtime";
import { VaultError, type VaultContext } from "../vault/types";
import { getConversation, prepareConversationWrite } from "../localdb/conversations";
import { listMessagesDesc } from "../localdb/messages";
import { useMessageStore, type ChatMessage } from "./messageStore";
import { withVaultWrite, commitVaultBatch } from "../vault/writer";
import { reportVaultFailure } from "./localStoreLifecycle";
import {
  persistConversationList,
  hydrateConversationList,
  persistConversationPatch,
  forgetConversation,
} from "./conversationLocalSync";

/** 用户/会话在线状态（比布尔 isOnline 更细，isOnline 保留兼容旧组件与测试） */
export type Presence = "online" | "away" | "busy" | "offline";

/**
 * 会话数据结构
 *
 * @description 单聊（private）和群聊（group）共用此结构，
 * 通过 `type` 字段区分类别。
 */
export interface Conversation {
  /** 会话唯一 ID（UUID） */
  id: string;
  /** 会话类型：单聊 / 群聊 */
  type: "private" | "group";
  /** 会话显示名称（单聊时是对方昵称，群聊时是群名） */
  name: string;
  /** 头像 URL，为 null 时显示首字母头像 */
  avatarUrl?: string | null;
  /** 最后一条消息的预览文本 */
  lastMessage?: string;
  /** 最后一条消息的时间标签 */
  lastTime?: string;
  /** 未读消息计数，0 时不显示角标 */
  unreadCount: number;
  /**
   * 除自己外所有成员里最落后的已读水位。
   * 自己发的消息 seq ≤ 它才算真被看到；群里只要有人没读到就不算。
   */
  othersMinReadSeq?: number;
  /** 对方/群聊中是否有人在线 */
  isOnline?: boolean;
  /** 是否开启免打扰模式 */
  isMuted: boolean;
  /** 是否置顶（置顶会话在列表中单独分组靠前显示） */
  isPinned?: boolean;
  /** 置顶时间（ISO 字符串，服务端 pinned_at；置顶组内按此倒序） */
  pinnedAt?: string;
  /** 单聊对方的在线状态（不设置时回退 isOnline 布尔值） */
  presence?: Presence;
  /** 未发送的草稿内容，非空时列表预览显示 [草稿] 前缀 */
  draft?: string;
  /** 最后一条消息中是否 @ 了我（列表预览高亮 [@你]） */
  mentionedMe?: boolean;
  /** 群聊成员总数 */
  memberCount?: number;
  /**
   * 群聊成员头像（最多 9 个，按成员列表顺序；仅群聊有，用于拼合群头像）
   *
   * @remarks 未设头像的成员占一个空串，不跳过——按下标渲染才不会错位，
   * 空串位置由调用方用该成员昵称首字兜底。群自身设了 avatarUrl 时优先用群头像。
   */
  memberAvatars?: string[];
  /**
   * 群聊成员昵称（与 {@link Conversation.memberAvatars} 同序等长）
   *
   * @remarks 只用于头像缺失那一格：取首字显示并据此算稳定配色。
   *   缺这个数组时调用方退回群名首字，不会报错。
   */
  memberNames?: string[];
  /** 群聊当前在线人数 */
  onlineCount?: number;
  /** 群公告/置顶消息（聊天窗口顶部 pin-bar 显示） */
  pinnedMessage?: string;
  /** 会话最新消息的 seq（服务端分配，已读上报用） */
  lastSeq?: number;
  /** 我的已读进度 seq */
  myLastReadSeq?: number;
  /** 单聊对端用户 ID */
  peerId?: string;
  /** 成员/角色变更版本号（role_changed 帧递增，详情面板据此重拉成员） */
  memberVersion?: number;
  /** 群消息 @ 我未读标记（列表侧显示 [@我] 前缀 / 红点，进入会话调 MarkRead 清零） */
  mentionUnread?: boolean;
  /** 群公告全文（管理员编辑，空/undefined 表示未设置或已清除；详情面板 + 顶部横幅显示） */
  announcement?: string;
  /** 公告最近一次更新时间（RFC3339），横幅未读态据此与 localStorage 已读标记比对 */
  announcementUpdatedAt?: string;
}

interface ConversationState {
  /** 会话列表，按时间降序排列 */
  conversations: Conversation[];
  /** 当前活跃的会话 ID，为 null 时显示 "选择会话" 占位 */
  activeId: string | null;
  /** 列表加载中（首次拉取时骨架屏用） */
  loading: boolean;
  /** 从后端拉取会话列表（真实模式 bootstrap 调用） */
  loadConversations: () => Promise<void>;
  /** 设置当前活跃会话 */
  setActive: (id: string | null) => void;
  /** 添加新会话到列表顶部 */
  addConversation: (conv: Conversation) => Promise<void>;
  /** 更新某个会话的部分字段 */
  updateConversation: (id: string, partial: Partial<Conversation>) => Promise<void>;
  /** 接收一条已读回执；读者上报与相对本账号的聚合水位分别处理。 */
  applyReadReceipt: (id: string, isSelf: boolean, seq: number, othersMin?: number) => Promise<void>;
  /** 收到新消息：更新预览/时间/lastSeq，非活跃会话未读 +1，会话置顶到列表首位 */
  applyIncoming: (convId: string, preview: string, time: string, seq: number) => Promise<void>;
  /** 增加指定会话的未读计数（收到新消息时调用） */
  incrementUnread: (id: string) => Promise<void>;
  /** 清零指定会话的未读计数并上报已读进度（用户点击进入会话时调用） */
  clearUnread: (id: string) => Promise<void>;
  /** 从列表移除会话（被踢/退群/解散）；若正是活跃会话则回到未选中态 */
  removeConversation: (id: string) => Promise<void>;
  /** presence 帧：按 peerId 单点更新单聊在线态 */
  applyPresence: (userId: string, online: boolean) => void;
  /** 登录/重连快照：命中集合的单聊 online，其余单聊 offline（群聊不动） */
  applyPresenceSnapshot: (onlineIds: string[]) => void;
  /** role_changed 帧：递增会话 memberVersion，驱动详情面板重拉成员 */
  applyRoleChanged: (conversationId: string) => void;
  /** 群消息 @ 我：置 mentionUnread 为 true（非活跃会话时列表红点） */
  markMentioned: (conversationId: string) => Promise<void>;
  /** MarkRead 清零 mentionUnread（配合 clearUnread 内部调用） */
  clearMention: (conversationId: string) => Promise<void>;
}

type ConversationPatch =
  | Partial<Conversation>
  | ((previous: Conversation) => Partial<Conversation> | undefined);

/**
 * 会话 Store Hook
 *
 * @example
 * // 获取所有会话
 * const conversations = useConversationStore((s) => s.conversations);
 *
 * @example
 * // 获取并设置活跃会话
 * const { activeId, setActive } = useConversationStore();
 * setActive("uuid-123"); // 切换到指定会话
 * setActive(null);       // 取消选择
 */
/** 从最新认证行应用局部变更，避免迟到的公开资料更新覆盖并发消息预览或未读。 */
async function persistPartial(
  ctx: VaultContext,
  id: string,
  patch: ConversationPatch,
): Promise<Conversation> {
  return withVaultWrite(ctx, async (lease) => {
    const old = await getConversation(ctx, id);
    if (!old) throw new VaultError("conflict");
    const previous = old.dto as Conversation;
    const partial = typeof patch === "function" ? patch(previous) : patch;
    if (!partial) return previous;
    const dto: Conversation = { ...previous, ...partial };
    dto.lastSeq = Math.max(previous.lastSeq ?? 0, partial.lastSeq ?? 0);
    if (partial.myLastReadSeq !== undefined) {
      const confirmed = previous.myLastReadSeq ?? 0;
      if (
        !Number.isSafeInteger(confirmed) ||
        confirmed < 0 ||
        !Number.isSafeInteger(partial.myLastReadSeq) ||
        partial.myLastReadSeq < 0
      )
        throw new VaultError("corrupt");
      dto.myLastReadSeq = Math.max(confirmed, partial.myLastReadSeq);
    }
    if (dto.type === "group" && dto.memberCount === 1) dto.othersMinReadSeq = 0;
    await commitVaultBatch(lease, [
      await prepareConversationWrite(lease, { ...old, dto, updatedAt: Date.now() }),
    ]);
    return dto;
  });
}

/** 会话变更先进入保险库，再同步视图和已送达气泡。 */
async function updateConversation(id: string, patch: ConversationPatch): Promise<void> {
  if (!useConversationStore.getState().conversations.some((c) => c.id === id)) return;
  let ctx: VaultContext | undefined;
  try {
    ctx = currentVault();
    const updated = await persistPartial(ctx, id, patch);
    assertVaultCurrent(ctx);
    const previous = useConversationStore.getState().conversations.find((c) => c.id === id);
    useConversationStore.setState((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? updated : c)),
    }));
    if (previous && (updated.othersMinReadSeq ?? 0) !== (previous.othersMinReadSeq ?? 0))
      useMessageStore.getState().applyRead(id, updated.othersMinReadSeq ?? 0);
  } catch (error) {
    reportVaultFailure(error, ctx);
  }
}

/** 会话列表与选择状态，业务变更先等待受保护投影。 */
export const useConversationStore = create<ConversationState>()((set, get) => ({
  conversations: [],
  activeId: null,
  loading: false,

  loadConversations: async () => {
    let ctx: VaultContext | undefined;
    try {
      ctx = currentVault();
      const sessionId = ctx.sessionId;
      set({ loading: true });
      if (!get().conversations.length) {
        const local = await hydrateConversationList(ctx);
        assertVaultCurrent(ctx);
        if (local.length) set({ conversations: local });
      }
      const before = useContactStore.getState().profiles;
      const fetched = await fetchConversations();
      assertVaultCurrent(ctx);
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      await useContactStore.getState().mergeProfiles(
        fetched.flatMap((c) =>
          c.type === "private" && c.peerId
            ? [{ id: c.peerId, nickname: c.name, avatarUrl: c.avatarUrl }]
            : [],
        ),
        before,
      );
      assertVaultCurrent(ctx);
      const profiles = useContactStore.getState().profiles;
      const conversations = fetched.map((c) => {
        const profile = c.type === "private" && c.peerId ? profiles[c.peerId] : undefined;
        return profile ? { ...c, name: profile.nickname, avatarUrl: profile.avatarUrl } : c;
      });
      await persistConversationList(ctx, conversations);
      const projected = await hydrateConversationList(ctx);
      assertVaultCurrent(ctx);
      set({ conversations: projected, loading: false });
      for (const conv of projected)
        useMessageStore.getState().applyRead(conv.id, conv.othersMinReadSeq ?? 0);
    } catch (error) {
      reportVaultFailure(error, ctx);
      if (ctx) {
        try {
          assertVaultCurrent(ctx);
          set({ loading: false });
        } catch {
          /* 旧请求不能回填新加载状态。 */
        }
      }
    }
  },

  setActive: (id) => set({ activeId: id }),

  addConversation: async (conv) => {
    let ctx: VaultContext | undefined;
    try {
      ctx = currentVault();
      await persistConversationPatch(ctx, conv.id, conv);
      assertVaultCurrent(ctx);
      set((s) => ({ conversations: [conv, ...s.conversations.filter((c) => c.id !== conv.id)] }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },

  updateConversation,

  applyReadReceipt: (id, isSelf, seq, othersMin) =>
    updateConversation(id, (previous) => {
      const patch: Partial<Conversation> = {};
      const others = previous.type === "group" ? othersMin : isSelf ? undefined : seq;
      if (
        others !== undefined &&
        Number.isSafeInteger(others) &&
        others > (previous.othersMinReadSeq ?? 0) &&
        !(previous.type === "group" && previous.memberCount === 1)
      )
        patch.othersMinReadSeq = others;

      const myRead = previous.myLastReadSeq ?? 0;
      if (isSelf && seq >= myRead) {
        if (seq > myRead) patch.myLastReadSeq = seq;
        // 迟到的自己设备回执没覆盖更新的消息时，保留列表的未读和 @ 提示。
        if (seq >= (previous.lastSeq ?? 0) && (previous.unreadCount || previous.mentionUnread)) {
          patch.unreadCount = 0;
          patch.mentionUnread = false;
        }
      }
      return Object.keys(patch).length ? patch : undefined;
    }),

  removeConversation: async (id) => {
    let ctx: VaultContext | undefined;
    try {
      ctx = currentVault();
      await forgetConversation(ctx, id);
      assertVaultCurrent(ctx);
      set((s) => ({
        conversations: s.conversations.filter((c) => c.id !== id),
        activeId: s.activeId === id ? null : s.activeId,
      }));
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },

  applyPresence: (userId, online) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.type === "private" && c.peerId === userId
          ? { ...c, presence: online ? "online" : "offline" }
          : c,
      ),
    })),

  applyPresenceSnapshot: (onlineIds) => {
    const online = new Set(onlineIds);
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.type === "private" && c.peerId
          ? { ...c, presence: online.has(c.peerId) ? "online" : "offline" }
          : c,
      ),
    }));
  },

  applyRoleChanged: (conversationId) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId ? { ...c, memberVersion: (c.memberVersion ?? 0) + 1 } : c,
      ),
    })),

  markMentioned: (id) => get().updateConversation(id, { mentionUnread: true }),
  clearMention: (id) => get().updateConversation(id, { mentionUnread: false }),

  applyIncoming: async (id, preview, time, seq) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv || seq < (conv.lastSeq ?? 0)) return;
    const ctx = currentVault();
    await get().updateConversation(id, {
      lastMessage: preview,
      lastTime: time,
      lastSeq: seq,
      unreadCount:
        get().activeId === id || seq <= (conv.lastSeq ?? 0)
          ? conv.unreadCount
          : conv.unreadCount + 1,
    });
    try {
      assertVaultCurrent(ctx);
      set((s) => ({
        conversations: [
          ...s.conversations.filter((c) => c.id === id),
          ...s.conversations.filter((c) => c.id !== id),
        ],
      }));
    } catch {
      /* 锁定后不重新排序新会话的列表。 */
    }
  },

  incrementUnread: async (id) => {
    const conv = get().conversations.find((c) => c.id === id);
    if (conv) await get().updateConversation(id, { unreadCount: conv.unreadCount + 1 });
  },

  clearUnread: async (id) => {
    if (!get().conversations.some((conv) => conv.id === id)) return;
    let ctx: VaultContext | undefined;
    try {
      ctx = currentVault();
      const context = ctx;
      const result = await withVaultWrite(context, async (lease) => {
        const old = await getConversation(context, id);
        if (!old) throw new VaultError("conflict");
        const previous = old.dto as Conversation;
        const confirmed = previous.myLastReadSeq ?? 0;
        const requested = Math.max(confirmed, previous.lastSeq ?? confirmed);
        if (
          !Number.isSafeInteger(confirmed) ||
          confirmed < 0 ||
          !Number.isSafeInteger(requested) ||
          requested < 0
        )
          throw new VaultError("corrupt");
        const rows = await listMessagesDesc(
          context,
          id,
          requested === Number.MAX_SAFE_INTEGER ? 0 : requested + 1,
          Number.MAX_SAFE_INTEGER,
        );
        const blocked = rows.filter(
          (row) =>
            row.seq > confirmed &&
            (row.dto as ChatMessage).availability === "unavailable" &&
            !(row.dto as ChatMessage).recalled,
        );
        const target = Math.max(
          confirmed,
          Math.min(requested, blocked[0]?.seq === undefined ? requested : blocked[0].seq - 1),
        );
        const partial = blocked.length > 0;
        const dto = {
          ...previous,
          myLastReadSeq: target,
          unreadCount: partial ? Math.max(previous.unreadCount, blocked.length) : 0,
          mentionUnread: partial
            ? Boolean(
                previous.mentionUnread ||
                blocked.some((row) => (row.dto as ChatMessage).mentions?.includes(context.userId)),
              )
            : false,
        };
        await commitVaultBatch(lease, [
          await prepareConversationWrite(lease, { ...old, dto, updatedAt: Date.now() }),
        ]);
        return { dto, target, confirmed };
      });
      assertVaultCurrent(context);
      set((s) => ({
        conversations: s.conversations.map((conv) => (conv.id === id ? result.dto : conv)),
      }));
      if (result.target > result.confirmed && result.target > 0)
        chatSocket.send("message.read", { conversation_id: id, seq: result.target });
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
  },
}));
