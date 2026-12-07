import { afterEach, describe, expect, it, vi } from "vitest";
import { readBlobBuffer } from "@yuanchat/shared";
import { inspectStickerZip } from "../stickers/stickerZip";
import {
  gif,
  gifHash,
  stickerZipFixture,
  stubStickerImageDecoder,
  webp,
  zipBytes,
} from "./stickerZipFixture";

afterEach(() => vi.unstubAllGlobals());

describe("StickerZip", () => {
  it("reads UTF-8 STORE and DEFLATE entries without changing animated bytes on an older WebView", async () => {
    stubStickerImageDecoder();
    vi.stubGlobal("CompressionStream", undefined);
    vi.stubGlobal("DecompressionStream", undefined);
    const file = await stickerZipFixture();
    expect(file.arrayBuffer).toBeUndefined();

    const zip = await inspectStickerZip(file);

    expect(
      zip.items.map(({ name, type, width, height }) => ({ name, type, width, height })),
    ).toEqual([
      { name: "笑.gif", type: "image/gif", width: 2, height: 3 },
      { name: "跳.webp", type: "image/webp", width: 3, height: 4 },
    ]);
    expect(zip.items[0].hash).toBe(gifHash);
    expect(new Uint8Array(await readBlobBuffer(await zip.items[0].read()))).toEqual(gif);
    expect(new Uint8Array(await readBlobBuffer(await zip.items[1].read()))).toEqual(webp);
  });

  it("classifies duplicates, platform metadata, unsupported types, and invalid images", async () => {
    stubStickerImageDecoder();
    const zip = await inspectStickerZip(
      await stickerZipFixture([
        ["一.gif", gif],
        ["二.gif", gif],
        ["__MACOSX/._二.gif", gif],
        ["note.txt", new Uint8Array(5)],
        ["错误.gif", new Uint8Array(8)],
        ["空目录/", new Uint8Array()],
      ]),
    );
    expect(zip.items.map((item) => item.name)).toEqual(["一.gif"]);
    expect(zip.skipped).toMatchObject({
      duplicate: 1,
      metadata: 1,
      unsupported: 1,
      unreadable: 1,
      directory: 1,
    });
  });

  it("skips an entry with damaged content but keeps the following image", async () => {
    stubStickerImageDecoder();
    const bytes = await zipBytes([
      ["损坏.gif", gif],
      ["可用.webp", webp],
    ]);
    const index = bytes.findIndex((_, offset) =>
      gif.every((byte, i) => bytes[offset + i] === byte),
    );
    expect(index).toBeGreaterThan(0);
    bytes[index + 20] ^= 1;
    const zip = await inspectStickerZip(new File([bytes], "CRC.zip"));
    expect(zip.skipped.unreadable).toBe(1);
    expect(zip.items.map((item) => item.name)).toEqual(["可用.webp"]);
  });

  it("rejects oversized archive input before reading it", async () => {
    const file = new File([], "大文件.zip");
    Object.defineProperty(file, "size", { value: 128 * 1024 * 1024 + 1 });
    await expect(inspectStickerZip(file)).rejects.toMatchObject({ reason: "budget" });
  });

  it("accepts JPEG, PNG, lossy WebP and lossless WebP header layouts", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 4, height: 5, close: vi.fn() })),
    );
    const files: Array<[string, Uint8Array]> = [
      [
        "0.png",
        Uint8Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAFCAIAAADtz9qMAAAAFElEQVR4nGNMkbvEAANMDEiASA4AVMQBXkPHpW8AAAAASUVORK5CYII=",
          ),
          (character) => character.charCodeAt(0),
        ),
      ],
      [
        "1.jpg",
        Uint8Array.from(
          atob(
            "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAFAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCGAUUk/9k=",
          ),
          (character) => character.charCodeAt(0),
        ),
      ],
      [
        "2.webp",
        Uint8Array.from(
          atob(
            "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoEAAUAAUAmJaACdLoAA5gA/vS+7/7nA/7nA/7nA/jr/alEFJWwAA==",
          ),
          (character) => character.charCodeAt(0),
        ),
      ],
      [
        "3.webp",
        Uint8Array.from(atob("UklGRh4AAABXRUJQVlA4TBEAAAAvAwABAAdQj5JVuv+BiOh/AAA="), (character) =>
          character.charCodeAt(0),
        ),
      ],
    ];
    const zip = await inspectStickerZip(await stickerZipFixture(files));
    expect(zip.items.map(({ type, width, height }) => [type, width, height])).toEqual([
      ["image/png", 4, 5],
      ["image/jpeg", 4, 5],
      ["image/webp", 4, 5],
      ["image/webp", 4, 5],
    ]);
  });

  it("checks dimensions without starting a decoder for an oversized canvas", async () => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    const bytes = gif.slice();
    new DataView(bytes.buffer).setUint16(6, 4097, true);
    const zip = await inspectStickerZip(await stickerZipFixture([["超尺寸.gif", bytes]]));
    expect(zip.items).toHaveLength(0);
    expect(zip.skipped.oversize).toBe(1);
    expect(decode).not.toHaveBeenCalled();
  });

  it("reports a broken archive without returning partial candidates", async () => {
    await expect(inspectStickerZip(new File([gif], "坏档.zip"))).rejects.toMatchObject({
      reason: "invalid",
    });
  });
});
