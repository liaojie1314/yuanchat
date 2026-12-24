import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Scissors } from "lucide-react";
import {
  addSticker,
  hashBlob,
  readBlobBuffer,
  registerBackInterceptor,
  showToast,
} from "@yuanchat/shared";
import type { StickerItem } from "@yuanchat/shared";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { readStickerImageHeader } from "./stickerImageHeader";
import { captureStickerUploadSession, uploadRawStickerImage } from "./stickerUpload";

const EDGE = 512;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_EDGE = 4096;
const SOURCE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const;

interface EditorSession {
  controller: AbortController;
  check: () => void;
}

function isAnimated(bytes: Uint8Array, type: string): boolean {
  if (type === "image/webp") {
    return String.fromCharCode(...bytes.subarray(12, 16)) === "VP8X" && (bytes[20] & 2) !== 0;
  }
  if (type !== "image/png") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // APNG 把 acTL 写在第一段像素数据前，及早拦截可避免画布丢帧。
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const chunkType = view.getUint32(offset + 4);
    if (chunkType === 0x6163544c) return true;
    if (chunkType === 0x49444154) break;
    offset += 12 + view.getUint32(offset);
  }
  return false;
}

async function loadSource(file: File, check: () => void): Promise<HTMLImageElement> {
  if (file.size > MAX_SOURCE_BYTES) throw new Error("image size");
  const ext = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase();
  const type = SOURCE_TYPES[ext as keyof typeof SOURCE_TYPES];
  if (!type) throw new Error("image type");
  const bytes = new Uint8Array(await readBlobBuffer(file));
  const size = readStickerImageHeader(bytes, type);
  if (
    !size ||
    size.width < 1 ||
    size.height < 1 ||
    Math.max(size.width, size.height) > MAX_SOURCE_EDGE ||
    isAnimated(bytes, type)
  ) {
    throw new Error("image header");
  }
  check();
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("image decode"));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function exportPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("canvas PNG export"));
    }, "image/png");
  });
}

/**
 * 从一张静态图制作贴纸，预览正方形裁剪和文字，保存透明 PNG。
 *
 * @param disabled - 外层正在导入或提交时禁用新建入口
 * @param onCreated - 收藏成功时接入外层选择列表
 * @param onSavingChange - 编辑器在途上传状态，用于同步禁用外层提交
 */
export function StickerDiyButton({
  disabled,
  onCreated,
  onSavingChange,
}: {
  disabled?: boolean;
  onCreated: (sticker: StickerItem) => void;
  onSavingChange?: (saving: boolean) => void;
}) {
  const { t } = useTranslation();
  const [source, setSource] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(50);
  const [y, setY] = useState(50);
  const [caption, setCaption] = useState("");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"source" | "save" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const session = useRef<EditorSession | null>(null);
  const pendingSave = useRef(false);

  useEffect(() => () => session.current?.controller.abort(), []);

  const close = useCallback(() => {
    session.current?.controller.abort();
    session.current = null;
    setSource(null);
    setError(null);
    if (pendingSave.current) {
      pendingSave.current = false;
      setSaving(false);
      onSavingChange?.(false);
    }
  }, [onSavingChange]);

  useEffect(() => {
    if (!source) return;
    return registerBackInterceptor(() => {
      close();
      return true;
    });
  }, [close, source]);

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx || !source) return;
    const { naturalWidth: width, naturalHeight: height } = source;
    const side = Math.min(width, height) / zoom;
    ctx.clearRect(0, 0, EDGE, EDGE);
    ctx.drawImage(
      source,
      ((width - side) * x) / 100,
      ((height - side) * y) / 100,
      side,
      side,
      0,
      0,
      EDGE,
      EDGE,
    );
    const text = caption.trim();
    if (text) {
      ctx.font = "600 44px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineJoin = "round";
      ctx.lineWidth = 7;
      ctx.strokeStyle = "#18181b";
      ctx.fillStyle = "#fff";
      ctx.strokeText(text, 256, 488, 464);
      ctx.fillText(text, 256, 488, 464);
    }
  }, [caption, source, x, y, zoom]);

  async function choose(file: File) {
    if (disabled || session.current) return;
    const controller = new AbortController();
    const check = captureStickerUploadSession(controller.signal);
    session.current = { controller, check };
    setReading(true);
    setError(null);
    try {
      const image = await loadSource(file, check);
      check();
      setZoom(1);
      setX(50);
      setY(50);
      setCaption("");
      setSource(image);
    } catch (error) {
      session.current = null;
      if (
        !controller.signal.aborted &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        setError("source");
      }
    } finally {
      if (!controller.signal.aborted) setReading(false);
    }
  }

  async function save() {
    const current = session.current;
    const canvas = canvasRef.current;
    if (!current || !canvas || pendingSave.current) return;
    pendingSave.current = true;
    setSaving(true);
    setError(null);
    onSavingChange?.(true);
    try {
      const blob = await exportPng(canvas);
      const hash = await hashBlob(blob);
      const key = await uploadRawStickerImage(blob, "sticker.png", "images", current.check);
      const item = await addSticker(key, EDGE, EDGE, hash);
      current.check();
      onCreated(item);
      showToast("info", t("sticker.addSuccess"));
      close();
    } catch (error) {
      if (
        !current.controller.signal.aborted &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        setError("save");
      }
    } finally {
      if (session.current === current) {
        pendingSave.current = false;
        setSaving(false);
        onSavingChange?.(false);
      }
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={disabled || reading}
        onClick={() => inputRef.current?.click()}
        className="border-outline-variant text-on-surface hover:bg-surface-container-low inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50"
      >
        <Scissors size={16} aria-hidden />
        {t("sticker.diy.create")}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        aria-label={t("sticker.diy.source")}
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void choose(file);
        }}
      />
      {reading && (
        <span role="status" className="text-body-sm">
          {t("sticker.diy.loading")}
        </span>
      )}
      {error === "source" && (
        <p role="alert" className="text-error text-body-sm">
          {t("sticker.diy.invalid")}
        </p>
      )}
      <ConfirmDialog
        open={source !== null}
        title={t("sticker.diy.create")}
        confirmLabel={t(saving ? "sticker.diy.saving" : "sticker.diy.save")}
        confirmDisabled={saving}
        onCancel={close}
        onConfirm={() => void save()}
      >
        <div className="mt-3 max-h-[62vh] space-y-2 overflow-y-auto">
          <canvas
            ref={canvasRef}
            width={EDGE}
            height={EDGE}
            role="img"
            aria-label={t("sticker.diy.preview")}
            className="bg-surface-container-high mx-auto block size-32 rounded-lg"
          />
          <label className="text-body-sm block">
            {t("sticker.diy.zoom")}
            <input
              type="range"
              min={1}
              max={4}
              step={0.05}
              value={zoom}
              disabled={saving}
              onChange={(e) => setZoom(e.currentTarget.valueAsNumber)}
              className="block w-full"
            />
          </label>
          <label className="text-body-sm block">
            {t("sticker.diy.horizontal")}
            <input
              type="range"
              min={0}
              max={100}
              value={x}
              disabled={saving}
              onChange={(e) => setX(e.currentTarget.valueAsNumber)}
              className="block w-full"
            />
          </label>
          <label className="text-body-sm block">
            {t("sticker.diy.vertical")}
            <input
              type="range"
              min={0}
              max={100}
              value={y}
              disabled={saving}
              onChange={(e) => setY(e.currentTarget.valueAsNumber)}
              className="block w-full"
            />
          </label>
          <label className="text-body-sm block">
            {t("sticker.diy.text")}
            <input
              type="text"
              maxLength={64}
              value={caption}
              disabled={saving}
              onChange={(e) => setCaption(e.currentTarget.value)}
              className="border-outline-variant focus:border-primary block w-full rounded border px-2 py-1.5 text-sm"
            />
          </label>
          {error === "save" && (
            <p role="alert" className="text-error text-body-sm">
              {t("sticker.diy.failed")}
            </p>
          )}
        </div>
      </ConfirmDialog>
    </>
  );
}
