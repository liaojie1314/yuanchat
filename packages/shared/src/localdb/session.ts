/** 旧句柄桥仅限内部兼容；业务统一使用捕获的ready VaultContext。 */
import { getVaultHandle, endVaultSession } from "../vault/runtime";
import type { VaultContext } from "../vault/types";
let current: VaultContext | null = null;
/** 初始化仅接受已解锁上下文，不提供无库仍发送的明文降级。 */
export async function initLocalStore(ctx: VaultContext): Promise<void> {
  getVaultHandle(ctx);
  current = ctx;
}
/** 内部兼容旧只读调用；锁定/换号时getVaultHandle抛错，不能伪装成未命中。 */
export function localDb(): IDBDatabase | null {
  return current ? getVaultHandle(current).db : null;
}
/** 关闭桥引用，不删除系统密钥或用户内容。 */
export function closeLocalStore(): void {
  current = null;
}
/** 普通退出按捕获session选择性清内容，保留身份与保险库控制。 */
export async function purgeLocalStore(): Promise<void> {
  const previous = current;
  current = null;
  if (previous) await endVaultSession(previous);
}
