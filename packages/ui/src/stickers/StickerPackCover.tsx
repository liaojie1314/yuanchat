/**
 * StickerPackCover 组件 — 表情包封面（商城卡片 / 详情页共用）
 *
 * @description
 * 固定宽高比（正方形）容器 + 加载骨架，图片加载完成前占位不塌陷（CLS=0）：
 * - 有 cover_url：渐入显示，onError 回退占位图标
 * - 无 cover_url 但有 fallbackKey：回退渲染包内首张贴纸缩略图
 * - 两者皆无（早期官方包没有封面）：直接渲染占位图标
 *
 * @param coverUrl - 封面公共 URL（可 null：走回退）
 * @param fallbackKey - 包内首张贴纸对象键（可空；预签名按需换取）
 * @param className - 封面容器样式。
 * @param staticPreview - 冻结首帧供商城预览；默认沿用原图动画。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Sticker } from "lucide-react";
import { cn } from "@yuanchat/shared/utils";
import { StickerThumb } from "./StickerThumb";

/** 显示固定尺寸封面，静态预览保留首帧与原有加载、失败回退。 */
export function StickerPackCover({
  coverUrl,
  fallbackKey,
  className,
  staticPreview = false,
}: {
  coverUrl?: string | null;
  fallbackKey?: string | null;
  className?: string;
  staticPreview?: boolean;
}) {
  const [state, setState] = useState<"loading" | "loaded" | "error">(
    coverUrl ? "loading" : "error",
  );
  const imgRef = useRef<HTMLImageElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sourceKey = `${coverUrl ?? ""}\n${fallbackKey ?? ""}`;
  const [posterKey, setPosterKey] = useState<string | null>(null);
  const hasPoster = posterKey === sourceKey;
  const showSource = !staticPreview || !hasPoster;

  useEffect(() => setPosterKey(null), [sourceKey]);

  /** 直接绘制到展示画布，不读取跨域像素或生成新的下载地址。 */
  const capturePoster = useCallback(
    (image: HTMLImageElement) => {
      const canvas = canvasRef.current;
      if (!staticPreview || hasPoster || !canvas || !image.naturalWidth || !image.naturalHeight)
        return;
      try {
        const context = canvas.getContext("2d");
        if (!context) return;
        context.clearRect(0, 0, 256, 256);
        if (image === imgRef.current) {
          const edge = Math.min(image.naturalWidth, image.naturalHeight);
          context.drawImage(
            image,
            (image.naturalWidth - edge) / 2,
            (image.naturalHeight - edge) / 2,
            edge,
            edge,
            0,
            0,
            256,
            256,
          );
        } else {
          const scale = 256 / Math.max(image.naturalWidth, image.naturalHeight);
          const width = image.naturalWidth * scale;
          const height = image.naturalHeight * scale;
          context.drawImage(image, (256 - width) / 2, (256 - height) / 2, width, height);
        }
        setPosterKey(sourceKey);
      } catch {
        // 首帧无法绘制时继续显示原图，避免把可用表情变成空白占位。
      }
    },
    [staticPreview, hasPoster, sourceKey],
  );

  useEffect(() => {
    const image = boxRef.current?.querySelector("img");
    if (image?.complete) capturePoster(image);
  }, [capturePoster]);

  // coverUrl 变化（编辑换封面 / 列表复用组件）时重置回加载态
  useEffect(() => {
    setState(coverUrl ? "loading" : "error");
  }, [coverUrl]);

  // 缓存命中时图片可能在 onLoad 挂上前就 complete 了（列表→详情必现），
  // 挂载后补查一次 complete，避免封面永远停在占位态
  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) setState("loaded");
  }, [coverUrl]);

  return (
    <div
      key={sourceKey}
      ref={boxRef}
      onLoadCapture={(event) => {
        if (event.target instanceof HTMLImageElement) capturePoster(event.target);
      }}
      className={cn(
        "bg-surface-container-high relative aspect-square w-full overflow-hidden rounded-lg",
        className,
      )}
    >
      {(staticPreview || posterKey !== null) && (
        <canvas
          ref={canvasRef}
          width={256}
          height={256}
          // WebKitGTK 的 display:none 往返会丢掉已绘制首帧，保留画布布局。
          style={{ visibility: staticPreview && hasPoster ? "visible" : "hidden" }}
          aria-hidden
          className="absolute inset-0 h-full w-full"
        />
      )}
      {showSource && state !== "loaded" && (
        <div
          className={cn(
            "absolute inset-0 flex items-center justify-center",
            state === "loading" && "animate-pulse",
          )}
          aria-hidden
        >
          {state === "error" && fallbackKey ? (
            <StickerThumb objectKey={fallbackKey} />
          ) : (
            <Sticker size={28} strokeWidth={1.25} className="text-on-surface-variant opacity-40" />
          )}
        </div>
      )}
      {showSource && coverUrl && state !== "error" && (
        <img
          ref={imgRef}
          src={coverUrl}
          alt=""
          width={256}
          height={256}
          onLoad={() => setState("loaded")}
          onError={() => setState("error")}
          className={cn(
            "absolute inset-0 h-full w-full object-cover transition-opacity duration-150",
            state === "loaded" ? "opacity-100" : "opacity-0",
          )}
        />
      )}
    </div>
  );
}
