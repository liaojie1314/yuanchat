import { useEffect, useRef, type RefObject } from "react";

/**
 * 弹窗打开时聚焦安全操作，Tab 只在可用控件间循环，关闭后归还焦点。
 *
 * @param open - 弹窗是否已打开
 * @param initialFocus - 初始聚焦的按钮
 * @param onClose - 按下 Escape 时取消
 * @returns 绑定到弹窗面板的引用
 */
export function useDialogFocus(
  open: boolean,
  initialFocus: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    initialFocus.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open, initialFocus]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      // 动态表单中的禁用控件不参与焦点环。
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        const items = dialog?.querySelectorAll<HTMLElement>(
          "button:enabled, select:enabled, input:enabled, textarea:enabled, a[href], [tabindex='0']",
        );
        const first = items?.[0];
        const last = items?.[items.length - 1];
        const active = document.activeElement;
        if (!dialog || !first || !last) return;
        if (!dialog.contains(active) || active === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return dialogRef;
}
