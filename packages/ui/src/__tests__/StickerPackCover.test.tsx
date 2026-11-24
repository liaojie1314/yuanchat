import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { StickerPackCover } from "../stickers/StickerPackCover";
import * as shared from "@yuanchat/shared";

vi.mock("@yuanchat/shared", async (original) => ({
  ...(await original<typeof import("@yuanchat/shared")>()),
  getDownloadUrl: vi.fn(),
}));

const context = { clearRect: vi.fn(), drawImage: vi.fn() };

/** 模拟浏览器完成图像解码后报告的实际像素尺寸。 */
function loaded(image: HTMLImageElement, width = 512, height = 512) {
  Object.defineProperties(image, {
    complete: { configurable: true, value: true },
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  });
  fireEvent.load(image);
}

describe("StickerPackCover static preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    context.drawImage.mockReset();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.mocked(shared.getDownloadUrl).mockResolvedValue("https://media.example/fallback.gif");
  });

  afterEach(() => vi.restoreAllMocks());

  it("keeps the existing image behavior by default", () => {
    const { container } = render(<StickerPackCover coverUrl="https://media.example/cover.gif" />);
    loaded(container.querySelector("img")!);
    expect(container.querySelector("img")).not.toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("freezes the first frame in the same box and preserves it across animation toggles", () => {
    const props = { coverUrl: "https://media.example/cover.gif", staticPreview: true };
    const { container, rerender } = render(<StickerPackCover {...props} />);
    const image = container.querySelector("img")!;
    loaded(image, 512, 256);
    const canvas = container.querySelector("canvas")!;
    expect(canvas).toHaveAttribute("width", "256");
    expect(canvas).toHaveAttribute("height", "256");
    expect(canvas).toHaveStyle({ visibility: "visible" });
    expect(container.querySelector("img")).toBeNull();
    expect(context.drawImage).toHaveBeenCalledWith(image, 128, 0, 256, 256, 0, 0, 256, 256);
    expect(container.firstElementChild).toHaveClass("aspect-square");

    rerender(<StickerPackCover {...props} staticPreview={false} />);
    expect(container.querySelector("img")).toHaveAttribute("src", props.coverUrl);
    expect(canvas).not.toHaveAttribute("hidden");
    expect(canvas).toHaveStyle({ visibility: "hidden" });
    rerender(<StickerPackCover {...props} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("canvas")).toBe(canvas);
    expect(context.drawImage).toHaveBeenCalledTimes(1);
  });

  it("keeps fallback sticker proportions and freezes its animation", async () => {
    const { container } = render(
      <StickerPackCover {...{ fallbackKey: "images/tall.gif", staticPreview: true }} />,
    );
    const image = await waitFor(() => {
      expect(container.querySelector("img")).not.toBeNull();
      return container.querySelector("img")!;
    });
    loaded(image, 96, 192);
    expect(container.querySelector("img")).toBeNull();
    expect(context.drawImage).toHaveBeenCalledWith(image, 64, 0, 128, 256);
  });

  it("captures a cached image after an initial animation finishes", () => {
    const props = { coverUrl: "https://media.example/cover.gif", staticPreview: false };
    const { container, rerender } = render(<StickerPackCover {...props} />);
    loaded(container.querySelector("img")!);
    rerender(<StickerPackCover {...props} staticPreview />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("canvas")).toHaveStyle({ visibility: "visible" });
  });

  it("discards the old poster immediately when the cover changes", () => {
    const { container, rerender } = render(
      <StickerPackCover {...{ coverUrl: "https://media.example/old.gif", staticPreview: true }} />,
    );
    loaded(container.querySelector("img")!);
    rerender(
      <StickerPackCover {...{ coverUrl: "https://media.example/new.gif", staticPreview: true }} />,
    );
    expect(container.querySelector("canvas")).toHaveStyle({ visibility: "hidden" });
    expect(container.querySelector("img")).toHaveAttribute("src", "https://media.example/new.gif");
    loaded(container.querySelector("img")!);
    expect(container.querySelector("canvas")).toHaveStyle({ visibility: "visible" });
  });

  it("keeps a usable image when 2D canvas is unavailable", () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    const { container } = render(
      <StickerPackCover
        {...{ coverUrl: "https://media.example/cover.gif", staticPreview: true }}
      />,
    );
    loaded(container.querySelector("img")!);
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("keeps the existing failed-image fallback when drawing or signing fails", async () => {
    context.drawImage.mockImplementation(() => {
      throw new Error("canvas unavailable");
    });
    vi.mocked(shared.getDownloadUrl).mockRejectedValue(new Error("object missing"));
    const { container } = render(
      <StickerPackCover
        {...{
          coverUrl: "https://media.example/broken.gif",
          fallbackKey: "images/gone.gif",
          staticPreview: true,
        }}
      />,
    );
    const image = container.querySelector("img")!;
    loaded(image);
    expect(container.querySelector("img")).toBe(image);
    fireEvent.error(image);
    await waitFor(() => expect(container.querySelector("img")).toBeNull());
    expect(container.querySelector("svg")).not.toBeNull();
  });
});
