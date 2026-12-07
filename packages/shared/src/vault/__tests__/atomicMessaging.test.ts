import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPreKeyBundle } from "../../api/e2ee";
import { decryptFrom, encryptFor, resetSession } from "../../crypto/e2eeManager";
import { getMessage } from "../../localdb/messages";
import type { E2EEContent } from "../../crypto/e2eeManager";
import type { ChatMessage } from "../../store/messageStore";
import type { ClientFrames } from "../../ws/chatSocket";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import { makeTestVault, readRawRow, resetTestStorage } from "./fixtures";
import {
  failStoreWrite,
  keyAddress,
  makeE2eePair,
  readSessionBytes,
  reloadTestVault,
  TEST_CONVERSATION_ID,
  TEST_TIMESTAMP,
} from "./messagingFixtures";

vi.mock("../../api/e2ee", () => ({
  fetchPreKeyBundle: vi.fn(),
  fetchPreKeyCount: vi.fn(),
  uploadKeys: vi.fn(),
}));

const prepareSend = encryptFor;
const receive = decryptFrom;

beforeEach(() => {
  resetTestStorage();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetTestStorage();
});

describe("受保护消息的不可逆提交边界", () => {
  it("待发密文存在时拒绝重置，精确首帧和棘轮都保留", async () => {
    const pair = await makeE2eePair();
    vi.mocked(fetchPreKeyBundle).mockResolvedValue(pair.remoteBundle);
    const intent = pair.makeIntent("待发不能重新加密", "reset-pending");
    const payload = await prepareSend(intent);
    const session = await readSessionBytes(pair.alice, "bob");
    const outbox = await readRawRow(pair.alice, "outbox", "reset-pending");
    await expect(resetSession(pair.alice, "bob")).rejects.toMatchObject({ code: "conflict" });
    expect(await readSessionBytes(pair.alice, "bob")).toBe(session);
    expect(await readRawRow(pair.alice, "outbox", "reset-pending")).toEqual(outbox);
    expect(await prepareSend(intent)).toEqual(payload);
  });

  it("空出站队列允许重置传输会话，已认证本机正文保留", async () => {
    const pair = await makeE2eePair();
    const frame = pair.deliver(pair.firstCipher("重置不删历史"));
    await receive(pair.bob, frame);
    const message = await getMessage(pair.bob, frame.message_id);
    await resetSession(pair.bob, "alice");
    expect(await readSessionBytes(pair.bob, "alice")).toBeNull();
    expect(await getMessage(pair.bob, frame.message_id)).toEqual(message);
    expect(await receive(pair.bob, frame)).toMatchObject({ text: "重置不删历史" });
  });
  it("普通贴纸接收不把共享内容缓存绑定到单条消息生命周期", async () => {
    const pair = await makeE2eePair();
    const frame = pair.deliver({
      conversation_id: TEST_CONVERSATION_ID,
      client_msg_id: "sticker-cid",
      content: {
        type: "sticker",
        sticker_id: "shared-sticker",
        key: "shared-content-key",
        width: 64,
        height: 64,
      },
    });
    const message = await receive(pair.bob, frame);
    expect(message.sticker?.key).toBe("shared-content-key");
    const row = await readVaultRow<{ mediaKeys: string[] }>(pair.bob, {
      store: "messages",
      key: frame.message_id,
      index: { conversationId: frame.conversation_id, seq: frame.seq },
    });
    expect(row?.value.mediaKeys).toEqual([]);
  });
  it("重启重试保留精确首帧及可恢复正文，不再次推进发送链", async () => {
    const pair = await makeE2eePair();
    vi.mocked(fetchPreKeyBundle).mockResolvedValue(pair.remoteBundle);
    const intent = pair.makeIntent("离线可恢复正文", "client-first");
    const prepared = await prepareSend(intent);
    expect(prepared).toMatchObject({
      client_msg_id: "client-first",
      content: { type: "e2ee", identity_key: expect.any(String), n: 0 },
    });
    const before = await readSessionBytes(pair.alice, "bob");
    expect(before).not.toBeNull();
    const context = await reloadTestVault(pair.alice);
    expect(await prepareSend({ ...intent, context })).toEqual(prepared);
    expect(await readSessionBytes(context, "bob")).toBe(before);
    const stored = await readVaultRow<{ draft: ChatMessage; payload: unknown }>(context, {
      store: "outbox",
      key: "client-first",
      index: { createdAt: TEST_TIMESTAMP },
    });
    expect(stored?.value.draft.text).toBe("离线可恢复正文");
    expect(stored?.value.payload).toEqual(prepared);
    expect(JSON.stringify(await readRawRow(context, "outbox", "client-first"))).not.toContain(
      "离线可恢复正文",
    );
    expect(localStorage.length).toBe(0);
  });

  it("两个真实连接发送不同意图，各自取得唯一发送链序号", async () => {
    const pair = await makeE2eePair();
    const second = await makeTestVault({ userId: "alice", sessionId: "a" });
    vi.mocked(fetchPreKeyBundle).mockResolvedValue(pair.remoteBundle);
    const first = await prepareSend(pair.makeIntent("第一条", "client-a"));
    const next = await prepareSend({ ...pair.makeIntent("第二条", "client-b"), context: second });
    expect(first?.content).toMatchObject({ type: "e2ee", n: 0 });
    expect(next?.content).toMatchObject({ type: "e2ee", n: 1 });
    expect(await receive(pair.bob, pair.deliver(first, 1))).toMatchObject({ text: "第一条" });
    expect(await receive(pair.bob, pair.deliver(next, 2))).toMatchObject({ text: "第二条" });
  });

  it("outbox 写入失败时棘轮和预览都回滚，发送副作用不发生", async () => {
    const pair = await makeE2eePair();
    vi.mocked(fetchPreKeyBundle).mockResolvedValue(pair.remoteBundle);
    const before = await readRawRow(pair.alice, "conversations", TEST_CONVERSATION_ID);
    const restore = failStoreWrite("outbox", "client-abort");
    const sent: ClientFrames["message.send"][] = [];
    try {
      await expect(
        prepareSend(pair.makeIntent("不得发送", "client-abort")).then((payload) => {
          sent.push(payload);
        }),
      ).rejects.toMatchObject({ code: "quota" });
    } finally {
      restore();
    }
    expect(sent).toEqual([]);
    expect(await readSessionBytes(pair.alice, "bob")).toBeNull();
    expect(await readRawRow(pair.alice, "outbox", "client-abort")).toBeUndefined();
    expect(await readRawRow(pair.alice, "conversations", TEST_CONVERSATION_ID)).toEqual(before);
  });

  it("首条密文认证失败不提前消耗一次性预密钥", async () => {
    const pair = await makeE2eePair();
    const payload = pair.firstCipher("篡改不可消费");
    const content = payload.content as E2EEContent;
    const bad = pair.deliver({
      ...payload,
      content: { ...content, ciphertext: "A".repeat(content.ciphertext.length) },
    });
    const before = await readVaultRow(pair.bob, keyAddress("identity"));
    expect(await receive(pair.bob, bad)).toMatchObject({
      availability: "unavailable",
      text: undefined,
    });
    expect(await readVaultRow(pair.bob, keyAddress("identity"))).toEqual(before);
    expect(await readSessionBytes(pair.bob, "alice")).toBeNull();
  });

  it("重复接收同一首帧复用已认证正文，不再次消费 OTK 或推进棘轮", async () => {
    const pair = await makeE2eePair();
    const frame = pair.deliver(pair.firstCipher("只解一次"));
    const first = await receive(pair.bob, frame);
    expect(first).toMatchObject({ text: "只解一次", transport: "e2ee", availability: "decrypted" });
    const before = await readSessionBytes(pair.bob, "alice");
    const identity = await readVaultRow<{ oneTimePreKeys: unknown[] }>(
      pair.bob,
      keyAddress("identity"),
    );
    expect(identity?.value.oneTimePreKeys).toHaveLength(1);
    const context = await reloadTestVault(pair.bob);
    expect(await receive(context, frame)).toEqual(first);
    expect(await readSessionBytes(context, "alice")).toBe(before);
    expect((await readVaultRow(context, keyAddress("identity")))?.value).toEqual(identity?.value);
  });

  it("接收消息提交失败保留身份和 OTK，重新接收仍能读出同一正文", async () => {
    const pair = await makeE2eePair();
    const frame = pair.deliver(pair.firstCipher("接收回滚"));
    const identity = await readRawRow(pair.bob, "keys", "identity");
    const conversation = await readRawRow(pair.bob, "conversations", TEST_CONVERSATION_ID);
    const restore = failStoreWrite("messages", frame.message_id);
    try {
      await expect(Promise.resolve().then(() => receive(pair.bob, frame))).rejects.toMatchObject({
        code: "quota",
      });
    } finally {
      restore();
    }
    expect(await readRawRow(pair.bob, "keys", "identity")).toEqual(identity);
    expect(await readSessionBytes(pair.bob, "alice")).toBeNull();
    expect(await readRawRow(pair.bob, "messages", frame.message_id)).toBeUndefined();
    expect(await readRawRow(pair.bob, "conversations", TEST_CONVERSATION_ID)).toEqual(conversation);
    expect(await receive(pair.bob, frame)).toMatchObject({ text: "接收回滚" });
  });

  it("普通发送也保留受保护草稿，不因未开启传输加密返回空结果", async () => {
    const pair = await makeE2eePair();
    await withVaultWrite(pair.alice, async (lease) => {
      await commitVaultBatch(lease, [
        await prepareVaultWrite(pair.alice, keyAddress("enabled"), false, 1),
      ]);
    });
    const intent = pair.makeIntent("普通消息也需保护", "plain-client");
    expect(await prepareSend(intent)).toEqual(intent.payload);
    const row = await readVaultRow<{ draft: ChatMessage }>(pair.alice, {
      store: "outbox",
      key: "plain-client",
      index: { createdAt: TEST_TIMESTAMP },
    });
    expect(row?.value.draft.text).toBe("普通消息也需保护");
    expect(JSON.stringify(await readRawRow(pair.alice, "outbox", "plain-client"))).not.toContain(
      "普通消息也需保护",
    );
  });
});
