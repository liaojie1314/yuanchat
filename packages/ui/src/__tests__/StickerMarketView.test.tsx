/**
 * StickerMarketView 商城列表页测试
 *
 * 覆盖核心交互：卡片渲染（名称/发布者/贴纸数/已添加角标）、骨架屏加载态、
 * 空态、错误态+重试、游标翻页（加载更多）、卡片与页头入口的路由跳转。
 *
 * jsdom 默认 locale 为 en-US，故文案断言用英文。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { StickerMarketView } from "../stickers/StickerMarketView";
import * as shared from "@yuanchat/shared";
import type { MarketPackItem } from "@yuanchat/shared";

vi.mock("@yuanchat/shared", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@yuanchat/shared")>();
  return {
    ...mod,
    listMarketPacks: vi.fn(),
    getDownloadUrl: vi.fn(),
    showToast: vi.fn(),
  };
});

/** 构造一个商城列表项（可覆盖字段） */
function pack(overrides: Partial<MarketPackItem> = {}): MarketPackItem {
  return {
    id: "p1",
    name: "小黄脸",
    cover_url: null,
    owner_name: "Ming",
    is_official: false,
    sticker_count: 8,
    created_at: "2026-08-20T10:00:00Z",
    added: false,
    ...overrides,
  };
}

/** 渲染商城页（带路由探针：跳转后渲染占位文本，用于断言导航目标） */
function renderMarket() {
  return render(
    <MemoryRouter initialEntries={["/stickers"]}>
      <Routes>
        <Route path="/stickers" element={<StickerMarketView />} />
        <Route path="/stickers/:packId" element={<div>pack-detail-probe</div>} />
        <Route path="/stickers/publish" element={<div>publish-probe</div>} />
        <Route path="/stickers/mine" element={<div>mine-probe</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("StickerMarketView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => vi.restoreAllMocks());

  it("renders pack cards with publisher, count and added badge", async () => {
    vi.mocked(shared.listMarketPacks).mockResolvedValue({
      packs: [
        pack(),
        pack({
          id: "p2",
          name: "官方包",
          owner_name: null,
          is_official: true,
          sticker_count: 6,
          added: true,
        }),
      ],
      nextCursor: null,
    });

    renderMarket();

    expect(await screen.findByText("小黄脸")).toBeInTheDocument();
    expect(screen.getByText("by Ming")).toBeInTheDocument();
    // 贴纸数渲染为封面左下角的计数胶囊（仅数字，防止单行文案截断丢信息）
    expect(screen.getByText("8")).toBeInTheDocument();
    // owner_name 为 null 的官方包走官方文案，且已添加角标可见
    expect(screen.getByText("Official")).toBeInTheDocument();
    expect(screen.getByText("Added")).toBeInTheDocument();
    expect(shared.listMarketPacks).toHaveBeenCalledWith({ limit: 20 });
  });

  it("shows a fixed-size skeleton grid while the first page loads", async () => {
    vi.mocked(shared.listMarketPacks).mockReturnValue(new Promise(() => {}));

    renderMarket();

    expect(screen.getByTestId("market-skeleton")).toBeInTheDocument();
    expect(screen.queryByText("小黄脸")).not.toBeInTheDocument();
  });

  it("shows the empty state when the market has no packs", async () => {
    vi.mocked(shared.listMarketPacks).mockResolvedValue({ packs: [], nextCursor: null });

    renderMarket();

    expect(await screen.findByText(/no sticker packs yet/i)).toBeInTheDocument();
  });

  it("shows an error state with retry and reloads on retry", async () => {
    vi.mocked(shared.listMarketPacks).mockRejectedValueOnce(new Error("500"));

    renderMarket();
    expect(await screen.findByText(/failed to load/i)).toBeInTheDocument();

    vi.mocked(shared.listMarketPacks).mockResolvedValue({ packs: [pack()], nextCursor: null });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("小黄脸")).toBeInTheDocument();
    expect(shared.listMarketPacks).toHaveBeenCalledTimes(2);
  });

  it("appends the next page when clicking load more", async () => {
    vi.mocked(shared.listMarketPacks)
      .mockResolvedValueOnce({ packs: [pack({ id: "p1" })], nextCursor: "2026-08-19T00:00:00Z" })
      .mockResolvedValueOnce({ packs: [pack({ id: "p2", name: "第二页" })], nextCursor: null });

    renderMarket();
    const loadMore = await screen.findByRole("button", { name: "Load more" });
    fireEvent.click(loadMore);

    await waitFor(() => expect(screen.getByText("第二页")).toBeInTheDocument());
    expect(screen.getByText("小黄脸")).toBeInTheDocument();
    // 没有下一页后按钮消失
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    expect(shared.listMarketPacks).toHaveBeenLastCalledWith({
      cursor: "2026-08-19T00:00:00Z",
      limit: 20,
    });
  });

  it("navigates to the pack detail when a card is clicked", async () => {
    vi.mocked(shared.listMarketPacks).mockResolvedValue({
      packs: [pack({ id: "abc" })],
      nextCursor: null,
    });

    renderMarket();
    fireEvent.click(await screen.findByText("小黄脸"));

    expect(await screen.findByText("pack-detail-probe")).toBeInTheDocument();
  });

  it("navigates to publish and mine pages from the header", async () => {
    vi.mocked(shared.listMarketPacks).mockResolvedValue({ packs: [pack()], nextCursor: null });

    renderMarket();
    fireEvent.click(await screen.findByRole("button", { name: "Create Pack" }));
    expect(await screen.findByText("publish-probe")).toBeInTheDocument();

    renderMarket();
    fireEvent.click(await screen.findByRole("button", { name: "My Packs" }));
    expect(await screen.findByText("mine-probe")).toBeInTheDocument();
  });

  it("plays only the desktop card with pointer or keyboard focus", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.mocked(shared.listMarketPacks).mockResolvedValue({
      packs: [pack({ cover_url: "https://cdn.example.com/cover.gif" })],
      nextCursor: null,
    });
    renderMarket();
    const card = await screen.findByRole("link", { name: /小黄脸/ });
    const image = card.querySelector("img")!;
    Object.defineProperties(image, {
      naturalWidth: { value: 512 },
      naturalHeight: { value: 512 },
    });
    fireEvent.load(image);
    expect(card.querySelector("img")).toBeNull();

    fireEvent.mouseEnter(card);
    expect(card.querySelector("img")).not.toBeNull();
    fireEvent.focus(card);
    fireEvent.mouseLeave(card);
    expect(card.querySelector("img")).not.toBeNull();
    fireEvent.blur(card);
    expect(card.querySelector("img")).toBeNull();
    fireEvent.focus(card);
    expect(card.querySelector("img")).not.toBeNull();
    fireEvent.blur(card);
    expect(card.querySelector("img")).toBeNull();
  });

  it("keeps mobile cards static even when touch generates hover or focus events", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.mocked(shared.listMarketPacks).mockResolvedValue({
      packs: [pack({ cover_url: "https://cdn.example.com/cover.gif" })],
      nextCursor: null,
    });
    renderMarket();
    const card = await screen.findByRole("link", { name: /小黄脸/ });
    const image = card.querySelector("img")!;
    Object.defineProperties(image, {
      naturalWidth: { value: 512 },
      naturalHeight: { value: 512 },
    });
    fireEvent.load(image);
    fireEvent.mouseEnter(card);
    fireEvent.focus(card);
    expect(card.querySelector("img")).toBeNull();
    fireEvent.click(card);
    expect(await screen.findByText("pack-detail-probe")).toBeInTheDocument();
  });

  describe("cover visibility", () => {
    let observers: Map<Element, IntersectionObserverCallback>;
    let options: IntersectionObserverInit[];

    beforeEach(() => {
      observers = new Map();
      options = [];
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(
            private callback: IntersectionObserverCallback,
            config: IntersectionObserverInit = {},
          ) {
            options.push(config);
          }
          observe(element: Element) {
            observers.set(element, this.callback);
          }
          disconnect() {}
        },
      );
      vi.mocked(shared.getDownloadUrl).mockResolvedValue("https://cdn.example.com/fallback.gif");
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** 推送单卡的视口变化，保留其它卡片的可见状态。 */
    function visibility(element: Element, isIntersecting: boolean) {
      act(() => {
        const callback = observers.get(element);
        expect(callback).toBeDefined();
        callback!(
          [{ target: element, isIntersecting }] as IntersectionObserverEntry[],
          {} as IntersectionObserver,
        );
      });
    }

    it("loads only nearby covers and removes distant images while keeping card links", async () => {
      vi.mocked(shared.listMarketPacks).mockResolvedValue({
        packs: [
          pack({
            id: "public",
            name: "Public cover",
            cover_url: "https://cdn.example.com/cover.gif",
          }),
          pack({
            id: "fallback",
            name: "Fallback cover",
            first_sticker_key: "images/fallback.gif",
          }),
        ],
        nextCursor: null,
      });

      renderMarket();
      const publicCard = await screen.findByRole("link", { name: /Public cover/ });
      const fallbackCard = screen.getByRole("link", { name: /Fallback cover/ });
      await waitFor(() =>
        expect(options).toEqual([
          { root: screen.getByTestId("pull-to-refresh"), rootMargin: "300px" },
          { root: screen.getByTestId("pull-to-refresh"), rootMargin: "300px" },
        ]),
      );
      expect(publicCard.querySelector("img")).toBeNull();
      expect(shared.getDownloadUrl).not.toHaveBeenCalled();

      visibility(publicCard, true);
      expect(publicCard.querySelector("img")).toHaveAttribute(
        "src",
        "https://cdn.example.com/cover.gif",
      );
      expect(shared.getDownloadUrl).not.toHaveBeenCalled();
      visibility(fallbackCard, true);
      await waitFor(() =>
        expect(fallbackCard.querySelector("img")).toHaveAttribute(
          "src",
          "https://cdn.example.com/fallback.gif",
        ),
      );

      visibility(publicCard, false);
      visibility(fallbackCard, false);
      expect(publicCard.querySelector("img")).toBeNull();
      expect(fallbackCard.querySelector("img")).toBeNull();
      expect(publicCard).toHaveAttribute("href", "/stickers/public");
      expect(publicCard.querySelector(".aspect-square")).not.toBeNull();

      visibility(publicCard, true);
      expect(publicCard.querySelector("img")).toHaveAttribute(
        "src",
        "https://cdn.example.com/cover.gif",
      );
      fireEvent.click(screen.getByText("Public cover"));
      expect(await screen.findByText("pack-detail-probe")).toBeInTheDocument();
    });
  });
});
