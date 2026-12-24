import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StickerZipItem } from "./stickerZip";

/** 本地封面只挂载当前项的对象 URL，保持固定占位。 */
export function StickerZipCoverPreview({ item }: { item: StickerZipItem }) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") return;
    const controller = new AbortController();
    let localUrl: string | undefined;
    void item.read(controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        localUrl = URL.createObjectURL(blob);
        setUrl(localUrl);
      },
      () => {},
    );
    return () => {
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [item]);
  return (
    <div className="bg-surface-container-high relative mt-2 flex h-16 w-16 items-center justify-center overflow-hidden rounded-lg">
      {!loaded && (
        <div
          aria-hidden
          className="bg-surface-container-low absolute top-0 right-0 bottom-0 left-0 animate-pulse"
        />
      )}
      {url && (
        <img
          src={url}
          alt={t("sticker.market.cover")}
          width={64}
          height={64}
          onLoad={() => setLoaded(true)}
          onError={() => {
            setUrl(null);
            setLoaded(true);
          }}
          className="relative h-full w-full object-contain"
        />
      )}
    </div>
  );
}
