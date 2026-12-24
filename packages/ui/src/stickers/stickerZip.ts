import { hashBlob, readBlobBuffer } from "@yuanchat/shared";
import type { FileEntry } from "@zip.js/zip.js/lib/zip-native.js";
import { readStickerImageHeader, type StickerImageSize } from "./stickerImageHeader";

const MIB = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * MIB;
const MAX_EXPANDED_BYTES = 256 * MIB;
const MAX_IMAGE_BYTES = 8 * MIB;
const MAX_DIRECTORY_READ = 8 * MIB;
const MAX_ENTRIES = 1000;
const MAX_EDGE = 4096;

/** 预检跳过的原因，同一条目只计入一个原因。 */
export type StickerZipSkip =
  | "directory"
  | "metadata"
  | "path"
  | "unsupported"
  | "unreadable"
  | "oversize"
  | "duplicate";

/** ZIP 条目的已验证元数据与按需重读入口。 */
export interface StickerZipItem {
  name: string;
  type: string;
  width: number;
  height: number;
  hash: string;
  read: (signal?: AbortSignal) => Promise<Blob>;
}

/** 只保存元数据和文件引用，不缓存全部解压内容。 */
export interface StickerZipPreview {
  name: string;
  items: StickerZipItem[];
  skipped: Record<StickerZipSkip, number>;
}

/** 档案整体不可导入，原因用于客户端文案。 */
export class StickerZipError extends Error {
  constructor(readonly reason: "budget" | "encrypted" | "split" | "invalid") {
    super(reason);
  }
}

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("", "AbortError");
}

function mediaType(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const extension = name.slice(dot + 1).toLowerCase();
  switch (extension) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
    case "png":
    case "webp":
      return "image/" + extension;
    default:
      return "";
  }
}

function exceedsImageSize({ width, height }: StickerImageSize): boolean {
  return width <= 0 || height <= 0 || width > MAX_EDGE || height > MAX_EDGE;
}

async function imageSize(blob: Blob): Promise<StickerImageSize> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      const { width, height } = bitmap;
      bitmap.close();
      return { width, height };
    } catch {
      // 部分 WebView 可通过 img 解码动图但拒绝创建 ImageBitmap。
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => reject(new Error("image decode failed"));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function readEntry(
  entry: FileEntry,
  signal?: AbortSignal,
  accountForBytes?: (bytes: number) => void,
): Promise<Uint8Array> {
  checkAborted(signal);
  const bytes = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  // 先验证实际输出再复制，避免依赖 ZIP 目录声明的长度。
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      checkAborted(signal);
      accountForBytes?.(chunk.byteLength);
      if (offset + chunk.byteLength > bytes.byteLength) throw new Error("entry length mismatch");
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    },
  });
  await entry.getData(sink, { checkCrc32: true, checkOverlappingEntry: true, signal });
  if (offset !== bytes.length) throw new Error("entry length mismatch");
  return bytes;
}

/** 逐条验证 ZIP 图像，保留原编码、透明度和动画字节。 */
export async function inspectStickerZip(
  file: File,
  signal?: AbortSignal,
): Promise<StickerZipPreview> {
  if (file.size > MAX_ARCHIVE_BYTES) throw new StickerZipError("budget");
  const { configure, Reader, ZipReader, ERR_SPLIT_ZIP_FILE } =
    await import("@zip.js/zip.js/lib/zip-native.js");
  configure({ chunkSize: 64 * 1024 });
  class FileSliceReader extends Reader<Blob> {
    constructor() {
      super(file);
      this.size = file.size;
    }

    async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
      checkAborted(signal);
      // 库会一次读取中央目录，进入分片解压前也要限制此项分配。
      if (length > MAX_DIRECTORY_READ) throw new StickerZipError("budget");
      return new Uint8Array(await readBlobBuffer(file.slice(offset, offset + length)));
    }
  }
  const zip = new ZipReader(new FileSliceReader(), {
    useCompressionStream: false,
    useWebWorkers: false,
    filenameValidation: "tolerant",
    checkLocalDirectory: true,
  });
  const items: StickerZipItem[] = [];
  const hashes = new Set<string>();
  const skipped = {
    directory: 0,
    metadata: 0,
    path: 0,
    unsupported: 0,
    unreadable: 0,
    oversize: 0,
    duplicate: 0,
  };
  let count = 0;
  let expanded = 0;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      checkAborted(signal);
      if (++count > MAX_ENTRIES) throw new StickerZipError("budget");
      if (entry.encrypted) throw new StickerZipError("encrypted");
      const path = entry.filename.replace(/\\/g, "/").normalize("NFC");
      const parts = path.split("/");
      const name = parts[parts.length - 1];
      if (
        /^(?:\/|[A-Za-z]:)/.test(path) ||
        Array.from(path).some((character) => character.charCodeAt(0) < 32) ||
        parts.includes("..")
      ) {
        skipped.path++;
        continue;
      }
      if (entry.directory) {
        skipped.directory++;
        continue;
      }
      if (
        parts.some((part) => part === "__MACOSX") ||
        name === ".DS_Store" ||
        name.startsWith("._") ||
        name.toLowerCase() === "thumbs.db"
      ) {
        skipped.metadata++;
        continue;
      }
      const type = mediaType(name);
      if (!type || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) {
        skipped.unsupported++;
        continue;
      }
      if (entry.uncompressedSize > MAX_IMAGE_BYTES) {
        skipped.oversize++;
        continue;
      }
      try {
        const bytes = await readEntry(entry, signal, (size) => {
          expanded += size;
          if (expanded > MAX_EXPANDED_BYTES) throw new StickerZipError("budget");
        });
        // 压缩文件很小也可能声明巨大画布，调用浏览器解码前先检查格式和头部尺寸。
        const declared = readStickerImageHeader(bytes, type);
        if (!declared) throw new Error("image signature or header mismatch");
        if (exceedsImageSize(declared)) {
          skipped.oversize++;
          continue;
        }
        const blob = new Blob([bytes], { type });
        const { width, height } = await imageSize(blob);
        checkAborted(signal);
        if (exceedsImageSize({ width, height })) {
          skipped.oversize++;
          continue;
        }
        const hash = await hashBlob(blob);
        if (hashes.has(hash)) {
          skipped.duplicate++;
          continue;
        }
        hashes.add(hash);
        items.push({
          name,
          type,
          width,
          height,
          hash,
          read: async (readSignal) => new Blob([await readEntry(entry, readSignal)], { type }),
        });
      } catch (error) {
        if (error instanceof StickerZipError || signal?.aborted) throw error;
        skipped.unreadable++;
      }
    }
  } catch (error) {
    if (error instanceof StickerZipError || signal?.aborted) throw error;
    if (error instanceof Error && error.message === ERR_SPLIT_ZIP_FILE)
      throw new StickerZipError("split");
    throw new StickerZipError("invalid");
  } finally {
    await zip.close();
  }
  return { name: file.name.replace(/\.zip$/i, "").normalize("NFC"), items, skipped };
}
