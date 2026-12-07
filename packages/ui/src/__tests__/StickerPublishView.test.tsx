/**
 * StickerPublishView 发布页测试
 *
 * 覆盖核心交互：表单校验（缺名称/缺贴纸就地报错）、收藏多选后提交
 * （collection 来源 + 默认第一张为封面源）、发布上限专属文案、
 * 收藏拉取失败的重试入口。
 *
 * jsdom 默认 locale 为 en-US，故文案断言用英文。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { StickerPublishView } from "../stickers/StickerPublishView";
import * as shared from "@yuanchat/shared";
import type { PackDetail, StickerItem } from "@yuanchat/shared";
import { gifHash, stickerZipFixture, stubStickerImageDecoder } from "./stickerZipFixture";

vi.mock("@yuanchat/shared", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@yuanchat/shared")>();
  return {
    ...mod,
    listMyStickers: vi.fn(),
    addSticker: vi.fn(),
    publishStickerPack: vi.fn(),
    getDownloadUrl: vi.fn(),
    getUploadUrl: vi.fn(),
    uploadToTicket: vi.fn(),
    showToast: vi.fn(),
    captureException: vi.fn(),
  };
});

const FAVS: StickerItem[] = [
  { id: "s1", object_key: "images/2026/08/a.png", width: 96, height: 96 },
  { id: "s2", object_key: "images/2026/08/b.png", width: 96, height: 96 },
];

const DETAIL: PackDetail = {
  pack: {
    id: "np1",
    name: "新包",
    cover_url: null,
    is_official: false,
    owner_name: "E2E",
    is_owner: true,
    sticker_count: 1,
    created_at: "2026-08-30T10:00:00Z",
  },
  stickers: [],
  added: false,
};

function renderPublish() {
  return render(
    <MemoryRouter initialEntries={["/stickers/publish"]}>
      <Routes>
        <Route path="/stickers/publish" element={<StickerPublishView />} />
        <Route path="/stickers/:packId" element={<div>detail-probe</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("StickerPublishView", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shared.listMyStickers).mockResolvedValue(FAVS);
    vi.mocked(shared.publishStickerPack).mockResolvedValue(DETAIL);
    vi.mocked(shared.getDownloadUrl).mockResolvedValue("data:image/png;base64,QQ==");
    vi.mocked(shared.getUploadUrl).mockResolvedValue({
      uploadUrl: "http://mock/put",
      objectKey: "sticker-covers/2026/08/x.png",
      publicUrl: "http://mock/public/x.png",
    });
    vi.mocked(shared.uploadToTicket).mockResolvedValue(undefined);
  });

  it("shows inline validation errors for missing name and stickers", async () => {
    renderPublish();
    const submit = await screen.findByRole("button", { name: "Publish" });

    fireEvent.click(submit);
    expect(await screen.findByText("Please enter a pack name")).toBeInTheDocument();
    expect(shared.publishStickerPack).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Pack name"), { target: { value: "新包" } });
    fireEvent.click(submit);
    expect(await screen.findByText("Pick at least one sticker")).toBeInTheDocument();
    expect(shared.publishStickerPack).not.toHaveBeenCalled();
  });

  it("submits collection sources with the default first cover and navigates to the new pack", async () => {
    renderPublish();

    // 等收藏网格渲染（贴纸按钮以 aria-label 区分）
    const buttons = await screen.findAllByRole("button", { name: "Add to Stickers" });
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);

    fireEvent.change(screen.getByLabelText("Pack name"), { target: { value: "  新包  " } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => expect(shared.publishStickerPack).toHaveBeenCalledTimes(1));
    const input = vi.mocked(shared.publishStickerPack).mock.calls[0][0];
    expect(input.name).toBe("新包"); // trim 生效
    expect(input.sticker_sources).toEqual([
      { source: "collection", sticker_id: "s1" },
      { source: "collection", sticker_id: "s2" },
    ]);
    // 默认封面取第一张勾选贴纸：封面经 sticker-covers 通道复制上传
    expect(input.cover_object_key).toBe("sticker-covers/2026/08/x.png");
    expect(input.cover_width).toBe(96);
    expect(await screen.findByText("detail-probe")).toBeInTheDocument();
    expect(shared.showToast).toHaveBeenCalledWith("info", "Published");
  });

  it("maps the publish-limit error (business code 4003) to its dedicated message", async () => {
    vi.mocked(shared.publishStickerPack).mockRejectedValue(
      new shared.ApiError(4003, "publish limit exceeded"),
    );
    renderPublish();

    const buttons = await screen.findAllByRole("button", { name: "Add to Stickers" });
    fireEvent.click(buttons[0]);
    fireEvent.change(screen.getByLabelText("Pack name"), { target: { value: "新包" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() =>
      expect(shared.showToast).toHaveBeenCalledWith(
        "error",
        "You have reached the publish limit (20 packs)",
      ),
    );
  });

  it("maps other 400 errors to the generic failure message, not the limit one", async () => {
    // 与上限错误同 HTTP 状态、不同业务码/message：不得误触上限专属文案
    vi.mocked(shared.publishStickerPack).mockRejectedValue(
      new shared.ApiError(400, "invalid pack name"),
    );
    renderPublish();

    const buttons = await screen.findAllByRole("button", { name: "Add to Stickers" });
    fireEvent.click(buttons[0]);
    fireEvent.change(screen.getByLabelText("Pack name"), { target: { value: "新包" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() =>
      expect(shared.showToast).toHaveBeenCalledWith("error", "Failed to publish, please retry"),
    );
    expect(shared.showToast).not.toHaveBeenCalledWith(
      "error",
      "You have reached the publish limit (20 packs)",
    );
  });

  it("shows a retry entry when loading the favorites fails", async () => {
    vi.mocked(shared.listMyStickers).mockRejectedValue(new Error("500"));
    renderPublish();

    expect(await screen.findByText("Failed to load stickers")).toBeInTheDocument();

    vi.mocked(shared.listMyStickers).mockResolvedValue(FAVS);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findAllByRole("button", { name: "Add to Stickers" })).toHaveLength(2);
  });

  it("uploads selected ZIP entries on Publish and never adds them to Favorites", async () => {
    stubStickerImageDecoder();
    vi.mocked(shared.getUploadUrl).mockImplementation(async (_name, _type, _size, category) => ({
      objectKey: category + "/2026/08/beef0001.gif",
      uploadUrl: "http://mock/put",
    }));
    renderPublish();
    fireEvent.change(screen.getByLabelText("ZIP file"), {
      target: { files: [await stickerZipFixture()] },
    });
    expect(await screen.findByText("2 images ready")).toBeInTheDocument();
    expect(shared.getUploadUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "跳.webp" }));
    await waitFor(() => expect(screen.getByLabelText("Pack name")).toHaveValue("表情包"));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => expect(shared.publishStickerPack).toHaveBeenCalledTimes(1));
    expect(vi.mocked(shared.publishStickerPack).mock.calls[0][0]).toMatchObject({
      name: "表情包",
      cover_object_key: "sticker-covers/2026/08/beef0001.gif",
      sticker_sources: [
        {
          source: "upload",
          object_key: "images/2026/08/beef0001.gif",
          width: 2,
          height: 3,
          content_hash: gifHash,
        },
      ],
    });
    expect(shared.addSticker).not.toHaveBeenCalled();
    expect(shared.getDownloadUrl).not.toHaveBeenCalledWith("images/2026/08/beef0001.gif");
  });

  it("discards an invalid replacement ZIP while preserving manually selected stickers", async () => {
    stubStickerImageDecoder();
    const zip = await stickerZipFixture();
    renderPublish();
    fireEvent.click((await screen.findAllByRole("button", { name: "Add to Stickers" }))[0]);
    const name = screen.getByLabelText("Pack name");
    fireEvent.change(name, { target: { value: "Manual pack" } });
    const input = screen.getByLabelText("ZIP file");
    fireEvent.change(input, { target: { files: [zip] } });
    expect(await screen.findByRole("checkbox", { name: "跳.webp" })).toBeChecked();

    fireEvent.change(input, { target: { files: [new File(["x"], "bad.zip")] } });
    expect(await screen.findByText("Could not read this ZIP")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "跳.webp" })).not.toBeInTheDocument();
    expect(name).toHaveValue("Manual pack");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => expect(shared.publishStickerPack).toHaveBeenCalledTimes(1));
    expect(vi.mocked(shared.publishStickerPack).mock.calls[0][0].sticker_sources).toEqual([
      { source: "collection", sticker_id: "s1" },
    ]);
    expect(shared.getUploadUrl).toHaveBeenCalledTimes(1);
  });
});
