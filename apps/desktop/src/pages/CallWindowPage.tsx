/**
 * CallWindowPage — 桌面端独立通话窗口的页面（路由 `/call`）
 *
 * @description
 * 这个窗口**自己**建一条 WebSocket（{@link useCallSocket}）而不是复用主窗口的：
 * Tauri 每个 `WebviewWindow` 是独立 JS 上下文，`MediaStream` 与
 * `RTCPeerConnection` 不能跨窗口传递，视频要在哪渲染，PeerConnection 就必须建在
 * 哪，随之 `call.invite` / `call.answer` 也必须由它自己的连接发出 ——
 * 服务端按连接定址（设计文档 §3.2），发错连接的后果是房间里登记的是主窗口，
 * 对方看得到人进来却永远没有画面。
 *
 * 启动参数由 `useCallWindow` 经 URL query 交接，按 `role` 分三条路：
 *
 * | role     | 来路                 | 动作                                        |
 * | -------- | -------------------- | ------------------------------------------- |
 * | `caller` | 本端点了通话按钮     | 取媒体 → 发 `call.invite`                   |
 * | `callee` | 收到 `call.incoming` | 拉 `GET /calls/:id` 快照 → 渲染来电界面     |
 * | `joiner` | 点了会话横幅「加入」 | 取媒体 → 发 `call.answer{accept:true}`      |
 *
 * `callee` 必须拉快照：窗口是在 `call.incoming` **之后**才被创建的，它自己的 WS
 * 连上时那一帧早已发完，不拉就没有房间信息可渲染（顺带让通话窗口刷新/重开可恢复）。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  chatSocket,
  fetchCall,
  showToast,
  useAuthStore,
  useCallSocket,
  useCallStore,
} from "@yuanchat/shared";
import { CallView, probeLocalMedia } from "@yuanchat/ui";
import { isNativeRtc, NativeRTCPeerConnection } from "../nativeRtc";
import { useVaultWindowAccess } from "../vault/windowAccess";
import { CameraDevicePicker } from "./CameraDevicePicker";

/** 最小化后的悬浮窗尺寸：容得下 CallView 那条悬浮条（顶距 4rem + 44px 按钮） */
const MINI_SIZE = { width: 300, height: 160 };
const FULL_SIZE = { width: 960, height: 680 };

/** 关掉本窗口；非 Tauri 环境（浏览器里跑桌面 SPA）静默忽略。 */
async function closeSelf(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } catch {
    /* 非 Tauri 环境 */
  }
}

/** 独立通话承载；异步启动动作只允许使用打开窗口时的有效登录。 */
export function CallWindowPage() {
  const access = useVaultWindowAccess("call", async () => {
    chatSocket.disconnect();
    useCallStore.getState().reset();
    await NativeRTCPeerConnection.closeAll();
  });
  return access.allowed ? <CallWindowContent isAllowed={access.isAllowed} /> : null;
}

/** 仅主窗许可后挂载call-only信令和媒体；子窗不解锁保险库或初始化聊天数据。 */
function CallWindowContent({ isAllowed }: { isAllowed: () => boolean }) {
  const { t } = useTranslation();
  useCallSocket();

  const phase = useCallStore((s) => s.phase);
  const minimized = useCallStore((s) => s.minimized);
  // 首帧就读死 query：通话中不会再变，放进 state 省得每次渲染重新解析
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const [sessionId] = useState(() => {
    const auth = useAuthStore.getState();
    return auth.sessionId ?? auth.accessToken;
  });
  // 启动动作只能跑一次：React 18 StrictMode 下 effect 会被刻意执行两遍，
  // 不挡住的话会发出两份 call.invite（服务端按连接建房，第二份直接撞忙线）
  const started = useRef(false);
  // 通话是否真的开始过：本页首帧 phase 就是 idle，不区分「还没开始」与
  // 「已经结束」的话，窗口会在打开的同一帧把自己关掉
  const wasLive = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!isAllowed() || !useAuthStore.getState().isCurrentSession(sessionId)) return;

    const role = params.get("role");
    const media = params.get("media") === "video" ? "video" : "audio";
    const callId = params.get("call_id") || "";
    const convId = params.get("conversation_id") || "";
    const invitees = (params.get("invitees") || "").split(",").filter(Boolean);
    const store = useCallStore.getState();

    // 原生后端要在建连前知道是不是视频通话：摄像头分支必须在 SDP 协商前就位。
    // 非 Linux 平台这两个调用是空转（命令未注册，内部已吞掉异常）
    const native = isNativeRtc();
    if (native) NativeRTCPeerConnection.setCallMedia(media);
    // 走原生后端时只探麦克风：摄像头归 GStreamer 独占，WebView 再开一次会让
    // 采集侧拿到 not-negotiated，表现为「视频通话接通了但双方都没画面」
    const probeMedia = native ? "audio" : media;

    void (async () => {
      if (role === "callee") {
        try {
          const room = await fetchCall(callId);
          if (!isAllowed() || !useAuthStore.getState().isCurrentSession(sessionId)) return;
          const caller = room.participants.filter((p) => p.user_id === room.caller_id)[0];
          store.applyIncoming({
            call_id: room.call_id,
            conversation_id: room.conversation_id,
            media: room.media,
            caller: {
              id: room.caller_id,
              nickname: caller ? caller.nickname : "",
              avatar_url: caller ? caller.avatar_url : null,
              short_id: 0,
            },
            participants: room.participants,
          });
        } catch {
          if (!isAllowed() || !useAuthStore.getState().isCurrentSession(sessionId)) return;
          // 404 = 房间已终结（对方在开窗这几百毫秒里挂了），没有可渲染的通话
          showToast("info", t("call.gone"));
          void closeSelf();
        }
        return;
      }

      const mediaReady = await probeLocalMedia(probeMedia);
      // 权限探测可能晚于吊销/关窗完成；旧 URL 的动作不能重启通话或使用新登录。
      if (!isAllowed() || !useAuthStore.getState().isCurrentSession(sessionId)) return;
      if (!mediaReady) {
        // 取不到麦克风/摄像头就没有通话可言，但**不能一闪就关**：窗口自己消失
        // 而 toast 挂在主窗口上，用户看到的是「点了没反应」，毫无线索。
        // 留 2.5s 让本窗口自己的 toast 显示完再退
        console.error("[call] 本地媒体获取失败，通话窗口即将关闭");
        setTimeout(() => {
          if (isAllowed()) void closeSelf();
        }, 2500);
        return;
      }

      if (role === "joiner") {
        // 复用 outgoing 态显示「连接中」：本端已经决定加入，等的是服务端把
        // 自己写进房间后回的那帧 call.state（它带着 self_conn 才能建 mesh）
        store.startOutgoing(convId, media, []);
        chatSocket.send("call.answer", { call_id: callId, accept: true });
        return;
      }

      store.startOutgoing(convId, media, invitees);
      chatSocket.send("call.invite", {
        conversation_id: convId,
        media,
        invitee_ids: invitees.length > 0 ? invitees : undefined,
      });
    })();
  }, [params, sessionId, t, isAllowed]);

  // 通话结束（挂断 / 对方拒接 / 超时）→ 关窗。窗口留着就是一块黑屏
  useEffect(() => {
    if (phase !== "idle") {
      wasLive.current = true;
      return;
    }
    // 退役关闭由平台处理器等待原生媒体释放，不能从这里提前关闭同一窗口。
    if (wasLive.current && isAllowed() && useAuthStore.getState().isCurrentSession())
      void closeSelf();
  }, [phase, isAllowed]);

  // 最小化 = 缩成置顶悬浮窗；还原则复位。组件全程不卸载，mesh 与本地轨都还在
  useEffect(() => {
    void (async () => {
      try {
        const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
        const win = getCurrentWindow();
        const size = minimized ? MINI_SIZE : FULL_SIZE;
        await win.setSize(new LogicalSize(size.width, size.height));
        await win.setAlwaysOnTop(minimized);
        if (!minimized) await win.center();
      } catch {
        /* 非 Tauri 环境 */
      }
    })();
  }, [minimized]);

  // 静音与关摄像头都要多走一手：Linux 上媒体面在 GStreamer 里，而 CallView 改的是
  // `getUserMedia` 轨道的 enabled —— 那些轨道压根没被发出去，点了静音对端照样
  // 听得见、关了摄像头对端照样看得见。这里把两个开关转成原生后端的调用；
  // 其余平台这两个静态方法都是空转。
  //
  // 放在窗口页而不是 CallView：平台差异不该渗进三端共用的 UI 组件。
  useEffect(() => {
    let cancelled = false;
    const apply = (state: { muted: boolean; cameraOff: boolean }) => {
      if (cancelled) return;
      void NativeRTCPeerConnection.setMutedAll(state.muted);
      void NativeRTCPeerConnection.setCameraOff(state.cameraOff);
    };
    apply(useCallStore.getState());
    const unsubscribe = useCallStore.subscribe((s, prev) => {
      if (s.muted !== prev.muted || s.cameraOff !== prev.cameraOff) apply(s);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // 窗口关闭时兜底拆掉原生连接：pipeline 不显式停掉不会释放麦克风与摄像头，
  // 下一通电话会拿不到设备
  useEffect(() => {
    return () => {
      if (isAllowed()) void NativeRTCPeerConnection.closeAll();
    };
  }, [isAllowed]);

  return <CallView cameraControl={isNativeRtc() ? <CameraDevicePicker /> : undefined} />;
}
