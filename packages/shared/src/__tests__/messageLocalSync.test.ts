import { describe, it, expect } from "vitest";
import { localRowOf, chatMessageOf, mediaKeysOf } from "../store/messageLocalSync";
import type { ChatMessage } from "../store/messageStore";

/** 造一条最小文本消息 */
function text(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "m1",
    conversationId: "c1",
    kind: "text",
    isSelf: true,
    senderName: "我",
    text: "hi",
    time: "10:00",
    status: "sent",
    seq: 5,
    createdAtMs: 1_700_000_000_000,
    ...over,
  } as ChatMessage;
}

describe("localRowOf —— 剥掉瞬态字段", () => {
  it("确认投影不保留已清理的原生草稿manifest或上传MIME", () => {
    const back = chatMessageOf(
      localRowOf(
        text({
          uploadMimeType: "image/png",
          vaultFile: {
            format: 1,
            fileId: "1".repeat(32),
            generation: "2".repeat(32),
            plainBytes: 1,
            chunkBytes: 512 * 1024,
            count: 1,
            sha256: "3".repeat(64),
          },
        }),
      ),
    );
    expect(back.vaultFile).toBeUndefined();
    expect(back.uploadMimeType).toBeUndefined();
  });
  it("剥掉 image.localUrl（刷新后即为死链）", () => {
    const m = text({
      kind: "image",
      image: { key: "k1", localUrl: "blob:abc", width: 10, height: 10 },
    } as Partial<ChatMessage>);
    const row = localRowOf(m);
    const back = chatMessageOf(row);
    expect(back.image!.localUrl).toBeUndefined();
    expect(back.image!.key).toBe("k1");
  });

  it("剥掉 file.localUrl 与 voice.localUrl", () => {
    const f = localRowOf(
      text({
        kind: "file",
        file: { key: "f1", name: "a.pdf", size: "3.2 MB", ext: "PDF", localUrl: "blob:f" },
      } as Partial<ChatMessage>),
    );
    expect(chatMessageOf(f).file!.localUrl).toBeUndefined();

    const v = localRowOf(
      text({
        kind: "voice",
        voice: { key: "v1", seconds: 3, wave: [], localUrl: "blob:v" },
      } as Partial<ChatMessage>),
    );
    expect(chatMessageOf(v).voice!.localUrl).toBeUndefined();
  });

  it("剥掉 video.localUrl（视频载荷同样带 blob: 预览链）", () => {
    const row = localRowOf(
      text({
        kind: "video",
        video: {
          key: "v1",
          thumbKey: "t1",
          name: "a.mp4",
          size: "1.0 MB",
          duration: 2,
          width: 1,
          height: 1,
          localUrl: "blob:vv",
        },
      } as Partial<ChatMessage>),
    );
    const back = chatMessageOf(row);
    expect(back.video!.localUrl).toBeUndefined();
    expect(back.video!.key).toBe("v1");
    expect(back.video!.thumbKey).toBe("t1");
  });

  it("status 一律按 sent 读回（sending/failed 属 outbox 职责）", () => {
    expect(chatMessageOf(localRowOf(text({ status: "sending" }))).status).toBe("sent");
    expect(chatMessageOf(localRowOf(text({ status: "failed" }))).status).toBe("sent");
    expect(chatMessageOf(localRowOf(text({ status: "read" }))).status).toBe("sent");
  });

  it("id / conversationId / seq 原样保留，供索引与游标使用", () => {
    const row = localRowOf(text({ seq: 42 }));
    expect(row.id).toBe("m1");
    expect(row.conversationId).toBe("c1");
    expect(row.seq).toBe(42);
  });

  it("无 seq 的消息（乐观条目）seq 记为 0，由调用方负责不落库", () => {
    const row = localRowOf(text({ seq: undefined } as Partial<ChatMessage>));
    expect(row.seq).toBe(0);
  });

  it("往返不丢正文与时间", () => {
    const back = chatMessageOf(localRowOf(text()));
    expect(back.text).toBe("hi");
    expect(back.createdAtMs).toBe(1_700_000_000_000);
  });
});

describe("mediaKeysOf —— 撤回时要删哪些 blob", () => {
  it("文本消息无 key", () => {
    expect(mediaKeysOf(text())).toEqual([]);
  });

  it("图片取 image.key", () => {
    expect(
      mediaKeysOf(
        text({ kind: "image", image: { key: "k1", width: 1, height: 1 } } as Partial<ChatMessage>),
      ),
    ).toEqual(["k1"]);
  });

  it("视频同时取 key 与 thumbKey（封面也要随撤回删掉）", () => {
    const keys = mediaKeysOf(
      text({
        kind: "video",
        video: {
          key: "v1",
          thumbKey: "t1",
          name: "a.mp4",
          size: "1.0 MB",
          duration: 2,
          width: 1,
          height: 1,
        },
      } as Partial<ChatMessage>),
    );
    expect(keys.sort()).toEqual(["t1", "v1"]);
  });

  it("语音与文件各取自己的 key", () => {
    expect(
      mediaKeysOf(
        text({ kind: "voice", voice: { key: "v", seconds: 1, wave: [] } } as Partial<ChatMessage>),
      ),
    ).toEqual(["v"]);
    expect(
      mediaKeysOf(
        text({
          kind: "file",
          file: { key: "f", name: "n", size: "1 B", ext: "TXT" },
        } as Partial<ChatMessage>),
      ),
    ).toEqual(["f"]);
  });

  it("贴纸 key 不算进来（内容寻址共享对象，撤回不能删别处在用的图）", () => {
    expect(
      mediaKeysOf(
        text({
          kind: "sticker",
          sticker: { stickerId: "s1", key: "shared-sticker-key", width: 1, height: 1 },
        } as Partial<ChatMessage>),
      ),
    ).toEqual([]);
  });

  it("缺 key 的媒体消息不产出空字符串（否则会去删 key 为空的行）", () => {
    expect(
      mediaKeysOf(text({ kind: "image", image: { width: 1, height: 1 } } as Partial<ChatMessage>)),
    ).toEqual([]);
  });
});

import { beforeEach, afterEach } from "vitest";
import {
  persistMessages,
  hydrateMessages,
  replayRecall,
  replayClear,
  replayEdit,
  noteIncoming,
} from "../store/messageLocalSync";
import { persistConversationList, forgetConversation } from "../store/conversationLocalSync";
import { getMessage, getConversation, putMedia, getMedia } from "../localdb";
import type { VaultContext } from "../vault/types";
import { makeTestVault, resetTestStorage, readRawRow } from "../vault/__tests__/fixtures";
import { failStoreWrite } from "../vault/__tests__/messagingFixtures";

/** 按真实Store投影形状检验历史合并、撤销和事务回滚。 */
describe("受保护历史同步", () => {
  let ctx: VaultContext;
  beforeEach(async () => {
    resetTestStorage();
    ctx = await makeTestVault();
  });
  afterEach(resetTestStorage);
  const base = () =>
    text({ seq: 1, senderId: "alice", transport: "e2ee", availability: "decrypted" });
  const conv = () => ({
    id: "c1",
    type: "private" as const,
    name: "对端",
    peerId: "bob",
    unreadCount: 0,
    isMuted: false,
    lastSeq: 0,
  });

  it("历史占位经实际persist保留同源可读正文，不把翻译字符串落盘", async () => {
    await persistConversationList(ctx, [conv()]);
    await persistMessages(ctx, "c1", [base()]);
    await persistMessages(ctx, "c1", [
      { ...base(), text: undefined, availability: "unavailable", senderName: "最新昵称" },
    ]);
    expect(await hydrateMessages(ctx, "c1")).toMatchObject([
      { text: "hi", senderName: "最新昵称", availability: "decrypted" },
    ]);
    expect(JSON.stringify(await readRawRow(ctx, "messages", "m1"))).not.toContain("hi");
  });
  it("未水合的消息先撤回，后来历史也只能得到无正文墓碑", async () => {
    await replayRecall(ctx, "m1");
    await persistMessages(ctx, "c1", [base()]);
    expect((await getMessage(ctx, "m1"))?.dto).toMatchObject({
      recalled: true,
      availability: "unavailable",
    });
    expect((await hydrateMessages(ctx, "c1"))[0].text).toBeUndefined();
  });
  it("撤回清媒体引用但保留其他消息仍引用的共享缓存", async () => {
    await persistMessages(ctx, "c1", [
      { ...base(), kind: "image", image: { key: "shared", width: 1, height: 1 } },
    ]);
    await persistMessages(ctx, "c2", [
      {
        ...base(),
        id: "other",
        conversationId: "c2",
        kind: "image",
        image: { key: "shared", width: 1, height: 1 },
      },
    ]);
    await putMedia(ctx, "shared", new Uint8Array([1, 2, 3]).buffer, "image/png");
    await replayRecall(ctx, "m1");
    expect(await getMedia(ctx, "shared")).not.toBeNull();
    expect((await getMessage(ctx, "m1"))?.mediaKeys).toEqual([]);
    expect((await hydrateMessages(ctx, "c1"))[0].image).toBeUndefined();
    await persistMessages(ctx, "c1", [base()]);
    expect((await hydrateMessages(ctx, "c1"))[0].text).toBeUndefined();
  });
  it("会话未水合也保存清空屏障，旧历史不能重新写回", async () => {
    await persistMessages(ctx, "c1", [base()]);
    await replayClear(ctx, "c1");
    await persistMessages(ctx, "c1", [base()]);
    expect(await hydrateMessages(ctx, "c1")).toEqual([]);
    await persistMessages(ctx, "c1", [{ ...base(), id: "new", seq: 2 }]);
    expect((await hydrateMessages(ctx, "c1")).map((m) => m.id)).toEqual(["new"]);
  });
  it("乱序编辑不能把新版本回退，撤回后编辑不复活", async () => {
    await persistConversationList(ctx, [conv()]);
    await persistMessages(ctx, "c1", [base()]);
    await replayEdit(ctx, "m1", "新版", 2);
    await replayEdit(ctx, "m1", "旧版", 1);
    expect((await hydrateMessages(ctx, "c1"))[0].text).toBe("新版");
    await replayRecall(ctx, "m1");
    await replayEdit(ctx, "m1", "复活", 3);
    expect((await hydrateMessages(ctx, "c1"))[0].text).toBeUndefined();
  });
  it("发现空洞不跨过缺失序号推进连续水位", async () => {
    await persistConversationList(ctx, [conv()]);
    await persistMessages(ctx, "c1", [base(), { ...base(), id: "m3", seq: 3 }]);
    expect((await getConversation(ctx, "c1"))?.maxSeq).toBe(1);
    expect(await noteIncoming(ctx, "c1", 3)).toBe(true);
  });
  it("消息写失败时预览和水位也回滚", async () => {
    await persistConversationList(ctx, [conv()]);
    const before = await readRawRow(ctx, "conversations", "c1");
    const restore = failStoreWrite("messages", "m1");
    try {
      await expect(persistMessages(ctx, "c1", [base()])).rejects.toMatchObject({ code: "quota" });
    } finally {
      restore();
    }
    expect(await getMessage(ctx, "m1")).toBeNull();
    expect(await readRawRow(ctx, "conversations", "c1")).toEqual(before);
  });
  it("成员访问已撤销时迟到历史不能写回本地正文", async () => {
    await persistConversationList(ctx, [conv()]);
    await persistMessages(ctx, "c1", [base()]);
    await forgetConversation(ctx, "c1");
    await persistMessages(ctx, "c1", [base()]);
    expect(await hydrateMessages(ctx, "c1")).toEqual([]);
  });
});
