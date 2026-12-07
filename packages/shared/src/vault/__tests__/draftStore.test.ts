import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftSnapshot, DraftVersion } from "../../api/drafts";
import { setE2EEEnabled } from "../../crypto/keyStore";
import {
  COMPOSER_DRAFT_PREFIX,
  prepareDraftAck,
  prepareDraftSend,
  readComposerDraft,
  type ComposerDraft,
} from "../../localdb/composerDrafts";
import { putConversations } from "../../localdb/conversations";
import {
  changeComposerDraft,
  clearComposerDraftMemory,
  composerDraftToken,
  openComposerDraft,
  reloadComposerDraft,
  resolveComposerDraft,
  useDraftStore,
  waitComposerDraftWrite,
} from "../../store/draftStore";
import { commitVaultBatch, prepareVaultWrite, readVaultRow, withVaultWrite } from "../writer";
import { deferred } from "./fixtures";
import { closeStoreFixture, openStoreFixture } from "./storeFixtures";

const drafts = vi.hoisted(() => ({ fetchDraft: vi.fn(), putDraft: vi.fn() }));
vi.mock("../../api/drafts", () => drafts);

const room = "room";
let snapshot: DraftSnapshot;

beforeEach(() => {
  snapshot = { text: "云端初稿", memberId: "member", revision: 1, cloudAllowed: true };
  drafts.fetchDraft.mockReset().mockImplementation(async () => snapshot);
  drafts.putDraft
    .mockReset()
    .mockImplementation(
      async (_id: string, base: DraftVersion, text: string, mutationId?: string) => {
        expect(base).toMatchObject({ memberId: snapshot.memberId, revision: snapshot.revision });
        snapshot = { ...snapshot, text, revision: snapshot.revision + 1, mutationId };
        return snapshot;
      },
    );
});

afterEach(() => {
  clearComposerDraftMemory();
  closeStoreFixture();
});

async function setup(group = true) {
  const ctx = await openStoreFixture([room]);
  await putConversations(ctx, [
    {
      id: room,
      maxSeq: 0,
      clearedBeforeSeq: 0,
      updatedAt: 1000,
      dto: {
        id: room,
        type: group ? "group" : "private",
        peerId: "peer",
        name: "test",
        isMuted: false,
        unreadCount: 0,
      },
    },
  ]);
  return ctx;
}

describe("草稿同步", () => {
  it("他端更新不覆盖离线文字，主动保留本机才以新版本提交", async () => {
    await setup();
    await openComposerDraft(room);
    changeComposerDraft(room, "本地未同步内容");
    snapshot = { ...snapshot, text: "另一设备更新", revision: 2 };
    await openComposerDraft(room);
    expect(useDraftStore.getState().byConversation[room]).toMatchObject({
      text: "本地未同步内容",
      conflict: true,
    });
    expect(snapshot.text).toBe("另一设备更新");

    await resolveComposerDraft(room, true);
    expect(snapshot).toMatchObject({ text: "本地未同步内容", revision: 3 });
    expect(useDraftStore.getState().byConversation[room]?.conflict).toBe(false);
  });

  it("确认保留本机时不覆盖尚未呈现在界面的新版", async () => {
    const ctx = await setup();
    await openComposerDraft(room);
    changeComposerDraft(room, "本地未同步内容");
    snapshot = { ...snapshot, text: "另一设备更新", revision: 2 };
    await openComposerDraft(room);
    expect(useDraftStore.getState().byConversation[room]?.conflict).toBe(true);

    let confirming!: Promise<void>;
    await withVaultWrite(ctx, async (lease) => {
      snapshot = { ...snapshot, text: "用户尚未看到的更新", revision: 3 };
      confirming = resolveComposerDraft(room, true);
      const address = { store: "meta" as const, key: COMPOSER_DRAFT_PREFIX + room, index: {} };
      const current = (await readVaultRow<ComposerDraft>(ctx, address))!;
      const write = await prepareVaultWrite(
        ctx,
        address,
        { ...current.value, snapshot },
        current.revision,
      );
      await commitVaultBatch(lease, [write]);
    });
    await confirming;
    await openComposerDraft(room);

    expect(snapshot).toMatchObject({ text: "用户尚未看到的更新", revision: 3 });
    expect(useDraftStore.getState().byConversation[room]).toMatchObject({
      text: "本地未同步内容",
      conflict: true,
    });
  });

  it("本机 E2EE 状态保守阻止单聊正文上传", async () => {
    const ctx = await setup(false);
    await setE2EEEnabled(ctx, true);
    await openComposerDraft(room);
    changeComposerDraft(room, "仅本机的密聊输入");
    await openComposerDraft(room);

    expect(snapshot.text).toBe("云端初稿");
    expect(useDraftStore.getState().byConversation[room]).toMatchObject({
      text: "仅本机的密聊输入",
      localOnly: true,
    });
  });

  it("前次本机写入的快照落盘期间续写，承接确认后的版本", async () => {
    const ctx = await setup();
    await openComposerDraft(room);
    const received = deferred();
    const response = deferred();
    drafts.putDraft.mockImplementationOnce(async (_id, _base, text, mutationId) => {
      received.resolve();
      await response.promise;
      snapshot = { ...snapshot, text, revision: snapshot.revision + 1, mutationId };
      return snapshot;
    });
    changeComposerDraft(room, "先写这一句");
    const flushing = openComposerDraft(room);
    await received.promise;

    // 先把收到的云快照排入租约，随后到达的击键仍只能看到旧的界面投影。
    await withVaultWrite(ctx, async () => {
      response.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      changeComposerDraft(room, "接着再写一句");
    });
    await flushing;
    await openComposerDraft(room);

    expect(snapshot).toMatchObject({ text: "接着再写一句", revision: 3 });
    expect(useDraftStore.getState().byConversation[room]?.conflict).toBe(false);
  });

  it("旧草稿写入仍在途时，消息确认清除该写入而保留随后输入", async () => {
    const ctx = await setup();
    await openComposerDraft(room);
    const inFlight = deferred();
    const complete = deferred();
    drafts.putDraft.mockImplementationOnce(async (_id, _base, text, mutationId) => {
      inFlight.resolve();
      await complete.promise;
      snapshot = { ...snapshot, text, revision: snapshot.revision + 1, mutationId };
      return snapshot;
    });

    changeComposerDraft(room, "刚发出的正文");
    const flushing = openComposerDraft(room);
    await inFlight.promise;
    const token = composerDraftToken(room)!;
    await withVaultWrite(ctx, async (lease) => {
      const consume = await prepareDraftSend(lease, room, "message", token);
      await commitVaultBatch(lease, [consume!]);
      const ack = await prepareDraftAck(lease, room, "message");
      await commitVaultBatch(lease, [ack!]);
    });
    await reloadComposerDraft(ctx, room);
    expect(useDraftStore.getState().byConversation[room]?.text).toBe("");
    changeComposerDraft(room, "后来撰写的文字");
    await waitComposerDraftWrite(ctx, room);

    complete.resolve();
    await flushing;
    await openComposerDraft(room);

    const record = await readComposerDraft(ctx, room);
    expect(
      record.edits.map(({ owner, base }) => ({
        owner: owner === token.owner,
        revision: base?.revision,
      })),
    ).toEqual([]);
    expect(snapshot).toMatchObject({ text: "后来撰写的文字", revision: 4 });
    expect(useDraftStore.getState().byConversation[room]).toMatchObject({
      text: "后来撰写的文字",
      conflict: false,
    });
  });
});
