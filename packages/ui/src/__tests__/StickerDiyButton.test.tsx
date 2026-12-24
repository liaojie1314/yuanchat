import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addSticker, getUploadUrl, uploadToTicket } from "@yuanchat/shared";
import { StickerSourcePicker } from "../stickers/StickerSourcePicker";

vi.mock("@yuanchat/shared", async (load) => ({
  ...(await load<typeof import("@yuanchat/shared")>()),
  addSticker: vi.fn(),
  getUploadUrl: vi.fn(),
  uploadToTicket: vi.fn(),
}));

const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAYAAACzzX7wAAAAHElEQVR4nGN8ZhD3nwEJSF1YxIjMZ2IgAChXAADv0wQINwisOwAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openPicker() {
  const onUploaded = vi.fn();
  render(
    <StickerSourcePicker
      stickers={[]}
      selectedIds={[]}
      onToggle={vi.fn()}
      onUploadStart={vi.fn()}
      onUploadEnd={vi.fn()}
      onUploaded={onUploaded}
    />,
  );
  return onUploaded;
}

describe("Sticker DIY", () => {
  it("offers a sticker editor from the marketplace source picker", () => {
    openPicker();
    expect(screen.getByRole("button", { name: "Create sticker" })).toBeEnabled();
    expect(screen.getByLabelText("Sticker source image")).toBeInTheDocument();
  });

  it("retries failed PNG saving with the crop and text intact", async () => {
    const draw = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      strokeText: vi.fn(),
      fillText: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      draw as unknown as CanvasRenderingContext2D,
    );
    const pngBlob = new Blob([png], { type: "image/png" });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
      callback(pngBlob),
    );
    vi.stubGlobal(
      "Image",
      class {
        naturalWidth = 8;
        naturalHeight = 4;
        onload?: () => void;
        set src(_url: string) {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: vi.fn(() => "blob:sticker-source"),
        revokeObjectURL: vi.fn(),
      }),
    );
    const sticker = { id: "s1", object_key: "images/2026/12/sticker.png", width: 512, height: 512 };
    vi.mocked(getUploadUrl).mockResolvedValue({ uploadUrl: "/put", objectKey: sticker.object_key });
    vi.mocked(uploadToTicket)
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(undefined);
    vi.mocked(addSticker).mockResolvedValue(sticker);
    const onUploaded = openPicker();

    fireEvent.change(screen.getByLabelText("Sticker source image"), {
      target: { files: [new File([png], "image.png", { type: "image/png" })] },
    });
    await screen.findByRole("dialog", { name: "Create sticker" });
    fireEvent.change(screen.getByRole("slider", { name: "Horizontal crop" }), {
      target: { value: "100" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Sticker text" }), {
      target: { value: "Hello" },
    });
    expect(draw.drawImage).toHaveBeenLastCalledWith(expect.anything(), 4, 0, 4, 4, 0, 0, 512, 512);
    expect(draw.fillText).toHaveBeenLastCalledWith("Hello", 256, 488, 464);

    const save = screen.getByRole("button", { name: "Save to favorites" });
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the sticker");
    expect(screen.getByRole("textbox", { name: "Sticker text" })).toHaveValue("Hello");
    fireEvent.click(save);
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(sticker));
    expect(uploadToTicket).toHaveBeenLastCalledWith(
      expect.objectContaining({ objectKey: sticker.object_key }),
      pngBlob,
      "image/png",
    );
    expect(addSticker).toHaveBeenCalledWith(sticker.object_key, 512, 512, expect.any(String));
  });
});
