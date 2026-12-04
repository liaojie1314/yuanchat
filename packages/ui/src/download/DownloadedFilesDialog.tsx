import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { actOnSavedDownload, registerBackInterceptor, useDownloadStore } from "@yuanchat/shared";
import { Button } from "../primitives/Button";

/** Android 已下载附件入口；消息气泡打开时定位到对应的已保存文件。 */
export function DownloadedFilesDialog({
  messageId,
  onClose,
}: {
  messageId?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const entries = useDownloadStore((state) => state.entries);
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const files = Object.entries(entries).filter(
    ([id, entry]) =>
      (!messageId || id === messageId) &&
      entry.attachment &&
      entry.phase === "done" &&
      entry.savedPath,
  );

  useEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    return () => panel?.close();
  }, []);

  useEffect(
    () =>
      registerBackInterceptor(() => {
        onClose();
        return true;
      }),
    [onClose],
  );

  const run = async (id: string, action: "open" | "export") => {
    setBusy(true);
    setFeedback(undefined);
    try {
      if ((await actOnSavedDownload(id, action)) && action === "export") {
        setFeedback({ text: t("download.saveAsDone") });
      }
    } catch (reason) {
      setFeedback({
        error: true,
        text: t(
          reason instanceof Error && reason.message === "download.savedMissing"
            ? "download.savedMissing"
            : action === "export"
              ? "download.saveAsFailed"
              : "chat.file.openFailed",
        ),
      });
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby={title}
      className="bg-surface-container-low text-on-surface fixed inset-0 m-auto max-h-[80vh] w-[90vw] max-w-md overflow-y-auto rounded-lg p-4 shadow-xl backdrop:bg-black/40"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={title} className="text-title-md min-w-0 font-semibold">
          {t("download.savedTitle")}
        </h3>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
      {files.length ? (
        <ul className="mt-3 space-y-2" aria-busy={busy}>
          {files.map(([id, { savedPath }]) => {
            const name = savedPath!.split("/").pop();
            return (
              <li
                key={id}
                className="border-outline-variant min-w-0 space-y-2 rounded-lg border p-3"
                aria-label={name}
              >
                <p className="text-body-md break-all">{name}</p>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void run(id, "open")}
                  >
                    {t("chat.file.open")}
                  </Button>
                  <Button type="button" disabled={busy} onClick={() => void run(id, "export")}>
                    {t("download.saveAs")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-body-md text-on-surface-variant mt-3">
          {t(messageId ? "download.savedMissing" : "download.savedEmpty")}
        </p>
      )}
      {feedback && (
        <p className="text-body-md mt-3" role={feedback.error ? "alert" : "status"}>
          {feedback.text}
        </p>
      )}
    </dialog>,
    document.body,
  );
}
