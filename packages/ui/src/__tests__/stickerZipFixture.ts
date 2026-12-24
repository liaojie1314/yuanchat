import { vi } from "vitest";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/lib/zip-native.js";

export const gif = Uint8Array.from(
  atob(
    "R0lGODlhAgADAIEAAP8AAAAAAAAAAAAAACH5BAAKAAAAIf8LTkVUU0NBUEUyLjADAQAAACwAAAAAAgADAAAIBgABCBwYEAAh+QQACgAAACH/C05FVFNDQVBFMi4wAwEAAAAsAAAAAAIAAwCBAAD/AAAAAAAAAAAACAYAAQgcGBAAOw==",
  ),
  (x) => x.charCodeAt(0),
);
export const gifHash = "1db5d1da9bc46a38abd4549ccb3c190d5ef7f4cafc76a95c686fd364f18f3b31";
export const webp = Uint8Array.from(
  atob(
    "UklGRsQAAABXRUJQVlA4WAoAAAACAAAAAgAAAwAAQU5JTQYAAAAAAAAAAABBTk1GSgAAAAAAAAAAAAIAAAMAAGQAAAJWUDggMgAAADABAJ0BKgMABAABQCYloAADcAD+8ut///mwP/bz/wR6Af//0uD//pcH//S4P/SkAAAAQU5NRkYAAAAAAAAAAAACAAADAABkAAAAVlA4IC4AAAA0AQCdASoDAAQAAAAmJaAAA3AA/vtV4///S4P/+lwf/9Lg/9Lg//rV5Vesq6AA",
  ),
  (x) => x.charCodeAt(0),
);

/** 生成无外部素材的普通 ZIP，按项控制压缩方式。 */
export async function zipBytes(files: Array<[string, Uint8Array, number?]>): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
    useCompressionStream: false,
  });
  for (const [name, bytes, level = 0] of files) {
    await writer.add(name, new Uint8ArrayReader(bytes), { level, dataDescriptor: false });
  }
  return writer.close();
}

/** 两种编码的样本各含两帧。 */
export async function stickerZipFixture(
  files: Array<[string, Uint8Array, number?]> = [
    ["素材/笑.gif", gif],
    ["跳.webp", webp, 6],
  ],
): Promise<File> {
  return new File([await zipBytes(files)], "表情包.zip", { type: "application/zip" });
}

/** jsdom 不提供原生图像解码，浏览器 E2E 验证实际解码。 */
export function stubStickerImageDecoder() {
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async (image: Blob) => ({
      width: image.type === "image/gif" ? 2 : 3,
      height: image.type === "image/gif" ? 3 : 4,
      close: vi.fn(),
    })),
  );
}
