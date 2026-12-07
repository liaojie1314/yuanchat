import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  patchConversation,
  enqueueOutbox,
  listOutbox,
  dropOutbox,
  putMessages,
  putMedia,
  getMedia,
  listMessagesDesc,
  getConversation,
} from "../localdb";
import {
  persistConversationList,
  hydrateConversationList,
  persistConversationPatch,
  forgetConversation,
} from "../store/conversationLocalSync";
import type { Conversation } from "../store/conversationStore";
import type { VaultContext } from "../vault/types";
import { makeTestVault, makeTestRuntime, resetTestStorage } from "../vault/__tests__/fixtures";
import { failStoreWrite } from "../vault/__tests__/messagingFixtures";
import { enqueueSend } from "../store/outboxSync";
let ctx: VaultContext;
let runtime: ReturnType<typeof makeTestRuntime>;

function conv(id: string, name = "会话"): Conversation {
  return { id, name, type: "group", unreadCount: 0, isMuted: false };
}

/** 本地行仍须具备生产消息身份，不能用空DTO绕过认证后形状检查。 */
function rowOf(id: string, conversationId: string, mediaKeys: string[]) {
  return {
    id,
    conversationId,
    seq: 1,
    mediaKeys,
    dto: {
      id,
      conversationId,
      seq: 1,
      senderId: "alice",
      kind: "text",
      isSelf: true,
      text: "已存正文",
      time: "10:00",
    },
  };
}

beforeEach(async () => {
  resetTestStorage();
  runtime = makeTestRuntime();
  ctx = await makeTestVault({ runtime });
});

afterEach(resetTestStorage);

describe("列表落盘与水合", () => {
  it("落盘后水合回同一批会话", async () => {
    await persistConversationList(ctx, [conv("a"), conv("b")]);
    expect((await hydrateConversationList(ctx)).map((c) => c.id).sort()).toEqual(["a", "b"]);
  });

  it("水合保留服务端 DTO 的全部字段", async () => {
    await persistConversationList(ctx, [{ ...conv("a"), name: "特定名字", unreadCount: 7 }]);
    const got = (await hydrateConversationList(ctx))[0];
    expect(got.name).toBe("特定名字");
    expect(got.unreadCount).toBe(7);
  });

  it("运行时已关闭时报告stale，不能伪装成功或空列表", async () => {
    runtime.close();
    await expect(persistConversationList(ctx, [conv("a")])).rejects.toMatchObject({
      code: "stale",
    });
    await expect(hydrateConversationList(ctx)).rejects.toMatchObject({ code: "stale" });
  });

  it("空列表落盘会清空本地（服务端确实回了零会话）", async () => {
    await persistConversationList(ctx, [conv("a")]);
    await persistConversationList(ctx, []);
    expect(await hydrateConversationList(ctx)).toEqual([]);
  });
});

// 僵尸会话必须连消息与 blob 一起清掉
describe("僵尸会话清理", () => {
  it("新列表里没有的会话被删掉", async () => {
    await persistConversationList(ctx, [conv("a"), conv("gone")]);
    await persistConversationList(ctx, [conv("a")]);
    expect((await hydrateConversationList(ctx)).map((c) => c.id)).toEqual(["a"]);
  });

  it("被删会话的本地消息与 blob 一并清掉（否则被踢出群后断网仍能翻历史）", async () => {
    await persistConversationList(ctx, [conv("kicked")]);
    await putMedia(ctx, "grp-img", new ArrayBuffer(100), "image/jpeg");
    await putMessages(ctx, [rowOf("m1", "kicked", ["grp-img"])]);

    await persistConversationList(ctx, []); // 服务端已不含该会话

    expect(await listMessagesDesc(ctx, "kicked", 0, 10)).toHaveLength(0);
    expect(await getMedia(ctx, "grp-img")).toBeNull();
  });

  it("仍在列表里的会话，其消息不受影响", async () => {
    await persistConversationList(ctx, [conv("keep"), conv("drop")]);
    await putMessages(ctx, [rowOf("k1", "keep", []), rowOf("d1", "drop", [])]);

    await persistConversationList(ctx, [conv("keep")]);

    expect(await listMessagesDesc(ctx, "keep", 0, 10)).toHaveLength(1);
    expect(await listMessagesDesc(ctx, "drop", 0, 10)).toHaveLength(0);
  });

  it("水位不因整表替换而丢失（同一会话再次落盘保留 maxSeq）", async () => {
    await persistConversationList(ctx, [conv("a")]);
    const before = (await getConversation(ctx, "a"))!;
    await persistConversationList(ctx, [conv("a")]);
    expect(before.maxSeq).toBe(0);

    // 模拟消息到达推进水位后，服务端列表再刷一遍
    await persistConversationPatch(ctx, "a", conv("a"));
    await patchConversation(ctx, "a", { maxSeq: 42 });

    await persistConversationList(ctx, [conv("a")]);

    expect((await getConversation(ctx, "a"))!.maxSeq).toBe(42);
  });
});

describe("局部更新与显式遗忘", () => {
  it("persistConversationPatch 更新单条且不抛错", async () => {
    await persistConversationList(ctx, [conv("a")]);
    await persistConversationPatch(ctx, "a", { ...conv("a"), name: "改名后" });
    expect((await hydrateConversationList(ctx))[0].name).toBe("改名后");
  });

  it("forgetConversation 删会话与其消息（主动退群/解散走它）", async () => {
    await persistConversationList(ctx, [conv("a")]);
    await putMessages(ctx, [rowOf("m1", "a", [])]);
    await forgetConversation(ctx, "a");
    expect(await hydrateConversationList(ctx)).toEqual([]);
    expect(await listMessagesDesc(ctx, "a", 0, 10)).toHaveLength(0);
  });
});

describe("访问撤销的原子回滚与迟到历史", () => {
  it("完整空列表也撤销先于会话水合落盘的孤立待发帧", async () => {
    await enqueueOutbox(ctx, {
      clientMsgId: "orphan",
      conversationId: "unhydrated",
      payload: {},
      createdAt: Date.now(),
      status: "pending",
      attempts: 0,
    });
    await persistConversationList(ctx, []);
    expect(await listOutbox(ctx)).toEqual([]);
  });
  it("新列表写入失败时被移除会话和旧消息都保留", async () => {
    await persistConversationList(ctx, [conv("old")]);
    await putMessages(ctx, [
      {
        id: "old-m",
        conversationId: "old",
        seq: 1,
        dto: {
          id: "old-m",
          conversationId: "old",
          senderId: "alice",
          kind: "text",
          isSelf: true,
          text: "保留正文",
          seq: 1,
          time: "10:00",
        },
        mediaKeys: [],
      },
    ]);
    const restore = failStoreWrite("conversations", "new");
    try {
      await expect(persistConversationList(ctx, [conv("new")])).rejects.toMatchObject({
        code: "quota",
      });
    } finally {
      restore();
    }
    expect((await hydrateConversationList(ctx)).map((c) => c.id)).toEqual(["old"]);
    expect(await listMessagesDesc(ctx, "old", 0, 10)).toHaveLength(1);
  });
  it("主动遗忘后迟到单条更新不能重建僵尸会话", async () => {
    await persistConversationList(ctx, [conv("old")]);
    await forgetConversation(ctx, "old");
    await persistConversationPatch(ctx, "old", conv("old", "迟到"));
    expect(await hydrateConversationList(ctx)).toEqual([]);
    // 只有完整已授权服务器列表恢复访问，而非迟到单条事件。
    await persistConversationList(ctx, [conv("old")]);
    expect(await hydrateConversationList(ctx)).toHaveLength(1);
  });
});

describe("已持久待发预览的来源", () => {
  async function pendingPreview() {
    await persistConversationList(ctx, [{ ...conv("a"), lastSeq: 5, lastMessage: "旧服务器预览" }]);
    const draft = {
      id: "pending-id",
      clientMsgId: "pending-id",
      conversationId: "a",
      senderId: "alice",
      kind: "text" as const,
      isSelf: true,
      text: "已存待发正文",
      time: "10:01",
      status: "failed" as const,
    };
    await enqueueSend({
      context: ctx,
      draft,
      payload: {
        client_msg_id: draft.id,
        conversation_id: "a",
        content: { type: "text", text: draft.text },
      },
    });
    expect((await getConversation(ctx, "a"))?.dto).toMatchObject({ lastMessage: "已存待发正文" });
  }
  it("完整列表仍是同一服务器水位时保留认证同会话outbox预览", async () => {
    await pendingPreview();
    await persistConversationList(ctx, [{ ...conv("a"), lastSeq: 5, lastMessage: "旧服务器预览" }]);
    expect((await getConversation(ctx, "a"))?.dto).toMatchObject({ lastMessage: "已存待发正文" });
  });
  it.each(["new-seq", "missing-outbox", "other-conversation"])(
    "%s不能借用旧待发正文冒充预览",
    async (kind) => {
      await pendingPreview();
      if (kind === "missing-outbox") await dropOutbox(ctx, "pending-id");
      if (kind === "other-conversation") {
        const row = (await listOutbox(ctx))[0];
        await enqueueOutbox(ctx, { ...row, conversationId: "other" });
      }
      await persistConversationList(ctx, [
        { ...conv("a"), lastSeq: kind === "new-seq" ? 6 : 5, lastMessage: "真实服务器预览" },
      ]);
      expect((await getConversation(ctx, "a"))?.dto).toMatchObject({
        lastMessage: "真实服务器预览",
      });
    },
  );
});
