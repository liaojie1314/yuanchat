import type { ChatMessage } from "../store/messageStore";

/**
 * 合并同源历史投影；清空与撤回优先于本机正文，服务端不可用占位不抹掉已认证内容。
 * 来源标记由网络解析或认证存储产生，不能通过翻译文案猜测是否曾解密。
 */
export function mergeHistoryMessage(
  local: ChatMessage | null,
  incoming: ChatMessage,
  clearedBeforeSeq: number,
): ChatMessage | null {
  if (incoming.seq !== undefined && incoming.seq <= clearedBeforeSeq) return null;
  const same =
    local !== null &&
    local.id === incoming.id &&
    local.conversationId === incoming.conversationId &&
    local.seq === incoming.seq &&
    local.senderId === incoming.senderId;
  if (incoming.recalled || (same && local!.recalled)) {
    return {
      ...incoming,
      recalled: true,
      text: undefined,
      recalledText: undefined,
      encryptedContent: undefined,
      image: undefined,
      file: undefined,
      voice: undefined,
      video: undefined,
      sticker: undefined,
      quote: undefined,
      availability: "unavailable",
    };
  }
  if (
    same &&
    incoming.transport === "e2ee" &&
    incoming.availability === "unavailable" &&
    local!.text !== undefined &&
    (local!.availability === "decrypted" || local!.transport === "legacy-unknown")
  ) {
    return { ...incoming, text: local!.text, availability: "decrypted" };
  }
  return incoming;
}
