import { webcrypto } from "node:crypto";
import { vi } from "vitest";
import { API_BASE, useAuthStore, type Conversation, type VaultContext } from "@yuanchat/shared";
import { defaultVaultRuntime } from "../../../shared/src/vault/runtime";
import { makeTestVault, resetTestStorage } from "../../../shared/src/vault/__tests__/fixtures";
import { putConversations } from "../../../shared/src/localdb/conversations";

/**
 * 真实密码包装与独立 fake-indexeddb 的 UI 集成夹具，只用于测试。
 * @param userId - 本用例认证用户。
 * @param sessionId - 本用例稳定认证身份。
 * @returns 已注册的生产默认运行时上下文，不向生产增加测试旁路。
 */
export async function readyUiVault(userId: string, sessionId: string): Promise<VaultContext> {
  defaultVaultRuntime.close();
  resetTestStorage();
  vi.stubGlobal("crypto", webcrypto);
  // fake-indexeddb 调用 Node 克隆；转回本测试 realm，模拟浏览器 IDB 的同 realm 返回值。
  const clone = globalThis.structuredClone;
  function inRealm(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(inRealm);
    if (ArrayBuffer.isView(value))
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    if (Object.prototype.toString.call(value) === "[object ArrayBuffer]")
      return new Uint8Array(value as ArrayBuffer).slice().buffer;
    if (Object.prototype.toString.call(value) === "[object Object]")
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, inRealm(item)]),
      );
    return value;
  }
  vi.stubGlobal("structuredClone", (value: unknown) => inRealm(clone(value)));
  useAuthStore.setState({
    user: { id: userId, nickname: "Test" },
    sessionId,
    accessToken: "ui-fixture-token",
    refreshToken: "ui-fixture-refresh",
    expiresAt: Date.now() + 900000,
    isAuthenticated: true,
  });
  return makeTestVault({ runtime: defaultVaultRuntime, userId, sessionId, serverBase: API_BASE });
}

/**
 * 在同一受保护库预置会话，内存资料帧更新仍经过真实持久提交。
 * @param context - 本用例已解锁上下文。
 * @param conversations - 手动定义的会话模型。
 * @returns 会话行完成认证加密提交。
 */
export async function seedUiConversations(
  context: VaultContext,
  conversations: Conversation[],
): Promise<void> {
  await putConversations(
    context,
    conversations.map((dto) => ({
      id: dto.id,
      dto,
      maxSeq: dto.lastSeq ?? 0,
      clearedBeforeSeq: 0,
      updatedAt: Date.now(),
    })),
  );
}

/** 关闭测试持有的默认运行时，避免下一用例沿用其 master 或连接。 */
export function closeUiVault(): void {
  defaultVaultRuntime.close();
}
