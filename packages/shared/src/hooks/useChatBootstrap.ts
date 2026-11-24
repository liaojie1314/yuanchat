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
import {
  dateKeyOf,
  formatFileMeta,
  formatListTime,
  formatMessageTime,
  mapConversation,
  conversationUpdatePatch,
  pseudoWave,
} from "../api/chat";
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
import { useConversationStore } from "../store/conversationStore";
import { useMomentsStore } from "../store/momentsStore";
import { setE2EEContext, setMessageMockMode, useMessageStore } from "../store/messageStore";
import { decryptFrom } from "../crypto/e2eeManager";
import { captureException } from "../observability/sentry";
import { usePresenceStore } from "../store/presenceStore";
import { keepOnlyUnconfirmed, resetChatStores, revokeAllLocalPreviews } from "../store/resetStores";
import { startLocalStore, reconcileOnForeground } from "../store/localStoreLifecycle";
import { showToast } from "../store/toastStore";
import { previewBodyOf } from "../utils/messagePreview";
import type { ChatMessage } from "../store/messageStore";
import { ringtone } from "../webrtc/ringtone";
import { callFrameHandlers } from "./useCallSocket";
import { chatSocket } from "../ws/chatSocket";

interface ImportMetaEnv {
  VITE_ENABLE_MOCK?: string;
}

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
    () => (useAuthStore.getState().isCurrentSession() ? useAuthStore.getState().accessToken : null),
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
    "message.ack": (p) => {
      useMessageStore
        .getState()
        .applyAck(p.client_msg_id, p.message_id, p.conversation_id, p.seq, p.timestamp);
      useConversationStore
        .getState()
        .updateConversation(p.conversation_id, { lastSeq: p.seq, myLastReadSeq: p.seq });
    },

    "message.receive": (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      const isSelf = p.sender_id === selfId;
      const iso = new Date(p.timestamp).toISOString();

      // E2EE 密文：就地解密后按普通文本消息渲染。
      // 自己发的密文无需解密（本端已有明文乐观条目，且棘轮状态不含
      // 自己发送链的解密密钥）；解密失败降级为占位提示，不丢消息。
      if (p.content.type === "e2ee") {
        if (isSelf) return;
        const outcome = decryptFrom(selfId, p.sender_id, {
          type: "e2ee",
          ratchet_key: p.content.ratchet_key ?? "",
          n: p.content.n ?? 0,
          pn: p.content.pn ?? 0,
          nonce: p.content.nonce ?? "",
          ciphertext: p.content.ciphertext ?? "",
          identity_key: p.content.identity_key,
          ephemeral_key: p.content.ephemeral_key,
          otk_id: p.content.otk_id,
        });
        p = {
          ...p,
          content: {
            type: "text",
            text: outcome.ok ? outcome.text : i18n.t("e2ee.undecryptable"),
          },
        };
      }

      const isImage = p.content.type === "image";
      const isSystem = p.content.type === "system";
      const isFile = p.content.type === "file";
      const isVoice = p.content.type === "voice";
      const isSticker = p.content.type === "sticker";
      const isVideo = p.content.type === "video";

      const kind: ChatMessage["kind"] = isSystem
        ? "system"
        : isImage
          ? "image"
          : isFile
            ? "file"
            : isVoice
              ? "voice"
              : isVideo
                ? "video"
                : isSticker
                  ? "sticker"
                  : "text";
      const msg: ChatMessage = {
        id: p.message_id,
        conversationId: p.conversation_id,
        kind,
        isSelf,
        senderName: p.sender_nickname,
        senderId: p.sender_id,
        senderAvatarUrl: p.sender_avatar_url,
        text: kind === "text" || kind === "system" ? p.content.text : undefined,
        image: isImage
          ? { key: p.content.key, width: p.content.width ?? 0, height: p.content.height ?? 0 }
          : undefined,
        file: isFile
          ? {
              name: p.content.name ?? "",
              ...formatFileMeta(p.content.name ?? "", p.content.size ?? 0),
              key: p.content.key,
            }
          : undefined,
        voice: isVoice
          ? {
              seconds: p.content.duration ?? 0,
              wave: pseudoWave(p.content.duration ?? 0),
              key: p.content.key,
            }
          : undefined,
        video: isVideo
          ? {
              duration: p.content.duration ?? 0,
              width: p.content.width ?? 0,
              height: p.content.height ?? 0,
              key: p.content.key,
              thumbKey: p.content.thumb_key,
              name: p.content.name,
              size:
                p.content.size !== undefined
                  ? formatFileMeta(p.content.name ?? "", p.content.size).size
                  : undefined,
            }
          : undefined,
        sticker: isSticker
          ? {
              stickerId: p.content.sticker_id,
              key: p.content.key,
              width: p.content.width ?? 96,
              height: p.content.height ?? 96,
            }
          : undefined,
        // 通话记录：系统消息带 call 键时气泡走 i18n 渲染，不带则回退 text
        call: isSystem ? p.content.call : undefined,
        seq: p.seq,
        time: formatMessageTime(iso),
        dateKey: dateKeyOf(new Date(p.timestamp)),
        createdAtMs: p.timestamp,
        status: isSelf && !isSystem ? "sent" : undefined,
        clientMsgId: p.client_msg_id,
        replyToId: p.reply_to_id,
        mentions: p.mentions,
      };
      useMessageStore.getState().receiveMessage(msg);

      const convStore = useConversationStore.getState();
      const conv = convStore.conversations.find((c) => c.id === p.conversation_id);
      // 列表预览与 REST 路径（mapConversation）同源：非文本类走本地化占位、文本用正文。
      // 两条路径各自写一遍占位文案是"实时英文、刷新中文"的成因，见 previewBodyOf。
      const body = previewBodyOf(kind, p.content.text);
      // system 消息不加昵称前缀
      const preview =
        conv && conv.type === "group" && !isSelf && !isSystem
          ? p.sender_nickname + ": " + body
          : body;

      if (isSelf) {
        // 自己发的消息（本设备或其他设备）：只刷新预览，不加未读
        convStore.updateConversation(p.conversation_id, {
          lastMessage: preview,
          lastTime: formatListTime(iso),
          lastSeq: p.seq,
        });
        return;
      }

      convStore.applyIncoming(p.conversation_id, preview, formatListTime(iso), p.seq);
      // 系统通知：失焦 + 非免打扰时弹（桌面端注入 Tauri 实现，web 端静默）
      if (conv) notifyIncoming({ name: conv.name, isMuted: conv.isMuted }, preview);

      // 被 @ 且非当前活跃会话：置 mentionUnread 供列表红点（进入会话时 clearUnread 自动清零）
      const selfIdNow = useAuthStore.getState().user?.id;
      const mentionedMe = !!(selfIdNow && p.mentions?.includes(selfIdNow));
      if (mentionedMe && convStore.activeId !== p.conversation_id) {
        convStore.markMentioned(p.conversation_id);
      }

      // 正在看这个会话：立即上报已读
      if (convStore.activeId === p.conversation_id) {
        chatSocket.send("message.read", { conversation_id: p.conversation_id, seq: p.seq });
        convStore.updateConversation(p.conversation_id, { myLastReadSeq: p.seq });
      }
    },

    "message.read": (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      if (p.user_id === selfId) {
        // 自己其他设备读了：同步未读清零
        useConversationStore.getState().updateConversation(p.conversation_id, {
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
        useConversationStore.getState().updateConversation(p.conversation_id, {
          othersMinReadSeq: p.seq,
        });
      }
    },

    "message.recalled": (p) => {
      const selfId = useAuthStore.getState().user?.id ?? "";
      useMessageStore.getState().applyRecall(p.conversation_id, p.message_id, p.operator_nickname);
      const convStore = useConversationStore.getState();
      const conv = convStore.conversations.find((c) => c.id === p.conversation_id);
      // 撤回的是最后一条时刷新列表预览
      if (conv && conv.lastSeq === p.seq) {
        convStore.updateConversation(p.conversation_id, {
          lastMessage: i18n.t(
            p.operator_id === selfId ? "chat.message.revokedBySelf" : "chat.message.revokedBy",
            { name: p.operator_nickname },
          ),
        });
      }
    },

    "message.edited": (p) => {
      useMessageStore.getState().applyEdited(p.conversation_id, p.message_id, p.text, p.edit_count);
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
      convStore.updateConversation(p.conversation_id, { lastMessage: prefix + p.text });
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

    "user.profile_updated": (p) => {
      if (!useAuthStore.getState().isCurrentSession()) return;
      const profile = { id: p.id, nickname: p.nickname, avatarUrl: p.avatar_url };
      useAuthStore.getState().applyProfile(profile);
      useContactStore.getState().applyProfile(profile);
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

    "contact.accepted": (p) => {
      useContactStore.getState().applyAccepted(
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

    "conversation.created": (p) => {
      const conv = mapConversation(p.conversation);
      const convStore = useConversationStore.getState();
      // 发起者已由 POST 响应把会话插入本地：按 id 去重，避免帧重复冒出
      if (convStore.conversations.some((c) => c.id === conv.id)) return;
      convStore.addConversation(conv);
    },

    "conversation.updated": (p) => {
      useConversationStore
        .getState()
        .updateConversation(p.conversation_id, conversationUpdatePatch(p));
    },

    "conversation.removed": (p) => {
      useConversationStore.getState().removeConversation(p.conversation_id);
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

    "friend.removed": (p) => {
      useContactStore.getState().removeFriend(p.friend_id);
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

  chatSocket.onReconnect = () => {
    // 掉线期间可能漏消息：重拉会话列表，清掉能从服务端拉回来的消息缓存让会话按需重载。
    // 快照串在列表加载之后（applyPresenceSnapshot 按 peerId 匹配，须先有列表）
    void useConversationStore
      .getState()
      .loadConversations()
      .then(() => fetchPresence())
      .then((ids) => {
        useConversationStore.getState().applyPresenceSnapshot(ids);
        usePresenceStore.getState().applySnapshot(ids);
      })
      .catch(() => {});
    // 两处都必须跳过「未确认」消息（sending / failed）：它们只存在于内存，
    // 服务端没有、拉不回来，blob 也是重发唯一的字节来源。
    // 以前这里是 revokeAllLocalPreviews() + messagesByConv: {} ——
    // 断网时发失败的消息一来网就凭空消失，侥幸没消失的也因为 blob 被 revoke
    // 而「点重试毫无反应」。断网恰恰是最需要重试的场景，等于把这功能废掉了。
    revokeAllLocalPreviews(true);
    keepOnlyUnconfirmed();
    const activeId = useConversationStore.getState().activeId;
    if (activeId) useMessageStore.getState().loadHistory(activeId);
    // 掉线期间可能漏好友申请/同意推送
    void useContactStore.getState().loadRequests();
  };

  chatSocket.onForeground = () => {
    reconcileOnForeground();
  };

  // 登出（isAuthenticated true→false）时回收 blob 并清空聊天 store，防跨账号残留
  useAuthStore.subscribe((s, prev) => {
    if (prev.isAuthenticated && !s.isAuthenticated) resetChatStores();
  });
}

/** 演示数据注入（幂等：列表已有数据时跳过） */
function injectDemoData() {
  setMessageMockMode(true);
  if (useConversationStore.getState().conversations.length === 0) {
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

export function useChatBootstrap() {
  useEffect(() => {
    // 被叫侧响铃时没有任何用户手势，AudioContext 会停在 suspended —— 静音来电
    // 与「没收到来电」在用户看来完全一样。这里借应用的首个 pointerdown 预热
    ringtone.primeOnFirstGesture();

    if (isMockEnabled()) {
      injectDemoData();
      return;
    }

    wireSocket();
    let alive = true;
    void (async () => {
      // 本地库必须在拉列表之前开好：冷启动水合与 WS 建连后的离线补发都要靠句柄，
      // 开晚了本地数据白存、积压的消息这一轮也补不出去。
      // 返回 false 即降级模式（IDB 不可用），照常往下走，不阻塞登录。
      const userId = useAuthStore.getState().user?.id;
      if (userId) await startLocalStore(userId);
      if (!alive) return;
      // 快照串在列表加载之后（applyPresenceSnapshot 按 peerId 匹配，须先有列表）
      try {
        await useConversationStore.getState().loadConversations();
        const ids = await fetchPresence();
        if (!alive) return;
        useConversationStore.getState().applyPresenceSnapshot(ids);
        usePresenceStore.getState().applySnapshot(ids);
      } catch {
        // 列表或快照拉取失败不影响建连，本地水合出来的内容照旧可用
      }
      if (alive) chatSocket.connect();
    })();
    // 申请列表随登录拉取（"新的朋友"角标；好友列表进通讯录页再拉）
    void useContactStore.getState().loadRequests();

    return () => {
      alive = false;
      chatSocket.disconnect();
    };
  }, []);
}
