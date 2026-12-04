/** 管理端审核媒体，只通过当前消息 ID 换取预签名地址。 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, ImageIcon, Play, RotateCw } from "lucide-react";
import { getMessageMedia, type AdminMessage, type MessageMedia } from "../api";

type MediaKind = "image" | "audio" | "video";

const THUMB_SIZE = 48;
const SKELETON = "pointer-events-none absolute inset-0 animate-pulse bg-surface-container-high";
const OPEN_LABEL = {
  image: "chat.image.open",
  audio: "chat.message.voice",
  video: "media.videoPlay",
} as const;

/** 重试时清除旧签名，换行或离页后舍弃迟到结果。 */
function useSignedMedia(messageId?: string) {
  const [media, setMedia] = useState<MessageMedia | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!messageId) return;
    let active = true;
    setMedia(null);
    setFailed(false);
    getMessageMedia(messageId)
      .then((result) => {
        if (!active) return;
        if (result?.url) setMedia(result);
        else setFailed(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [messageId, attempt]);
  return { media, failed, retry: () => setAttempt((current) => current + 1) };
}

/** 退出审核预览时立即停止播放并释放媒体请求。 */
function releaseOnDetach(element: HTMLMediaElement | null) {
  if (!element) return;
  return () => {
    element.pause();
    element.removeAttribute("src");
    element.load();
  };
}

/** 大图和播放窗每次打开都基于当前权限重新签名。 */
function MediaDialog({
  messageId,
  kind,
  onClose,
}: {
  messageId: string;
  kind: MediaKind;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const { media, failed, retry } = useSignedMedia(messageId);
  const [loaded, setLoaded] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const error = failed || decodeFailed;
  const loading = !error && !loaded;
  const onLoad = () => setLoaded(true);
  const onError = () => setDecodeFailed(true);

  return (
    <dialog
      ref={dialog}
      aria-label={t(OPEN_LABEL[kind])}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto w-[90vw] max-w-[720px] rounded-lg bg-surface p-4 text-on-surface shadow-xl backdrop:bg-black/60"
    >
      <div className="mb-3 flex justify-end">
        <button
          type="button"
          onClick={onClose}
          className="rounded border border-outline-variant px-3 py-1.5 hover:bg-surface-container"
        >
          {t("common.close")}
        </button>
      </div>
      <div
        aria-busy={loading || undefined}
        className={`relative grid place-items-center overflow-hidden rounded bg-surface-container-low ${kind === "audio" ? "h-[64px]" : "h-[70vh] max-h-[540px]"}`}
      >
        {loading && <span aria-hidden="true" className={SKELETON} />}
        {error ? (
          <button
            type="button"
            className="rounded px-3 py-2 text-error hover:bg-surface-container"
            onClick={() => {
              setLoaded(false);
              setDecodeFailed(false);
              retry();
            }}
          >
            {t("admin.messages.mediaFailed")}
          </button>
        ) : (
          media &&
          (kind === "image" ? (
            <img
              src={media.url}
              alt={t("chat.image.alt")}
              onLoad={onLoad}
              onError={onError}
              className="absolute inset-0 h-full w-full object-contain"
            />
          ) : kind === "video" ? (
            <video
              ref={releaseOnDetach}
              src={media.url}
              controls
              playsInline
              onLoadedMetadata={onLoad}
              onError={onError}
              className="absolute inset-0 h-full w-full"
            />
          ) : (
            <audio
              ref={releaseOnDetach}
              src={media.url}
              controls
              onLoadedMetadata={onLoad}
              onError={onError}
              className="w-full max-w-[320px]"
            />
          ))
        )}
      </div>
    </dialog>
  );
}

/** 固定尺寸缩略图在签名后立即挂载，直到解码完成才移除骨架。 */
function MediaThumbnail({ messageId, kind }: { messageId: string; kind: MediaKind }) {
  const { t } = useTranslation();
  const { media, failed, retry } = useSignedMedia(kind === "audio" ? undefined : messageId);
  const [decoded, setDecoded] = useState<"loading" | "loaded" | "failed">("loading");
  const [open, setOpen] = useState(false);
  const src = kind === "video" ? media?.thumb_url : media?.url;
  const error = failed || (kind === "image" && decoded === "failed");
  const loading = kind !== "audio" && !error && (!media || (!!src && decoded === "loading"));
  const label = t(error ? "common.retry" : OPEN_LABEL[kind]);
  const Icon = error ? RotateCw : kind === "image" ? ImageIcon : Play;
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-busy={loading || undefined}
        title={error ? t("admin.messages.mediaFailed") : label}
        disabled={kind === "image" && loading}
        onClick={() => {
          if (error) {
            setDecoded("loading");
            retry();
          } else setOpen(true);
        }}
        className="relative grid size-[48px] place-items-center overflow-hidden rounded bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest"
      >
        {src && decoded !== "failed" && (
          <img
            src={src}
            width={THUMB_SIZE}
            height={THUMB_SIZE}
            alt=""
            onLoad={() => setDecoded("loaded")}
            onError={() => setDecoded("failed")}
            className="absolute inset-0 object-cover"
          />
        )}
        {loading && <span aria-hidden="true" className={SKELETON} />}
        {(kind !== "image" || error) && (
          <span aria-hidden="true" className="relative rounded-full bg-surface-container-high p-1">
            <Icon size={17} />
          </span>
        )}
      </button>
      {open && <MediaDialog messageId={messageId} kind={kind} onClose={() => setOpen(false)} />}
    </>
  );
}

/** 文件下载在点击时预留窗口，并在签名失败时释放窗口。 */
function FilePreview({ messageId, fileName }: { messageId: string; fileName: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<Window | null>(null);

  useEffect(
    () => () => {
      pending.current?.close();
      pending.current = null;
    },
    [],
  );

  const download = async () => {
    if (pending.current) return;
    const tab = window.open("", "_blank");
    if (!tab) {
      setFailed(true);
      return;
    }
    tab.opener = null;
    pending.current = tab;
    setBusy(true);
    setFailed(false);
    try {
      const media = await getMessageMedia(messageId);
      if (pending.current === tab) tab.location.replace(media.url);
    } catch {
      if (pending.current === tab) {
        tab.close();
        setFailed(true);
      }
    } finally {
      if (pending.current === tab) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <div className="flex items-center gap-2">
      <span
        className="max-w-[180px] truncate text-label-md text-on-surface-variant"
        title={fileName}
      >
        {fileName || "—"}
      </span>
      <button
        type="button"
        onClick={() => void download()}
        disabled={busy}
        className="inline-flex items-center gap-1 rounded border border-outline-variant px-2 py-1 text-label-md text-primary hover:bg-surface-container-low disabled:opacity-50"
      >
        <Download size={14} />
        {t("admin.messages.fileDownload")}
      </button>
      {failed && (
        <span role="alert" className="text-label-md text-error">
          {t("common.opFailed")}
        </span>
      )}
    </div>
  );
}

const TYPE_LABEL: Record<number, string> = {
  2: "chat.message.image",
  3: "chat.message.file",
  4: "chat.message.voice",
  5: "chat.message.video",
  8: "chat.message.sticker",
};

/**
 * 渲染消息审核单元格。多媒体通过消息 ID 请求，常规文本直接渲染为文本节点。
 * @param message - 当前行的管理端消息。
 */
export function MessageMediaCell({ message }: { message: AdminMessage }) {
  const { t } = useTranslation();
  let content: { key?: unknown; name?: unknown; text?: unknown };
  try {
    content = JSON.parse(message.content) ?? {};
  } catch {
    content = { text: message.content };
  }

  const type = message.message_type;
  const key = `${message.id}:${type}`;
  if (typeof content.key === "string" && content.key) {
    if (type === 2 || type === 8)
      return <MediaThumbnail key={key} messageId={message.id} kind="image" />;
    if (type === 5) return <MediaThumbnail key={key} messageId={message.id} kind="video" />;
    if (type === 4) return <MediaThumbnail key={key} messageId={message.id} kind="audio" />;
    if (type === 3) {
      return (
        <FilePreview
          key={key}
          messageId={message.id}
          fileName={typeof content.name === "string" ? content.name : ""}
        />
      );
    }
  }

  const label = TYPE_LABEL[type];
  return (
    <p className="line-clamp-2">
      {label && <span className="text-on-surface-variant">{t(label)} </span>}
      {typeof content.text === "string" && content.text}
    </p>
  );
}
