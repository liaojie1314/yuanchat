import { setImmediate as scheduleImmediate } from "node:timers";
import { defaultVaultRuntime } from "../runtime";
import { makeTestVault, resetTestStorage } from "./fixtures";
import { putConversations } from "../../localdb/conversations";
import { clearMessageTimers } from "../../store/messageStore";
import type { VaultContext } from "../types";

/** 用真实保险库准备Store用例，随后用例可仅伪造UI定时器而不阻塞IDB调度。 */
export async function openStoreFixture(
  conversationIds: string[],
  userId = "test-self",
): Promise<VaultContext> {
  defaultVaultRuntime.close();
  clearMessageTimers();
  resetTestStorage();
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId });
  await putConversations(
    ctx,
    conversationIds.map((id) => ({
      id,
      dto: { id, type: "private", name: "test", isMuted: false, unreadCount: 0 },
      maxSeq: 0,
      clearedBeforeSeq: 0,
      updatedAt: 1000,
    })),
  );
  return ctx;
}

/** 关闭本测试作用域，清理定时器与独立IDB工厂，不删除用户存储。 */
export function closeStoreFixture(): void {
  clearMessageTimers();
  defaultVaultRuntime.close();
  resetTestStorage();
}

/** 等待异步IDB请求轮次；使用真实immediate，不靠推进ACK超时时间完成存储。 */
export async function flushStoreRequests(): Promise<void> {
  for (let index = 0; index < 96; index++)
    await new Promise<void>((resolve) => scheduleImmediate(resolve));
}
