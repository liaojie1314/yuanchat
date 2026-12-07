import { VaultError } from "@yuanchat/shared";
import {
  legacyDigest,
  type LegacyCacheSource,
  type LegacyEntry,
} from "@yuanchat/shared/vault/legacySources";

const CACHE_NAME = "yuanchat-api-get";
const VERSION = 1;

/** 仅回答协议版本；不广播账号、口令、URL 或其他迁移内容。 */
export function installVaultClientHandshake(): () => void {
  if (!("serviceWorker" in navigator)) return () => undefined;
  const listener = (event: MessageEvent) => {
    if (event.data?.type === "vault-client-version")
      event.ports[0]?.postMessage({ version: VERSION });
  };
  navigator.serviceWorker.addEventListener("message", listener);
  return () => navigator.serviceWorker.removeEventListener("message", listener);
}
/** 当前控制器与所有同 scope 页面均响应新协议才允许迁移；不响应的旧页面须先关闭。 */
export async function checkVaultWebClients(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  const controller = navigator.serviceWorker.controller;
  if (!controller || registration.active !== controller || typeof MessageChannel === "undefined")
    throw new VaultError("busy");
  // MSW 控制器只拦截测试网络，没有生产版本协议；迁移仍要求明确关闭旧写者并认证源快照。
  if (
    import.meta.env.DEV &&
    import.meta.env.VITE_ENABLE_MOCK === "true" &&
    new URL(controller.scriptURL).pathname.endsWith("/mockServiceWorker.js")
  )
    return;
  const uninstall = installVaultClientHandshake();
  try {
    await new Promise<void>((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.close();
        reject(new VaultError("busy"));
      }, 3000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        channel.port1.close();
        if (event.data?.version === VERSION && event.data?.ready === true) resolve();
        else reject(new VaultError("busy"));
      };
      controller.postMessage({ type: "vault-clients-check", version: VERSION }, [channel.port2]);
    });
    if (navigator.serviceWorker.controller !== controller) throw new VaultError("busy");
  } finally {
    uninstall();
  }
}

async function snapshot(request: Request, response: Response): Promise<LegacyEntry> {
  const bytes = new Uint8Array(await response.clone().arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  const value = {
    url: request.url,
    method: request.method,
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()).sort(([a], [b]) => a.localeCompare(b)),
    body: btoa(binary),
  };
  return { key: legacyDigest(request.url), store: "api-cache", raw: JSON.stringify(value), value };
}
/** 旧响应逐条封存；URL、头和完整 body 只进入受保护材料，删除前重新比较全部内容。 */
export const legacyApiCache: LegacyCacheSource = {
  checkClients: checkVaultWebClients,
  async *entries() {
    if (!("caches" in globalThis)) throw new VaultError("unavailable");
    if (!(await caches.keys()).includes(CACHE_NAME)) return;
    const cache = await caches.open(CACHE_NAME);
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      if (!response || response.type === "opaque") throw new VaultError("corrupt");
      yield await snapshot(request, response);
    }
  },
  async remove(entry, guard) {
    const value = entry.value as { url: string };
    const cache = await caches.open(CACHE_NAME);
    const response = await cache.match(value.url);
    if (!response || (await snapshot(new Request(value.url), response)).raw !== entry.raw)
      throw new VaultError("conflict");
    await guard.check();
    guard.assertCurrent();
    return cache.delete(value.url);
  },
};
