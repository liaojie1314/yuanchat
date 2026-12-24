import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileArchive } from "lucide-react";
import { inspectStickerZip, StickerZipError } from "./stickerZip";
import type { StickerZipPreview, StickerZipSkip } from "./stickerZip";

const errors = {
  budget: "sticker.zip.budget",
  encrypted: "sticker.zip.encrypted",
  split: "sticker.zip.split",
  invalid: "sticker.zip.invalid",
} as const;

const skipLabels = {
  directory: "sticker.zip.skipDirectory",
  metadata: "sticker.zip.skipMetadata",
  path: "sticker.zip.skipPath",
  unsupported: "sticker.zip.skipUnsupported",
  unreadable: "sticker.zip.skipUnreadable",
  oversize: "sticker.zip.skipOversize",
  duplicate: "sticker.zip.skipDuplicate",
} as const;

/**
 * 共享系统 ZIP 选择与预检入口，离开入口时取消读取。
 *
 * @param onPreview - 替换失败时传入 null，撤销上一次选择的 ZIP 候选。
 */
export function StickerZipPicker({
  disabled,
  onPreview,
  onScanning,
}: {
  disabled?: boolean;
  onPreview: (preview: StickerZipPreview | null) => void;
  onScanning?: (scanning: boolean) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const operation = useRef<AbortController | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<keyof typeof errors | null>(null);

  useEffect(() => () => operation.current?.abort(), []);

  async function inspect(file: File) {
    if (disabled || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError(null);
    setScanning(true);
    onScanning?.(true);
    try {
      const preview = await inspectStickerZip(file, controller.signal);
      if (!controller.signal.aborted) onPreview(preview);
    } catch (error) {
      if (!controller.signal.aborted) {
        onPreview(null);
        setError(error instanceof StickerZipError ? error.reason : "invalid");
      }
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) {
        setScanning(false);
        onScanning?.(false);
      }
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={disabled || scanning}
        onClick={() => input.current?.click()}
        className="border-outline-variant text-on-surface hover:bg-surface-container-low inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50"
      >
        <FileArchive size={16} aria-hidden />
        {t("sticker.zip.choose")}
      </button>
      <input
        ref={input}
        type="file"
        accept=".zip,application/zip,application/x-zip-compressed"
        aria-label={t("sticker.zip.file")}
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void inspect(file);
        }}
      />
      {scanning && (
        <p role="status" className="text-body-sm text-on-surface-variant">
          {t("sticker.zip.checking")}
        </p>
      )}
      {error && (
        <p role="alert" className="text-body-sm text-error">
          {t(errors[error])}
        </p>
      )}
    </>
  );
}

/** 报告预检的候选数量和逐类跳过计数。 */
export function StickerZipSummary({ preview }: { preview: StickerZipPreview }) {
  const { t } = useTranslation();
  const reasons = (Object.keys(skipLabels) as StickerZipSkip[]).filter(
    (key) => preview.skipped[key] > 0,
  );
  return (
    <div aria-live="polite" className="text-body-sm text-on-surface-variant my-1">
      <p>
        {preview.items.length
          ? t("sticker.zip.ready", { count: preview.items.length })
          : t("sticker.zip.empty")}
      </p>
      {reasons.length > 0 && (
        <ul className="max-h-14 overflow-y-auto">
          {reasons.map((key) => (
            <li key={key}>{t(skipLabels[key], { count: preview.skipped[key] })}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
