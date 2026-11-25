import { useCallback, useEffect, useRef, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useAuthStore, useVaultStore, assertVaultCurrent } from "@yuanchat/shared";
import type { VaultContext } from "@yuanchat/shared";
import { NativeRTCPeerConnection } from "../nativeRtc";

/** 子窗只接收不含账号令牌、主密钥或数据库句柄的随机票据。 */
export const VAULT_WINDOW_READY = "vault:window-ready";
/** 主窗的许可/撤销事件；撤销后同一页面不可再次启用旧工作。 */
export const VAULT_WINDOW_STATE = "vault:window-state";
/** 仅搜索和通话两种现有独立承载参与主窗许可。 */
export type VaultWindowLabel = "search" | "call";
interface Ticket {
  nonce: string;
  context: VaultContext;
}
interface WindowState {
  nonce: string;
  allowed: boolean;
}
const tickets = new Map<VaultWindowLabel, Ticket>();
const closing = new Map<VaultWindowLabel, Promise<void>>();
const operations = new Map<VaultWindowLabel, Promise<void>>();

/** 同label的创建和清理共用一个队列，旧组件卸载不会丢掉在途创建。 */
function queueWindow(label: VaultWindowLabel, work: () => Promise<void>): Promise<void> {
  const pending = (operations.get(label) ?? Promise.resolve()).catch(() => undefined).then(work);
  operations.set(label, pending);
  void pending
    .finally(() => {
      if (operations.get(label) === pending) operations.delete(label);
    })
    .catch(() => undefined);
  return pending;
}

/** 等全部旧创建/清理完成后才运行新开窗，执行时再核对捕获的主窗票据。 */
export function openVaultWindow(
  label: VaultWindowLabel,
  nonce: string,
  work: () => Promise<void>,
): Promise<void> {
  return queueWindow(label, async () => {
    if (isVaultWindowTicketCurrent(label, nonce)) await work();
  });
}

/** main 的 ready 投影与当前认证都必须匹配，跨异步入口不得只检查 userId。 */
function readyContext(): VaultContext | null {
  const state = useVaultStore.getState();
  const ctx = state.snapshot.phase === "ready" ? state.snapshot.context : undefined;
  const auth = useAuthStore.getState();
  if (
    !ctx ||
    !auth.isAuthenticated ||
    auth.user?.id !== ctx.userId ||
    !auth.isCurrentSession(ctx.sessionId)
  )
    return null;
  try {
    assertVaultCurrent(ctx);
    return ctx;
  } catch {
    return null;
  }
}

/** 为已解锁主窗签发本次承载票据；同一上下文聚焦旧窗时复用，重新解锁则重新签发。 */
export function issueVaultWindowTicket(label: VaultWindowLabel): string | null {
  const ctx = readyContext();
  if (!ctx) return null;
  const current = tickets.get(label);
  if (current?.context === ctx) return current.nonce;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  tickets.set(label, { nonce, context: ctx });
  return nonce;
}

/** 主窗验证导航与迟到开窗：同账号重新登录、锁定或重开运行时均作废旧票据。 */
export function isVaultWindowTicketCurrent(label: VaultWindowLabel, nonce: unknown): boolean {
  const ticket = tickets.get(label);
  return typeof nonce === "string" && ticket?.nonce === nonce && ticket.context === readyContext();
}

/** 先通知承载停止任务，通话还须显式结束原生pipeline，再关闭窗口。 */
export function closeVaultWindow(
  label: VaultWindowLabel,
  nonce = tickets.get(label)?.nonce ?? "",
): Promise<void> {
  const previous = closing.get(label);
  if (previous) return previous;
  const pending = queueWindow(label, async () => {
    await emitTo(label, VAULT_WINDOW_STATE, { nonce, allowed: false }).catch(() => undefined);
    if (label === "call") await NativeRTCPeerConnection.closeAll();
    const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    await (await WebviewWindow.getByLabel(label))?.close();
  });
  closing.set(label, pending);
  void pending
    .finally(() => {
      if (closing.get(label) === pending) closing.delete(label);
    })
    .catch(() => undefined);
  return pending;
}

/** 新承载须等待旧窗释放完成，防迟到close/all把新窗口或新通话一并关闭。 */
export function waitVaultWindowCleanup(label: VaultWindowLabel): Promise<void> {
  return closing.get(label) ?? Promise.resolve();
}

let installed: (() => void) | undefined;
/** 仅主窗在 Gate 前安装；子窗握手不解锁保险库，也不能触发密钥/IDB接线。 */
export function installVaultWindowAccess(): () => void {
  if (installed) return installed;
  let cancelled = false;
  let unlisten: (() => void) | undefined;
  if (!readyContext()) {
    // 主窗重载后Map已空，仍须清理旧承载；新开窗会等待这些清理任务。
    for (const label of ["search", "call"] as const)
      void closeVaultWindow(label, "").catch((error) =>
        console.error("[vault] 旧子窗口关闭失败:", error),
      );
  }
  const revoke = () => {
    const old = [...tickets];
    tickets.clear();
    for (const [label, ticket] of old)
      void closeVaultWindow(label, ticket.nonce).catch((error) =>
        console.error("[vault] 子窗口关闭失败:", error),
      );
  };
  const unsubscribe = useVaultStore.subscribe(() => {
    for (const [label, ticket] of tickets) {
      if (isVaultWindowTicketCurrent(label, ticket.nonce)) continue;
      revoke();
      break;
    }
  });
  const unsubscribeAuth = useAuthStore.subscribe(() => {
    if (!readyContext()) revoke();
  });
  void listen<{ label: VaultWindowLabel; nonce: string }>(
    VAULT_WINDOW_READY,
    (event) => {
      const label = event.payload?.label;
      if (label !== "search" && label !== "call") return;
      const nonce = event.payload?.nonce;
      const allowed = isVaultWindowTicketCurrent(label, nonce);
      void emitTo(label, VAULT_WINDOW_STATE, { nonce, allowed }).catch((error) =>
        console.error("[vault] 子窗口许可同步失败:", error),
      );
    },
    { target: "main" },
  )
    .then((dispose) => {
      if (cancelled) dispose();
      else unlisten = dispose;
    })
    .catch((error) => console.error("[vault] 子窗口许可监听失败:", error));
  // main重载前先撤销票据，旧子窗不能等下一次解锁后重放旧参数。
  window.addEventListener("pagehide", revoke);
  installed = () => {
    cancelled = true;
    unlisten?.();
    unsubscribe();
    unsubscribeAuth();
    window.removeEventListener("pagehide", revoke);
    revoke();
    installed = undefined;
  };
  return installed;
}

/** 子窗先获主窗许可才挂正文/通话；撤销同步阻断迟到工作，关闭前等待资源释放。 */
export function useVaultWindowAccess(label: VaultWindowLabel, stop?: () => Promise<void>) {
  const [nonce] = useState(
    () => new URLSearchParams(window.location.search).get("vault_ticket") ?? "",
  );
  const [allowed, setAllowed] = useState(false);
  const active = useRef(false);
  const revoked = useRef(false);
  const stopRef = useRef(stop);
  useEffect(() => {
    stopRef.current = stop;
  }, [stop]);
  const isAllowed = useCallback(() => active.current && !revoked.current, []);
  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    const deny = () => {
      if (revoked.current) return;
      if (timer) clearTimeout(timer);
      revoked.current = true;
      active.current = false;
      setAllowed(false);
      void (async () => {
        try {
          await stopRef.current?.();
        } finally {
          await getCurrentWindow().close();
        }
      })().catch((error) => console.error("[vault] 子窗口撤销失败:", error));
    };
    const timer = setTimeout(deny, 3000);
    if (!/^[a-f0-9]{32}$/.test(nonce)) {
      deny();
      return;
    }
    void listen<WindowState>(
      VAULT_WINDOW_STATE,
      (event) => {
        if (cancelled || event.payload?.nonce !== nonce) return;
        if (event.payload.allowed !== true) {
          deny();
          return;
        }
        if (revoked.current) return;
        if (timer) clearTimeout(timer);
        active.current = true;
        setAllowed(true);
      },
      { target: label },
    )
      .then(async (unlisten) => {
        if (cancelled) {
          unlisten();
          return;
        }
        dispose = unlisten;
        await emitTo("main", VAULT_WINDOW_READY, { label, nonce });
      })
      .catch(deny);
    return () => {
      cancelled = true;
      active.current = false;
      if (timer) clearTimeout(timer);
      dispose?.();
    };
  }, [label, nonce]);
  return { allowed, nonce, isAllowed };
}
