import { useEffect, useId, useRef, useState, type ReactNode, type FormEvent } from "react";
import { Check, LockKeyhole } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { API_BASE, useAuthStore, useVaultStore } from "@yuanchat/shared";
import type { OpenVaultOptions } from "@yuanchat/shared";
import { Button } from "../primitives/Button";
import { Input } from "../primitives/Input";
import { newLocalPasswordError, vaultErrorKey } from "./vaultForm";

type SourceAction = NonNullable<OpenVaultOptions["decisions"]>[number]["action"];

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
const sourceActionKeys = {
  import: "vault.sources.import",
  archive: "vault.sources.archive",
} as const;
const choiceFocus =
  "peer-focus:ring-primary peer-focus:ring-offset-surface-container-low peer-focus:ring-2 peer-focus:ring-offset-2";

/** 每次认证会话独立持有密码与来源选择，不把敏感输入放进持久 Store。 */
function VaultForm() {
  const { t } = useTranslation();
  const id = useId();
  const { pathname, search } = useLocation();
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
  const hasSources = !!sources?.length;
  const inAccountSettings =
    pathname === "/settings" && new URLSearchParams(search).get("section") === "account";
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

  if (hasSources && !inAccountSettings)
    return (
      <main
        aria-labelledby={id + "-title"}
        className="grid min-h-0 flex-1 place-items-center overflow-y-auto p-4"
      >
        <div className="border-outline-variant bg-surface-container-low w-full max-w-md space-y-3 rounded-lg border p-5">
          <LockKeyhole size={23} className="text-primary" aria-hidden="true" />
          <h1 id={id + "-title"} className="text-title-md font-semibold">
            {t("vault.title")}
          </h1>
          <p className="text-body-md text-on-surface-variant">{t("vault.sources.pending")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/settings?section=account"
              className="text-label-lg bg-primary text-primary-on focus-visible:ring-primary focus-visible:ring-offset-surface-container-low inline-flex min-h-[44px] items-center rounded-lg px-4 py-2 font-medium focus-visible:ring-2 focus-visible:ring-offset-2"
            >
              {t("vault.sources.openSettings")}
            </Link>
            <Button variant="ghost" onClick={() => void logout()}>
              {t("settings.logout")}
            </Button>
          </div>
        </div>
      </main>
    );

  return (
    <main
      aria-labelledby={id + "-title"}
      className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:py-10"
    >
      <div className="mx-auto w-full max-w-xl space-y-4">
        {inAccountSettings && (
          <p className="text-label-md text-on-surface-variant flex flex-wrap items-center gap-2">
            <span>{t("settings.title")}</span>
            <span aria-hidden="true">/</span>
            <span>{t("settings.account")}</span>
          </p>
        )}
        <header className="flex items-start gap-3 sm:gap-4">
          <span className="bg-primary-container text-primary-on-container grid h-11 w-11 shrink-0 place-items-center rounded-lg">
            <LockKeyhole size={23} aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-1">
            <h1 id={id + "-title"} className="text-headline-sm">
              {t("vault.title")}
            </h1>
            <p className="text-body-md text-on-surface-variant">{t("vault.description")}</p>
            <p className="text-body-sm text-on-surface-variant">
              {t(native ? "vault.nativeProtection" : "vault.webProtection")}
            </p>
          </div>
        </header>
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
          <form
            onSubmit={(event) => void submit(event)}
            className="border-outline-variant bg-surface-container-low space-y-4 rounded-lg border p-4 sm:p-5"
          >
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
              <fieldset className="min-w-0 space-y-3" disabled={busy}>
                <legend className="text-label-lg text-on-surface font-semibold">
                  {t("vault.sources.title")}
                </legend>
                <p className="text-body-sm text-on-surface-variant break-all">
                  {t("vault.sources.server", { server: API_BASE })}
                </p>
                {sources.map((source, index) => {
                  const groupName = id + "-source-" + index;
                  const actions: SourceAction[] =
                    source.kind === "api-cache" ? ["archive"] : ["import", "archive"];
                  return (
                    <fieldset
                      key={source.id}
                      aria-describedby={source.ownership === "conflict" ? undefined : groupName}
                      className="border-outline-variant min-w-0 border-b pb-3"
                    >
                      <legend className="text-label-lg font-medium">
                        {t(sourceKeys[source.kind], { count: source.records })}
                      </legend>
                      {source.ownership !== "conflict" && (
                        <>
                          <p id={groupName} className="text-body-sm text-on-surface-variant mt-1">
                            {t(
                              source.ownership === "verified"
                                ? "vault.sources.verified"
                                : "vault.sources.unclaimed",
                            )}
                          </p>
                          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {actions.map((action) => (
                              <label key={action} className="relative flex min-w-0">
                                {/* 隐藏平台外观，保留互斥、读屏和方向键切换。 */}
                                <input
                                  type="radio"
                                  name={groupName}
                                  value={action}
                                  className="peer sr-only"
                                  checked={decisions[source.id] === action}
                                  onChange={() =>
                                    setDecisions((previous) => ({
                                      ...previous,
                                      [source.id]: action,
                                    }))
                                  }
                                />
                                <span
                                  className={`text-body-md border-outline-variant bg-surface peer-checked:border-primary peer-checked:bg-primary-container peer-checked:text-primary-on-container flex min-h-[44px] w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 peer-disabled:cursor-default ${choiceFocus}`}
                                >
                                  <span
                                    aria-hidden="true"
                                    className="grid size-4 shrink-0 place-items-center rounded-full border border-current"
                                  >
                                    {decisions[source.id] === action && (
                                      <span className="size-2 rounded-full bg-current" />
                                    )}
                                  </span>
                                  <span className="min-w-0 break-words">
                                    {t(sourceActionKeys[action])}
                                  </span>
                                </span>
                              </label>
                            ))}
                          </div>
                        </>
                      )}
                    </fieldset>
                  );
                })}
                <label className="text-body-md relative flex min-h-[44px] cursor-pointer items-start gap-3 py-2">
                  <input
                    type="checkbox"
                    checked={writersClosed}
                    className="peer sr-only"
                    onChange={(e) => setWritersClosed(e.target.checked)}
                  />
                  <span
                    aria-hidden="true"
                    className={`border-outline-variant peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-on mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-[4px] border ${choiceFocus}`}
                  >
                    {writersClosed && <Check size={12} strokeWidth={3} />}
                  </span>
                  <span>{t("vault.sources.writersClosed")}</span>
                </label>
              </fieldset>
            )}
            <Button type="submit" className="w-full" disabled={!canSubmit}>
              {t(label)}
            </Button>
          </form>
        )}
        <div className="text-on-surface-variant flex flex-wrap items-center justify-between gap-2">
          <p className="text-body-sm max-w-sm">{t("vault.historyBoundary")}</p>
          <Button variant="ghost" onClick={() => void logout()}>
            {t("settings.logout")}
          </Button>
        </div>
      </div>
    </main>
  );
}
