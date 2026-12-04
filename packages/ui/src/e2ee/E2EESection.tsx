import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, CloudUpload, CloudDownload } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  enableE2EE,
  disableE2EE,
  createBackup,
  restoreBackup,
  hasRemoteBackup,
  showToast,
  WeakPinError,
  BackupDecryptError,
  MIN_PIN_LENGTH,
  useAuthStore,
} from "@yuanchat/shared";
import { useVaultStore } from "@yuanchat/shared";
import type { VaultContext } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { vaultErrorKey } from "../vault/vaultForm";

type PinMode = "none" | "backup" | "restore";

/**
 * 按已解锁的快照管理端到端加密，切换本地会话时清除输入和异步界面状态。
 * @returns 开关及密钥备份管理；锁定时不提供操作。
 */
export function E2EESection() {
  const { snapshot, e2eeEnabled } = useVaultStore();
  const { user, sessionId, accessToken, isAuthenticated } = useAuthStore();
  const context = snapshot.context;
  if (
    !isAuthenticated ||
    snapshot.phase !== "ready" ||
    !context ||
    context.userId !== user?.id ||
    context.sessionId !== (sessionId ?? accessToken)
  )
    return null;
  return (
    <E2EEControls
      key={context.userId + ":" + context.sessionId + ":" + context.runtimeEpoch}
      context={context}
      enabled={e2eeEnabled}
    />
  );
}

/** 一个已解锁上下文的输入和操作，完成回调仍须匹配原上下文。 */
function E2EEControls({ context, enabled }: { context: VaultContext; enabled: boolean | null }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [remoteBackup, setRemoteBackup] = useState<boolean | null>(null);
  const [backupError, setBackupError] = useState(false);
  const [backupAttempt, setBackupAttempt] = useState(0);
  const [pinMode, setPinMode] = useState<PinMode>("none");
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const statusLoaded = enabled !== null;
  const refreshE2EE = useVaultStore((state) => state.refreshE2EE);
  const vaultBusy = useVaultStore((state) => state.busy);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const isCurrent = useCallback(() => {
    const snapshot = useVaultStore.getState().snapshot;
    const auth = useAuthStore.getState();
    return (
      mounted.current &&
      auth.user?.id === context.userId &&
      auth.isCurrentSession(context.sessionId) &&
      snapshot.phase === "ready" &&
      snapshot.context === context
    );
  }, [context]);

  useEffect(() => {
    if (!statusLoaded) return;
    let active = true;
    setRemoteBackup(null);
    setBackupError(false);
    void hasRemoteBackup()
      .then((found) => {
        if (active && isCurrent()) setRemoteBackup(found);
      })
      .catch(() => {
        if (active && isCurrent()) setBackupError(true);
      });
    return () => {
      active = false;
    };
  }, [isCurrent, statusLoaded, backupAttempt]);

  const toggle = async () => {
    if (busy || useVaultStore.getState().busy || !isCurrent()) return;
    setBusy(true);
    setError("");
    try {
      await (enabled ? disableE2EE(context) : enableE2EE(context));
      if (!isCurrent()) return;
      await refreshE2EE(context);
      if (isCurrent() && !enabled) showToast("info", t("e2ee.enabledToast"));
    } catch (failure) {
      if (isCurrent()) setError(t(vaultErrorKey(failure)));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  const submitPin = async () => {
    if (busy || useVaultStore.getState().busy || !pin || !isCurrent()) return;
    setBusy(true);
    setError("");
    try {
      if (pinMode === "backup") {
        await createBackup(context, pin);
        if (!isCurrent()) return;
        setRemoteBackup(true);
        showToast("info", t("e2ee.backupDone"));
      } else if (pinMode === "restore") {
        const found = await restoreBackup(context, pin);
        if (!isCurrent()) return;
        if (!found) {
          setError(t("e2ee.noBackup"));
          return;
        }
        await refreshE2EE(context);
        if (!isCurrent()) return;
        showToast("info", t("e2ee.restoreDone"));
      } else return;
      setPinMode("none");
      setPin("");
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof WeakPinError) setError(t("e2ee.pinTooShort", { min: MIN_PIN_LENGTH }));
      else if (failure instanceof BackupDecryptError) setError(t("e2ee.wrongPin"));
      else if (pinMode === "restore" && vaultErrorKey(failure) === "vault.error.conflict")
        setError(t("e2ee.restoreConflict"));
      else setError(t(vaultErrorKey(failure)));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  return (
    <section
      aria-label={t("e2ee.title")}
      className="border-outline-variant bg-surface-container-low min-w-0 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-body-md text-on-surface flex items-center gap-1.5 font-medium">
            <Lock size={15} aria-hidden="true" className="text-primary shrink-0" />
            {t("e2ee.title")}
          </h3>
          <p className="text-label-md text-on-surface-variant mt-0.5">
            {enabled === null
              ? t("common.loading")
              : enabled
                ? t("e2ee.enabledDesc")
                : t("e2ee.disabledDesc")}
          </p>
        </div>
        {enabled !== null && (
          <Button
            variant="secondary"
            onClick={() => void toggle()}
            disabled={busy || vaultBusy}
            className="max-w-full whitespace-normal"
          >
            {enabled ? t("push.disable") : t("push.enable")}
          </Button>
        )}
      </div>

      {enabled !== null && (
        <>
          <p className="text-label-sm text-on-surface-variant mt-3">{t("e2ee.backupScope")}</p>
          {backupError ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p role="alert" className="text-label-md text-error">
                {t("e2ee.backupCheckFailed")}
              </p>
              <Button
                variant="ghost"
                disabled={busy || vaultBusy}
                onClick={() => setBackupAttempt((value) => value + 1)}
              >
                {t("common.retry")}
              </Button>
            </div>
          ) : remoteBackup === null ? (
            <p role="status" className="text-label-md text-on-surface-variant mt-2">
              {t("common.loading")}
            </p>
          ) : null}
          <div className="border-outline-variant mt-3 flex flex-wrap gap-2 border-t pt-3">
            {enabled && remoteBackup !== null && (
              <Button
                variant="ghost"
                disabled={busy || vaultBusy}
                onClick={() => {
                  setPinMode(pinMode === "backup" ? "none" : "backup");
                  setPin("");
                  setError("");
                }}
                className="max-w-full gap-1.5 whitespace-normal"
              >
                <CloudUpload size={15} className="shrink-0" />
                {remoteBackup ? t("e2ee.updateBackup") : t("e2ee.createBackup")}
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={busy || vaultBusy}
              onClick={() => {
                setPinMode(pinMode === "restore" ? "none" : "restore");
                setPin("");
                setError("");
              }}
              className="max-w-full gap-1.5 whitespace-normal"
            >
              <CloudDownload size={15} className="shrink-0" />
              {t("e2ee.restoreBackup")}
            </Button>
          </div>
        </>
      )}

      {pinMode !== "none" && enabled !== null && (
        <form
          className="mt-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submitPin();
          }}
        >
          <p className="text-label-md text-on-surface-variant mb-2">
            {pinMode === "backup" ? t("e2ee.backupPinHint") : t("e2ee.restorePinHint")}
          </p>
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <Input
                type="password"
                inputMode="numeric"
                value={pin}
                disabled={busy || vaultBusy}
                onChange={(event) => setPin(event.target.value)}
                placeholder={t("e2ee.pinPlaceholder", { min: MIN_PIN_LENGTH })}
                aria-label={t("e2ee.pinPlaceholder", { min: MIN_PIN_LENGTH })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && event.nativeEvent.isComposing)
                    event.preventDefault();
                }}
              />
            </div>
            <Button
              type="submit"
              disabled={busy || vaultBusy || !pin}
              className="max-w-full whitespace-normal"
            >
              {t("common.confirm")}
            </Button>
          </div>
          {pinMode === "backup" && (
            <p className="text-label-sm text-on-surface-variant mt-2">{t("e2ee.pinWarning")}</p>
          )}
        </form>
      )}
      {error && (
        <p role="alert" className="text-label-md text-error mt-2">
          {error}
        </p>
      )}
    </section>
  );
}
