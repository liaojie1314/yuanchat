import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapMessage, type MessageDTO } from "../../api/chat";
import type { ChatMessage } from "../../store/messageStore";
import type { LocalMessageRow } from "../../localdb/types";
import type { RowAddress } from "../types";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import { makeTestVault, readRawRow, resetTestStorage } from "./fixtures";
import { mergeHistoryMessage as merge } from "../history";
import { makeE2eePair } from "./messagingFixtures";

beforeEach(resetTestStorage);
afterEach(resetTestStorage);

const original: ChatMessage = {
  id: "history-message",
  conversationId: "history-conversation",
  senderId: "alice",
  senderName: "Alice",
  kind: "text",
  isSelf: false,
  text: "已认证本机正文",
  time: "16:00",
  seq: 7,
  transport: "e2ee",
  availability: "decrypted",
};
const address: RowAddress = {
  store: "messages",
  key: original.id,
  index: { conversationId: original.conversationId, seq: 7 },
};

function encryptedDTO(content: object, patch: Partial<MessageDTO> = {}): MessageDTO {
  return {
    id: original.id,
    conversation_id: original.conversationId,
    sender_id: "alice",
    sender_nickname: "Alice",
    seq: 7,
    message_type: 7,
    content: JSON.stringify(content),
    status: 0,
    created_at: "2026-11-24T08:00:00Z",
    ...patch,
  };
}

describe("加密历史的结构化投影与正文保护", () => {
  it("REST 密文保留原载荷与不可用标记，不把翻译提示写进正文", async () => {
    const pair = await makeE2eePair();
    const payload = pair.firstCipher("服务端只有密文");
    const mapped = mapMessage(encryptedDTO(payload.content), "bob") as ChatMessage;
    expect(mapped).toMatchObject({ transport: "e2ee", availability: "unavailable" });
    expect(mapped.text).toBeUndefined();
    expect(mapped.encryptedContent).toEqual(payload.content);
  });

  it("撤回的加密历史不保留可显示正文或可重解的旧密文", async () => {
    const pair = await makeE2eePair();
    const payload = pair.firstCipher("撤回后不可恢复");
    const mapped = mapMessage(encryptedDTO(payload.content, { status: 2 }), "bob") as ChatMessage;
    expect(mapped.recalled).toBe(true);
    expect(mapped.text).toBeUndefined();
    expect(mapped.encryptedContent).toBeUndefined();
  });

  it("相同来源的历史占位更新合法元数据，同时保留认证正文和密封存储", async () => {
    const ctx = await makeTestVault();
    const stored: LocalMessageRow = {
      id: original.id,
      conversationId: original.conversationId,
      seq: 7,
      dto: original,
      mediaKeys: [],
    };
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [await prepareVaultWrite(ctx, address, stored, null)]),
    );
    const incoming: ChatMessage = {
      ...original,
      text: undefined,
      senderName: "新昵称",
      status: "read",
      availability: "unavailable",
    };
    const current = await readVaultRow<LocalMessageRow>(ctx, address);
    const merged = await merge(current!.value.dto as ChatMessage, incoming, 0);
    expect(merged).toMatchObject({
      text: "已认证本机正文",
      senderName: "新昵称",
      status: "read",
      transport: "e2ee",
      availability: "decrypted",
    });
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [
        await prepareVaultWrite(ctx, address, { ...stored, dto: merged }, current!.revision),
      ]),
    );
    expect(
      ((await readVaultRow<LocalMessageRow>(ctx, address))?.value.dto as ChatMessage).text,
    ).toBe("已认证本机正文");
    expect(JSON.stringify(await readRawRow(ctx, "messages", original.id))).not.toContain(
      "已认证本机正文",
    );
  });

  it.each([
    { id: "another-message" },
    { conversationId: "another-conversation" },
    { seq: 8 },
    { senderId: "mallory" },
  ])("来源字段不一致时不借用其他消息的可读正文：%o", async (patch) => {
    const incoming: ChatMessage = {
      ...original,
      ...patch,
      text: undefined,
      availability: "unavailable",
    };
    const result = await merge(original, incoming, 0);
    expect(result?.text).toBeUndefined();
    expect(result?.availability).toBe("unavailable");
  });

  it("迁入的旧可读文本按来源匹配保护，不通过语言提示猜测来源", async () => {
    const legacy: ChatMessage = {
      ...original,
      text: "迁入的旧正文",
      transport: "legacy-unknown",
      availability: undefined,
    };
    const result = await merge(
      legacy,
      {
        ...original,
        text: undefined,
        availability: "unavailable",
      } as ChatMessage,
      0,
    );
    expect(result?.text).toBe("迁入的旧正文");
    expect(result?.availability).toBe("decrypted");
  });

  it("清空水位优先于已认证正文，重复历史不能重新写回被清消息", async () => {
    expect(await merge(original, original, 7)).toBeNull();
    expect(await merge(original, original, 6)).toMatchObject({ text: "已认证本机正文" });
  });

  it("撤回终态优先于后来的旧历史，不复活已撤销的正文", async () => {
    const recalled: ChatMessage = {
      ...original,
      recalled: true,
      text: undefined,
      availability: "unavailable",
    };
    expect(await merge(original, recalled, 0)).toMatchObject({ recalled: true, text: undefined });
    expect(await merge(recalled, original, 0)).toMatchObject({ recalled: true, text: undefined });
  });

  it("撤回投影剥除媒体和引用快照，纯合并入口也不保留旧内容", () => {
    const media: ChatMessage = {
      ...original,
      image: { key: "image-key", width: 64, height: 64 },
      quote: { messageId: "quoted", senderName: "Alice", excerpt: "引用正文" },
    };
    const result = merge(media, { ...media, recalled: true }, 0)!;
    expect(result.image).toBeUndefined();
    expect(result.quote).toBeUndefined();
    expect(result.text).toBeUndefined();
    expect(merge(result, media, 0)?.image).toBeUndefined();
  });
});
