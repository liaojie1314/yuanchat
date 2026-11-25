/**
 * useChatBootstrap — 聊天数据源初始化 Hook
 *
 * @description
 * 在 MainLayout（登录后布局层）挂载时调用一次，按模式接线：
 * - Mock 模式（VITE_ENABLE_MOCK=true）：注入 demo 会话/消息，
 *   sendText 走 setTimeout 模拟回执，不建立任何网络连接
 * - 真实模式：注册 WebSocket 帧处理器 → 拉会话列表 + presence 快照 → 建立连接；
 *   重连成功后自动重拉会话列表并清空消息缓存（重新按需加载，防止漏消息）
 *
 * 挂在布局层保证聊天/通讯录/设置切页不断连（presence、消息帧全程可达）；
 * 登出（布局卸载）时断开连接。
 */
import { useEffect } from "react";
import i18n from "@yuanchat/design-system/i18n";
import { dateKeyOf, formatListTime, mapConversation, conversationUpdatePatch } from "../api/chat";
import { fetchPresence } from "../api/presence";
import { notifyIncoming } from "../notify";
import {
  DEMO_CONVERSATIONS,
  DEMO_FRIENDS,
  DEMO_MESSAGES,
  DEMO_REQUESTS,
  DEMO_TYPING,
} from "../mocks/demoData";
import { useAuthStore } from "../store/authStore";
import { useContactStore } from "../store/contactStore";
import { useConversationStore, type Conversation } from "../store/conversationStore";
import { useMomentsStore } from "../store/momentsStore";
import { setE2EEContext, setMessageMockMode, useMessageStore } from "../store/messageStore";
import { decryptFrom } from "../crypto/e2eeManager";
import { captureException } from "../observability/sentry";
import { usePresenceStore } from "../store/presenceStore";
import { keepOnlyUnconfirmed, revokeAllLocalPreviews } from "../store/resetStores";
import {
  startLocalStore,
  reconcileOnForeground,
  reportVaultFailure,
} from "../store/localStoreLifecycle";
import { currentVault, assertVaultCurrent } from "../vault/runtime";
import { useVaultStore } from "../store/vaultStore";
import { reconcileConversation } from "../store/messageLocalSync";
import { getConversation } from "../localdb/conversations";
import { persistConversationList } from "../store/conversationLocalSync";
import { drainOutboxFileCleanup, flushOutbox } from "../store/outboxSync";
import type { ClientFrames } from "../ws/chatSocket";
import type { VaultContext } from "../vault/types";
import { showToast } from "../store/toastStore";
import { previewBodyOf } from "../utils/messagePreview";
import type { ChatMessage } from "../store/messageStore";
import { ringtone } from "../webrtc/ringtone";
import { callFrameHandlers } from "./useCallSocket";
import { chatSocket } from "../ws/chatSocket";

interface ImportMetaEnv {
  VITE_ENABLE_MOCK?: string;
}

/** 构建环境只控制网络演示模式，不能绕过本地解锁 Gate。 */
export function isMockEnabled(): boolean {
  if (typeof import.meta === "undefined") return false;
  const env = (import.meta as { env?: ImportMetaEnv }).env;
  return !!env && env.VITE_ENABLE_MOCK === "true";
}

/** 帧处理器只需注册一次（模块级防重） */
let wired = false;

/**
 * 处理服务端 `error` 帧。
 *
 * @remarks 服务端有 21 个 `sendError` 调用点（贴纸/图片/文件/语音字段校验、文本超长、
 *   BLOCKED、无效 mention/quote、落库失败 500 等）。此前只认 `message === "BLOCKED"`，
 *   其余 20 种连 `code` 都不看就丢弃——消息停在 sending 直到 5s ack 超时才无理由变
 *   failed，用户既不知原因、重试还会以同一帧再失败。任何新增服务端校验都会重现该症状，
 *   故这里做通用分发。服务端 `message` 是英文技术描述，只送 Sentry 不直接展示。
 */
export function applyErrorFrame(p: { code: number; message: string; client_msg_id?: string }) {
  if (p.client_msg_id) {
    useMessageStore.getState().failByClientMsgId(p.client_msg_id);
  }
  if (p.message === "BLOCKED") {
    showToast("error", i18n.t("chat.message.blockedRejected"));
  } else if (p.code === 400) {
    showToast("error", i18n.t("chat.error.invalidFrame"));
  } else if (p.code === 403) {
    showToast("error", i18n.t("chat.error.rejected"));
  } else {
    showToast("error", i18n.t("chat.error.serverError"));
  }
  captureException(new Error(`ws error frame ${p.code}: ${p.message}`), {
    clientMsgId: p.client_msg_id,
  });
}

function wireSocket() {
  if (wired) return;
  wired = true;

  chatSocket.setTokenProvider(
    () =>
      useVaultStore.getState().snapshot.phase === "ready" &&
      useAuthStore.getState().isCurrentSession()
        ? useAuthStore.getState().accessToken
        : null,
    () => useAuthStore.getState().sessionId ?? useAuthStore.getState().accessToken,
  );
  chatSocket.onSessionRevoked = (sessionId) => useAuthStore.getState().clearSession(sessionId);

  // E2EE 上下文：仅单聊有对端 id，群聊返回 undefined 即整体走明文
  //（群聊 E2EE 需 Sender Key 方案，v1.1 再做）
  setE2EEContext(
    () => useAuthStore.getState().user?.id,
    (conversationId) => {
      const conv = useConversationStore
        .getState()
        .conversations.find((c) => c.id === conversationId);
      return conv?.type === "private" ? conv.peerId : undefined;
    },
  );

  chatSocket.setHandlers({
    "message.ack": async (p) => {
      const ctx = currentVault();
      await useMessageStore
        .getState()
        .applyAck(p.client_msg_id, p.message_id, p.conversation_id, p.seq, p.timestamp);
      assertVaultCurrent(ctx);
      const accepted = useMessageStore
        .getState()
        .messagesByConv[p.conversation_id]?.some((m) => m.id === p.message_id && m.seq === p.seq);
      if (accepted)
        await useConversationStore
          .getState()
          .updateConversation(p.conversation_id, { lastSeq: p.seq, myLastReadSeq: p.seq });
    },

    "message.receive": async (p) => {
      const ctx = currentVault();
      const msg = await decryptFrom(ctx, p);
      assertVaultCurrent(ctx);
      // 清空/成员移除后的旧帧不能重新挂可显示对象或发通知。
      if (msg.recalled) return;
      const local = await getConversation(ctx, p.conversation_id);
      const gap = msg.availability !== "unavailable" && !!local && p.seq > local.maxSeq;
      const readSeq = Math.min(p.seq, local?.maxSeq ?? 0);
      assertVaultCurrent(ctx);
      useMessageStore.getState().receiveMessage(msg);
      const convStore = useConversationStore.getState();
      const conv = convStore.conversations.find((c) => c.id === p.conversation_id);
      const fresh = p.seq > (conv?.lastSeq ?? 0);
      const isSystem = msg.kind === "system";
      const body =
        msg.availability === "unavailable"
          ? i18n.t("e2ee.undecryptable")
          : previewBodyOf(msg.kind, msg.text);
      const preview =
        conv?.type === "group" && !msg.isSelf && !isSystem ? p.sender_nickname + ": " + body : body;
      const time = formatListTime(new Date(p.timestamp).toISOString());
      if (msg.isSelf)
        await convStore.updateConversation(p.conversation_id, {
          lastMessage: preview,
          lastTime: time,
          lastSeq: p.seq,
        });
      else await convStore.applyIncoming(p.conversation_id, preview, time, p.seq);
      assertVaultCurrent(ctx);
      if (!msg.isSelf && fresh && conv)
        notifyIncoming({ name: conv.name, isMuted: conv.isMuted }, preview);
      if (p.mentions?.includes(ctx.userId) && convStore.activeId !== p.conversation_id)
        await convStore.markMentioned(p.conversation_id);
      if (
        !msg.isSelf &&
        msg.availability !== "unavailable" &&
        convStore.activeId === p.conversation_id &&
        readSeq > 0
      ) {
        const latest = await getConversation(ctx, p.conversation_id);
        const confirmed = (latest?.dto as Conversation | undefined)?.myLastReadSeq ?? 0;
        if (readSeq > confirmed) {
          await convStore.updateConversation(p.conversation_id, { myLastReadSeq: readSeq });
          assertVaultCurrent(ctx);
          const saved = await getConversation(ctx, p.conversation_id);
          if ((saved?.dto as Conversation | undefined)?.myLastReadSeq === readSeq)
            chatSocket.send("message.read", { conversation_id: p.conversation_id, seq: readSeq });
        }
      }
      if (gap)
        void reconcileConversation(ctx, p.conversation_id, ctx.userId).catch((error) =>
          reportVaultFailure(error, ctx),
        );
      await useVaultStore.getState().refreshE2EE(ctx);
    },

    "message.read": async (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      if (p.user_id === selfId) {
        // 自己其他设备读了：同步未读清零
        await useConversationStore.getState().updateConversation(p.conversation_id, {
          unreadCount: 0,
          myLastReadSeq: p.seq,
        });
        return;
      }
      // 对方读了：把自己已送达的消息翻成已读
      useMessageStore.getState().applyRead(p.conversation_id, p.seq);
      // 同时推进会话上的「别人最落后已读水位」，否则下次重进会话、重拉历史时
      // mapMessage 会按旧水位把这些气泡又算回「已送达」，双勾当场退回单勾。
      //
      // 只对单聊做：这一帧带的是某**一个**成员的水位，单聊里「别人」只有对方一人，
      // 他的水位就是最小值。群聊里拿一个人的水位当全群最小值会偏乐观
      // （还有人没读也显示已读），故留给会话列表接口按 min() 如实算。
      const conv = useConversationStore
        .getState()
        .conversations.find((c) => c.id === p.conversation_id);
      if (conv?.type === "private" && p.seq > (conv.othersMinReadSeq ?? 0)) {
        await useConversationStore.getState().updateConversation(p.conversation_id, {
          othersMinReadSeq: p.seq,
        });
      }
    },

    "message.recalled": async (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      await useMessageStore
        .getState()
        .applyRecall(p.conversation_id, p.message_id, p.operator_nickname);
      const convStore = useConversationStore.getState();
      const conv = convStore.conversations.find((c) => c.id === p.conversation_id);
      // 撤回的是最后一条时刷新列表预览
      if (conv && conv.lastSeq === p.seq) {
        await convStore.updateConversation(p.conversation_id, {
          lastMessage: i18n.t(
            p.operator_id === selfId ? "chat.message.revokedBySelf" : "chat.message.revokedBy",
            { name: p.operator_nickname },
          ),
        });
      }
    },

    "message.edited": async (p) => {
      await useMessageStore
        .getState()
        .applyEdited(p.conversation_id, p.message_id, p.text, p.edit_count);
      // 编辑最后一条时会话列表预览必须同步刷新，否则实时下预览停在旧文本
      //（刷新页面后服务端 GetLastMessage 实时查库会给出新文本，此处只补实时缺口）
      const convStore = useConversationStore.getState();
      const conv = convStore.conversations.find((c) => c.id === p.conversation_id);
      if (!conv || conv.lastSeq !== p.seq) return;
      // 群聊里他人的消息预览带"昵称: "前缀（口径同 message.receive）。edited 帧不含昵称，
      // 改从本地这条消息上取——applyEdited 刚刚更新过它，昵称必然在位。
      const edited = (useMessageStore.getState().messagesByConv[p.conversation_id] ?? []).find(
        (m) => m.id === p.message_id,
      );
      const prefix =
        conv.type === "group" && edited && !edited.isSelf && edited.senderName
          ? edited.senderName + ": "
          : "";
      await convStore.updateConversation(p.conversation_id, { lastMessage: prefix + p.text });
    },

    typing: (p) => {
      useMessageStore.getState().setTyping(p.conversation_id, p.nickname);
    },

    "message.reaction": (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      useMessageStore
        .getState()
        .applyReaction(
          p.conversation_id,
          p.message_id,
          p.emoji,
          p.count,
          p.user_id === selfId ? p.reacted : undefined,
        );
    },

    "user.profile_updated": async (p) => {
      if (!useAuthStore.getState().isCurrentSession()) return;
      const profile = { id: p.id, nickname: p.nickname, avatarUrl: p.avatar_url };
      useAuthStore.getState().applyProfile(profile);
      await useContactStore.getState().applyProfile(profile);
    },

    "contact.request": (p) => {
      useContactStore.getState().applyIncomingRequest({
        id: p.request_id,
        direction: "in",
        status: 0,
        message: p.message || "",
        peer: {
          id: p.requester.id,
          nickname: p.requester.nickname,
          avatarUrl: p.requester.avatar_url,
          shortId: p.requester.short_id,
        },
        updatedAt: new Date(p.created_at).toISOString(),
      });
    },

    "contact.accepted": async (p) => {
      await useContactStore.getState().applyAccepted(
        p.request_id,
        {
          id: p.friend.id,
          nickname: p.friend.nickname,
          avatarUrl: p.friend.avatar_url,
          shortId: p.friend.short_id,
        },
        p.conversation_id,
      );
    },

    "conversation.created": async (p) => {
      const conv = mapConversation(p.conversation);
      const convStore = useConversationStore.getState();
      // 发起者已由 POST 响应把会话插入本地：按 id 去重，避免帧重复冒出
      if (convStore.conversations.some((c) => c.id === conv.id)) return;
      await convStore.addConversation(conv);
    },

    "conversation.updated": async (p) => {
      await useConversationStore
        .getState()
        .updateConversation(p.conversation_id, conversationUpdatePatch(p));
    },

    "conversation.removed": async (p) => {
      const ctx = currentVault();
      await useConversationStore.getState().removeConversation(p.conversation_id);
      assertVaultCurrent(ctx);
      if (p.reason === "kicked") showToast("info", i18n.t("chat.group.kickedNotice"));
      else if (p.reason === "dissolved") showToast("info", i18n.t("chat.group.dissolvedNotice"));
    },

    "conversation.role_changed": (p) => {
      useConversationStore.getState().applyRoleChanged(p.conversation_id);
      // 只对"别人对我"的角色变更 toast（自己发起的操作由 UI 层反馈；系统消息帧另行入流）
      const selfId = useAuthStore.getState().user?.id;
      if (p.user_id !== selfId || p.changed_by === selfId) return;
      if (p.new_role === 2) showToast("info", i18n.t("group.becameOwnerToast"));
      else if (p.new_role === 1) showToast("info", i18n.t("group.becameAdminToast"));
      else showToast("info", i18n.t("group.revokedAdminToast"));
    },

    "friend.removed": async (p) => {
      await useContactStore.getState().removeFriend(p.friend_id);
    },

    "moments.activity": (p) => {
      // statusEmoji / postPreview / postThumbKey 帧上没有：互动页进入时会拉一次
      // 完整列表补齐，红点与「谁做了什么」这一行本帧已够渲染
      useMomentsStore.getState().pushActivity({
        id: p.id,
        kind: p.kind === 1 ? 1 : 2,
        postId: p.post_id,
        actor: {
          id: p.actor_id,
          nickname: p.actor_nickname,
          avatarUrl: p.actor_avatar_url,
          statusEmoji: "",
        },
        commentPreview: p.comment_preview,
        postPreview: "",
        postThumbKey: "",
        read: false,
        createdAt: p.created_at,
      });
    },

    error: applyErrorFrame,

    presence: (p) => {
      useConversationStore.getState().applyPresence(p.user_id, p.online);
      usePresenceStore.getState().applyPresence(p.user_id, p.online);
    },

    // 四个通话帧与桌面通话窗口共用同一份处理器（见 useCallSocket）
    ...callFrameHandlers,
  });

  chatSocket.onReconnect = async () => {
    const ctx = currentVault();
    await useConversationStore.getState().loadConversations();
    assertVaultCurrent(ctx);
    try {
      const ids = await fetchPresence();
      assertVaultCurrent(ctx);
      useConversationStore.getState().applyPresenceSnapshot(ids);
      usePresenceStore.getState().applySnapshot(ids);
    } catch (error) {
      reportVaultFailure(error, ctx);
    }
    assertVaultCurrent(ctx);
    revokeAllLocalPreviews(true);
    keepOnlyUnconfirmed();
    const activeId = useConversationStore.getState().activeId;
    if (activeId) await useMessageStore.getState().loadHistory(activeId);
    await useContactStore.getState().loadRequests();
  };
  chatSocket.onConnected = async () => {
    const ctx = currentVault();
    await drainOutboxFileCleanup(ctx);
    await flushOutbox(ctx, (payload) =>
      chatSocket.send("message.send", payload as ClientFrames["message.send"]),
    );
  };
  chatSocket.onFrameError = (error) => reportVaultFailure(error);
  chatSocket.onForeground = reconcileOnForeground;
}

/** 演示数据注入（幂等：列表已有数据时跳过） */
async function injectDemoData(ctx: VaultContext) {
  setMessageMockMode(true);
  if (useConversationStore.getState().conversations.length === 0) {
    await persistConversationList(ctx, DEMO_CONVERSATIONS);
    assertVaultCurrent(ctx);
    useConversationStore.setState({ conversations: DEMO_CONVERSATIONS });
  }
  const msgState = useMessageStore.getState();
  if (Object.keys(msgState.messagesByConv).length === 0) {
    // demo 消息无 created_at：dateKey 统一按"今天"补（分隔线要用），createdAtMs 按"刚刚"补。
    // 后者不补的话撤回（2 分钟）与编辑（5 分钟）的窗口判定拿不到发送时间，一律判成不可用 ——
    // mock 模式下这两个菜单项恒不出现，演示与 E2E 都测不到（见 canEdit / recallStillOpen）
    const todayKey = dateKeyOf(new Date());
    const nowMs = Date.now();
    const withDateKey: Record<string, ChatMessage[]> = {};
    for (const [convId, list] of Object.entries(DEMO_MESSAGES)) {
      withDateKey[convId] = list.map((m) => ({
        ...m,
        dateKey: todayKey,
        createdAtMs: m.createdAtMs ?? nowMs,
      }));
    }
    useMessageStore.setState({ messagesByConv: withDateKey, typingByConv: DEMO_TYPING });
  }
  if (useContactStore.getState().friends.length === 0) {
    useContactStore.setState({ friends: DEMO_FRIENDS, requests: DEMO_REQUESTS });
  }
}

/** 在已解锁主布局启动本地水合、真实帧接线或演示数据，并在卸载时断开网络。 */
export function useChatBootstrap() {
  useEffect(() => {
    // 被叫侧响铃时没有任何用户手势，AudioContext 会停在 suspended —— 静音来电
    // 与「没收到来电」在用户看来完全一样。这里借应用的首个 pointerdown 预热
    ringtone.primeOnFirstGesture();

    const ctx = currentVault();
    const mock = isMockEnabled();
    if (!mock) {
      setMessageMockMode(false);
      wireSocket();
    }
    let alive = true;
    void (async () => {
      try {
        await startLocalStore(ctx);
        if (!alive) return;
        assertVaultCurrent(ctx);
        if (mock) {
          await injectDemoData(ctx);
          return;
        }
        await useConversationStore.getState().loadConversations();
        const ids = await fetchPresence();
        if (!alive) return;
        assertVaultCurrent(ctx);
        useConversationStore.getState().applyPresenceSnapshot(ids);
        usePresenceStore.getState().applySnapshot(ids);
        await useContactStore.getState().loadRequests();
        if (alive) chatSocket.connect();
      } catch (error) {
        reportVaultFailure(error, ctx);
        // 网络暂时失败保留已认证本地列表，仍可等待正常重连。
        if (alive) {
          try {
            assertVaultCurrent(ctx);
            chatSocket.connect();
          } catch {
            /* 锁定状态不拨号。 */
          }
        }
      }
    })();

    return () => {
      alive = false;
      chatSocket.disconnect();
    };
  }, []);
}
