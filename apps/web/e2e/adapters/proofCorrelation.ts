import type { LocalMessageRow } from "@vault-test/localdb/types";
import type { ChatMessage } from "@yuanchat/shared/store/messageStore";

/** 认证消息向验收驱动提供的非正文关联标识。 */
export interface ProofAssociation {
  conversationId: string;
  id: string;
  clientMsgId: string;
  seq: number;
}

/** 从真实 message.send 信封提取的非正文关联标识。 */
export interface SendAssociation {
  conversationId: string;
  cid: string;
}

/** 从真实 message.ack 信封提取的非正文关联标识。 */
export interface AckAssociation extends SendAssociation {
  id: string;
  seq: number;
}

/** 从真实接收帧提取的服务端消息身份；历史投影可不保留客户端 ID。 */
export interface ReceiveAssociation {
  conversationId: string;
  id: string;
  seq: number;
  senderId: string;
  clientMsgId?: string;
}

/**
 * 核对认证行和候选消息是否共同属于目标会话及同一发送意图。
 * @param conversationId - 正式界面选中的目标会话。
 * @param candidate - 当前会话中出现的自发消息。
 * @param row - 实际保险库认证读取的消息行。
 * @param marker - 仅属于专用验收账号的固定正文。
 * @returns 所有身份及正文条件均匹配时返回 true。
 */
export function matchesPersistedMessage(
  conversationId: string,
  candidate: ChatMessage,
  row: LocalMessageRow | null,
  marker: string,
): boolean {
  const stored = row?.dto as ChatMessage | undefined;
  return (
    !!row &&
    !!stored &&
    !!candidate.clientMsgId &&
    candidate.conversationId === conversationId &&
    candidate.isSelf &&
    candidate.kind === "text" &&
    candidate.text === marker &&
    row.conversationId === conversationId &&
    stored.conversationId === conversationId &&
    row.id === candidate.id &&
    stored.id === candidate.id &&
    row.seq === candidate.seq &&
    stored.seq === candidate.seq &&
    stored.clientMsgId === candidate.clientMsgId &&
    stored.isSelf &&
    stored.kind === "text" &&
    stored.text === marker
  );
}

/**
 * 将接收端候选及认证行绑定真实接收帧，不把可选历史 CID 当成发送端要求。
 * @param received - 浏览器实际接收帧的非正文身份。
 * @param candidate - 当前会话展示的接收消息。
 * @param row - 实际保险库认证读取的消息行。
 * @param marker - 仅属于专用验收账号的固定正文。
 * @returns 消息身份、发送者和正文一致，且所有已提供 CID 一致时返回 true。
 */
export function matchesReceivedMessage(
  received: ReceiveAssociation,
  candidate: ChatMessage,
  row: LocalMessageRow | null,
  marker: string,
): boolean {
  const stored = row?.dto as ChatMessage | undefined;
  const matchesProjection = (message: ChatMessage) =>
    message.id === received.id &&
    message.conversationId === received.conversationId &&
    message.seq === received.seq &&
    message.senderId === received.senderId &&
    !message.isSelf &&
    message.kind === "text" &&
    message.text === marker &&
    (!message.clientMsgId || message.clientMsgId === received.clientMsgId);
  return (
    !!row &&
    !!stored &&
    !!received.id &&
    !!received.conversationId &&
    !!received.senderId &&
    Number.isSafeInteger(received.seq) &&
    received.seq > 0 &&
    row.id === received.id &&
    row.conversationId === received.conversationId &&
    row.seq === received.seq &&
    matchesProjection(candidate) &&
    matchesProjection(stored)
  );
}

/**
 * 核对真实发送帧和已认证持久消息是否属于同一会话及客户端意图。
 * @param proof - 已认证消息的关联标识。
 * @param sent - 浏览器实际发送帧的关联标识。
 * @returns 会话与客户端消息 ID 均匹配时返回 true。
 */
export function matchesSentMessage(proof: ProofAssociation, sent: SendAssociation): boolean {
  return sent.conversationId === proof.conversationId && sent.cid === proof.clientMsgId;
}

/**
 * 核对真实 ACK 的会话、客户端意图、服务端消息 ID 与序号。
 * @param proof - 已认证消息的关联标识。
 * @param ack - 浏览器实际收到的 ACK 关联标识。
 * @returns 全部关联字段匹配时返回 true。
 */
export function matchesAcknowledgedMessage(proof: ProofAssociation, ack: AckAssociation): boolean {
  return matchesSentMessage(proof, ack) && ack.id === proof.id && ack.seq === proof.seq;
}
