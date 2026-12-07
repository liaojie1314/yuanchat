/**
 * MessageBubble 组件 — 单条聊天消息
 *
 * @description
 * 渲染消息流中的一条消息，覆盖 IM 的全部气泡形态：
 * - 文本（含 @提及 高亮 token、引用块）
 * - 图片（真实渲染：乐观本地预览 / 按 key 签下载 URL，点击开大图）
 * - 文件卡片（扩展名徽标 + 名称 + 大小 + 下载按钮）
 * - 语音（播放按钮 + 波形 + 时长 + "查看文字" AI 转写入口）
 * - 视频（封面缩略图 + 时长角标 + 播放钮，点开全屏播放层）
 * - 系统消息（居中胶囊，如 "会话加密已开启"）
 *
 * 状态与元信息：
 * - 自己的消息右对齐、品牌渐变底；对方消息左对齐、表面色底
 * - meta 行：时间（tabular-nums）+ 发送状态（旋转/单勾/蓝双勾/失败重试）
 * - 表情回应（reactions）胶囊，含我参与的高亮态
 * - 已编辑标记
 *
 * @param msg - 消息数据
 * @param compact - 与上一条同一发送者且 1 分钟内：省略头像与群聊昵称行，缩小行距
 * @param onRetry - 发送失败点击重试回调
 * @param onReply - 引用回复回调（右键 / 长按菜单触发，双击气泡为快捷方式）
 * @param onRecall - 撤回回调（右键 / 长按菜单触发，仅自己 2 分钟内的消息可用）
 * @param onImageClick - 点击图片气泡打开全屏查看器的回调，参数为当前展示 URL
 * @param onFavorite - 收藏消息回调（仅服务端已确认消息提供，撤回/系统消息不可收藏）
 * @param onAvatarClick - 点头像进入用户详情页（自己的消息点自己的头像；缺省则头像不可点）
 * @param onEdit - 点「编辑」菜单项：把这条消息交给父层，由父层把原文送进底部输入区
 * @param onShowEditHistory - 点「已编辑」角标：打开该消息的编辑历史弹层（缺省则角标不可点）
 */
import {
  Check,
  CheckCheck,
  CircleAlert,
  Copy,
  Download,
  Flag,
  FolderOpen,
  Forward,
  Loader2,
  Pause,
  Pencil,
  Phone,
  PhoneMissed,
  Play,
  RefreshCw,
  Reply,
  RotateCcw,
  Smile,
  Sparkles,
  Star,
  Undo2,
  Video,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  canEdit,
  cancelDownload,
  getFileSink,
  isPermanentFailure,
  resolveObjectUrl,
  showToast,
  splitFileName,
  startDownload,
  revealDownload,
  useDownloadStore,
  useAuthStore,
  useContactStore,
  useConversationStore,
} from "@yuanchat/shared";
import type { ChatMessage } from "@yuanchat/shared";
import { cn } from "@yuanchat/shared/utils";
import { Avatar } from "../primitives/Avatar";
import { callRecordKey, formatCallDuration } from "../call/callFormat";
import { MessageImage } from "./MessageImage";
import { MessageVideo } from "./MessageVideo";
import { StickerImage } from "../stickers/StickerImage";
import { copyText } from "../util/copyText";
import { fileIconOf } from "../util/fileIcon";
import { FileProgressBar } from "./FileProgressBar";
import { useLongPress } from "../util/useLongPress";
import {
  getVoiceRate,
  nextVoiceRate,
  playVoice,
  setVoiceRate,
  subscribeVoicePlayer,
  voicePlayerState,
} from "./voicePlayer";

/** 菜单快捷回应条的固定 emoji */
const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🎉"];

/** 菜单与锚点（右键位置 / 长按触点）之间的间距（px） */
const MENU_GAP = 4;

/** 菜单距视口边缘的最小留白（px） */
const MENU_EDGE = 8;

/** 菜单自身可滚动时的最小高度（px），避免空间极小时缩成一条看不出是菜单 */
const MENU_MIN_HEIGHT = 96;

/** 气泡纵向位移超过该像素才因滚动关闭菜单，容忍「零位移」滚动事件与真机抖动 */
const SCROLL_CLOSE_DELTA = 8;

/**
 * 开菜单瞬间求得的限时菜单项可用性（撤回 2 分钟 / 编辑 5 分钟）。
 *
 * @remarks 两项都要拿当前时间和消息发送时间比，结果随时间变化，
 *   故只能在右键/长按事件里求值一次并存进 state，不能在 render 期算。
 */
interface TimedWindows {
  /** 撤回项可用 */
  recall: boolean;
  /** 编辑项可用 */
  edit: boolean;
}

/** 把文本中的所有 @昵称 段切成高亮 token（只在消息 mentions 非空时启用） */
function renderTextWithMentions(text: string, mentions?: string[]) {
  if (!mentions?.length) return text;
  // 匹配 @+ 非空白字符串（保留原文形态；后端存 uuid，前端不做 uuid → 昵称反查，直接依赖发送时插入的 @昵称 文本）
  const parts = text.split(/(@[^\s@]+)/g);
  return parts.map((part, i) =>
    part.startsWith("@") ? (
      <span
        key={i}
        className="bg-primary-container text-primary-on-container rounded px-1 font-medium"
      >
        {part}
      </span>
    ) : (
      part
    ),
  );
}

export function MessageBubble({
  msg,
  compact = false,
  onRetry,
  onReply,
  onRecall,
  onReEdit,
  onReact,
  onForward,
  onImageClick,
  onFavorite,
  onAddSticker,
  onReport,
  onAvatarClick,
  onEdit,
  onShowEditHistory,
}: {
  msg: ChatMessage;
  compact?: boolean;
  onRetry?: () => void;
  onReply?: () => void;
  onRecall?: () => void;
  onReEdit?: () => void;
  onReact?: (emoji: string) => void;
  onForward?: () => void;
  onImageClick?: (url: string) => void;
  onFavorite?: () => void;
  onAddSticker?: () => void;
  onReport?: () => void;
  onAvatarClick?: () => void;
  /** 点编辑菜单项：进入编辑态（父层把原文送进 Composer） */
  onEdit?: (msg: ChatMessage) => void;
  /** 点「已编辑」角标：打开历史弹层 */
  onShowEditHistory?: (messageId: string) => void;
}) {
  const { t } = useTranslation();
  // 下载进度：文件气泡的按钮按阶段分流（下载/取消/重试/打开），进度条挂在气泡下方。
  // 订阅整个 entries：进度更新按 100ms 节流（见 downloadStore），逐条 selector 省不了几次渲染
  const downloadEntries = useDownloadStore((s) => s.entries);
  // 气泡内联操作菜单（右键 / 长按弹出，点外部关闭）
  const [menuOpen, setMenuOpen] = useState(false);
  const [savedLocation, setSavedLocation] = useState<string | null>(null);
  // 撤回项是否在 2 分钟窗口内——在打开菜单的事件里用 Date.now() 求值并存下，
  // 避免在 render 里调用 Date.now()（不纯，react-hooks/purity 禁止）
  const [recallInWindow, setRecallInWindow] = useState(false);
  // 编辑项是否可用——理由同 recallInWindow：判定含时间比较，只能在开菜单的事件里求值
  const [editInWindow, setEditInWindow] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  // 菜单锚点（视口坐标）：右键落点或长按触点。
  // 必须放在 state 里而不是 ref：安卓 WebView 长按到时会自己补发一次 contextmenu，
  // 和我们 500ms 的长按定时器只差几毫秒，于是「菜单已开着又开一次」。
  // 那一路 menuOpen 从 true 到 true 没有变化，定位 effect 不会重跑，
  // 而 openMenuAt 已经把 menuStyle 清成了 null——菜单就永久停在 visibility: hidden 的 0,0。
  // 锚点进 state 后每次呼出都是新对象，定位必定重量一次
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);
  // 开菜单瞬间气泡在视口中的纵向位置，用于判断后续滚动是否真的把气泡带走了
  const bubbleTopAtOpen = useRef(0);
  // 菜单最终定位：量到真实尺寸后才算出，算出前不可见，避免闪到错误位置
  const [menuStyle, setMenuStyle] = useState<{
    left: number;
    top: number;
    maxHeight?: number;
  } | null>(null);
  // 语音播放态：模块级单例播放器广播当前播放的 messageId 与全局倍速
  const [voiceState, setVoiceState] = useState(() => voicePlayerState());
  const voicePlayingId = voiceState.playingId;

  useEffect(() => {
    if (msg.kind !== "voice") return;
    return subscribeVoicePlayer(setVoiceState);
  }, [msg.kind]);

  const isSelf = msg.isSelf;
  // 未获服务端确认的附件可能已有上传键，但此时还没有可下载的消息。
  const canDownloadFile =
    msg.kind === "file" &&
    !!msg.file?.key &&
    !!msg.file.name &&
    (!isSelf || (msg.status !== "sending" && msg.status !== "failed"));
  // 撤回资格（render 纯判定）：仅自己且父层给了回调；实际的 2 分钟窗口在开菜单时判
  const recallEligible = !!onRecall && isSelf && !!msg.createdAtMs;
  // 文本消息才提供复制项
  const canCopy = msg.kind === "text" && !!msg.text;
  // 引用回复：父层给了回调即可（文本/图片/文件/语音均可引用）
  const canReply = !!onReply;
  const canForward = !!onForward;
  // 菜单当前展示的撤回项（资格 + 窗口内）
  const showRecall = recallEligible && recallInWindow;

  /** 菜单是否有任何可用项：一项都没有就不弹 */
  const hasMenuItem = (windows: TimedWindows) =>
    windows.recall ||
    windows.edit ||
    canCopy ||
    canReply ||
    !!onReact ||
    canForward ||
    !!onFavorite ||
    !!onAddSticker;

  /** 当前资料优先于消息快照，本人始终取当前登录用户。 */
  const self = useAuthStore((s) => (isSelf ? s.user : null));
  const contact = useContactStore((s) =>
    msg.senderId
      ? (s.profiles[msg.senderId] ?? s.friends.find((f) => f.id === msg.senderId))
      : undefined,
  );
  const conversation = useConversationStore((s) =>
    s.conversations.find((c) => c.id === msg.conversationId),
  );
  // 群内署名可能是群昵称；头像按用户 ID 更新，不能用本名覆盖已有群署名。
  const current = isSelf ? self : contact;
  const peer =
    !isSelf &&
    msg.senderId &&
    conversation?.type === "private" &&
    conversation.peerId === msg.senderId
      ? conversation
      : undefined;
  const avatarName = isSelf
    ? (self?.nickname ?? msg.senderName ?? "?")
    : conversation?.type === "group"
      ? (msg.senderName ?? current?.nickname ?? "?")
      : (current?.nickname ?? peer?.name ?? msg.senderName ?? "?");
  // 已知资料中的空头像必须清掉旧图，只有整个资料未知时才读消息快照。
  const avatarUrl = current ? current.avatarUrl : peer ? peer.avatarUrl : msg.senderAvatarUrl;

  /** 撤回是否还在 2 分钟窗口内（Date.now 不纯，只能在事件里求值，不能在 render 调用） */
  const recallStillOpen = () => recallEligible && Date.now() - (msg.createdAtMs ?? 0) < 120_000;

  /** 编辑是否还可用：本人、服务端已确认、纯文本且在 5 分钟窗口内（判定同样含时间比较） */
  const editStillOpen = () => !!onEdit && canEdit(msg, Date.now());

  /** 取当下的限时项可用性快照：「有没有可用项」与菜单渲染共用同一份，避免两处判定漂移 */
  const timedWindows = (): TimedWindows => ({ recall: recallStillOpen(), edit: editStillOpen() });

  /** 在给定视口坐标处打开菜单 */
  const openMenuAt = (windows: TimedWindows, x: number, y: number) => {
    setRecallInWindow(windows.recall);
    setEditInWindow(windows.edit);
    setMenuAnchor({ x, y });
    bubbleTopAtOpen.current = bubbleRef.current?.getBoundingClientRect().top ?? 0;
    // 先清掉上一次的定位与限高，让 layout effect 量到未被裁的原始尺寸
    setMenuStyle(null);
    setMenuOpen(true);
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    const windows = timedWindows();
    if (!hasMenuItem(windows)) return;
    e.preventDefault();
    openMenuAt(windows, e.clientX, e.clientY);
  };

  /** 长按达成：按当下的撤回/编辑窗口重新判定可用项，再在触点处弹菜单 */
  const handleLongPress = (x: number, y: number) => {
    const windows = timedWindows();
    if (!hasMenuItem(windows)) return;
    openMenuAt(windows, x, y);
  };

  // 触屏长按手势：位移容差 + 抬手后的合成事件豁免都在 hook 里，详见 useLongPress
  const { handlers: longPressHandlers, isTouchEcho } = useLongPress(handleLongPress);

  useEffect(() => {
    if (!menuOpen) return;
    const closeForViewport = () => setMenuOpen(false);
    // 点外部关闭；长按余波（手指未抬起 / 抬手后的合成鼠标事件）一律放行，
    // 否则真机上菜单会在弹出的同一瞬被自己的合成 mousedown 关掉
    const closeUnlessEcho = () => {
      if (isTouchEcho()) return;
      setMenuOpen(false);
    };
    // 菜单是 fixed 定位，气泡被滚走后菜单就指错地方了，故滚动要关；但只认「真的滚走了」：
    // 浏览器在右键/长按落点上会补发一次位移为零的 scroll（菜单弹出的同一毫秒就到），
    // 真机上手指的细微移动也会让列表抖动一两像素，无差别关闭等于菜单刚出现就消失
    const closeIfScrolledAway = () => {
      const top = bubbleRef.current?.getBoundingClientRect().top;
      if (top === undefined || Math.abs(top - bubbleTopAtOpen.current) > SCROLL_CLOSE_DELTA) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", closeUnlessEcho);
    // 触屏另加 touchstart：合成鼠标事件在部分机型上会被长按手势抑制，
    // 只监听 mousedown 时菜单会关不掉
    document.addEventListener("touchstart", closeUnlessEcho);
    document.addEventListener("scroll", closeIfScrolledAway, true);
    window.addEventListener("resize", closeUnlessEcho);
    window.addEventListener("yuanchat:viewport", closeForViewport);
    window.visualViewport?.addEventListener("resize", closeForViewport);
    return () => {
      document.removeEventListener("mousedown", closeUnlessEcho);
      document.removeEventListener("touchstart", closeUnlessEcho);
      document.removeEventListener("scroll", closeIfScrolledAway, true);
      window.removeEventListener("resize", closeUnlessEcho);
      window.removeEventListener("yuanchat:viewport", closeForViewport);
      window.visualViewport?.removeEventListener("resize", closeForViewport);
    };
  }, [menuOpen, isTouchEcho]);

  // 菜单挂载后按真实尺寸定位：优先向下展开，下方不够就翻上去，两边都不够则自身滚动
  useLayoutEffect(() => {
    if (!menuOpen || !menuAnchor) return;
    const menu = menuRef.current;
    if (!menu) return;
    const { x, y } = menuAnchor;
    const menuW = menu.offsetWidth;
    const menuH = menu.offsetHeight;
    const viewW = window.innerWidth;
    // 原生绘制表面保持全高，菜单仍须按输入布局的可用高度避让键盘。
    const viewH =
      parseFloat(document.documentElement.style.getPropertyValue("--app-height")) ||
      window.innerHeight;

    const spaceBelow = viewH - y - MENU_GAP - MENU_EDGE;
    const spaceAbove = y - MENU_GAP - MENU_EDGE;
    const below = menuH <= spaceBelow || spaceBelow >= spaceAbove;
    const room = below ? spaceBelow : spaceAbove;
    const maxHeight = menuH > room ? Math.max(room, MENU_MIN_HEIGHT) : undefined;
    const shownH = Math.min(menuH, maxHeight ?? menuH);

    // 自己的消息右对齐，菜单向左展开，避免总是撞右边缘
    const rawLeft = msg.isSelf ? x - menuW : x;
    const rawTop = below ? y + MENU_GAP : y - MENU_GAP - shownH;
    setMenuStyle({
      left: Math.min(Math.max(MENU_EDGE, rawLeft), Math.max(MENU_EDGE, viewW - menuW - MENU_EDGE)),
      top: Math.min(Math.max(MENU_EDGE, rawTop), Math.max(MENU_EDGE, viewH - shownH - MENU_EDGE)),
      maxHeight,
    });
  }, [menuOpen, menuAnchor, msg.isSelf]);

  // 系统消息：居中胶囊，无头像无气泡
  if (msg.kind === "system") {
    const record = msg.call;
    return (
      <div className="bg-surface-container text-label-md text-on-surface-variant mx-auto my-2.5 flex w-fit items-center gap-1.5 rounded-full px-3 py-1">
        {/* 通话记录走 i18n：服务端的 text 是中文兜底，直接上屏会让英/日/韩界面
            冒出中文。没有 call 键（群成员变更等系统消息、老服务端）则沿用 text */}
        {record ? (
          <>
            {record.result === "missed" ? (
              <PhoneMissed size={13} />
            ) : record.media === "video" ? (
              <Video size={13} />
            ) : (
              <Phone size={13} />
            )}
            {t(callRecordKey(record.result), {
              duration: formatCallDuration(record.duration),
            })}
          </>
        ) : (
          msg.text
        )}
      </div>
    );
  }

  // 已撤回：整条走系统消息样式，忽略原 kind/text
  if (msg.recalled) {
    return (
      <div className="bg-surface-container text-label-md text-on-surface-variant mx-auto my-2.5 flex w-fit items-center gap-1.5 rounded-full px-3 py-1">
        {msg.isSelf
          ? t("chat.message.revokedBySelf")
          : t("chat.message.revokedBy", { name: msg.senderName ?? "" })}
        {msg.isSelf && msg.recalledText && onReEdit && (
          <button onClick={onReEdit} className="text-primary font-medium">
            {t("chat.message.reEdit")}
          </button>
        )}
      </div>
    );
  }

  const handleCopy = () => {
    void copyText(msg.text ?? "");
    setMenuOpen(false);
  };

  const handleReply = () => {
    setMenuOpen(false);
    onReply?.();
  };

  const handleEdit = () => {
    setMenuOpen(false);
    onEdit?.(msg);
  };

  const handleForward = () => {
    setMenuOpen(false);
    onForward?.();
  };

  const handleRecall = () => {
    setMenuOpen(false);
    onRecall?.();
  };

  const handleFavorite = () => {
    setMenuOpen(false);
    onFavorite?.();
  };

  const handleAddSticker = () => {
    setMenuOpen(false);
    onAddSticker?.();
  };

  const handleReport = () => {
    setMenuOpen(false);
    onReport?.();
  };

  return (
    <div
      className={cn(
        "flex items-start gap-2.5",
        compact ? "mt-0.5" : "mt-2",
        isSelf && "flex-row-reverse",
      )}
    >
      {compact ? (
        <div className="w-10 shrink-0" aria-hidden />
      ) : onAvatarClick ? (
        // 头像可点：进资料页。注意不要把双击引用挂在整行上——
        // 头像也在行内，双击头像会连带引用这条消息（用户实测到的怪异行为）
        <button
          type="button"
          onClick={onAvatarClick}
          aria-label={t("profile.viewProfile")}
          className="shrink-0 rounded-full transition-opacity hover:opacity-80"
        >
          <Avatar name={avatarName} src={avatarUrl} size="md" />
        </button>
      ) : (
        <Avatar name={avatarName} src={avatarUrl} size="md" />
      )}

      {/* 气泡列宽上限 75%：再宽就压到对侧、读起来也累。
          min-w-0 不可省 —— 本列是消息行的 flex item，flex item 的 min-width 默认是
          auto（= 内容最小宽度），而文件名那行带 white-space:nowrap，它的最小宽度
          就是整条文件名的长度。min-width 赢过 max-width，于是上限形同不存在，
          长文件名气泡直接顶穿屏幕（实测截图里气泡左半边在屏幕外）。 */}
      <div className={cn("flex max-w-[75%] min-w-0 flex-col", isSelf && "items-end")}>
        {/* 群聊接收方显示发送者昵称（合并态省略） */}
        {!compact && !isSelf && avatarName !== "?" && (
          <span className="text-label-sm text-primary mx-1 mb-1 font-medium">{avatarName}</span>
        )}

        {/* w-full 是宽度上限真正生效的关键：这一行不写宽度时是 auto，
            于是尺寸由内容「倒推」—— flex 的 fit-content 定义就是 max(min-content, …)，
            min-content 是地板，外层 max-w-[75%] 和这里的 min-w-0 都压不下去
            （min-width:0 只解除本元素的最小尺寸，不改变子孙向上贡献的 min-content，
            而里面那行 truncate 文件名 nowrap，min-content 就是整条文件名的宽度）。
            改成 w-full 后宽度由父列「正推」为定值，气泡与文件名才会在上限内截断。
            窄视口才暴露：桌面 1920px 下 75% 远大于内容 min-content，永远碰不到 */}
        <div
          className={cn("flex w-full min-w-0 items-center gap-1.5", isSelf && "flex-row-reverse")}
        >
          <div
            ref={bubbleRef}
            // data-kind 挂在气泡本体（右键菜单的宿主元素）上：E2E 既能按形态计数，
            // 也能直接右键定位到会弹菜单的那个节点。原 E2E 用的选择器应用里不存在。
            data-kind={msg.kind}
            // 文件气泡的固定测试锚点：E2E 靠类名定位会随样式漂移（下载进度条用例）
            data-testid={msg.kind === "file" ? "file-bubble" : undefined}
            // 自己/对方也挂在同一宿主上：E2E 用 [data-kind="text"][data-self="true"]
            // 精确选中「自己发的文本消息」（编辑入口只对这一类出现）
            data-self={msg.isSelf ? "true" : "false"}
            className={cn(
              // min-w-0 与外层两级同理：不写的话气泡自己的 min-width:auto 会按
              // 内容最小宽度撑开，max-w-full 彻底失效
              "relative w-fit max-w-full min-w-0 break-words select-text",
              // 文件气泡额外加 overflow-hidden：里面是一行定宽图标 + 可伸缩文字，
              // 任何一处算错宽度都会溢出到屏幕外（长文件名实测过），由气泡兜住
              msg.kind === "file" && "overflow-hidden",
              msg.kind === "sticker"
                ? "" // 贴纸：无背景、无圆角、无内边距
                : cn(
                    "rounded-lg",
                    msg.kind === "image" || msg.kind === "video" ? "p-1.5" : "px-3.5 py-2.5",
                    isSelf ? "msg-bubble-self rounded-br-sm" : "msg-bubble-peer rounded-bl-sm",
                  ),
            )}
            onContextMenu={handleContextMenu}
            onDoubleClick={onReply}
            {...longPressHandlers}
          >
            {/* 引用块 */}
            {msg.quote && (
              <div
                className={cn(
                  "mb-1.5 cursor-pointer rounded-md border-l-[3px] px-2 py-1",
                  isSelf
                    ? "border-white/80 bg-white/15"
                    : "border-primary bg-on-surface/5 dark:bg-white/5",
                )}
              >
                <div
                  className={cn(
                    "text-label-sm font-medium",
                    isSelf ? "text-white/95" : "text-primary",
                  )}
                >
                  {msg.quote.senderName}
                </div>
                <div className="text-body-sm truncate opacity-85">{msg.quote.excerpt}</div>
              </div>
            )}

            {msg.kind === "text" && (
              <span className="text-body-lg leading-relaxed whitespace-pre-wrap">
                {msg.availability === "unavailable"
                  ? t("e2ee.undecryptable")
                  : renderTextWithMentions(msg.text ?? "", msg.mentions)}
              </span>
            )}

            {msg.kind === "image" && msg.image && (
              <MessageImage image={msg.image} onOpen={onImageClick} />
            )}

            {msg.kind === "sticker" && msg.sticker && <StickerImage sticker={msg.sticker} />}

            {msg.kind === "video" && msg.video && <MessageVideo video={msg.video} />}

            {msg.kind === "file" && msg.file && (
              // 不要再加 min-w：曾经是 min-w-[220px]，两头都坏 ——
              // 短名（problem.txt）被撑成一条宽条、图标和文字之间一大片空隙；
              // 长名又因为没有上限把气泡顶穿屏幕（气泡 w-fit 的可用宽度来自外层 70%，
              // 但 min-width 会无视它）。w-full + min-w-0 让这一行正好等于气泡宽度，
              // 名字再长也由 truncate 收掉。
              <div className="flex w-full min-w-0 items-center gap-2.5">
                {(() => {
                  const { Icon, bg } = fileIconOf(msg.file.ext);
                  return (
                    <span
                      className={cn(
                        "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-white",
                        bg,
                      )}
                    >
                      <Icon size={20} strokeWidth={1.75} />
                    </span>
                  );
                })()}
                <div className="min-w-0 flex-1">
                  {/* 主干截断、后缀常驻 = 中间截断：直接 truncate 整个名字会把 .pdf 吃掉 */}
                  <div className="text-body-md flex min-w-0 font-semibold">
                    {(() => {
                      const { stem, suffix } = splitFileName(msg.file.name);
                      return (
                        <>
                          <span className="truncate">{stem}</span>
                          <span className="shrink-0">{suffix}</span>
                        </>
                      );
                    })()}
                  </div>
                  <div className="text-label-xs mt-0.5 opacity-80">{msg.file.size}</div>
                </div>
                {canDownloadFile &&
                  (() => {
                    // 下载按钮按阶段分流：downloading/saving → 取消；failed → 重试；
                    // done 且拿得到保存结果 → 打开或查看保存位置；
                    // 其余（未开始 / done 但拿不到路径）→ 下载
                    const entry = downloadEntries[msg.id];
                    const phase = entry?.phase;
                    const key = msg.file?.key;
                    const name = msg.file?.name;

                    const onClick = () => {
                      if (!key || !name) return;
                      if (phase === "downloading" || phase === "saving") {
                        cancelDownload(msg.id);
                        return;
                      }
                      if (phase === "done" && entry?.savedPath) {
                        void revealDownload(msg.id, key, name)
                          .then((path) => {
                            if (path) setSavedLocation(path);
                          })
                          .catch((error: unknown) =>
                            showToast(
                              "error",
                              t(
                                error instanceof Error &&
                                  error.message === "download.directoryPermissionRequired"
                                  ? "download.directoryPermissionRequired"
                                  : "chat.file.openFailed",
                              ),
                            ),
                          );
                        return;
                      }
                      // 带上原始文件名：服务端据此签出带 Content-Disposition: attachment
                      // 的 URL。不带的话浏览器按 Content-Type 内联渲染（PDF 直接打开
                      // 预览，什么都没存下来），存下来的名字也是对象键里的那串 uuid。
                      // 走应用内下载而非 openExternal：跳出应用后用户看不到进度
                      // 也不知道文件去哪了，桌面与安卓改成落盘 + 一键打开
                      void startDownload(msg.id, key, name);
                    };

                    const Icon =
                      phase === "downloading" || phase === "saving"
                        ? X
                        : phase === "failed"
                          ? RefreshCw
                          : phase === "done" && entry?.savedPath
                            ? FolderOpen
                            : Download;

                    return (
                      <button
                        aria-label={t(
                          phase === "downloading" || phase === "saving"
                            ? "common.cancel"
                            : phase === "failed"
                              ? "common.retry"
                              : phase === "done" && entry?.savedPath
                                ? getFileSink().revealTarget === "location"
                                  ? "chat.file.viewLocation"
                                  : getFileSink().revealTarget === "folder"
                                    ? "chat.file.openFolder"
                                    : "chat.file.open"
                                : "file.download",
                        )}
                        onClick={onClick}
                        className={cn(
                          "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors",
                          isSelf
                            ? "bg-white/15 text-white hover:bg-white/25"
                            : "bg-primary-container text-primary-on-container hover:opacity-85",
                        )}
                      >
                        <Icon size={15} />
                      </button>
                    );
                  })()}
              </div>
            )}

            {msg.kind === "voice" && msg.voice && (
              <div>
                <div className="flex min-w-[140px] items-center gap-2.5">
                  <button
                    onClick={() => {
                      const src = msg.voice?.localUrl;
                      const key = msg.voice?.key;
                      const resolveUrl = src
                        ? Promise.resolve(src)
                        : key
                          ? // 语音缓存原件：条目小，且重听同一条很常见
                            resolveObjectUrl(key)
                          : null;
                      if (!resolveUrl) return;
                      void resolveUrl
                        .then((url) => playVoice(msg.id, url))
                        .catch(() => showToast("error", t("chat.voice.playFailed")));
                    }}
                    aria-label={t("chat.input.voice")}
                    className={cn(
                      "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-transform active:scale-90",
                      isSelf
                        ? "bg-white/25 text-white"
                        : "bg-primary-container text-primary-on-container",
                    )}
                  >
                    {/* lucide 的 Pause/Play 只有描边，14px 下细到看不见，必须填充 */}
                    {voicePlayingId === msg.id ? (
                      <Pause size={14} fill="currentColor" />
                    ) : (
                      <Play size={14} fill="currentColor" />
                    )}
                  </button>
                  <span
                    className={cn(
                      "flex h-5 items-center gap-0.5",
                      voicePlayingId === msg.id && "voice-wave-playing",
                    )}
                    aria-hidden
                  >
                    {msg.voice.wave.map((h, i) => (
                      <i
                        key={i}
                        className="w-0.5 rounded-sm bg-current opacity-50"
                        // 相邻条错开相位，起伏才像波在往右跑；取模让长波形循环复用同一组延时
                        style={{ height: h, animationDelay: `${(i % 5) * 110}ms` }}
                      />
                    ))}
                  </span>
                  <span className="text-label-md tabular-nums">{msg.voice.seconds}&quot;</span>
                  {voicePlayingId === msg.id && (
                    <button
                      type="button"
                      aria-label={t("chat.voice.rate")}
                      data-testid="voice-rate"
                      onClick={() => setVoiceRate(nextVoiceRate(getVoiceRate()))}
                      className={cn(
                        "text-label-sm shrink-0 rounded-full px-1.5 py-0.5 tabular-nums transition-colors",
                        isSelf
                          ? "bg-white/25 text-white"
                          : "bg-primary-container text-primary-on-container",
                      )}
                    >
                      {t("chat.voice.rateValue", { rate: voiceState.rate })}
                    </button>
                  )}
                </div>
                <button
                  className={cn(
                    "text-label-sm mt-1 inline-flex items-center gap-1",
                    isSelf ? "text-white/90" : "text-primary",
                  )}
                >
                  <Sparkles size={12} /> {t("chat.voice.toText")}
                </button>
              </div>
            )}

            {/* 内联操作菜单：右键 / 长按弹出，快捷回应条 + 复制 + 引用 + 撤回。
                挂到 body 而不是气泡内：绝对定位的菜单会被消息列表的 overflow 裁掉，
                且同层后来的气泡（图片/贴纸）会盖在它上面 */}
            {menuOpen &&
              createPortal(
                <div
                  role="menu"
                  ref={menuRef}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  style={{
                    left: menuStyle?.left ?? 0,
                    top: menuStyle?.top ?? 0,
                    maxHeight: menuStyle?.maxHeight,
                    // 定位算出前先隐藏，避免在原点闪一帧
                    visibility: menuStyle ? "visible" : "hidden",
                  }}
                  className="bg-surface-container-high border-outline-variant fixed z-40 min-w-[7rem] overflow-x-hidden overflow-y-auto rounded-lg border p-1 shadow-lg"
                >
                  {onReact && (
                    <div className="border-outline-variant flex gap-0.5 border-b px-1.5 pb-1">
                      {QUICK_REACTIONS.map((e) => (
                        <button
                          key={e}
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            onReact(e);
                          }}
                          className="hover:bg-surface-container-low flex h-7 w-7 items-center justify-center rounded-lg text-base transition-transform active:scale-90"
                        >
                          {e}
                        </button>
                      ))}
                    </div>
                  )}
                  {canCopy && (
                    <button
                      role="menuitem"
                      onClick={handleCopy}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Copy size={15} /> {t("chat.message.copy")}
                    </button>
                  )}
                  {canReply && (
                    <button
                      role="menuitem"
                      onClick={handleReply}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Reply size={15} /> {t("chat.message.reply")}
                    </button>
                  )}
                  {editInWindow && (
                    <button
                      role="menuitem"
                      data-testid="msg-menu-edit"
                      onClick={handleEdit}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Pencil size={15} /> {t("chat.message.edit")}
                    </button>
                  )}
                  {canForward && (
                    <button
                      role="menuitem"
                      onClick={handleForward}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Forward size={15} /> {t("chat.message.forward")}
                    </button>
                  )}
                  {onFavorite && (
                    <button
                      role="menuitem"
                      onClick={handleFavorite}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Star size={15} /> {t("chat.message.favorite")}
                    </button>
                  )}
                  {onAddSticker && (msg.kind === "image" || msg.kind === "sticker") && (
                    <button
                      role="menuitem"
                      onClick={handleAddSticker}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Smile size={15} /> {t("sticker.addToStickers")}
                    </button>
                  )}
                  {onReport && (
                    <button
                      role="menuitem"
                      onClick={handleReport}
                      className="text-body-md text-on-surface hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Flag size={15} /> {t("chat.message.report")}
                    </button>
                  )}
                  {showRecall && (
                    <button
                      role="menuitem"
                      onClick={handleRecall}
                      className="text-body-md text-error hover:bg-surface-container-highest flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors"
                    >
                      <Undo2 size={15} /> {t("chat.message.revoke")}
                    </button>
                  )}
                </div>,
                document.body,
              )}
          </div>
        </div>

        {/* 下载进度条：挂在气泡行之后（与气泡行同级），不放气泡内 ——
            进度条有最小宽度诉求，放里面会向上贡献 min-content，
            再踩一次「气泡顶穿父列」那个坑（见上方 w-full 的长注释） */}
        {canDownloadFile && (
          <FileProgressBar
            messageId={msg.id}
            location={savedLocation}
            onCloseLocation={() => setSavedLocation(null)}
          />
        )}

        {/* 表情回应：点击气泡 toggle 自己的参与态 */}
        {msg.reactions && msg.reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {msg.reactions.map((r) => (
              <button
                key={r.emoji}
                onClick={() => onReact?.(r.emoji)}
                className={cn(
                  "text-label-md inline-flex h-6 items-center gap-1 rounded-full border px-2 transition-colors",
                  r.mine
                    ? "bg-primary-container text-primary-on-container border-transparent"
                    : "border-outline-variant bg-surface-container-high text-on-surface",
                )}
              >
                {r.emoji} {r.count}
              </button>
            ))}
          </div>
        )}

        {/* meta 行：时间 + 状态 */}
        <div
          className={cn(
            "text-label-sm text-on-surface-variant mt-1 flex items-center gap-1",
            isSelf && "justify-end",
          )}
        >
          {isSelf && msg.status === "failed" ? (
            isPermanentFailure(msg.failReason) ? (
              // 永久失败（类型不支持 / 超大 / 本地副本已失效）不给重试入口：
              // 那种失败点一万次也不会成功，给按钮只会让用户一直试（线上实测反馈）。
              // 只陈述原因，让用户去换一个文件。
              //
              // items-start + shrink-0：meta 行只有 60% 宽，原因一旦折行，
              // items-center 会把 11px 的图标吊在两行中间、看着像错位（实测截图）。
              <span className="text-error flex min-w-0 items-start gap-1">
                <CircleAlert size={11} className="mt-[0.35em] shrink-0" aria-hidden />
                <span>{t(msg.failReason!)}</span>
              </span>
            ) : (
              // 失败重试做在 meta 行里：以前在气泡与头像之间插一个「!」按钮，
              // 会把这一行撑开、把气泡和头像顶得老远
              <button
                type="button"
                onClick={onRetry}
                className="text-error hover:bg-error/10 -mx-1 flex items-center gap-1 rounded px-1 transition-colors"
              >
                <RotateCcw size={11} aria-hidden />
                <span>{t("chat.status.failed")}</span>
                <span className="underline">{t("common.retry")}</span>
              </button>
            )
          ) : (
            <>
              <span className="tabular-nums">{msg.time}</span>
              {msg.edited &&
                // editCount 为 0 时点开只会是一份空列表（历史表无行），故仍渲染成纯文本
                (onShowEditHistory && (msg.editCount ?? 0) > 0 ? (
                  <button
                    type="button"
                    data-testid="msg-edited-badge"
                    // 触控目标最小 24px（WCAG 2.5.8）：文字本身只有 21px 高。
                    // 必须写死 px 而不能用 min-h-6：global.css 把 html 根字号设成
                    // 14px，rem 刻度整体缩水 14/16，min-h-6(1.5rem) 只有 21px。
                    className="inline-flex min-h-[24px] items-center underline-offset-2 opacity-65 hover:underline"
                    aria-label={t("chat.message.editHistory")}
                    onClick={() => onShowEditHistory(msg.id)}
                  >
                    · {t("chat.message.edited")}
                  </button>
                ) : (
                  <span className="opacity-65">· {t("chat.message.edited")}</span>
                ))}
              {isSelf && msg.status === "sending" && (
                <Loader2 size={12} className="animate-spin" aria-label={t("chat.status.sending")} />
              )}
              {isSelf && msg.status === "sent" && (
                <Check size={13} aria-label={t("chat.status.sent")} />
              )}
              {isSelf && msg.status === "read" && (
                <CheckCheck size={13} className="text-primary" aria-label={t("chat.status.read")} />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * TypingIndicator — 正在输入指示气泡
 *
 * @description 三个跳动的圆点 + "xx 正在输入…" 提示，
 * 放在消息流末尾，prefers-reduced-motion 下动画自动关闭（全局样式接管）。
 */
export function TypingIndicator({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <div className="mt-2 flex items-end gap-2.5">
      <Avatar name={name} size="md" />
      <div className="flex flex-col">
        <div className="msg-bubble-peer w-fit rounded-lg rounded-bl-sm px-3 py-2">
          <span className="flex items-center gap-1" aria-hidden>
            <i className="typing-dot" />
            <i className="typing-dot [animation-delay:0.2s]" />
            <i className="typing-dot [animation-delay:0.4s]" />
          </span>
        </div>
        <span className="text-label-sm text-on-surface-variant mt-1">
          {t("chat.typing", { name })}
        </span>
      </div>
    </div>
  );
}
