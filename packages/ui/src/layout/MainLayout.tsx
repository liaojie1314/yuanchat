/**
 * MainLayout 组件 — 应用主布局（响应式框架）
 *
 * @description
 * 所有需要登录的页面的外层布局框架，使用 React Router 的 `<Outlet />` 渲染子路由。
 *
 * 响应式两种形态（useBreakpoint 驱动）：
 * - **桌面 / 平板**：左侧品牌渐变导航栏（64px），含头像、导航入口、
 *   主题切换与登出按钮（登出唯一入口，设置页不重复提供）
 * - **手机**：底部 Material 3 导航条（带 pill 高亮 + 未读角标），
 *   聊天视图打开时自动隐藏，让消息流占满全屏
 *
 * 导航高亮逻辑：当前路由路径匹配导航项的 `to` 时，该导航项高亮。
 * 主题切换直接操作 Zustand Store 的 `toggleMode` 方法。
 *
 * 此组件作为 React Router 的 Layout Route 使用：
 * ```tsx
 * <Route element={<MainLayout />}>
 *   <Route path="/chat" element={<ChatPage />} />
 * </Route>
 * ```
 *
 * @example
 * <MainLayout />
 */
import { Link, useLocation, useNavigate, Outlet } from "react-router-dom";
import { Sun, Moon, LogOut, Download } from "lucide-react";
import {
  useThemeStore,
  useAuthStore,
  useChatBootstrap,
  useContactStore,
  useConversationStore,
  selectTotalUnread,
  useMomentsStore,
  useBreakpoint,
  useIsDesktop,
  useShortcutStore,
  matchesSearchShortcut,
} from "@yuanchat/shared";
import { cn } from "@yuanchat/shared/utils";
import { useTranslation } from "react-i18next";
import { type ReactNode, useState, useEffect } from "react";
import { Avatar } from "../primitives/Avatar";
import { CallHost } from "../call/CallHost";
import { CommandPalette } from "../palette/CommandPalette";
import { launchSearchWindow, SEARCH_OPEN_EVENT } from "../palette/searchWindowActions";
import { DownloadPanel } from "../download/DownloadPanel";
import { ToastHost } from "../primitives/Toast";
import { NetworkBanner } from "./NetworkBanner";
import { VaultGate } from "../vault/VaultGate";
import {
  MOBILE_NAV_ITEMS,
  DESKTOP_NAV_ITEMS,
  DESKTOP_SETTINGS_ITEM,
  type NavItem,
} from "./navItems";

interface MainLayoutProps {
  titleBar?: ReactNode;
  /**
   * 通话界面的承载方式。
   *
   * - `overlay`（默认）：本布局内挂 {@link CallHost} 浮层 —— Web / 移动端
   * - `window`：桌面端开独立原生窗口承载，本布局不挂浮层（否则主窗口与
   *   通话窗口会各建一路 `RTCPeerConnection`，同一人在房间里出现两次）
   */
  callMode?: "overlay" | "window";
}

/** 只有保险库已就绪的当前登录会话才能挂载正文、bootstrap 和通话。 */
export function MainLayout(props: MainLayoutProps) {
  return (
    <VaultGate titleBar={props.titleBar}>
      <ReadyMainLayout {...props} />
    </VaultGate>
  );
}

function ReadyMainLayout({ titleBar, callMode = "overlay" }: MainLayoutProps) {
  const location = useLocation();
  const navigate = useNavigate();
  // 新 API: mode("light"/"dark"), toggleMode()
  const { mode, toggleMode } = useThemeStore();
  const isDark = mode === "dark";
  const { user, logout } = useAuthStore();
  const { t } = useTranslation();
  const bp = useBreakpoint();
  const [showSearch, setShowSearch] = useState(false);
  const [searchConversationId, setSearchConversationId] = useState<string>();
  // 仅 web 构建显示下载入口 —— 桌面 app 与安卓 app 里已经装好了，再给是噪音
  const isDesktopApp = useIsDesktop();
  const [showDownload, setShowDownload] = useState(false);
  const searchShortcut = useShortcutStore((state) => state.searchShortcut);

  useEffect(() => {
    /** 会话内搜索优先交原生宿主；手机走路由，其余搜索留在本布局内弹窗。 */
    const open = (conversationId?: string) => {
      if (launchSearchWindow(conversationId)) return;
      if (bp === "mobile") {
        const search = conversationId
          ? `?conversation_id=${encodeURIComponent(conversationId)}`
          : "";
        const alreadySearching = location.pathname === "/search";
        navigate(`/search${search}`, {
          replace: alreadySearching,
          state: alreadySearching
            ? location.state
            : { searchReturnTo: location.pathname + location.search },
        });
        return;
      }
      setSearchConversationId(conversationId);
      setShowSearch(true);
    };
    const requested = (event: Event) => open((event as CustomEvent<string | undefined>).detail);
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (matchesSearchShortcut(e, searchShortcut)) {
        e.preventDefault();
        open();
      }
      if (e.key === "Escape") setShowSearch(false);
    };
    window.addEventListener("keydown", handler);
    window.addEventListener(SEARCH_OPEN_EVENT, requested);
    return () => {
      window.removeEventListener("keydown", handler);
      window.removeEventListener(SEARCH_OPEN_EVENT, requested);
    };
  }, [searchShortcut, bp, navigate, location]);

  // 数据源接线：WS 连接挂在布局层，切页（聊天↔通讯录↔设置）不断连，
  // presence/消息帧全程可达；登出（布局卸载）时断开
  useChatBootstrap();

  // 未读口径唯一来源是 selectTotalUnread（托盘角标用同一个选择器，两处不漂移）
  const totalUnread = useConversationStore((s) => selectTotalUnread(s.conversations));
  const pendingRequests = useContactStore(
    (s) => s.requests.filter((r) => r.direction === "in" && r.status === 0).length,
  );
  const activeConvId = useConversationStore((s) => s.activeId);
  const momentsUnread = useMomentsStore((s) => s.unreadCount);

  /** 导航项角标数：消息未读 / 通讯录待处理申请 / 朋友圈未读互动 */
  const badgeOf = (to: string) =>
    to === "/chat"
      ? totalUnread
      : to === "/contacts"
        ? pendingRequests
        : to === "/moments"
          ? momentsUnread
          : 0;

  const isActive = (to: string) =>
    to === "/chat" ? location.pathname.startsWith("/chat") : location.pathname.startsWith(to);

  // 手机端：聊天视图打开时隐藏底部导航，让消息流占满全屏
  const isMobile = bp === "mobile";
  const hideMobileNav =
    isMobile &&
    (location.pathname === "/search" || (location.pathname.startsWith("/chat") && !!activeConvId));

  /**
   * 桌面侧栏的一个导航项。
   *
   * 抽成函数是为了沉底的设置项与常规项走同一套样式 —— 两处各抄一份 JSX，
   * 改了其中一处就会样式漂移。
   */
  const renderNavItem = ({ to, icon: Icon, labelKey }: NavItem) => {
    const active = isActive(to);
    const badge = badgeOf(to);
    return (
      <Link
        key={to}
        to={to}
        className={cn(
          "text-label-sm relative flex w-14 flex-col items-center gap-1 rounded-lg py-2 transition-all duration-200",
          active
            ? "shadow-elevation-1 bg-white/25 text-white backdrop-blur-sm"
            : "text-white/70 hover:bg-white/15 hover:text-white",
        )}
        title={t(labelKey)}
      >
        <Icon size={24} strokeWidth={active ? 2.5 : 1.5} />
        {/* 省略容器需容纳完整字形，紧贴字号的行框会裁掉中文等字体的笔画。 */}
        <span className="w-full truncate px-0.5 text-center text-[10px] leading-normal">
          {t(labelKey)}
        </span>
        {badge > 0 && <span className="absolute top-1.5 right-3 h-2 w-2 rounded-full bg-red-500" />}
      </Link>
    );
  };

  if (isMobile) {
    return (
      <div className="bg-surface app-screen flex flex-col overflow-hidden">
        <ToastHost />
        <NetworkBanner />
        {callMode === "overlay" ? <CallHost /> : null}
        {titleBar}
        {/* 页面横幅可伸入顶部安全区，整屏裁剪仍由外层负责。 */}
        <div className="flex min-h-0 flex-1 flex-col">
          <Outlet />
        </div>

        {!hideMobileNav && (
          <nav
            /* 不写死高度：由「胶囊 36 + 间距 4 + 标签」自然撑开，配 pt-2 / pb-2 收紧留白。
               底部安全区走 env()：安卓侧 MainActivity 已按 systemBars 给 WebView 加过
               bottom padding，env() 在那里取 0，不会二次叠加（先前写死 pb-4 就是叠加出来的
               那截空白）；iOS Safari / PWA 没有原生下发，靠 env() 避开手势条。 */
            className="border-outline-variant bg-surface-container-low flex shrink-0 border-t pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+0.5rem)]"
            aria-label={t("chat.title")}
          >
            {MOBILE_NAV_ITEMS.map(({ to, icon: Icon, labelKey }) => {
              const active = isActive(to);
              const badge = badgeOf(to);
              return (
                <Link
                  key={to}
                  to={to}
                  className={cn(
                    "text-label-sm flex flex-1 flex-col items-center gap-1 font-medium transition-colors",
                    active ? "text-on-surface" : "text-on-surface-variant",
                  )}
                >
                  {/* 选中态胶囊用**像素**高度而非 h-9：本仓 root font-size 是 14px，
                      h-9(2.25rem) 只有 31.5px，22px 图标上下各剩 4.7px 仍贴边。
                      38px 留出 8px 呼吸量；宽度 64px 维持椭圆比例。 */}
                  <span
                    className={cn(
                      "relative flex h-[38px] min-w-[64px] items-center justify-center rounded-full transition-colors",
                      active && "bg-primary-container text-primary-on-container",
                    )}
                  >
                    <Icon size={22} strokeWidth={active ? 2.4 : 1.75} />
                    {badge > 0 && (
                      <span className="text-label-sm absolute -top-1 right-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-red-500 px-1 font-bold text-white">
                        {badge > 99 ? "99+" : badge}
                      </span>
                    )}
                  </span>
                  {t(labelKey)}
                </Link>
              );
            })}
          </nav>
        )}
      </div>
    );
  }

  return (
    <div className="bg-surface app-screen flex overflow-hidden">
      <ToastHost />
      <NetworkBanner />
      {callMode === "overlay" ? <CallHost /> : null}
      <CommandPalette
        show={showSearch}
        conversationId={searchConversationId}
        onClose={() => setShowSearch(false)}
      />
      {showDownload && <DownloadPanel onClose={() => setShowDownload(false)} />}
      {/* 左侧品牌色导航栏 — 渐变背景 */}
      <nav className="nav-gradient shadow-elevation-2 z-20 flex w-16 shrink-0 flex-col items-center gap-1 py-3 text-white">
        {/* 我的头像 + 在线状态 */}
        <div className="mb-1">
          <Avatar name={user?.nickname ?? "我"} src={user?.avatarUrl} presence="online" />
        </div>
        <div className="mb-1 h-px w-8 bg-white/15" />

        {DESKTOP_NAV_ITEMS.map(renderNavItem)}

        <div className="flex-1" />

        {/* 设置沉底：与主题/登出同属「不常点但要随手够到」的一档 */}
        {renderNavItem(DESKTOP_SETTINGS_ITEM)}

        {/* 下载客户端：仅 web（浏览器 / PWA），插在设置之下、主题切换之上 */}
        {!isDesktopApp && (
          <button
            onClick={() => setShowDownload(true)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-full text-white/70 transition-all duration-200 hover:bg-white/15 hover:text-white"
            title={t("download.title")}
          >
            <Download size={20} />
          </button>
        )}

        {/* 主题切换 — M3 图标按钮 */}
        <button
          onClick={toggleMode}
          className="inline-flex h-10 w-10 items-center justify-center rounded-full text-white/70 transition-all duration-200 hover:bg-white/15 hover:text-white"
          title={isDark ? "切换亮色模式" : "切换暗色模式"}
        >
          {isDark ? <Sun size={20} /> : <Moon size={20} />}
        </button>

        {/* 登出（设置页不再重复提供，桌面端唯一入口） */}
        <button
          onClick={logout}
          className="inline-flex h-10 w-10 items-center justify-center rounded-full text-white/70 transition-all duration-200 hover:bg-white/15 hover:text-white"
          title={t("settings.logout")}
        >
          <LogOut size={20} />
        </button>
      </nav>

      <div className="flex flex-1 flex-col overflow-hidden">
        {titleBar}
        <div className="flex flex-1 flex-col overflow-hidden">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
