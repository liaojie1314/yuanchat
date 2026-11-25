import { useEffect, useId, useRef, useState, type ReactNode, type FormEvent } from "react";
import { LockKeyhole } from "lucide-react";
import { useTranslation } from "react-i18next";
import { API_BASE, useAuthStore } from "@yuanchat/shared";
import { useVaultStore } from "@yuanchat/shared";
import type { OpenVaultOptions } from "@yuanchat/shared";
type SourceAction = NonNullable<OpenVaultOptions["decisions"]>[number]["action"];
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { newLocalPasswordError, vaultErrorKey } from "./vaultForm";

/**
 * 仅在当前账号与认证会话均已解锁时挂载正文，准备或失败阶段保留宿主退出入口。
 * @param children - 解锁后挂载的内容。
 * @param titleBar - 宿主标题栏。
 * @returns 当前允许展示的页面。
 */
export function VaultGate({ children, titleBar }: { children: ReactNode; titleBar?: ReactNode }) {
  const { user, sessionId, accessToken, isAuthenticated } = useAuthStore();
  const { snapshot, prepare } = useVaultStore();
  const identity = sessionId ?? accessToken;
  const userId = user?.id;
  useEffect(() => {
    // 准备只随认证身份变化；手动锁定不重新触发原生自动解锁。
    if (!isAuthenticated || !userId || !identity) return;
    const current = useVaultStore.getState().snapshot;
    if (
      current.phase === "ready" &&
      current.context?.userId === userId &&
      current.context.sessionId === identity
    )
      return;
    void prepare();
  }, [isAuthenticated, userId, identity, prepare]);
  if (
    isAuthenticated &&
    userId &&
    identity &&
    snapshot.phase === "ready" &&
    snapshot.context?.userId === userId &&
    snapshot.context.sessionId === identity
  )
    return children;
  return (
    <div className="app-screen bg-surface text-on-surface flex min-w-0 flex-col">
      {titleBar}
      <VaultForm key={(userId ?? "") + ":" + (identity ?? "")} />
    </div>
  );
}

const sourceKeys = {
  l1: "vault.sources.l1",
  "e2ee-localStorage": "vault.sources.e2eeLocalStorage",
  "api-cache": "vault.sources.apiCache",
  "native-outbox": "vault.sources.nativeOutbox",
} as const;

/** 每次认证会话独立持有密码与来源选择，不把敏感输入放进持久 Store。 */
function VaultForm() {
  const { t } = useTranslation();
  const id = useId();
  const { snapshot, native, busy, sources, error, open, prepare } = useVaultStore();
  const logout = useAuthStore((s) => s.logout);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [decisions, setDecisions] = useState<Record<string, SourceAction>>({});
  const [writersClosed, setWritersClosed] = useState(false);
  const [formError, setFormError] = useState<string>();
  const composing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const setup = snapshot.phase === "unconfigured";
  const conflict = sources?.some((s) => s.ownership === "conflict") ?? false;
  const failure = error ?? snapshot.error;
  // 在途迁移隐藏操作；失败后保留输入和来源选择，允许继续同一份迁移。
  const checking = sources === null || snapshot.phase === "ready";
  const waiting =
    checking || (!failure && (snapshot.phase === "preparing" || snapshot.phase === "migrating"));
  const errorKey =
    formError ?? (failure ? vaultErrorKey(failure) : conflict ? "vault.error.conflict" : undefined);
  const canSubmit =
    !busy &&
    !waiting &&
    !conflict &&
    (!sources?.length || (writersClosed && sources.every((s) => !!decisions[s.id])));
  const label =
    failure && (native || snapshot.phase === "preparing" || snapshot.phase === "migrating")
      ? "common.retry"
      : setup
        ? "vault.setup"
        : "vault.unlock";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (composing.current || !canSubmit) return;
    const validation = native
      ? undefined
      : setup
        ? newLocalPasswordError(password, confirmation)
        : password.length > 1024 || new TextEncoder().encode(password).length > 1024
          ? "vault.passwordTooLong"
          : undefined;
    if (validation) {
      setFormError(validation);
      return;
    }
    setFormError(undefined);
    await open({
      ...(native ? {} : { password }),
      decisions: (sources ?? []).map((s) => ({ sourceId: s.id, action: decisions[s.id] })),
      oldWritersClosed: writersClosed,
    });
    // Store 用错误快照报告失败，Promise 完成并不表示已解锁。
    const state = useVaultStore.getState();
    if (mounted.current && !state.error && state.snapshot.phase === "ready") {
      setPassword("");
      setConfirmation("");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6">
      <div className="mx-auto my-auto w-full max-w-md space-y-5 py-3">
        <div className="space-y-3">
          <LockKeyhole size={28} className="text-primary" aria-hidden="true" />
          <h1 className="text-headline-sm">{t("vault.title")}</h1>
          <p className="text-body-md text-on-surface-variant">{t("vault.description")}</p>
          <p className="text-body-md text-on-surface-variant">
            {t(native ? "vault.nativeProtection" : "vault.webProtection")}
          </p>
        </div>
        {errorKey && (
          <p role="alert" className="text-body-md text-error break-words">
            {t(errorKey)}
          </p>
        )}
        {waiting && (
          <p role="status" className="text-body-md min-h-[24px]">
            {t(snapshot.phase === "migrating" ? "vault.migrating" : "vault.preparing")}
          </p>
        )}
        {sources === null && failure && (
          <Button disabled={busy} onClick={() => void prepare()}>
            {t("common.retry")}
          </Button>
        )}
        {!waiting && (
          <form onSubmit={(event) => void submit(event)} className="space-y-4">
            <h2 className="text-title-md">{t(setup ? "vault.setupTitle" : "vault.unlockTitle")}</h2>
            {!native && (
              <>
                <label htmlFor={id + "-password"} className="text-body-md block">
                  {t("vault.password")}
                </label>
                <Input
                  id={id + "-password"}
                  type="password"
                  autoComplete={setup ? "new-password" : "current-password"}
                  value={password}
                  disabled={busy}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setFormError(undefined);
                  }}
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={() => {
                    composing.current = false;
                  }}
                />
                {setup && (
                  <>
                    <label htmlFor={id + "-confirm"} className="text-body-md block">
                      {t("vault.confirmPassword")}
                    </label>
                    <Input
                      id={id + "-confirm"}
                      type="password"
                      autoComplete="new-password"
                      value={confirmation}
                      disabled={busy}
                      onChange={(e) => {
                        setConfirmation(e.target.value);
                        setFormError(undefined);
                      }}
                      onCompositionStart={() => {
                        composing.current = true;
                      }}
                      onCompositionEnd={() => {
                        composing.current = false;
                      }}
                    />
                    <p className="text-body-md text-on-surface-variant">
                      {t("vault.passwordRule")}
                    </p>
                  </>
                )}
              </>
            )}
            {!!sources?.length && (
              <fieldset className="space-y-3" disabled={busy}>
                <legend className="text-title-md">{t("vault.sources.title")}</legend>
                <p className="text-body-md break-all">
                  {t("vault.sources.server", { server: API_BASE })}
                </p>
                {sources.map((source, index) => (
                  <div key={source.id} className="space-y-2">
                    <label htmlFor={id + "-source-" + index} className="text-body-md block">
                      {t(sourceKeys[source.kind], { count: source.records })}
                      {source.ownership !== "conflict" && (
                        <span className="text-on-surface-variant block">
                          {t(
                            source.ownership === "verified"
                              ? "vault.sources.verified"
                              : "vault.sources.unclaimed",
                          )}
                        </span>
                      )}
                    </label>
                    {source.ownership !== "conflict" && (
                      <select
                        id={id + "-source-" + index}
                        className="input-base"
                        value={decisions[source.id] ?? ""}
                        onChange={(e) =>
                          setDecisions((previous) => ({
                            ...previous,
                            [source.id]: e.target.value as SourceAction,
                          }))
                        }
                      >
                        <option value="">{t("vault.sources.choose")}</option>
                        {source.kind !== "api-cache" && (
                          <option value="import">{t("vault.sources.import")}</option>
                        )}
                        <option value="archive">{t("vault.sources.archive")}</option>
                      </select>
                    )}
                  </div>
                ))}
                <label className="text-body-md flex min-h-[44px] items-start gap-3 py-2">
                  <input
                    type="checkbox"
                    checked={writersClosed}
                    className="mt-1 h-[20px] w-[20px] shrink-0"
                    onChange={(e) => setWritersClosed(e.target.checked)}
                  />
                  <span>{t("vault.sources.writersClosed")}</span>
                </label>
              </fieldset>
            )}
            <Button type="submit" className="w-full" disabled={!canSubmit}>
              {t(label)}
            </Button>
          </form>
        )}
        <p className="text-body-md text-on-surface-variant">{t("vault.historyBoundary")}</p>
        <Button variant="ghost" className="w-full" onClick={() => void logout()}>
          {t("settings.logout")}
        </Button>
      </div>
    </div>
  );
}
