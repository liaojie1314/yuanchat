import { useTranslation } from "react-i18next";
import { useRef, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { useDialogFocus } from "./useDialogFocus";

/**
 * ConfirmDialog — 通用二次确认弹窗
 *
 * @description
 * 无障碍要求：
 * - `role="dialog"` + `aria-modal` + `aria-labelledby` 指向标题
 * - 初始焦点落在"取消"键：危险操作不应让确认键预获焦，回车即意外触发
 * - 焦点陷阱：Tab/Shift+Tab 只在弹窗控件间循环，遮挡层后的内容不可达
 * - Esc 关闭：与仓内所有浮层保持一致
 * - 关闭后焦点还原到打开弹窗之前的元素，避免焦点丢失
 *
 * @param open         是否显示
 * @param title        弹窗标题（同时作 aria-labelledby 锚点）
 * @param message      描述性正文
 * @param children     正文后的可选表单控件
 * @param confirmLabel 确认按钮文案，省略时显示 "Confirm"
 * @param confirmDisabled 选项无效或正在提交时禁用确认
 * @param danger       危险模式：确认按钮用 `danger` 变体
 * @param hideCancel   纯信息弹窗只显示一个关闭按钮，默认保留取消
 * @param onConfirm    用户点击确认的回调
 * @param onCancel     用户取消（点背景/Esc/取消键）的回调
 */
export function ConfirmDialog({
  open,
  title,
  message,
  children,
  confirmLabel,
  confirmDisabled = false,
  danger = false,
  hideCancel = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message?: string;
  children?: ReactNode;
  confirmLabel?: string;
  confirmDisabled?: boolean;
  danger?: boolean;
  hideCancel?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useDialogFocus(open, hideCancel ? confirmRef : cancelRef, onCancel);

  if (!open) return null;
  // 遮罩挂到视口层，避免卡片间距或滚动容器移开遮罩边缘。
  return createPortal(
    <div
      className="animate-fade-in fixed inset-0 z-50 grid place-items-center bg-black/40"
      onMouseDown={onCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-surface-container-low w-[320px] rounded-lg p-5 shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-title-md text-on-surface font-semibold">
          {title}
        </h3>
        {message && <p className="text-body-md text-on-surface-variant mt-2">{message}</p>}
        {children}
        <div className="mt-5 flex justify-end gap-2">
          {!hideCancel && (
            <Button ref={cancelRef} variant="ghost" className="px-4 py-2" onClick={onCancel}>
              {t("common.cancel")}
            </Button>
          )}
          <Button
            ref={confirmRef}
            variant={danger ? "danger" : "primary"}
            className="px-4 py-2"
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel ?? t("common.confirm")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
