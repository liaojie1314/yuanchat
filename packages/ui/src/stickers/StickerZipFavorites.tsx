import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { addSticker, ApiError, listMyStickers } from "@yuanchat/shared";
import type { StickerItem } from "@yuanchat/shared";
import { captureStickerUploadSession, uploadRawStickerImage } from "./stickerUpload";
import { StickerZipPicker, StickerZipSummary } from "./StickerZipPicker";
import { StickerDiyButton } from "./StickerDiyButton";
import type { StickerZipItem, StickerZipPreview } from "./stickerZip";

const CAPACITY = 500;
// 串行写入留在服务端每秒 10 次的额度以内，其他标签仍共享同 IP 桶。
const WRITE_INTERVAL = 125;

interface Report {
  added: number;
  existing: number;
  full: number;
  failed: number;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** ZIP 预检确认后的个人收藏队列，保留成功项和可重试的失败项。 */
export function StickerZipFavorites({
  onCollected,
  onRefreshNeeded,
}: {
  onCollected: (items: StickerItem[]) => void;
  onRefreshNeeded: () => void;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<StickerZipPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [making, setMaking] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [failed, setFailed] = useState<StickerZipItem[]>([]);
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const uploaded = useRef(new Map<string, string>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.abort();
    };
  }, []);

  async function collect(items: StickerZipItem[]) {
    if (operation.current || checking || !items.length) return;
    const controller = new AbortController();
    operation.current = controller;
    const guard = captureStickerUploadSession(controller.signal);
    const result = { added: 0, existing: 0, full: 0, failed: 0 };
    const errors: StickerZipItem[] = [];
    const collected: StickerItem[] = [];
    let attemptedWrite = false;
    let processed = 0;
    setProgress({ done: 0, total: items.length });
    setReport(null);
    setRemaining(0);
    try {
      const mine = await listMyStickers();
      guard();
      const hashes = new Set(
        mine.flatMap((sticker) => (sticker.content_hash ? [sticker.content_hash] : [])),
      );
      let count = mine.length;
      let nextWrite = 0;
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        guard();
        try {
          if (hashes.has(item.hash)) {
            result.existing++;
          } else if (count >= CAPACITY) {
            result.full++;
          } else {
            let objectKey = uploaded.current.get(item.hash);
            if (!objectKey) {
              const blob = await item.read(controller.signal);
              objectKey = await uploadRawStickerImage(blob, item.name, "images", guard);
              uploaded.current.set(item.hash, objectKey);
            }
            for (let attempt = 0; ; attempt++) {
              const delay = nextWrite - Date.now();
              if (delay > 0) await sleep(delay);
              guard();
              nextWrite = Date.now() + WRITE_INTERVAL;
              try {
                attemptedWrite = true;
                const sticker = await addSticker(objectKey, item.width, item.height, item.hash);
                guard();
                if (sticker.object_key === objectKey) {
                  count++;
                  result.added++;
                } else {
                  result.existing++;
                }
                hashes.add(item.hash);
                collected.push(sticker);
                uploaded.current.delete(item.hash);
                break;
              } catch (error) {
                if (!(error instanceof ApiError) || error.code !== 429 || attempt >= 2) throw error;
                nextWrite = Date.now() + 250 * (attempt + 1);
              }
            }
          }
        } catch (error) {
          guard();
          if (error instanceof ApiError && error.code === 409) {
            count = CAPACITY;
            result.full++;
          } else {
            if (error instanceof ApiError && error.code === 404) uploaded.current.delete(item.hash);
            errors.push(item);
            result.failed++;
          }
        }
        processed++;
        setProgress({ done: processed, total: items.length });
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        errors.push(...items);
        result.failed = items.length;
      }
    } finally {
      operation.current = null;
      if (mounted.current) {
        const pending = controller.signal.aborted ? items.slice(processed) : [];
        setRemaining(pending.length);
        setFailed(errors.concat(pending));
        setReport(result);
        setProgress(null);
        if (collected.length) onCollected(collected);
      }
      if (controller.signal.aborted && attemptedWrite) onRefreshNeeded();
    }
  }

  return (
    <div className="border-outline-variant shrink-0 border-b px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <StickerZipPicker
          disabled={!!progress || making}
          onScanning={setChecking}
          onPreview={(next) => {
            setPreview(next);
            setReport(null);
            setFailed([]);
            setRemaining(0);
            uploaded.current.clear();
          }}
        />
        <StickerDiyButton
          disabled={!!progress || checking}
          onSavingChange={setMaking}
          onCreated={(item) => onCollected([item])}
        />
      </div>
      {preview && <StickerZipSummary preview={preview} />}
      {preview && preview.items.length > 0 && !checking && !progress && !report && !making && (
        <button
          type="button"
          onClick={() => void collect(preview.items)}
          className="text-primary ml-2 py-1.5 text-sm"
        >
          {t("sticker.zip.collect")}
        </button>
      )}
      {progress && (
        <div className="flex items-center gap-2">
          <p role="status" className="text-body-sm">
            {t("sticker.zip.progress", progress)}
          </p>
          <button
            type="button"
            onClick={() => operation.current?.abort()}
            className="text-primary py-1 text-sm"
          >
            {t("common.cancel")}
          </button>
        </div>
      )}
      {report && (
        <div role="status" className="text-body-sm text-on-surface-variant">
          <p>{t("sticker.zip.result", { ...report })}</p>
          {remaining > 0 && <p>{t("sticker.zip.cancelled", { count: remaining })}</p>}
          {failed.length > 0 && !checking && !making && (
            <button
              type="button"
              onClick={() => void collect(failed)}
              className="text-primary py-1 text-sm"
            >
              {t("common.retry")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
