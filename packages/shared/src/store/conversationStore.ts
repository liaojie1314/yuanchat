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
  addConversation: (conv: Conversation) => void;
  /** 更新某个会话的部分字段 */
  updateConversation: (id: string, partial: Partial<Conversation>) => void;
  /** 收到新消息：更新预览/时间/lastSeq，非活跃会话未读 +1，会话置顶到列表首位 */
  applyIncoming: (convId: string, preview: string, time: string, seq: number) => void;
  /** 增加指定会话的未读计数（收到新消息时调用） */
  incrementUnread: (id: string) => void;
  /** 清零指定会话的未读计数并上报已读进度（用户点击进入会话时调用） */
  clearUnread: (id: string) => void;
  /** 从列表移除会话（被踢/退群/解散）；若正是活跃会话则回到未选中态 */
  removeConversation: (id: string) => void;
  /** presence 帧：按 peerId 单点更新单聊在线态 */
  applyPresence: (userId: string, online: boolean) => void;
  /** 登录/重连快照：命中集合的单聊 online，其余单聊 offline（群聊不动） */
  applyPresenceSnapshot: (onlineIds: string[]) => void;
  /** role_changed 帧：递增会话 memberVersion，驱动详情面板重拉成员 */
  applyRoleChanged: (conversationId: string) => void;
  /** 群消息 @ 我：置 mentionUnread 为 true（非活跃会话时列表红点） */
  markMentioned: (conversationId: string) => void;
  /** MarkRead 清零 mentionUnread（配合 clearUnread 内部调用） */
  clearMention: (conversationId: string) => void;
}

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
export const useConversationStore = create<ConversationState>()((set, get) => ({
  conversations: [],
  activeId: null,
  loading: false,

  loadConversations: async () => {
    const auth = useAuthStore.getState();
    const sessionId = auth.sessionId ?? auth.accessToken;
    set({ loading: true });
    // 冷启动先渲染本地：断网时这是用户唯一能看到的内容
    if (get().conversations.length === 0) {
      const local = await hydrateConversationList();
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      if (local.length > 0) set({ conversations: local });
    }
    try {
      const before = useContactStore.getState().profiles;
      const fetched = await fetchConversations();
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      // 单聊列表也能恢复漏掉的资料推送；请求途中更新的头像与昵称保留。
      useContactStore.getState().mergeProfiles(
        fetched.flatMap((c) =>
          c.type === "private" && c.peerId
            ? [{ id: c.peerId, nickname: c.name, avatarUrl: c.avatarUrl }]
            : [],
        ),
        before,
      );
      const profiles = useContactStore.getState().profiles;
      const conversations = fetched.map((c) => {
        const profile = c.type === "private" && c.peerId ? profiles[c.peerId] : undefined;
        return profile ? { ...c, name: profile.nickname, avatarUrl: profile.avatarUrl } : c;
      });
      set({ conversations, loading: false });
      // 整表替换 + 清僵尸会话（含其本地消息与 blob）
      void persistConversationList(conversations);
    } catch {
      // 失败时刻意保留已水合的本地列表，只关掉 loading
      if (useAuthStore.getState().isCurrentSession(sessionId)) set({ loading: false });
    }
  },

  setActive: (id) => set({ activeId: id }),

  // 新会话插入到列表最前面（最近聊天排最上）
  addConversation: (conv) => {
    set((s) => ({ conversations: [conv, ...s.conversations] }));
    persistConversationPatch(conv.id, conv);
  },

  // 使用 Partial<Conversation> 实现部分更新，无需传递完整对象
  updateConversation: (id, partial) => {
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? { ...c, ...partial } : c)),
    }));
    const updated = get().conversations.find((c) => c.id === id);
    if (updated !== undefined) persistConversationPatch(id, updated);
  },

  removeConversation: (id) => {
    set((s) => ({
      conversations: s.conversations.filter((c) => c.id !== id),
      activeId: s.activeId === id ? null : s.activeId,
    }));
    // 主动退群/解散：连本地消息与 blob 一起忘掉
    void forgetConversation(id);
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

  markMentioned: (conversationId) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId ? { ...c, mentionUnread: true } : c,
      ),
    })),

  clearMention: (conversationId) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId ? { ...c, mentionUnread: false } : c,
      ),
    })),

  applyIncoming: (convId, preview, time, seq) =>
    set((s) => {
      const conv = s.conversations.find((c) => c.id === convId);
      if (!conv) return s;
      const isActive = s.activeId === convId;
      const updated: Conversation = {
        ...conv,
        lastMessage: preview,
        lastTime: time,
        lastSeq: seq,
        unreadCount: isActive ? conv.unreadCount : conv.unreadCount + 1,
      };
      // 收到消息的会话移到列表最前
      return {
        conversations: [updated, ...s.conversations.filter((c) => c.id !== convId)],
      };
    }),

  incrementUnread: (id) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id ? { ...c, unreadCount: c.unreadCount + 1 } : c,
      ),
    })),

  clearUnread: (id) => {
    const conv = get().conversations.find((c) => c.id === id);
    // 有未读或已读进度落后时上报服务端（demo 会话无 lastSeq，自然跳过）
    if (conv && conv.lastSeq && (conv.myLastReadSeq ?? 0) < conv.lastSeq) {
      chatSocket.send("message.read", { conversation_id: id, seq: conv.lastSeq });
    }
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id
          ? {
              ...c,
              unreadCount: 0,
              mentionUnread: false,
              myLastReadSeq: c.lastSeq ?? c.myLastReadSeq,
            }
          : c,
      ),
    }));
  },
}));
