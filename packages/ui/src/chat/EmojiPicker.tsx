/**
 * EmojiPicker 组件 — 表情选择面板
 *
 * @description
 * 分类 emoji 选择器，供 Composer 弹出使用：
 * - 顶部分类 tab（含“最近使用”动态分类，无记录时隐藏）
 * - 网格展示当前分类 emoji，点击触发 onPick 并写入最近使用
 * - 最近使用持久化在 localStorage（头插去重、上限 24），读写均 try/catch 兜底
 *
 * 布局由父组件（Composer）决定：桌面浮层 / 移动端行内推高。
 * 根元素 onMouseDown 阻止冒泡，配合 Composer 的 document 监听实现“点外部关闭”。
 *
 * @param onPick - 选中回调，参数为原生 emoji 字符
 * @param onClose - 关闭回调（预留给父层，如需在选后关闭）
 * @param compact - 移动端紧凑模式（放大表情、收窄格子）
 */
import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import { cn } from "@yuanchat/shared/utils";
import {
  listMyStickers,
  listStickerPacksPaged,
  removeSticker,
  showToast,
  useAuthStore,
  useConversationStore,
} from "@yuanchat/shared";
import type { StickerItem } from "@yuanchat/shared";
import { EMOJI_CATEGORIES } from "./emojiData";
import { StickerThumb } from "../stickers/StickerThumb";
import { StickerZipFavorites } from "../stickers/StickerZipFavorites";

/** localStorage key：最近使用 emoji（JSON string[]） */
const RECENT_KEY = "yuanchat-recent-emojis";
/** 最近使用最大保留数量 */
const RECENT_LIMIT = 24;

/** 每次从我的表情包读取的包数。 */
const PACK_PAGE_SIZE = 20;

/** 贴纸列表拉取状态。 */
type LoadState = "loading" | "done" | "error";

/** 已读包中的贴纸、续页位置及当前请求。 */
interface PackPages {
  stickers: StickerItem[];
  nextCursor: string | null;
  request: { cursor?: string } | null;
  loaded: boolean;
  failed: boolean;
}

/** 读取最近使用列表，异常时返回空数组 */
function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string") : [];
  } catch {
    return [];
  }
}

/** 头插去重、截断至上限后写回 localStorage，异常静默忽略 */
function pushRecent(prev: string[], emoji: string): string[] {
  const next = [emoji, ...prev.filter((e) => e !== emoji)].slice(0, RECENT_LIMIT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可用（隐私模式 / 配额）时忽略，仅内存生效
  }
  return next;
}

/** 表情面板回调与布局配置。 */
interface EmojiPickerProps {
  onPick: (emoji: string) => void;
  onClose: () => void;
  compact?: boolean;
  onPickSticker?: (sticker: {
    id: string;
    objectKey: string;
    width: number;
    height: number;
  }) => void;
}

/** 在登录会话或聊天会话切换时重置表情面板。 */
export function EmojiPicker(props: EmojiPickerProps) {
  const sessionId = useAuthStore((state) => state.sessionId ?? state.user?.id);
  const conversationId = useConversationStore((state) => state.activeId);
  return <EmojiPickerContent key={JSON.stringify([sessionId, conversationId])} {...props} />;
}

/** 在同一会话中保留已读取的贴纸页。 */
function EmojiPickerContent({ onPick, compact = false, onPickSticker }: EmojiPickerProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [recent, setRecent] = useState<string[]>(() => readRecent());
  const tabsRef = useRef<HTMLDivElement>(null);
  const [activeKey, setActiveKey] = useState<string>(EMOJI_CATEGORIES[0].key);
  const [myStickers, setMyStickers] = useState<StickerItem[]>([]);
  const [packPages, setPackPages] = useState<PackPages>({
    stickers: [],
    nextCursor: null,
    request: {},
    loaded: false,
    failed: false,
  });
  const [stickerMenuId, setStickerMenuId] = useState<string | null>(null);
  const [favState, setFavState] = useState<LoadState>("loading");

  const handlePick = (emoji: string) => {
    setRecent((prev) => pushRecent(prev, emoji));
    onPick(emoji);
  };

  // 切换分类或关闭面板时丢弃迟到结果；返回时重新发起尚未完成的请求。
  useEffect(() => {
    if (activeKey !== "favorites" || favState !== "loading") return;
    let current = true;
    void listMyStickers()
      .then((list) => {
        if (!current) return;
        setMyStickers(list);
        setFavState("done");
      })
      .catch(() => {
        if (current) setFavState("error");
      });
    return () => {
      current = false;
    };
  }, [activeKey, favState]);

  const packRequest = packPages.request;
  useEffect(() => {
    if (activeKey !== "official" || !packRequest) return;
    let current = true;
    void listStickerPacksPaged({ limit: PACK_PAGE_SIZE, ...packRequest })
      .then(({ packs, nextCursor }) => {
        if (!current) return;
        if (nextCursor && nextCursor === packRequest.cursor) {
          throw new Error("sticker pack cursor did not advance");
        }
        const stickers = packs.reduce<StickerItem[]>((all, pack) => all.concat(pack.stickers), []);
        setPackPages((previous) => ({
          stickers: previous.stickers.concat(stickers),
          nextCursor,
          request: null,
          loaded: true,
          failed: false,
        }));
      })
      .catch(() => {
        if (current) setPackPages((previous) => ({ ...previous, request: null, failed: true }));
      });
    return () => {
      current = false;
    };
  }, [activeKey, packRequest]);

  /** 续页失败后沿用原游标，连点只保留一个请求。 */
  const requestPackPage = () => {
    setPackPages((previous) =>
      previous.request
        ? previous
        : { ...previous, request: { cursor: previous.nextCursor ?? undefined }, failed: false },
    );
  };

  /**
   * 删除收藏贴纸：先本地摘掉（乐观），失败再放回并提示。
   *
   * @remarks 原实现是 `void removeSticker(id).then(refresh)`——`void` 只丢弃返回值
   *   并不捕获 rejection，403/404/500/断网时菜单已关、列表不刷新、贴纸原样留着、
   *   零提示，只在控制台留一条 unhandled rejection；且把「UI 生效」押在第二个网络
   *   请求（refresh）上，refresh 自身失败时已删的贴纸会继续显示，再点一次拿到 404。
   */
  const handleRemove = (id: string) => {
    setStickerMenuId(null);
    const snapshot = myStickers;
    setMyStickers((prev) => prev.filter((s) => s.id !== id));
    void removeSticker(id).catch(() => {
      setMyStickers(snapshot);
      showToast("error", t("sticker.removeFailed"));
    });
  };

  // 点面板外部关闭贴纸删除菜单。注意：根节点的 onMouseDown 会 stopPropagation（连原生
  // 事件一起停），面板内部的点击到不了 document，故内部关闭由根节点 onMouseDown 兼任。
  useEffect(() => {
    if (!stickerMenuId) return;
    const handleClick = () => setStickerMenuId(null);
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [stickerMenuId]);

  // 分类 tab 栏的竖向滚轮转横向滚动。桌面没有触摸滑动，只靠 6px 滚动条很难拖，
  // 不接这一层就等于后面几个分类根本到不了。必须用原生非被动监听：
  // React 的 onWheel 在根节点是 passive 注册，preventDefault 无效。
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // 切分类后把选中 tab 滚进可视区（键盘 Tab 走焦点、点击走这里）
  useEffect(() => {
    const active = tabsRef.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    );
    // scrollIntoView 不是所有环境都有（jsdom 没实现、老 WebView 也可能缺），
    // 缺了只是少一次滚动，不能让整个面板挂掉
    if (active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeKey]);

  const activeEmojis =
    activeKey === "recent"
      ? recent
      : (EMOJI_CATEGORIES.find((c) => c.key === activeKey)?.emojis ?? []);

  const isOfficial = activeKey === "official";
  const isStickerTab = activeKey === "favorites" || isOfficial;
  const gridStickers = isOfficial ? packPages.stickers : myStickers;
  const gridLoading = isOfficial ? !packPages.loaded && !packPages.failed : favState === "loading";
  const gridFailed = isOfficial ? !packPages.loaded && packPages.failed : favState === "error";
  const hasPackContinuation = isOfficial && packPages.nextCursor !== null;

  return (
    <div
      role="dialog"
      aria-label={t("chat.input.emoji")}
      onMouseDown={(e) => {
        // 面板内任意处按下即收起贴纸删除菜单（菜单自身已 stopPropagation，不会自杀）
        setStickerMenuId(null);
        e.stopPropagation();
      }}
      // h-full 是必需的：父容器（Composer）给的是固定高度，缺了它面板会按内容自由生长，
      // 撑破父容器后在手机端直接顶出视口底部（最后一行贴纸点不到，且页面不可滚动）
      className="bg-surface-container-high border-outline-variant flex h-full flex-col overflow-hidden rounded-lg border shadow-lg"
    >
      {/* 分类 tab 栏：固定单行 + 横向滚动。分类多达 9 个，换行会把 tab 栏越撑越高，
          吃掉下方贴纸网格的可用高度（面板总高固定）。滚动条保留可见（全局 6px 细条），
          否则用户看不出后面还有分类 */}
      <div
        role="tablist"
        ref={tabsRef}
        className="border-outline-variant flex shrink-0 gap-0.5 overflow-x-auto border-b px-1.5 pt-1.5 pb-1"
      >
        {onPickSticker && (
          <CategoryTab
            label={t("sticker.tab.favorites")}
            active={activeKey === "favorites"}
            onClick={() => setActiveKey("favorites")}
          />
        )}
        {onPickSticker && (
          <CategoryTab
            label={t("sticker.tab.official")}
            active={activeKey === "official"}
            onClick={() => setActiveKey("official")}
          />
        )}
        {recent.length > 0 && (
          <CategoryTab
            label={t("chat.emoji.recent")}
            active={activeKey === "recent"}
            onClick={() => setActiveKey("recent")}
          />
        )}
        {EMOJI_CATEGORIES.map((cat) => (
          <CategoryTab
            key={cat.key}
            label={t(cat.labelKey)}
            active={activeKey === cat.key}
            onClick={() => setActiveKey(cat.key)}
          />
        ))}
      </div>

      {activeKey === "favorites" && (
        <StickerZipFavorites
          onCollected={(added) => {
            const ids = new Set(added.map((sticker) => sticker.id));
            setMyStickers((current) =>
              added
                .slice()
                .reverse()
                .concat(current.filter((sticker) => !ids.has(sticker.id))),
            );
            setFavState("done");
          }}
          onRefreshNeeded={() => setFavState("loading")}
        />
      )}

      {/* 贴纸网格（收藏 / 官方）或 emoji 网格 */}
      {isStickerTab ? (
        gridFailed ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4">
            <span className="text-body-sm text-on-surface-variant text-center">
              {t("sticker.listFailed")}
            </span>
            <button
              type="button"
              onClick={isOfficial ? requestPackPage : () => setFavState("loading")}
              className="text-label-md text-primary hover:bg-surface-container-low rounded-lg px-3 py-1 transition-colors"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : !gridLoading && gridStickers.length === 0 && !hasPackContinuation ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <span className="text-body-sm text-on-surface-variant text-center">
              {t(activeKey === "favorites" ? "sticker.emptyFavorites" : "sticker.emptyOfficial")}
            </span>
          </div>
        ) : (
          <div
            aria-busy={gridLoading || (isOfficial && packRequest !== null)}
            className="grid flex-1 auto-rows-min grid-cols-4 gap-1.5 overflow-y-auto p-1.5"
          >
            {gridLoading &&
              // 骨架占位：数量与列数对齐，避免出图时面板高度跳动
              [0, 1, 2, 3].map((i) => (
                <div
                  key={"skeleton-" + i}
                  className="bg-surface-container-low aspect-square animate-pulse rounded-lg"
                  aria-hidden
                />
              ))}
            {gridStickers.map((st) => (
              <div key={st.id} className="relative">
                <button
                  type="button"
                  // 按钮内只有 alt="" 的 img，无 aria-label 则无可访问名（屏幕阅读器读作空按钮）
                  aria-label={t("sticker.send")}
                  data-sticker-id={st.id}
                  onClick={() =>
                    onPickSticker?.({
                      id: st.id,
                      objectKey: st.object_key,
                      width: st.width,
                      height: st.height,
                    })
                  }
                  onContextMenu={(e) => {
                    if (activeKey !== "favorites") return;
                    e.preventDefault();
                    setStickerMenuId(st.id);
                  }}
                  className="hover:bg-surface-container-low grid aspect-square place-items-center rounded-lg p-1 transition-colors active:scale-90"
                >
                  <StickerThumb objectKey={st.object_key} />
                </button>
                {stickerMenuId === st.id && (
                  <div
                    role="menu"
                    onMouseDown={(e) => e.stopPropagation()}
                    className="bg-surface-container-high border-outline-variant absolute top-full left-0 z-20 mt-1 overflow-hidden rounded-lg border py-1 shadow-lg"
                  >
                    <button
                      role="menuitem"
                      onClick={() => handleRemove(st.id)}
                      className="text-body-md text-error hover:bg-surface-container-highest flex w-full items-center gap-2 px-3 py-2 text-left"
                    >
                      <Trash2 size={14} /> {t("sticker.remove")}
                    </button>
                  </div>
                )}
              </div>
            ))}
            {hasPackContinuation && (
              <div className="col-span-full flex flex-col items-center py-1">
                {packPages.failed && (
                  <span role="status" className="text-body-sm text-on-surface-variant text-center">
                    {t("sticker.listFailed")}
                  </span>
                )}
                <button
                  type="button"
                  disabled={packRequest !== null}
                  onClick={requestPackPage}
                  className="text-label-md text-primary hover:bg-surface-container-low rounded-lg px-3 py-1 transition-colors disabled:opacity-60"
                >
                  {packRequest
                    ? t("common.loading")
                    : packPages.failed
                      ? t("common.retry")
                      : t("common.loadMore")}
                </button>
              </div>
            )}
          </div>
        )
      ) : (
        <div
          className={cn(
            "grid flex-1 gap-0.5 overflow-y-auto p-1.5",
            // 固定格子边长而非按列数等分：等分后每格宽度随面板走
            // （手机满宽 8 列 ≈ 48px 一格），表情只有 20px，格间空档比表情还大，
            // 视觉上散成一片。定长格子 + auto-fill 由宽度决定列数，排布始终紧凑。
            compact
              ? "auto-rows-[2.75rem] grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))]"
              : "auto-rows-[2.25rem] grid-cols-[repeat(auto-fill,minmax(2.25rem,1fr))]",
          )}
        >
          {activeEmojis.map((emoji, i) => (
            <button
              key={`${emoji}-${i}`}
              type="button"
              aria-label={emoji}
              onClick={() => handlePick(emoji)}
              className={cn(
                "hover:bg-surface-container-low flex items-center justify-center rounded-lg transition-colors active:scale-90",
                compact ? "text-2xl" : "text-xl",
              )}
            >
              {emoji}
            </button>
          ))}
        </div>
      )}

      {/* 官方 tab 底部：商城入口（面板不挤占 tab，移动端与桌面侧栏之外的第二条路径）。
          useNavigate 需 Router 上下文——本组件只在聊天主界面（Router 内）渲染，
          单测里包 MemoryRouter 即可 */}
      {isStickerTab && activeKey === "official" && (
        <div className="border-outline-variant shrink-0 border-t px-3 py-1.5 text-center">
          <button
            type="button"
            onClick={() => navigate("/stickers", { state: { from: "/chat" } })}
            className="text-label-md text-primary hover:bg-surface-container-low rounded-lg px-3 py-1 transition-colors"
          >
            {t("sticker.market.browse")}
          </button>
        </div>
      )}
    </div>
  );
}

/** 单个分类 tab，选中态高亮 */
function CategoryTab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={label}
      onClick={onClick}
      className={cn(
        "text-label-sm shrink-0 rounded-lg px-2.5 py-1 whitespace-nowrap transition-colors",
        active
          ? "bg-surface-container-low text-on-surface font-medium"
          : "text-on-surface-variant hover:text-on-surface",
      )}
    >
      {label}
    </button>
  );
}
