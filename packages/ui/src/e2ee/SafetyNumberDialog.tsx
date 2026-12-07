import { useEffect, useRef, useState } from "react";
import { X, RefreshCw, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { computeSafetyNumber, registerBackInterceptor, resetSession } from "@yuanchat/shared";
import { useAuthStore, useVaultStore } from "@yuanchat/shared";
import type { VaultContext } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { vaultErrorKey } from "../vault/vaultForm";

/** 60 位指纹按 5 位分组，便于人工逐组核对。 */
function groupDigits(digits: string): string[] {
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += 5) groups.push(digits.slice(i, i + 5));
  return groups;
}

/**
 * 在已解锁上下文中核对身份指纹，迟到请求不能回填另一会话或对端。
 * 重置保留本地可读正文；存在待发密文时由存储入口拒绝。
 * @param selfId - 本人用户 ID，必须与当前本地上下文一致。
 * @param peerId - 对端用户 ID。
 * @param peerName - 对端显示名称。
 * @param open - 是否显示。
 * @param onClose - 关闭回调。
 * @returns 可滚动、支持键盘和系统返回的安全指纹弹窗。
 */
export function SafetyNumberDialog({
  selfId,
  peerId,
  peerName,
  open,
  onClose,
}: {
  selfId: string;
  peerId: string;
  peerName: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { snapshot, refreshE2EE } = useVaultStore();
  const { user, sessionId, accessToken, isAuthenticated } = useAuthStore();
  const context = snapshot.context;
  const eligible =
    isAuthenticated &&
    user?.id === selfId &&
    snapshot.phase === "ready" &&
    context?.userId === selfId &&
    context.sessionId === (sessionId ?? accessToken);
  const [result, setResult] = useState<{ context: VaultContext; peerId: string; digits: string }>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState("");
  const [resetFor, setResetFor] = useState<{ context: VaultContext; peerId: string }>();
  const sequence = useRef({ ticket: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const requests = sequence.current;
    const ticket = ++requests.ticket;
    setResult(undefined);
    setResetFor(undefined);
    setErrorKey("");
    setBusy(false);
    setLoading(false);
    if (!open || !eligible || !context) return;
    const captured = context;
    const current = () => {
      const next = useVaultStore.getState().snapshot;
      const auth = useAuthStore.getState();
      return (
        requests.ticket === ticket &&
        auth.user?.id === captured.userId &&
        auth.isCurrentSession(captured.sessionId) &&
        next.phase === "ready" &&
        next.context === captured
      );
    };
    setLoading(true);
    void computeSafetyNumber(captured, peerId)
      .then((digits) => {
        if (!current()) return;
        if (digits) setResult({ context: captured, peerId, digits });
        else setErrorKey("e2ee.peerNotEnabled");
      })
      .catch((failure) => {
        if (current()) setErrorKey(vaultErrorKey(failure));
      })
      .finally(() => {
        if (current()) setLoading(false);
      });
    return () => {
      requests.ticket++;
    };
  }, [open, eligible, context, peerId]);

  useEffect(() => {
    if (!open || !eligible) return;
    const previous = document.activeElement;
    closeButton.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
    };
  }, [open, eligible]);

  useEffect(() => {
    if (!open || !eligible) return;
    const stopBack = registerBackInterceptor(() => {
      onClose();
      return true;
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "Tab") {
        const buttons =
          panel.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])");
        if (!buttons?.length) return;
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (!panel.current?.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      stopBack();
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, eligible, onClose]);

  if (!open || !eligible || !context) return null;
  const digits =
    result?.context === context && result.peerId === peerId ? result.digits : undefined;
  const resetDone = resetFor?.context === context && resetFor.peerId === peerId;

  const reset = async () => {
    if (loading || busy || useVaultStore.getState().busy) return;
    const captured = context;
    const requests = sequence.current;
    const ticket = ++requests.ticket;
    const current = () => {
      const next = useVaultStore.getState().snapshot;
      const auth = useAuthStore.getState();
      return (
        requests.ticket === ticket &&
        auth.user?.id === captured.userId &&
        auth.isCurrentSession(captured.sessionId) &&
        next.phase === "ready" &&
        next.context === captured
      );
    };
    setBusy(true);
    setErrorKey("");
    try {
      await resetSession(captured, peerId);
      if (!current()) return;
      await refreshE2EE(captured);
      if (current()) setResetFor({ context: captured, peerId });
    } catch (failure) {
      if (current())
        setErrorKey(
          vaultErrorKey(failure) === "vault.error.conflict"
            ? "e2ee.resetPending"
            : vaultErrorKey(failure),
        );
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("e2ee.safetyNumber")}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className="bg-surface flex w-full max-w-md flex-col overflow-hidden rounded-lg shadow-lg"
        style={{ maxHeight: "calc(var(--app-height, 100vh) - 2rem)" }}
      >
        <div className="border-outline-variant flex shrink-0 items-center justify-between border-b px-4 py-3">
          <h2 className="text-title-md text-on-surface font-semibold">{t("e2ee.safetyNumber")}</h2>
          <button
            ref={closeButton}
            onClick={onClose}
            aria-label={t("common.close")}
            className="md3-icon-btn text-on-surface-variant"
          >
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto px-5 py-4">
          <p className="text-body-sm text-on-surface-variant mb-4">
            {t("e2ee.safetyNumberDesc", { name: peerName })}
          </p>
          {loading && (
            <p role="status" className="text-body-md text-on-surface-variant">
              {t("common.loading")}
            </p>
          )}
          {errorKey && (
            <p role="alert" className="text-body-md text-error">
              {t(errorKey)}
            </p>
          )}
          {digits && (
            <>
              <div className="bg-surface-container-low grid grid-cols-3 gap-2 rounded-lg p-4 text-center">
                {groupDigits(digits).map((group, index) => (
                  <span
                    key={index}
                    className="text-title-md text-on-surface font-mono tracking-wider"
                  >
                    {group}
                  </span>
                ))}
              </div>
              <div className="text-label-md text-on-surface-variant mt-4 flex items-start gap-2">
                <ShieldCheck size={16} className="text-primary mt-0.5 shrink-0" />
                <p>{t("e2ee.safetyNumberVerifyHint")}</p>
              </div>
            </>
          )}
        </div>
        <div className="border-outline-variant flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
          <Button
            variant="ghost"
            disabled={loading || busy}
            onClick={() => void reset()}
            className="text-error max-w-full gap-1.5 whitespace-normal"
          >
            <RefreshCw size={16} className="shrink-0" />
            {resetDone ? t("e2ee.sessionReset") : t("e2ee.resetSession")}
          </Button>
          <Button onClick={onClose}>{t("common.ok")}</Button>
        </div>
      </div>
    </div>
  );
}
