/** 关联判定的纯自检，不加载应用运行时、浏览器或后端。 */
import assert from "node:assert/strict";
import {
  matchesAcknowledgedMessage,
  matchesPersistedMessage,
  matchesReceivedMessage,
  matchesSentMessage,
  type ProofAssociation,
} from "../adapters/proofCorrelation.ts";
import type { LocalMessageRow } from "@vault-test/localdb/types";
import type { ChatMessage } from "@yuanchat/shared/store/messageStore";

const target = "conversation-1";
const marker = "association-only-fixture";
const candidate: ChatMessage = {
  conversationId: target,
  id: "message-1",
  clientMsgId: "client-1",
  seq: 9,
  kind: "text",
  isSelf: true,
  text: marker,
  time: "00:00",
  status: "sent",
};
const row: LocalMessageRow = {
  conversationId: target,
  id: candidate.id,
  seq: 9,
  dto: { ...candidate },
  mediaKeys: [],
};
let checks = 0;

function check(name: string, actual: boolean, expected: boolean): void {
  assert.equal(actual, expected, name);
  checks++;
}

function changedRow(change: (row: LocalMessageRow, stored: ChatMessage) => void): LocalMessageRow {
  const changed = structuredClone(row);
  change(changed, changed.dto as ChatMessage);
  return changed;
}

check("合法候选及持久行", matchesPersistedMessage(target, candidate, row, marker), true);
check(
  "数组内候选属于错误会话",
  matchesPersistedMessage(target, { ...candidate, conversationId: "conversation-2" }, row, marker),
  false,
);
check(
  "持久行与DTO一致属于其它会话",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((row, stored) => {
      row.conversationId = stored.conversationId = "conversation-2";
    }),
    marker,
  ),
  false,
);
check(
  "持久客户端ID错误",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((_row, stored) => {
      stored.clientMsgId = "client-2";
    }),
    marker,
  ),
  false,
);
check(
  "持久消息ID错误",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((row, stored) => {
      row.id = stored.id = "message-2";
    }),
    marker,
  ),
  false,
);
check(
  "持久序号错误",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((row, stored) => {
      row.seq = stored.seq = 8;
    }),
    marker,
  ),
  false,
);
check(
  "持久消息不是自己发送",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((_row, stored) => {
      stored.isSelf = false;
    }),
    marker,
  ),
  false,
);
check(
  "持久消息不是文本",
  matchesPersistedMessage(
    target,
    candidate,
    changedRow((_row, stored) => {
      stored.kind = "file";
    }),
    marker,
  ),
  false,
);
check(
  "客户端ID缺失",
  matchesPersistedMessage(target, { ...candidate, clientMsgId: undefined }, row, marker),
  false,
);

const receiving: ChatMessage = { ...candidate, isSelf: false, senderId: "sender-1" };
delete receiving.clientMsgId;
const receivedRow: LocalMessageRow = { ...row, dto: { ...receiving } };
const received = {
  conversationId: target,
  id: "message-1",
  seq: 9,
  senderId: "sender-1",
  clientMsgId: "client-1",
};
check(
  "接收端历史投影可无客户端ID",
  matchesReceivedMessage(received, receiving, receivedRow, marker),
  true,
);
check(
  "发送端持久客户端ID缺失仍拒绝",
  matchesPersistedMessage(
    target,
    candidate,
    { ...row, dto: { ...candidate, clientMsgId: undefined } },
    marker,
  ),
  false,
);
check(
  "接收端错误服务端ID拒绝",
  matchesReceivedMessage({ ...received, id: "wrong" }, receiving, receivedRow, marker),
  false,
);
check(
  "接收端错误发送者拒绝",
  matchesReceivedMessage({ ...received, senderId: "wrong" }, receiving, receivedRow, marker),
  false,
);
check(
  "接收端错误序号拒绝",
  matchesReceivedMessage({ ...received, seq: 8 }, receiving, receivedRow, marker),
  false,
);
check(
  "接收端错误会话拒绝",
  matchesReceivedMessage({ ...received, conversationId: "wrong" }, receiving, receivedRow, marker),
  false,
);
check(
  "接收端已提供正确CID通过",
  matchesReceivedMessage(
    received,
    { ...receiving, clientMsgId: "client-1" },
    { ...receivedRow, dto: { ...receiving, clientMsgId: "client-1" } },
    marker,
  ),
  true,
);
check(
  "接收端已提供错误CID拒绝",
  matchesReceivedMessage(
    received,
    receiving,
    { ...receivedRow, dto: { ...receiving, clientMsgId: "wrong" } },
    marker,
  ),
  false,
);
check(
  "接收端错误正文拒绝",
  matchesReceivedMessage(
    received,
    receiving,
    { ...receivedRow, dto: { ...receiving, text: "wrong" } },
    marker,
  ),
  false,
);

const proof: ProofAssociation = {
  conversationId: target,
  id: candidate.id,
  clientMsgId: "client-1",
  seq: 9,
};
const sent = { conversationId: target, cid: "client-1" };
const ack = { ...sent, id: "message-1", seq: 9 };
check("真实send关联正确", matchesSentMessage(proof, sent), true);
check(
  "send会话错误",
  matchesSentMessage(proof, { ...sent, conversationId: "conversation-2" }),
  false,
);
check("send客户端ID错误", matchesSentMessage(proof, { ...sent, cid: "client-2" }), false);
check("真实ACK关联正确", matchesAcknowledgedMessage(proof, ack), true);
check(
  "ACK会话错误",
  matchesAcknowledgedMessage(proof, { ...ack, conversationId: "conversation-2" }),
  false,
);
check("ACK客户端ID错误", matchesAcknowledgedMessage(proof, { ...ack, cid: "client-2" }), false);
check("ACK服务端ID错误", matchesAcknowledgedMessage(proof, { ...ack, id: "message-2" }), false);
check("ACK序号错误", matchesAcknowledgedMessage(proof, { ...ack, seq: 8 }), false);
console.info(`关联纯自检通过：${checks} 项，未连接浏览器或后端。`);
