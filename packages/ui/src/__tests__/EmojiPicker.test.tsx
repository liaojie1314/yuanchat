/**
 * EmojiPicker 贴纸 tab 测试
 *
 * 覆盖：tab 条件渲染、选中贴纸回调、以及三条**失败可见**路径——
 * 列表拉取失败要给错误态 + 可重试（而非空白面板）、拉取成功但为空要给空态文案、
 * 删除失败要回滚本地并提示（而非静默留着贴纸）。
 *
 * jsdom 默认 locale 为 en-US，故文案断言用英文。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { EmojiPicker } from "../chat/EmojiPicker";
import * as shared from "@yuanchat/shared";
import { gifHash, stickerZipFixture, stubStickerImageDecoder } from "./stickerZipFixture";

const FAV = [{ id: "s1", object_key: "images/2026/08/a.png", width: 96, height: 96 }];
const PACKS = [
  {
    pack: { id: "p1", name: "默认表情", is_official: true, sort: 0 },
    stickers: [{ id: "s2", object_key: "images/2026/08/b.png", width: 96, height: 96 }],
  },
];

vi.mock("@yuanchat/shared", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@yuanchat/shared")>();
  return {
    ...mod,
    listMyStickers: vi.fn(),
    listStickerPacks: vi.fn(),
    listStickerPacksPaged: vi.fn(),
    removeSticker: vi.fn(),
    addSticker: vi.fn(),
    getUploadUrl: vi.fn(),
    uploadToTicket: vi.fn(),
    getDownloadUrl: vi.fn(),
    showToast: vi.fn(),
  };
});

/**
 * 渲染并切到指定 tab（tab 文案为 en-US）。
 *
 * @remarks EmojiPicker 官方 tab 底部有商城导航（useNavigate），因此必须在
 * Router 上下文内渲染——生产环境中该组件只在聊天主界面的 Router 内挂载。
 */
function renderPicker(props: Parameters<typeof EmojiPicker>[0]) {
  return render(
    <MemoryRouter>
      <EmojiPicker {...props} />
    </MemoryRouter>,
  );
}

/** 渲染并切到指定 tab（tab 文案为 en-US） */
async function openTab(name: "Favorites" | "Official") {
  renderPicker({ onPick: vi.fn(), onClose: vi.fn(), onPickSticker: vi.fn() });
  fireEvent.click(await screen.findByRole("tab", { name }));
}

describe("EmojiPicker sticker tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shared.listMyStickers).mockResolvedValue(FAV);
    vi.mocked(shared.listStickerPacks).mockResolvedValue(PACKS);
    vi.mocked(shared.listStickerPacksPaged).mockResolvedValue({ packs: PACKS, nextCursor: null });
    vi.mocked(shared.removeSticker).mockResolvedValue(undefined);
    vi.mocked(shared.getDownloadUrl).mockResolvedValue("https://cdn.example.com/x.png");
  });

  it("renders Favorites and Official tabs only when onPickSticker is provided", async () => {
    const { unmount } = renderPicker({ onPick: vi.fn(), onClose: vi.fn(), onPickSticker: vi.fn() });
    expect(await screen.findByRole("tab", { name: "Favorites" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Official" })).toBeInTheDocument();
    unmount();

    renderPicker({ onPick: vi.fn(), onClose: vi.fn() });
    expect(screen.queryByRole("tab", { name: "Favorites" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Official" })).not.toBeInTheDocument();
  });

  it("calls onPickSticker with the mapped payload when a sticker is clicked", async () => {
    const onPickSticker = vi.fn();
    renderPicker({ onPick: vi.fn(), onClose: vi.fn(), onPickSticker });
    fireEvent.click(await screen.findByRole("tab", { name: "Favorites" }));

    fireEvent.click(await screen.findByRole("button", { name: "Send sticker" }));

    expect(onPickSticker).toHaveBeenCalledWith({
      id: "s1",
      objectKey: "images/2026/08/a.png",
      width: 96,
      height: 96,
    });
  });

  it("shows an error state with retry when the favorites request fails", async () => {
    vi.mocked(shared.listMyStickers).mockRejectedValueOnce(new Error("500"));
    await openTab("Favorites");

    // 失败必须可见：不能退化成一个与「我没有收藏」无法区分的空白面板
    expect(await screen.findByText("Failed to load stickers")).toBeInTheDocument();

    vi.mocked(shared.listMyStickers).mockResolvedValue(FAV);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("button", { name: "Send sticker" })).toBeInTheDocument();
    expect(shared.listMyStickers).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an empty favorites list from a failed one", async () => {
    vi.mocked(shared.listMyStickers).mockResolvedValue([]);
    await openTab("Favorites");

    expect(await screen.findByText(/No saved stickers yet/i, { exact: false })).toBeInTheDocument();
    expect(screen.queryByText("Failed to load stickers")).not.toBeInTheDocument();
  });

  it("shows an empty state for the official tab when no packs are seeded", async () => {
    vi.mocked(shared.listStickerPacks).mockResolvedValue([]);
    vi.mocked(shared.listStickerPacksPaged).mockResolvedValue({ packs: [], nextCursor: null });
    await openTab("Official");

    expect(await screen.findByText("No official stickers")).toBeInTheDocument();
  });

  it("preserves stickers and retries the same cursor when loading the next page fails", async () => {
    const fetch = vi
      .mocked(shared.listStickerPacksPaged)
      .mockResolvedValueOnce({ packs: PACKS, nextCursor: "next-page" })
      .mockRejectedValueOnce(new Error("500"))
      .mockResolvedValueOnce({
        packs: [{ ...PACKS[0], stickers: FAV }],
        nextCursor: null,
      });
    await openTab("Official");

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Failed to load stickers")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Send sticker" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Send sticker" })).toHaveLength(2),
    );
    expect(fetch.mock.calls[1]?.[0]?.cursor).toBe("next-page");
    expect(fetch.mock.calls[2]?.[0]?.cursor).toBe("next-page");
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("can continue from a page of empty packs and ignores a response after switching tabs", async () => {
    let resolvePage!: (page: shared.StickerPackPage) => void;
    const pending = new Promise<shared.StickerPackPage>((resolve) => {
      resolvePage = resolve;
    });
    const fetch = vi
      .mocked(shared.listStickerPacksPaged)
      .mockResolvedValueOnce({ packs: [{ ...PACKS[0], stickers: [] }], nextCursor: "next-page" })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ packs: PACKS, nextCursor: null });
    await openTab("Official");

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(screen.queryByText("No official stickers")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Favorites" }));
    await act(async () => resolvePage({ packs: [], nextCursor: null }));
    expect((await screen.findByRole("button", { name: "Send sticker" })).dataset.stickerId).toBe(
      "s1",
    );

    fireEvent.click(screen.getByRole("tab", { name: "Official" }));
    expect((await screen.findByRole("button", { name: "Send sticker" })).dataset.stickerId).toBe(
      "s2",
    );
    expect(fetch.mock.calls[2]?.[0]?.cursor).toBe("next-page");
  });

  it("removes a favorite sticker locally on success", async () => {
    await openTab("Favorites");
    const sticker = await screen.findByRole("button", { name: "Send sticker" });

    fireEvent.contextMenu(sticker);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/i }));

    await waitFor(() => expect(shared.removeSticker).toHaveBeenCalledWith("s1"));
    expect(screen.queryByRole("button", { name: "Send sticker" })).not.toBeInTheDocument();
  });

  it("restores the sticker and toasts when removal fails", async () => {
    vi.mocked(shared.removeSticker).mockRejectedValue(new Error("403"));
    await openTab("Favorites");
    const sticker = await screen.findByRole("button", { name: "Send sticker" });

    fireEvent.contextMenu(sticker);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/i }));

    // 乐观删除后失败：贴纸必须回到列表，并且用户得到提示（原实现是静默消失/静默留着）
    await waitFor(() =>
      expect(shared.showToast).toHaveBeenCalledWith("error", "Failed to delete, please retry"),
    );
    expect(await screen.findByRole("button", { name: "Send sticker" })).toBeInTheDocument();
  });

  it("does not offer deletion for official stickers", async () => {
    await openTab("Official");
    const sticker = await screen.findByRole("button", { name: "Send sticker" });

    fireEvent.contextMenu(sticker);

    expect(screen.queryByRole("menuitem", { name: /Delete/i })).not.toBeInTheDocument();
  });

  it("shows the market entry only on the official tab", async () => {
    renderPicker({ onPick: vi.fn(), onClose: vi.fn(), onPickSticker: vi.fn() });
    fireEvent.click(await screen.findByRole("tab", { name: "Official" }));
    expect(await screen.findByRole("button", { name: "Browse the market" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Favorites" }));
    expect(screen.queryByRole("button", { name: "Browse the market" })).not.toBeInTheDocument();
  });
});

describe("EmojiPicker ZIP import", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("waits for confirmation, skips a saved image, and refreshes the new favorite", async () => {
    vi.clearAllMocks();
    stubStickerImageDecoder();
    vi.mocked(shared.listMyStickers).mockResolvedValue([{ ...FAV[0], content_hash: gifHash }]);
    vi.mocked(shared.getUploadUrl).mockResolvedValue({
      uploadUrl: "http://mock/put",
      objectKey: "images/2026/08/beef0001.webp",
    });
    vi.mocked(shared.uploadToTicket).mockResolvedValue(undefined);
    vi.mocked(shared.addSticker).mockResolvedValue({
      id: "zip-sticker",
      object_key: "images/2026/08/beef0001.webp",
      width: 3,
      height: 4,
    });
    await openTab("Favorites");
    fireEvent.change(screen.getByLabelText("ZIP file"), {
      target: { files: [await stickerZipFixture()] },
    });
    expect(await screen.findByText("2 images ready")).toBeInTheDocument();
    expect(shared.getUploadUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add to Favorites" }));
    expect(
      await screen.findByText("Added 1 · Already saved 1 · No space 0 · Failed 0"),
    ).toBeInTheDocument();
    expect(shared.getUploadUrl).toHaveBeenCalledTimes(1);
    expect(shared.getUploadUrl).toHaveBeenCalledWith("跳.webp", "image/webp", 204, "images");
    expect(screen.getAllByRole("button", { name: "Send sticker" })).toHaveLength(2);
  });

  it("cancels after preserving successful items and leaves pending items retryable", async () => {
    vi.clearAllMocks();
    stubStickerImageDecoder();
    vi.mocked(shared.listMyStickers).mockResolvedValue([]);
    const ticket = { uploadUrl: "http://mock/put", objectKey: "images/2026/08/beef0001.gif" };
    let release: () => void = () => {};
    vi.mocked(shared.getUploadUrl)
      .mockResolvedValueOnce(ticket)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ...ticket, objectKey: "images/2026/08/beef0002.webp" });
          }),
      );
    vi.mocked(shared.uploadToTicket).mockResolvedValue(undefined);
    vi.mocked(shared.addSticker).mockResolvedValue({
      id: "first",
      object_key: ticket.objectKey,
      width: 2,
      height: 3,
    });
    await openTab("Favorites");
    fireEvent.change(screen.getByLabelText("ZIP file"), {
      target: { files: [await stickerZipFixture()] },
    });
    expect(await screen.findByText("2 images ready")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add to Favorites" }));
    await waitFor(() => expect(shared.getUploadUrl).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => release());
    expect(await screen.findByText("Cancelled · 1 left to retry")).toBeInTheDocument();
    expect(shared.uploadToTicket).toHaveBeenCalledTimes(1);
    expect(shared.addSticker).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("reports an empty ZIP and rejects invalid archives without uploading", async () => {
    vi.clearAllMocks();
    vi.mocked(shared.listMyStickers).mockResolvedValue([]);
    await openTab("Favorites");
    const input = screen.getByLabelText("ZIP file");
    fireEvent.change(input, { target: { files: [await stickerZipFixture([])] } });
    expect(await screen.findByText("No importable images in this ZIP")).toBeInTheDocument();
    fireEvent.change(input, { target: { files: [new File(["x"], "bad.zip")] } });
    expect(await screen.findByText("Could not read this ZIP")).toBeInTheDocument();
    expect(shared.getUploadUrl).not.toHaveBeenCalled();
  });

  it("removes the previous ZIP confirmation if a replacement ZIP is invalid", async () => {
    vi.clearAllMocks();
    stubStickerImageDecoder();
    vi.mocked(shared.listMyStickers).mockResolvedValue(FAV);
    vi.mocked(shared.getDownloadUrl).mockResolvedValue("https://cdn.example.com/x.png");
    const zip = await stickerZipFixture();
    renderPicker({ onPick: vi.fn(), onClose: vi.fn(), onPickSticker: vi.fn() });
    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "Favorites" }));
    });
    const input = screen.getByLabelText("ZIP file");
    fireEvent.change(input, { target: { files: [zip] } });
    expect(await screen.findByRole("button", { name: "Add to Favorites" })).toBeEnabled();

    fireEvent.change(input, { target: { files: [new File(["x"], "bad.zip")] } });
    expect(await screen.findByText("Could not read this ZIP")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to Favorites" })).not.toBeInTheDocument();
    expect(screen.queryByText("2 images ready")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send sticker" })).toBeInTheDocument();
    expect(shared.getUploadUrl).not.toHaveBeenCalled();
  });
});
