import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  initLocalStore,
  closeLocalStore,
  putConversations,
  getConversation,
  putMessages,
  getMessage,
  putMedia,
  getMedia,
  listMessagesDesc,
  mediaBytesTotal,
  RETENTION_PER_CONV,
} from "../localdb";
import {
  replayRecall,
  replayEdit,
  replayClear,
  pruneOnLeave,
  localRowOf,
  reconcileConversation,
} from "../store/messageLocalSync";
import { openStoreFixture, closeStoreFixture } from "../vault/__tests__/storeFixtures";
import { defaultVaultRuntime } from "../vault/runtime";
import { readRawRow } from "../vault/__tests__/fixtures";
import type { VaultContext } from "../vault/types";
import type { ChatMessage } from "../store/messageStore";

const CONV = "c1";
let ctx: VaultContext;

const fetchAfter = vi.hoisted(() => vi.fn());
vi.mock("../api/chat", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return { ...real, fetchMessagesAfter: fetchAfter };
});

function text(seq: number, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m" + seq,
    conversationId: CONV,
    kind: "text",
    isSelf: false,
    senderId: "peer",
    text: "t" + seq,
    time: "10:00",
    seq,
    status: "sent",
    ...over,
  } as ChatMessage;
}

/** 落一行会话投影 */
async function seedConv(maxSeq = 0): Promise<void> {
  await putConversations(ctx, [
    {
      id: CONV,
      dto: { id: CONV, type: "private", name: "test", unreadCount: 0, isMuted: false },
      maxSeq,
      clearedBeforeSeq: 0,
      updatedAt: 1,
    },
  ]);
}

beforeEach(async () => {
  fetchAfter.mockReset();
  ctx = await openStoreFixture([CONV]);
  await initLocalStore(ctx);
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeLocalStore();
  closeStoreFixture();
});

describe("replayRecall —— 撤回即访问撤销", () => {
  it("撤回图片消息保留无正文终态，blob 和配额同时清理", async () => {
    await putMedia(ctx, "img-1", new ArrayBuffer(4096), "image/jpeg");
    await putMessages(ctx, [
      localRowOf(text(1, { kind: "image", image: { key: "img-1", width: 1, height: 1 } } as never)),
    ]);
    expect(await mediaBytesTotal(ctx)).toBe(4096);

    await replayRecall(ctx, "m1");
    await vi.waitFor(
      async () => {
        expect((await getMessage(ctx, "m1"))?.dto).toMatchObject({ recalled: true });
        expect((await getMessage(ctx, "m1"))?.dto).not.toHaveProperty("image");
        expect(await getMedia(ctx, "img-1")).toBeNull();
        expect(await mediaBytesTotal(ctx)).toBe(0);
      },
      { timeout: 3_000 },
    );
  });

  it("撤回一条已被保留窗口淘汰的消息：no-op 不抛错", async () => {
    await expect(replayRecall(ctx, "never-stored")).resolves.toBeUndefined();
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
  });

  it("保留撤回身份阻止历史重放，同时剥除正文", async () => {
    await putMessages(ctx, [localRowOf(text(1)), localRowOf(text(2))]);
    await replayRecall(ctx, "m1");
    await vi.waitFor(
      async () => {
        expect((await listMessagesDesc(ctx, CONV, 0, 10)).map((r) => r.id)).toEqual(["m1", "m2"]);
        expect((await getMessage(ctx, "m1"))?.dto).toMatchObject({ recalled: true });
        expect((await getMessage(ctx, "m1"))?.dto).not.toHaveProperty("text");
      },
      { timeout: 3_000 },
    );
  });

  it("旧上下文拒绝回放且保留已有密封消息", async () => {
    await putMessages(ctx, [localRowOf(text(1))]);
    const before = await readRawRow(ctx, "messages", "m1");
    defaultVaultRuntime.close();
    await expect(replayRecall(ctx, "m1")).rejects.toMatchObject({ code: "stale" });
    expect(await readRawRow(ctx, "messages", "m1")).toEqual(before);
  });
});

describe("replayEdit —— 就地改 dto", () => {
  it("读回的 text 是新文本、editCount 正确、seq 不变（编辑不改位置）", async () => {
    await putMessages(ctx, [localRowOf(text(7))]);

    await replayEdit(ctx, "m7", "改过的正文", 3);
    await vi.waitFor(
      async () => {
        const rows = await listMessagesDesc(ctx, CONV, 0, 10);
        expect(rows).toHaveLength(1);
        expect(rows[0].seq).toBe(7);
        const dto = rows[0].dto as ChatMessage;
        expect(dto.text).toBe("改过的正文");
        expect(dto.edited).toBe(true);
        expect(dto.editCount).toBe(3);
      },
      { timeout: 3_000 },
    );
  });

  it("消息不在本地时 no-op 不抛错，也不凭空造行", async () => {
    await replayEdit(ctx, "missing", "x", 1);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
  });

  it("旧上下文拒绝回放且保留已有密封消息", async () => {
    await putMessages(ctx, [localRowOf(text(1))]);
    const before = await readRawRow(ctx, "messages", "m1");
    defaultVaultRuntime.close();
    await expect(replayEdit(ctx, "m1", "x", 1)).rejects.toMatchObject({ code: "stale" });
    expect(await readRawRow(ctx, "messages", "m1")).toEqual(before);
  });
});

describe("replayClear —— 删行 + 推水位两步必做", () => {
  it("本地消息与 blob 全没，会话行 clearedBeforeSeq 推到本地最大 seq", async () => {
    await seedConv(3);
    await putMedia(ctx, "img-3", new ArrayBuffer(2048), "image/jpeg");
    await putMessages(ctx, [
      localRowOf(text(1)),
      localRowOf(text(2)),
      localRowOf(text(3, { kind: "image", image: { key: "img-3", width: 1, height: 1 } } as never)),
    ]);

    await replayClear(ctx, CONV);
    await vi.waitFor(
      async () => {
        expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
        expect(await getMedia(ctx, "img-3")).toBeNull();
        expect(await mediaBytesTotal(ctx)).toBe(0);
        expect((await getConversation(ctx, CONV))!.clearedBeforeSeq).toBe(3);
      },
      { timeout: 3_000 },
    );
  });

  it("清空后再 reconcile 不会把已清空的消息拉回来（游标从水位起算）", async () => {
    await seedConv(3);
    await putMessages(ctx, [localRowOf(text(1)), localRowOf(text(2)), localRowOf(text(3))]);

    await replayClear(ctx, CONV);
    // 消息删除与水位同一提交完成后再验证后续 reconcile。
    await vi.waitFor(
      async () => {
        expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
        expect((await getConversation(ctx, CONV))!.clearedBeforeSeq).toBe(3);
      },
      { timeout: 3_000 },
    );

    // 服务端同样已把本人水位推到 3，after_seq=3 之后没有新消息
    fetchAfter.mockResolvedValueOnce({ messages: [], hasMore: false });
    const got = await reconcileConversation(ctx, CONV, "me");

    expect(fetchAfter).toHaveBeenCalledWith(ctx, CONV, 3, 50, "me");
    expect(got).toEqual([]);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(0);
  });

  it("本地没有消息时也推进水位（未开过会话就清空，不能留残渣）", async () => {
    await seedConv(9);
    await replayClear(ctx, CONV);
    await vi.waitFor(
      async () => {
        expect((await getConversation(ctx, CONV))!.clearedBeforeSeq).toBe(9);
      },
      { timeout: 3_000 },
    );
  });

  it("旧上下文拒绝回放且保留已有密封消息", async () => {
    await putMessages(ctx, [localRowOf(text(1))]);
    const before = await readRawRow(ctx, "messages", "m1");
    defaultVaultRuntime.close();
    await expect(replayClear(ctx, CONV)).rejects.toMatchObject({ code: "stale" });
    expect(await readRawRow(ctx, "messages", "m1")).toEqual(before);
  });
});

describe("pruneOnLeave —— 淘汰时机是会话关闭", () => {
  // 502 行真实 IDB 边界在 coverage runner 上会超过 5s，沿用 retention 用例的时间预算。
  it("超出保留窗口的最老消息被淘汰，窗口内的留着", async () => {
    const rows = Array.from({ length: RETENTION_PER_CONV + 2 }, (_, i) => localRowOf(text(i + 1)));
    await putMessages(ctx, rows);

    await pruneOnLeave(ctx, CONV);
    // 等待原子淘汰完成，随后验证窗口边界。
    await vi.waitFor(
      async () => {
        expect(await getMessage(ctx, rows[1].id)).toBeNull();
      },
      { timeout: 30_000 },
    );
    const left = await listMessagesDesc(ctx, CONV, 0, RETENTION_PER_CONV + 10);
    expect(left).toHaveLength(RETENTION_PER_CONV);
    expect(left[0].seq).toBe(3);
    expect(left[RETENTION_PER_CONV - 1].seq).toBe(RETENTION_PER_CONV + 2);
  }, 60_000);

  it("未超窗口时不动任何行", async () => {
    await putMessages(ctx, [localRowOf(text(1))]);
    await pruneOnLeave(ctx, CONV);
    expect(await listMessagesDesc(ctx, CONV, 0, 10)).toHaveLength(1);
  });

  it("旧上下文拒绝回放且保留已有密封消息", async () => {
    await putMessages(ctx, [localRowOf(text(1))]);
    const before = await readRawRow(ctx, "messages", "m1");
    defaultVaultRuntime.close();
    await expect(pruneOnLeave(ctx, CONV)).rejects.toMatchObject({ code: "stale" });
    expect(await readRawRow(ctx, "messages", "m1")).toEqual(before);
  });
});
