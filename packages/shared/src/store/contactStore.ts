/**
 * 联系人状态管理 Store
 *
 * @description
 * 管理好友列表与好友申请的全局状态：
 * - friends：好友列表（字母分组由 groupFriends selector 派生）
 * - requests：申请列表（收到 + 发出）
 * - pendingInCount：待我处理的申请数（"新的朋友"角标）
 *
 * 数据来源：
 * - 真实模式：loadFriends() / loadRequests() 拉 REST；
 *   WS `contact.request` / `contact.accepted` 帧经 applyIncomingRequest /
 *   applyAccepted 增量更新（useChatBootstrap 接线）
 * - Mock 模式：useChatBootstrap 注入 demo 数据
 *
 * accept 成功后把返回的 conversation_id 通过 conversationStore.loadConversations()
 * 带入会话列表（新会话含打招呼消息）。
 */
import { create } from "zustand";
import { pinyin } from "pinyin-pro";
import {
  acceptFriendRequest,
  deleteFriend as deleteFriendApi,
  fetchFriends,
  listFriendRequests,
  rejectFriendRequest,
  sendFriendRequest,
} from "../api/contacts";
import type { ContactUser, Friend, FriendRequestItem } from "../api/contacts";
import { fetchPublicProfile, type PublicProfile } from "../api/users";
import { useAuthStore } from "./authStore";
import { useConversationStore } from "./conversationStore";
import { assertVaultCurrent, currentVault } from "../vault/runtime";

// ========================================
// 字母分组
// ========================================

/** 昵称 → 索引字母：A-Z（中文取拼音首字母），其余归 "#" */
export function indexLetterOf(name: string): string {
  const first = (name || "").trim().charAt(0);
  if (!first) return "#";
  if (/[a-zA-Z]/.test(first)) return first.toUpperCase();
  if (/[一-龥]/.test(first)) {
    const py = pinyin(first, { pattern: "first", toneType: "none" });
    const letter = (py || "").charAt(0).toUpperCase();
    return /[A-Z]/.test(letter) ? letter : "#";
  }
  return "#";
}

/** 通讯录按昵称索引字母分组后的好友列表。 */
export interface FriendGroup {
  letter: string;
  friends: Friend[];
}

/** 好友列表 → 按索引字母分组排序（A-Z 在前，# 殿后） */
export function groupFriends(friends: Friend[]): FriendGroup[] {
  const byLetter = new Map<string, Friend[]>();
  for (const f of friends) {
    const letter = indexLetterOf(f.nickname);
    const list = byLetter.get(letter);
    if (list) {
      list.push(f);
    } else {
      byLetter.set(letter, [f]);
    }
  }
  const letters = Array.from(byLetter.keys()).sort((a, b) => {
    if (a === "#") return 1;
    if (b === "#") return -1;
    return a.localeCompare(b);
  });
  return letters.map((letter) => ({
    letter,
    friends: byLetter
      .get(letter)!
      .slice()
      .sort((a, b) => a.nickname.localeCompare(b.nickname, "zh-Hans-CN")),
  }));
}

// ========================================
// Store 定义
// ========================================

/** 头像与昵称的公开投影，不携带好友关系或其他资料字段。 */
type AvatarProfile = Pick<ContactUser, "id" | "nickname" | "avatarUrl">;

/** @description 好友列表与当前会话取得的公开头像资料。 */
interface ContactState {
  friends: Friend[];
  /** 非好友群成员也可收到公开资料；登出时一起清空。 */
  profiles: Record<string, AvatarProfile>;
  /** 资料推送同步已有联系人及单聊投影，不把群成员变成好友。 */
  applyProfile: (profile: AvatarProfile) => Promise<void>;
  /** 合并 HTTP 公开资料，只替换请求发起后未被更新的用户。 */
  mergeProfiles: (
    profiles: AvatarProfile[],
    before: Record<string, AvatarProfile>,
  ) => Promise<void>;
  /** 复用公开资料请求，同步当前头像投影并拒绝旧登录会话的迟到响应。 */
  loadProfile: (userId: string) => Promise<PublicProfile>;
  requests: FriendRequestItem[];
  /** 好友列表加载中（骨架屏用） */
  loading: boolean;
  /** 待我处理的申请数（角标） */
  pendingInCount: () => number;

  /** 拉取好友列表 */
  loadFriends: () => Promise<void>;
  /** 拉取申请列表 */
  loadRequests: () => Promise<void>;
  /** 发起好友申请（成功后由调用方刷新申请列表） */
  sendRequest: (targetId: string, message: string) => Promise<void>;
  /** 同意申请：建好友+会话，返回会话 ID（跳转聊天用） */
  accept: (requestId: string) => Promise<string>;
  /** 拒绝申请 */
  reject: (requestId: string) => Promise<void>;
  /** WS contact.request：收到新申请（插入/更新 + 角标随 pendingInCount 派生） */
  applyIncomingRequest: (item: FriendRequestItem) => void;
  /** WS contact.accepted：我发出的申请被同意（好友列表加人 + 出向申请翻状态） */
  applyAccepted: (requestId: string, friend: ContactUser, conversationId: string) => Promise<void>;
  /**
   * 本地移除好友 + 关联单聊会话（幂等）。
   * WS friend.removed 帧与 deleteFriend 成功后共用。
   */
  removeFriend: (friendId: string) => Promise<void>;
  /** 删除好友：REST 调用成功后本地清理（对方端由 WS 帧驱动） */
  deleteFriend: (friendId: string) => Promise<void>;
}

/** 联系人与公开头像 Store，HTTP 与推送共用当前资料投影。 */
export const useContactStore = create<ContactState>()((set, get) => ({
  friends: [],
  profiles: {},
  requests: [],
  loading: false,

  applyProfile: (profile) => get().mergeProfiles([profile], get().profiles),

  mergeProfiles: async (profiles, before) => {
    const ctx = currentVault();
    const current = get().profiles;
    const updates: Record<string, AvatarProfile> = {};
    for (const profile of profiles) {
      // 每次更新产生新对象；只比较本用户，其他人的推送不阻止这份 HTTP 资料生效。
      if (current[profile.id] === before[profile.id]) {
        updates[profile.id] = {
          id: profile.id,
          nickname: profile.nickname,
          avatarUrl: profile.avatarUrl,
        };
      }
    }
    if (Object.keys(updates).length === 0) return;
    set((s) => ({
      profiles: { ...s.profiles, ...updates },
      friends: s.friends.map((f) => (updates[f.id] ? { ...f, ...updates[f.id] } : f)),
      requests: s.requests.map((r) =>
        updates[r.peer.id] ? { ...r, peer: { ...r.peer, ...updates[r.peer.id] } } : r,
      ),
    }));
    const conversations = useConversationStore.getState();
    for (const c of conversations.conversations) {
      const profile = c.peerId ? updates[c.peerId] : undefined;
      if (c.type === "private" && profile) {
        await conversations.updateConversation(c.id, {
          name: profile.nickname,
          avatarUrl: profile.avatarUrl,
        });
        assertVaultCurrent(ctx);
      }
    }
  },

  loadProfile: async (userId) => {
    const auth = useAuthStore.getState();
    const sessionId = auth.sessionId ?? auth.accessToken;
    const before = get().profiles;
    const profile = await fetchPublicProfile(userId);
    if (!useAuthStore.getState().isCurrentSession(sessionId))
      throw new DOMException("", "AbortError");
    await get().mergeProfiles([profile], before);
    if (!useAuthStore.getState().isCurrentSession(sessionId))
      throw new DOMException("", "AbortError");
    const current = get().profiles[userId];
    // 本人资料读取也可修复漏掉的推送，但不覆盖请求途中已保存或收到的新本人资料。
    if (useAuthStore.getState().user === auth.user) useAuthStore.getState().applyProfile(current);
    return { ...profile, ...current };
  },

  pendingInCount: () => get().requests.filter((r) => r.direction === "in" && r.status === 0).length,

  loadFriends: async () => {
    const auth = useAuthStore.getState();
    const sessionId = auth.sessionId ?? auth.accessToken;
    const before = get().profiles;
    set({ loading: true });
    try {
      const friends = await fetchFriends();
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      await get().mergeProfiles(friends, before);
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      set({ friends: friends.map((f) => ({ ...f, ...get().profiles[f.id] })), loading: false });
    } catch {
      if (useAuthStore.getState().isCurrentSession(sessionId)) set({ loading: false });
    }
  },

  loadRequests: async () => {
    const auth = useAuthStore.getState();
    const sessionId = auth.sessionId ?? auth.accessToken;
    const before = get().profiles;
    try {
      const requests = await listFriendRequests();
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      await get().mergeProfiles(
        requests.map((r) => r.peer),
        before,
      );
      if (!useAuthStore.getState().isCurrentSession(sessionId)) return;
      set({
        requests: requests.map((r) => ({
          ...r,
          peer: { ...r.peer, ...get().profiles[r.peer.id] },
        })),
      });
    } catch {
      // 列表拉取失败保留现状（登录兜底 / 下次进入通讯录重试）
    }
  },

  sendRequest: async (targetId, message) => {
    await sendFriendRequest(targetId, message);
    await get().loadRequests();
  },

  accept: async (requestId) => {
    const conversationId = await acceptFriendRequest(requestId);
    // 本地立即翻状态（服务端已落库）
    set((s) => ({
      requests: s.requests.map((r) => (r.id === requestId ? { ...r, status: 1 as const } : r)),
    }));
    // 新好友 + 新会话（含打招呼消息）
    await Promise.all([get().loadFriends(), useConversationStore.getState().loadConversations()]);
    return conversationId;
  },

  reject: async (requestId) => {
    await rejectFriendRequest(requestId);
    set((s) => ({
      requests: s.requests.map((r) => (r.id === requestId ? { ...r, status: 2 as const } : r)),
    }));
  },

  applyIncomingRequest: (item) =>
    set((s) => {
      // 同一申请重复推送/重新申请：更新旧行并置顶
      const rest = s.requests.filter((r) => r.id !== item.id);
      // 关系事件携带创建时快照，不能把已收到的公开资料退回旧头像。
      return {
        requests: [{ ...item, peer: { ...item.peer, ...s.profiles[item.peer.id] } }, ...rest],
      };
    }),

  applyAccepted: async (requestId, friend, conversationId) => {
    set((s) => {
      const requests = s.requests.map((r) =>
        r.id === requestId ? { ...r, status: 1 as const } : r,
      );
      const exists = s.friends.some((f) => f.id === friend.id);
      const friends = exists
        ? s.friends
        : [...s.friends, { ...friend, ...s.profiles[friend.id], conversationId }];
      return { requests, friends };
    });
    // 新会话（含打招呼消息）进入会话列表
    await useConversationStore.getState().loadConversations();
  },

  removeFriend: async (friendId) => {
    const target = get().friends.find((f) => f.id === friendId);
    if (!target) return;
    set((s) => ({ friends: s.friends.filter((f) => f.id !== friendId) }));
    // 关联单聊会话同步移出列表（历史消息服务端保留，重新加好友可恢复）
    if (target.conversationId) {
      await useConversationStore.getState().removeConversation(target.conversationId);
    }
  },

  deleteFriend: async (friendId) => {
    await deleteFriendApi(friendId);
    await get().removeFriend(friendId);
  },
}));
