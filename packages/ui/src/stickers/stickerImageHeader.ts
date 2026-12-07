/** 图像文件声明的画布尺寸。 */
export interface StickerImageSize {
  width: number;
  height: number;
}

function jpegSize(bytes: Uint8Array, view: DataView): StickerImageSize | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (!marker || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return;
    // JPEG 的 SOF 段记录原始画布大小，排除 Huffman 表、扩展及算术编码表。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return;
      return { height: view.getUint16(offset + 3), width: view.getUint16(offset + 5) };
    }
    offset += length;
  }
}

/** 校验图片签名并读取画布尺寸，供分配解码资源前限幅。 */
export function readStickerImageHeader(
  bytes: Uint8Array,
  type: string,
): StickerImageSize | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = String.fromCharCode(...bytes.subarray(0, 16));
  if (type === "image/jpeg") return jpegSize(bytes, view);
  if (type === "image/png") {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (
      bytes.length >= 24 &&
      png.every((byte, index) => bytes[index] === byte) &&
      view.getUint32(8) === 13 &&
      signature.slice(12) === "IHDR"
    ) {
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    return;
  }
  if (type === "image/gif") {
    if (bytes.length >= 10 && (signature.startsWith("GIF87a") || signature.startsWith("GIF89a"))) {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    return;
  }
  if (bytes.length < 25 || !signature.startsWith("RIFF") || signature.slice(8, 12) !== "WEBP")
    return;
  switch (signature.slice(12)) {
    case "VP8X":
      if (bytes.length < 30) return;
      return {
        width: 1 + bytes[24] + bytes[25] * 256 + bytes[26] * 65536,
        height: 1 + bytes[27] + bytes[28] * 256 + bytes[29] * 65536,
      };
    case "VP8 ":
      if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a)
        return;
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    case "VP8L": {
      if (bytes[20] !== 0x2f) return;
      const packed = view.getUint32(21, true);
      return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
    }
  }
}
