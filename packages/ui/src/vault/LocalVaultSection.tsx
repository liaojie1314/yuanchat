import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { useAuthStore } from "@yuanchat/shared";
import { useVaultStore } from "@yuanchat/shared";
import type { VaultContext } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { newLocalPasswordError, vaultErrorKey } from "./vaultForm";

/**
 * 当前已解锁会话的本地保护设置；锁定时销毁密码和确认状态。
 * @returns 本地保护说明、Web 改密码表单与手动锁定入口。
 */
export function LocalVaultSection() {
  const { snapshot } = useVaultStore();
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
    <VaultControls
      key={context.userId + ":" + context.sessionId + ":" + context.runtimeEpoch}
      context={context}
    />
  );
}

/** 密码只属于一个解锁上下文，异步结果不能迁移到另一次登录或解锁。 */
function VaultControls({ context }: { context: VaultContext }) {
  const { t } = useTranslation();
  const id = useId();
  const { native, busy: storeBusy, changePassword, lock } = useVaultStore();
  const [editing, setEditing] = useState(false);
  const [confirmLock, setConfirmLock] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [changed, setChanged] = useState(false);
  const mounted = useRef(true);
  const composing = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function current() {
    const state = useVaultStore.getState();
    const auth = useAuthStore.getState();
    const ctx = state.snapshot.context;
    return (
      mounted.current &&
      auth.isAuthenticated &&
      auth.user?.id === context.userId &&
      (auth.sessionId ?? auth.accessToken) === context.sessionId &&
      state.snapshot.phase === "ready" &&
      ctx?.sessionId === context.sessionId &&
      ctx.runtimeEpoch === context.runtimeEpoch &&
      ctx.lockEpoch === context.lockEpoch
    );
  }
  function closeForm() {
    setEditing(false);
    setPassword("");
    setConfirmation("");
    setError(undefined);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (composing.current || busy || storeBusy || !current()) return;
    const validation = newLocalPasswordError(password, confirmation);
    if (validation) {
      setError(validation);
      return;
    }
    setBusy(true);
    setError(undefined);
    setChanged(false);
    await changePassword(password);
    // 改密码失败会写入错误状态；不得仅因 Promise 已完成就宣布成功。
    if (current()) {
      const failure = useVaultStore.getState().error;
      if (failure) setError(vaultErrorKey(failure));
      else {
        closeForm();
        setChanged(true);
      }
      setBusy(false);
    }
  }
  async function confirm() {
    if (busy || storeBusy || !current()) return;
    setConfirmLock(false);
    setBusy(true);
    setError(undefined);
    await lock();
    // 成功锁定会主动使原上下文失效；只在仍挂载的失败界面上收尾。
    if (mounted.current) {
      const failure = useVaultStore.getState().error;
      if (failure) setError(vaultErrorKey(failure));
      setBusy(false);
    }
  }
  const disabled = busy || storeBusy;
  return (
    <section
      aria-labelledby={id + "-title"}
      className="border-outline-variant bg-surface-container-low min-w-0 rounded-lg border p-4"
    >
      <h3
        id={id + "-title"}
        className="text-body-md text-on-surface flex items-center gap-1.5 font-medium"
      >
        <ShieldCheck size={15} aria-hidden="true" className="text-primary shrink-0" />
        {t("vault.title")}
      </h3>
      <p className="text-label-md text-on-surface-variant mt-0.5">
        {t(native ? "vault.nativeProtection" : "vault.webProtection")}
      </p>
      <p className="text-label-sm text-on-surface-variant mt-3">{t("vault.historyBoundary")}</p>
      {error && (
        <p role="alert" className="text-body-md text-error mt-3 break-words">
          {t(error)}
        </p>
      )}
      {changed && (
        <p role="status" className="text-body-md text-primary mt-3">
          {t("vault.passwordChanged")}
        </p>
      )}
      {!native && editing && (
        <form className="mt-3 space-y-2" onSubmit={(event) => void save(event)}>
          <label htmlFor={id + "-password"} className="text-body-md block">
            {t("vault.password")}
          </label>
          <Input
            id={id + "-password"}
            type="password"
            autoComplete="new-password"
            value={password}
            disabled={disabled}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(undefined);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
          <label htmlFor={id + "-confirm"} className="text-body-md block">
            {t("vault.confirmPassword")}
          </label>
          <Input
            id={id + "-confirm"}
            type="password"
            autoComplete="new-password"
            value={confirmation}
            disabled={disabled}
            onChange={(e) => {
              setConfirmation(e.target.value);
              setError(undefined);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
          <p className="text-body-md text-on-surface-variant">{t("vault.passwordRule")}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="px-4 py-2" disabled={disabled}>
              {t("common.save")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="px-4 py-2"
              disabled={disabled}
              onClick={closeForm}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </form>
      )}
      <div className="border-outline-variant mt-3 flex flex-wrap gap-2 border-t pt-3">
        {!native && !editing && (
          <Button
            variant="secondary"
            className="px-4 py-2"
            disabled={disabled}
            onClick={() => {
              setEditing(true);
              setChanged(false);
              setError(undefined);
            }}
          >
            {t("vault.changePassword")}
          </Button>
        )}
        <Button
          variant="ghost"
          className="px-4 py-2"
          disabled={disabled}
          onClick={() => setConfirmLock(true)}
        >
          {t("vault.lock")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirmLock}
        title={t("vault.lock")}
        message={t("vault.lockImpact")}
        confirmLabel={t("vault.lock")}
        onConfirm={() => void confirm()}
        onCancel={() => setConfirmLock(false)}
      />
    </section>
  );
}
