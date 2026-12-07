import Markdown from "react-markdown";
import { useTranslation } from "react-i18next";
import { openExternal, showToast } from "@yuanchat/shared";

/** 仅允许绝对 HTTP(S) 链接，阻止说明内容触发脚本、文件或原生应用协议。 */
function externalUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

/**
 * 两端共用的安全更新说明；服务端正文不作为 HTML 执行，也不自动加载远程图片。
 *
 * @param notes - 更新源提供的 Markdown 正文，缺失或空白时显示本地化空态。
 * @returns 可换行、独立滚动且链接由平台外链入口处理的说明区域。
 */
export function ReleaseNotes({ notes }: { notes?: string }) {
  const { t } = useTranslation();
  return (
    <section aria-label={t("update.notes")} className="mt-3 max-w-full min-w-0">
      <p className="text-label-lg text-on-surface font-medium">{t("update.notes")}</p>
      <div
        tabIndex={0}
        className="text-body-sm text-on-surface-variant [&_blockquote]:border-outline-variant [&_pre]:bg-surface-container mt-1 max-h-80 min-w-0 overflow-y-auto break-words [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_pre]:rounded-md [&_pre]:p-3 [&_pre]:whitespace-pre-wrap [&_ul]:list-disc [&_ul]:pl-6"
      >
        {notes?.trim() ? (
          <Markdown
            skipHtml
            disallowedElements={["img"]}
            urlTransform={externalUrl}
            components={{
              a: ({ href, children }) =>
                href ? (
                  <a
                    href={href}
                    rel="noopener noreferrer"
                    className="text-primary underline underline-offset-2"
                    onClick={(event) => {
                      event.preventDefault();
                      void openExternal(href).catch(() =>
                        showToast("error", t("update.openLinkFailed")),
                      );
                    }}
                  >
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
            }}
          >
            {notes}
          </Markdown>
        ) : (
          <p>{t("update.notesEmpty")}</p>
        )}
      </div>
    </section>
  );
}
