import { Buffer } from "node:buffer";
import { webcrypto } from "node:crypto";
import { vi } from "vitest";
import { useAuthStore, useVaultStore } from "@yuanchat/shared";
import {
  makeTestVault,
  resetTestStorage,
} from "../../../../packages/shared/src/vault/__tests__/fixtures";

/** DOM用例使用真实保险库；字节realm与Node structuredClone一致，生产校验保持严格。 */
export async function readyWindowVault(userId = "user-a", sessionId = "session-a") {
  const context = await makeTestVault({ userId, sessionId });
  useAuthStore.setState({
    isAuthenticated: true,
    user: { id: userId, nickname: userId },
    sessionId,
    accessToken: "window-fixture-token",
    refreshToken: "window-fixture-refresh",
    expiresAt: Date.now() + 900_000,
  });
  useVaultStore.setState({ snapshot: { phase: "ready", context } });
  return context;
}
/** 隔离DOM套件的真实IDB与WebCrypto，避免跨用例复用scope或主密钥。 */
export function resetWindowVault(): void {
  resetTestStorage();
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer.prototype).constructor);
  vi.stubGlobal("crypto", webcrypto);
}
