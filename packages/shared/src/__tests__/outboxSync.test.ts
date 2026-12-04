import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueOutbox, listOutbox, getMessage, OUTBOX_EXPIRE_MS } from "../localdb";
import {
  enqueueSend,
  settleSend,
  flushOutbox,
  restoreOutbox,
  stageOutboxFile,
  readStagedOutboxFile,
  drainOutboxFileCleanup,
  sniffImageMime,
} from "../store/outboxSync";
import { getNativeVaultProvider, setNativeVaultProvider } from "../vault/nativeProvider";
import { setVaultFileStorage } from "../vault/chunks";
import { readVaultRow } from "../vault/writer";
import type { VaultContext, VaultFileStorage } from "../vault/types";
import type { ChatMessage } from "../store/messageStore";
import {
  makeTestVault,
  makeTestRuntime,
  resetTestStorage,
  readRawRow,
  deferred,
} from "../vault/__tests__/fixtures";
import { failStoreWrite } from "../vault/__tests__/messagingFixtures";
import { replayRecall, replayClear } from "../store/messageLocalSync";

let ctx: VaultContext;
let createdAtBase: number;
const CONV = "c1";
const meta = (id: string) => ({ store: "meta" as const, key: `outbox-file:${id}`, index: {} });
/** 真实草稿/确认投影，不用空对象冒充发送帧。 */
function message(id: string, seq?: number): ChatMessage {
  return {
    id,
    clientMsgId: id,
    conversationId: CONV,
    senderId: "alice",
    kind: "text",
    isSelf: true,
    text: id,
    time: "10:00",
    seq,
    status: seq ? "sent" : "failed",
    createdAtMs: Date.now(),
  };
}
/** 预置精确待发帧，测试flush/ACK不依赖密钥与发送算法。 */
async function queued(
  id: string,
  createdAt = Date.now(),
  payload: unknown = { client_msg_id: id },
): Promise<void> {
  if (createdAt < 1_000) createdAt += createdAtBase;
  await enqueueOutbox(ctx, {
    clientMsgId: id,
    conversationId: CONV,
    payload,
    draft: message(id),
    createdAt,
    status: "pending",
    attempts: 0,
  });
}

beforeEach(async () => {
  resetTestStorage();
  setNativeVaultProvider(null);
  setVaultFileStorage(null);
  ctx = await makeTestVault();
  createdAtBase = Date.now();
});
afterEach(() => {
  setNativeVaultProvider(null);
  setVaultFileStorage(null);
  resetTestStorage();
  vi.restoreAllMocks();
});

describe("受保护发送与确认", () => {
  it("ACK已提交后迟到enqueue不能重建同CID队列", async () => {
    const draft = message("late-enqueue");
    const intent = {
      context: ctx,
      draft,
      payload: {
        client_msg_id: draft.id,
        conversation_id: CONV,
        content: { type: "text" as const, text: draft.text! },
      },
    };
    await enqueueSend(intent);
    await settleSend(ctx, draft.id, { ...message("confirmed", 1), clientMsgId: draft.id });
    await enqueueSend(intent);
    expect(await listOutbox(ctx)).toEqual([]);
    expect((await getMessage(ctx, "confirmed"))?.dto).toMatchObject({ clientMsgId: draft.id });
  });
  it("撤回墓碑保留ACK屏障，清空淘汰消息时同步回收屏障", async () => {
    const draft = message("ack-recalled");
    const intent = {
      context: ctx,
      draft,
      payload: {
        client_msg_id: draft.id,
        conversation_id: CONV,
        content: { type: "text" as const, text: draft.text! },
      },
    };
    await enqueueSend(intent);
    await settleSend(ctx, draft.id, { ...message("confirmed", 1), clientMsgId: draft.id });
    await replayRecall(ctx, "confirmed");
    await enqueueSend(intent);
    expect(await listOutbox(ctx)).toEqual([]);
    const address = { store: "meta" as const, key: `acknowledged:${draft.id}`, index: {} };
    expect(await readVaultRow(ctx, address)).not.toBeNull();
    await replayClear(ctx, CONV);
    expect(await readVaultRow(ctx, address)).toBeNull();
  });
  it("普通文本enqueue委托真实原子发送入口，重试仍取得相同已存帧", async () => {
    const draft = { ...message("plain"), text: "正文" };
    const payload = {
      conversation_id: CONV,
      client_msg_id: "plain",
      content: { type: "text" as const, text: "正文" },
    };
    const intent = { context: ctx, draft, payload };
    expect(await enqueueSend(intent)).toEqual(payload);
    expect(await enqueueSend(intent)).toEqual(payload);
    expect((await listOutbox(ctx))[0].draft).toMatchObject({ text: "正文" });
    expect(JSON.stringify(await readRawRow(ctx, "outbox", "plain"))).not.toContain("正文");
  });
  it("ACK同批出队与写确认正文，重复回调不丢内容", async () => {
    await queued("cid");
    await settleSend(ctx, "cid", {
      ...message("server-id", 1),
      clientMsgId: "cid",
      text: undefined,
    });
    expect(await listOutbox(ctx)).toEqual([]);
    expect((await getMessage(ctx, "server-id"))?.dto).toMatchObject({ text: "cid", seq: 1 });
    await settleSend(ctx, "cid", {
      ...message("server-id", 1),
      clientMsgId: "cid",
      text: undefined,
    });
    expect((await getMessage(ctx, "server-id"))?.dto).toMatchObject({ text: "cid" });
  });
  it("确认写入失败保留原outbox，不能只出队丢正文", async () => {
    await queued("cid");
    const original = await readRawRow(ctx, "outbox", "cid");
    const restore = failStoreWrite("messages", "server");
    try {
      await expect(settleSend(ctx, "cid", message("server", 1))).rejects.toMatchObject({
        code: "quota",
      });
    } finally {
      restore();
    }
    expect(await readRawRow(ctx, "outbox", "cid")).toEqual(original);
    expect(await getMessage(ctx, "server")).toBeNull();
  });
  it("捕获的旧同账号ctx不能用迟到ACK污染新session", async () => {
    const runtime = makeTestRuntime();
    const old = await makeTestVault({ runtime, sessionId: "old" });
    await enqueueOutbox(old, {
      clientMsgId: "late",
      conversationId: CONV,
      payload: {},
      draft: message("late"),
      createdAt: Date.now(),
      status: "pending",
      attempts: 0,
    });
    const fresh = await makeTestVault({ runtime, sessionId: "new" });
    await enqueueOutbox(fresh, {
      clientMsgId: "sentinel",
      conversationId: CONV,
      payload: {},
      createdAt: Date.now(),
      status: "pending",
      attempts: 0,
    });
    await expect(settleSend(old, "late", message("server", 1))).rejects.toMatchObject({
      code: "stale",
    });
    expect((await listOutbox(fresh)).map((r) => r.clientMsgId)).toEqual(["sentinel"]);
    expect(await getMessage(fresh, "server")).toBeNull();
  });
  it("冷启动从认证draft恢复正文，不从e2ee密文伪造空气泡", async () => {
    await queued("cipher", 1, { content: { type: "e2ee", ciphertext: "secret-cipher" } });
    expect(await restoreOutbox(ctx)).toMatchObject([
      { text: "cipher", status: "failed", clientMsgId: "cipher" },
    ]);
  });
});

describe("fenced串行重发", () => {
  it("按创建时间逐条发送已存payload，发送前已持久领取", async () => {
    await queued("b", 2);
    await queued("a", 1);
    const order: string[] = [];
    expect(
      await flushOutbox(ctx, (p) => {
        order.push((p as { client_msg_id: string }).client_msg_id);
        return true;
      }),
    ).toEqual({ sent: 2, left: 0 });
    expect(order).toEqual(["a", "b"]);
    expect((await listOutbox(ctx)).map((r) => r.status)).toEqual(["sending", "sending"]);
  });
  it("第二个真实连接不重发尚未过期的领取行，过期后只重发同帧", async () => {
    await queued("id");
    const second = await makeTestVault();
    const sent = vi.fn(() => true);
    await flushOutbox(ctx, sent);
    expect(await flushOutbox(second, sent)).toEqual({ sent: 0, left: 1 });
    expect(sent).toHaveBeenCalledTimes(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 15_001);
    expect(await flushOutbox(second, sent)).toEqual({ sent: 1, left: 0 });
    expect(sent).toHaveBeenNthCalledWith(2, { client_msg_id: "id" });
  });
  it("发送失败立刻停止，失败领取可在下一轮重试", async () => {
    await queued("a", 1);
    await queued("b", 2);
    await queued("c", 3);
    const send = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await flushOutbox(ctx, send)).toEqual({ sent: 1, left: 2 });
    expect(send).toHaveBeenCalledTimes(2);
    expect((await listOutbox(ctx)).map((r) => [r.clientMsgId, r.status])).toEqual([
      ["a", "sending"],
      ["b", "failed"],
      ["c", "pending"],
    ]);
  });
  it("过期与payload null草稿不自动发送", async () => {
    await queued("expired", Date.now() - OUTBOX_EXPIRE_MS - 1);
    await queued("upload", Date.now(), null);
    const send = vi.fn(() => true);
    expect(await flushOutbox(ctx, send)).toEqual({ sent: 0, left: 0 });
    expect(send).not.toHaveBeenCalled();
  });
  it("领取提交失败禁止网络副作用", async () => {
    await queued("id");
    const restore = failStoreWrite("outbox", "id");
    const send = vi.fn(() => true);
    try {
      await expect(flushOutbox(ctx, send)).rejects.toMatchObject({ code: "quota" });
    } finally {
      restore();
    }
    expect(send).not.toHaveBeenCalled();
  });
});

/** 原生存储fake只接收密文，真正的分块加解密由业务实现完成。 */
function nativeFiles() {
  const disk = new Map<string, Uint8Array>();
  let failRemove = false;
  const key = (file: { fileId: string; generation: string }, index: number | string) =>
    `${file.fileId}:${file.generation}:${index}`;
  const storage: VaultFileStorage = {
    create: vi.fn(async () => undefined),
    write: vi.fn(async (_ref, file, index, bytes) => {
      disk.set(key(file, index), bytes.slice());
    }),
    finish: vi.fn(async (_ref, file, bytes) => {
      disk.set(key(file, "manifest"), bytes.slice());
    }),
    read: vi.fn(async (_ref, file, index) => {
      const bytes = disk.get(key(file, index));
      if (!bytes) throw new Error("missing");
      return bytes.slice();
    }),
    readManifest: vi.fn(async (_ref, file) => {
      const bytes = disk.get(key(file, "manifest"));
      if (!bytes) throw new Error("missing");
      return bytes.slice();
    }),
    remove: vi.fn(async (_ref, file) => {
      if (failRemove) throw new Error("busy");
      for (const id of disk.keys())
        if (id.startsWith(`${file.fileId}:${file.generation}:`)) disk.delete(id);
    }),
  };
  setNativeVaultProvider({ create: vi.fn(), unlock: vi.fn() });
  setVaultFileStorage(storage);
  return {
    disk,
    storage,
    setFailRemove: (value: boolean) => {
      failRemove = value;
    },
  };
}
function attachment(id: string): ChatMessage {
  return {
    ...message(id),
    kind: "file",
    uploadMimeType: "application/pdf",
    file: { name: "报告.pdf", ext: "PDF", size: "3 B", localUrl: "blob:old" },
  };
}

describe("原生附件密封提交", () => {
  it("create前已有sealed writing意图，ready和draft同批且不落原文件名/明文字节", async () => {
    const { disk, storage } = nativeFiles();
    vi.mocked(storage.create).mockImplementationOnce(async () => {
      expect((await readVaultRow<{ state: string }>(ctx, meta("file")))?.value.state).toBe(
        "writing",
      );
      expect(await listOutbox(ctx)).toEqual([]);
    });
    const bytes = new Uint8Array([7, 8, 9]);
    await stageOutboxFile(ctx, "file", bytes, "报告.pdf", "application/pdf", attachment("file"));
    expect((await readVaultRow<{ state: string }>(ctx, meta("file")))?.value.state).toBe("ready");
    expect((await listOutbox(ctx))[0]).toMatchObject({
      payload: null,
      draft: {
        file: { name: "报告.pdf" },
        uploadMimeType: "application/pdf",
        vaultFile: expect.any(Object),
      },
    });
    expect(JSON.stringify(await readRawRow(ctx, "meta", "outbox-file:file"))).not.toContain(
      "报告.pdf",
    );
    expect([...disk.keys()].every((k) => !k.includes("报告"))).toBe(true);
    expect(await readStagedOutboxFile(ctx, "file", "报告.pdf")).toEqual(bytes);
  });
  it("坏分块认证失败，禁止交付任何部分字节或读旧平铺文件", async () => {
    const { disk } = nativeFiles();
    await stageOutboxFile(
      ctx,
      "file",
      new Uint8Array([7, 8, 9]),
      "报告.pdf",
      "application/pdf",
      attachment("file"),
    );
    const chunk = [...disk.entries()].find(([key]) => key.endsWith(":0"))![1];
    chunk[chunk.length - 1] ^= 1;
    await expect(readStagedOutboxFile(ctx, "file", "报告.pdf")).rejects.toMatchObject({
      code: "corrupt",
    });
  });
  it("ready提交失败不发布可恢复草稿，遗留writing可清理", async () => {
    const { disk } = nativeFiles();
    const restore = failStoreWrite("outbox", "file");
    try {
      await expect(
        stageOutboxFile(
          ctx,
          "file",
          new Uint8Array([1]),
          "报告.pdf",
          "application/pdf",
          attachment("file"),
        ),
      ).rejects.toMatchObject({ code: "quota" });
    } finally {
      restore();
    }
    expect(await listOutbox(ctx)).toEqual([]);
    expect((await readVaultRow<{ state: string }>(ctx, meta("file")))?.value.state).toBe("writing");
    expect(await drainOutboxFileCleanup(ctx)).toBe(1);
    expect(disk.size).toBe(0);
  });
  it("ACK清理失败保留journal，重试清理只删自有代次", async () => {
    const { disk, setFailRemove } = nativeFiles();
    await stageOutboxFile(
      ctx,
      "file",
      new Uint8Array([1]),
      "报告.pdf",
      "application/pdf",
      attachment("file"),
    );
    setFailRemove(true);
    await settleSend(ctx, "file", { ...attachment("server"), seq: 1, clientMsgId: "file" });
    expect(await listOutbox(ctx)).toEqual([]);
    expect((await readVaultRow<{ state: string }>(ctx, meta("file")))?.value.state).toBe("cleanup");
    setFailRemove(false);
    expect(await drainOutboxFileCleanup(ctx)).toBe(1);
    expect(disk.size).toBe(0);
  });
  it("锁定中断写盘，不能发布ready草稿", async () => {
    const runtime = makeTestRuntime();
    ctx = await makeTestVault({ runtime });
    const { storage } = nativeFiles();
    const entered = deferred();
    const resume = deferred();
    vi.mocked(storage.write).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
    });
    const stage = stageOutboxFile(
      ctx,
      "file",
      new Uint8Array([1]),
      "报告.pdf",
      "application/pdf",
      attachment("file"),
    );
    const result = expect(stage).rejects.toMatchObject({ code: "stale" });
    await entered.promise;
    await runtime.lockVault();
    resume.resolve();
    await result;
  });
  it("Web附件保持内存来源，locked/stale仍报错不跳过保险库检查", async () => {
    expect(getNativeVaultProvider()).toBeNull();
    await stageOutboxFile(
      ctx,
      "file",
      new Uint8Array([1]),
      "报告.pdf",
      "application/pdf",
      attachment("file"),
    );
    expect(await listOutbox(ctx)).toEqual([]);
    await expect(readStagedOutboxFile(ctx, "file", "报告.pdf")).rejects.toMatchObject({
      code: "unavailable",
    });
  });
  it("图片MIME魔数兼容既有格式", () => {
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png");
    expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBe("image/gif");
  });
});
