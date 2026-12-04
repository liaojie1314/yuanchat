import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { makeTestVault, resetTestStorage, makeTestRuntime, TEST_PASSWORD } from "./fixtures";
import { makeE2eePair, TEST_CONVERSATION_ID } from "./messagingFixtures";
import { decryptFrom } from "../../crypto/e2eeManager";
import {
  localRowOf,
  noteIncoming,
  persistMessages,
  persistHistoryPage,
  reconcileConversation,
} from "../../store/messageLocalSync";
import { getConversation } from "../../localdb/conversations";
import {
  getMessage,
  getRetentionFloor,
  pruneConversation,
  putMessages,
  RETENTION_PER_CONV,
} from "../../localdb/messages";
import { putMedia, readMediaBlob } from "../../localdb/media";
import { defaultVaultRuntime } from "../runtime";
import type { VaultContext } from "../types";
import { resolveObjectUrl, getDownloadUrl, clearFileCaches } from "../../api/files";
import * as chatApi from "../../api/chat";
import { replayRecall } from "../../store/messageLocalSync";
import { useMessageStore, type ChatMessage } from "../../store/messageStore";
import { loadKeyMaterial } from "../../crypto/keyStore";
import { readSessionBytes } from "./messagingFixtures";
import * as client from "../../api/client";

it.each([false, true])(
  "revocation invalidates an in-flight fetch even before a cache manifest exists, other connection=%s",
  async (fromOther) => {
    const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
    const first = {
      ...msg("m1", 1),
      kind: "image" as const,
      image: { key: "uncached-key", width: 1, height: 1 },
    };
    await persistMessages(ctx, "conv", [first]);
    let resolve!: (value: ArrayBuffer) => void;
    const bytes = new Promise<ArrayBuffer>((done) => {
      resolve = done;
    });
    const sign = vi
      .spyOn(client, "apiGet")
      .mockResolvedValue({ url: "https://private.invalid/uncached", expires_in: 900 });
    const fetcher = vi.fn(async () => ({
      ok: true,
      arrayBuffer: () => bytes,
      headers: new Headers({ "content-type": "image/png" }),
    }));
    vi.stubGlobal("fetch", fetcher);
    const pending = resolveObjectUrl("uncached-key");
    const rejected = expect(pending).rejects.toMatchObject({ code: "stale" });
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      const actor = fromOther
        ? await makeTestVault({ userId: ctx.userId, sessionId: ctx.sessionId })
        : ctx;
      await replayRecall(actor, "m1");
      resolve(new Uint8Array([1, 2, 3]).buffer);
      await rejected;
      expect(await readMediaBlob(ctx, "uncached-key")).toBeNull();
    } finally {
      resolve(new Uint8Array([1, 2, 3]).buffer);
      sign.mockRestore();
    }
  },
);

it("another connection revoking the final reference cannot leave this window's blob readable", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  const first = {
    ...msg("m1", 1),
    kind: "image" as const,
    image: { key: "remote-revoke", width: 1, height: 1 },
  };
  await persistMessages(ctx, "conv", [first]);
  await putMedia(ctx, "remote-revoke", new Uint8Array([1, 2, 3]).buffer, "image/png");
  await resolveObjectUrl("remote-revoke");
  const other = await makeTestVault({ userId: ctx.userId, sessionId: ctx.sessionId });
  await replayRecall(other, "m1");
  await expect(resolveObjectUrl("remote-revoke")).rejects.toMatchObject({ code: "stale" });
  const api = vi
    .spyOn(client, "apiGet")
    .mockResolvedValue({ url: "https://private.invalid/new-authorized-source", expires_in: 900 });
  try {
    await expect(getDownloadUrl("remote-revoke")).resolves.toBe(
      "https://private.invalid/new-authorized-source",
    );
  } finally {
    api.mockRestore();
  }
});
beforeEach(() => {
  defaultVaultRuntime.close();
  clearFileCaches();
  resetTestStorage();
});
afterEach(() => {
  defaultVaultRuntime.close();
  clearFileCaches();
  resetTestStorage();
});
const msg = (id: string, seq: number): ChatMessage => ({
  id,
  seq,
  conversationId: "conv",
  senderId: "bob",
  kind: "text",
  isSelf: false,
  text: "saved",
  time: "16:00",
  transport: "plain",
  availability: "decrypted",
});
/** 批量准备已确认的加密历史，单条重放仍经过真实的历史合并入口。 */
async function seedRetentionHistory(ctx: VaultContext, conversationId: string): Promise<void> {
  const rows = Array.from({ length: RETENTION_PER_CONV + 1 }, (_, i) =>
    localRowOf({ ...msg(`m${i + 1}`, i + 1), conversationId }),
  );
  await putMessages(ctx, rows);
}
it("failed encrypted receive must keep the contiguous watermark", async () => {
  const pair = await makeE2eePair();
  const payload = pair.firstCipher("must not be acknowledged");
  if (payload.content.type !== "e2ee") throw new Error();
  payload.content.ciphertext = "A".repeat(payload.content.ciphertext.length - 2) + "==";
  const frame = pair.deliver(payload);
  const projected = await decryptFrom(pair.bob, frame);
  expect(projected.availability).toBe("unavailable");
  expect((await getConversation(pair.bob, TEST_CONVERSATION_ID))!.maxSeq).toBe(0);
  // This is the actual second call in the production message.receive handler.
  await noteIncoming(pair.bob, frame.conversation_id, frame.seq);
  expect((await getConversation(pair.bob, TEST_CONVERSATION_ID))!.maxSeq).toBe(0);
});
it("late realtime replay must not recreate a retention-evicted row", async () => {
  const ctx = await makeTestVault();
  await seedRetentionHistory(ctx, "conv");
  expect(await pruneConversation(ctx, "conv")).toBe(1);
  expect(await getMessage(ctx, "m1")).toBeNull();
  await decryptFrom(ctx, {
    message_id: "m1",
    conversation_id: "conv",
    sender_id: "bob",
    sender_nickname: "Bob",
    content: { type: "text", text: "saved" },
    seq: 1,
    timestamp: Date.now(),
  });
  expect(await getMessage(ctx, "m1")).toBeNull();
});
it("recall plus new visible reference in the same commit must retain media", async () => {
  const ctx = await makeTestVault();
  const first = {
    ...msg("m1", 1),
    kind: "image" as const,
    image: { key: "shared-key", width: 1, height: 1 },
  };
  await persistMessages(ctx, "conv", [first]);
  await putMedia(ctx, "shared-key", new Uint8Array([1, 2, 3]).buffer, "image/png");
  await persistMessages(ctx, "conv", [
    { ...first, recalled: true },
    { ...first, id: "m2", seq: 2 },
  ]);
  expect((await getMessage(ctx, "m2"))!.mediaKeys).toEqual(["shared-key"]);
  expect(await readMediaBlob(ctx, "shared-key")).not.toBeNull();
});
it("URL cache reuse must authenticate a cross-context durable lock", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  await putMedia(ctx, "shared-key", new Uint8Array([1, 2, 3]).buffer, "image/png");
  const url = await resolveObjectUrl("shared-key");
  expect(url.startsWith("blob:")).toBe(true);
  const other = makeTestRuntime();
  expect(await other.openVaultSession(ctx, ctx.sessionId, TEST_PASSWORD)).toBe("ready");
  await other.lockVault();
  await expect(resolveObjectUrl("shared-key")).rejects.toMatchObject({ code: "stale" });
});

it("incremental reconcile must decrypt fresh unconsumed E2EE frames", async () => {
  const pair = await makeE2eePair();
  const frame = pair.deliver(pair.firstCipher("fresh missed ciphertext"));
  const mapped = chatApi.mapMessage(
    {
      id: frame.message_id,
      conversation_id: frame.conversation_id,
      sender_id: frame.sender_id,
      sender_nickname: frame.sender_nickname,
      seq: frame.seq,
      message_type: 7,
      content: JSON.stringify(frame.content),
      status: 0,
      created_at: new Date(frame.timestamp).toISOString(),
    },
    pair.bob.userId,
  );
  mapped.quote = { messageId: "quoted-message", senderName: "Alice", excerpt: "valid REST quote" };
  const spy = vi
    .spyOn(chatApi, "fetchMessagesAfter")
    .mockResolvedValue({ messages: [mapped], hasMore: false });
  try {
    const collected = await reconcileConversation(pair.bob, frame.conversation_id, pair.bob.userId);
    expect(collected[0]).toMatchObject({
      availability: "decrypted",
      text: "fresh missed ciphertext",
    });
    expect(collected[0].quote).toEqual(mapped.quote);
  } finally {
    spy.mockRestore();
  }
});
it("realtime encrypted replay must preserve matching readable migrated legacy text", async () => {
  const pair = await makeE2eePair();
  const frame = pair.deliver(pair.firstCipher("ciphertext was consumed before migration"));
  if (frame.content.type !== "e2ee" || !frame.content.ciphertext) throw new Error();
  frame.content.ciphertext = "A".repeat(frame.content.ciphertext.length - 2) + "==";
  const local = {
    ...msg(frame.message_id, frame.seq),
    conversationId: frame.conversation_id,
    senderId: "alice",
    text: "migrated readable text",
    transport: "legacy-unknown" as const,
    availability: undefined,
  };
  await putMessages(pair.bob, [
    {
      id: local.id,
      conversationId: local.conversationId,
      seq: local.seq!,
      dto: local,
      mediaKeys: [],
      protectionOrigin: "legacy-unknown",
    },
  ]);
  const received = await decryptFrom(pair.bob, frame);
  expect(received.text).toBe("migrated readable text");
  expect((await getMessage(pair.bob, local.id))!.dto).toMatchObject({
    text: "migrated readable text",
  });
});

it("recall must invalidate a private URL with no remaining visible references", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  const first = {
    ...msg("m1", 1),
    kind: "image" as const,
    image: { key: "only-key", width: 1, height: 1 },
  };
  await persistMessages(ctx, "conv", [first]);
  await putMedia(ctx, "only-key", new Uint8Array([1, 2, 3]).buffer, "image/png");
  await resolveObjectUrl("only-key");
  await replayRecall(ctx, "m1");
  expect(await readMediaBlob(ctx, "only-key")).toBeNull();
  await expect(resolveObjectUrl("only-key")).rejects.toBeDefined();
});

// 保留完整留存窗口的加密数据，并通过两次真实清理验证显式回读。
it("explicit old server plaintext remains authorized after retention, while automatic replay is blocked", async () => {
  const ctx = await makeTestVault();
  await seedRetentionHistory(ctx, "conv");
  await pruneConversation(ctx, "conv");
  expect(await getRetentionFloor(ctx, "conv")).toBe(1);
  await persistMessages(ctx, "conv", [msg("m1", 1)]);
  expect(await getMessage(ctx, "m1")).toBeNull();
  expect(await persistHistoryPage(ctx, "conv", [msg("m1", 1)], "explicit")).toMatchObject([
    { id: "m1", text: "saved" },
  ]);
  expect(await getMessage(ctx, "m1")).not.toBeNull();
  await pruneConversation(ctx, "conv");
  expect(await getMessage(ctx, "m1")).toBeNull();
}, 15_000);
it("retention suppresses even a fresh decryptable old frame without consuming OTK", async () => {
  const pair = await makeE2eePair();
  await seedRetentionHistory(pair.bob, TEST_CONVERSATION_ID);
  await pruneConversation(pair.bob, TEST_CONVERSATION_ID);
  const before = await loadKeyMaterial(pair.bob);
  const frame = pair.deliver(pair.firstCipher("old fresh encrypted frame"));
  const mapped = chatApi.mapMessage(
    {
      id: frame.message_id,
      conversation_id: frame.conversation_id,
      sender_id: frame.sender_id,
      sender_nickname: frame.sender_nickname,
      seq: frame.seq,
      message_type: 7,
      content: JSON.stringify(frame.content),
      status: 0,
      created_at: new Date(frame.timestamp).toISOString(),
    },
    pair.bob.userId,
  );
  expect(await persistHistoryPage(pair.bob, frame.conversation_id, [mapped], "explicit")).toEqual(
    [],
  );
  expect(await getMessage(pair.bob, frame.message_id)).toBeNull();
  expect(await loadKeyMaterial(pair.bob)).toEqual(before);
  expect(await readSessionBytes(pair.bob, "alice")).toBeNull();
});
it("incremental reconcile publishes the committed plaintext into an already opened current timeline", async () => {
  const pair = await makeE2eePair();
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId: "bob", sessionId: "b" });
  const frame = pair.deliver(pair.firstCipher("visible recovered plaintext"));
  const mapped = chatApi.mapMessage(
    {
      id: frame.message_id,
      conversation_id: frame.conversation_id,
      sender_id: frame.sender_id,
      sender_nickname: frame.sender_nickname,
      seq: frame.seq,
      message_type: 7,
      content: JSON.stringify(frame.content),
      status: 0,
      created_at: new Date(frame.timestamp).toISOString(),
    },
    ctx.userId,
  );
  useMessageStore.setState({ messagesByConv: { [frame.conversation_id]: [mapped] } });
  const spy = vi
    .spyOn(chatApi, "fetchMessagesAfter")
    .mockResolvedValue({ messages: [mapped], hasMore: false });
  try {
    await reconcileConversation(ctx, frame.conversation_id, ctx.userId);
    expect(useMessageStore.getState().messagesByConv[frame.conversation_id]).toMatchObject([
      { text: "visible recovered plaintext", availability: "decrypted" },
    ]);
  } finally {
    spy.mockRestore();
  }
});
it("a still-visible forwarded reference preserves its cached blob after another reference is recalled", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  const first = {
    ...msg("m1", 1),
    kind: "image" as const,
    image: { key: "forward-key", width: 1, height: 1 },
  };
  await persistMessages(ctx, "conv", [first, { ...first, id: "m2", seq: 2 }]);
  await putMedia(ctx, "forward-key", new Uint8Array([1, 2, 3]).buffer, "image/png");
  const url = await resolveObjectUrl("forward-key");
  await replayRecall(ctx, "m1");
  expect(await resolveObjectUrl("forward-key")).toBe(url);
  expect(await readMediaBlob(ctx, "forward-key")).not.toBeNull();
});
it("a signed URL resolving after its final visible reference is revoked cannot refill the cache", async () => {
  const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
  const first = {
    ...msg("m1", 1),
    kind: "image" as const,
    image: { key: "late-key", width: 1, height: 1 },
  };
  await persistMessages(ctx, "conv", [first]);
  await putMedia(ctx, "late-key", new Uint8Array([1, 2, 3]).buffer, "image/png");
  let resolve!: (value: { url: string; expires_in: number }) => void;
  const request = new Promise<{ url: string; expires_in: number }>((done) => {
    resolve = done;
  });
  const spy = vi.spyOn(client, "apiGet").mockReturnValue(request);
  const pending = getDownloadUrl("late-key");
  const rejected = expect(pending).rejects.toMatchObject({ code: "stale" });
  try {
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await replayRecall(ctx, "m1");
    resolve({ url: "https://private.invalid/old", expires_in: 900 });
    await rejected;
    spy.mockRejectedValue(new Error("access revoked"));
    await expect(getDownloadUrl("late-key")).rejects.toThrow("access revoked");
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    resolve({ url: "https://private.invalid/old", expires_in: 900 });
    spy.mockRestore();
  }
});
