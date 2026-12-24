import { afterEach, describe, expect, it } from "vitest";
import { readRawRow } from "./fixtures";
import { closeStoreFixture, openStoreFixture } from "./storeFixtures";
import { commitVaultBatch, withVaultWrite } from "../writer";
import {
  draftText,
  mergeDraftSnapshot,
  prepareDraftAck,
  prepareDraftSend,
  readComposerDraft,
  updateComposerDraft,
} from "../../localdb/composerDrafts";

const serverDraft = { memberId: "member", revision: 1, text: "云端初稿", cloudAllowed: true };

describe("受保护的输入草稿", () => {
  afterEach(closeStoreFixture);

  it("异设备改稿时保留本地正文，磁盘只有密文", async () => {
    const ctx = await openStoreFixture(["room"]);
    const updated = await updateComposerDraft(ctx, "room", (row) => ({
      ...row,
      snapshot: serverDraft,
      edits: [{ id: "local-edit", owner: "tab", text: "离线修改", base: serverDraft }],
    }));
    expect(draftText(updated, "tab")).toBe("离线修改");
    const newer = mergeDraftSnapshot(updated, {
      ...serverDraft,
      revision: 2,
      text: "另一设备修改",
    });
    expect(draftText(newer, "tab")).toBe("离线修改");
    expect(newer.snapshot?.text).toBe("另一设备修改");
    const raw = await readRawRow(ctx, "meta", "composer-draft:room");
    expect(JSON.stringify(raw)).not.toContain("离线修改");
  });

  it("点击后在途 PUT 先完成时，消费同一操作对应的云版本", async () => {
    const ctx = await openStoreFixture(["room"]);
    const snapshot = { ...serverDraft, revision: 2, mutationId: "sent-edit" };
    await updateComposerDraft(ctx, "room", (row) => ({ ...row, snapshot }));
    await withVaultWrite(ctx, async (lease) => {
      const write = await prepareDraftSend(lease, "room", "message", {
        editId: "sent-edit",
        version: serverDraft,
      });
      expect(write).toBeTruthy();
      await commitVaultBatch(lease, [write!]);
    });
    expect(draftText(await readComposerDraft(ctx, "room"), "tab")).toBe("");
  });

  it("持久入队先收起发送原稿，晚到确认保留之后的新稿", async () => {
    const ctx = await openStoreFixture(["room"]);
    await updateComposerDraft(ctx, "room", (row) => ({ ...row, snapshot: serverDraft }));
    await withVaultWrite(ctx, async (lease) => {
      const write = await prepareDraftSend(lease, "room", "message", { version: serverDraft });
      expect(write).toBeTruthy();
      await commitVaultBatch(lease, [write!]);
    });
    expect(draftText(await readComposerDraft(ctx, "room"), "tab")).toBe("");
    await updateComposerDraft(ctx, "room", (row) => ({
      ...row,
      edits: [{ id: "new-edit", owner: "tab", text: "更新的输入", base: serverDraft }],
    }));
    await withVaultWrite(ctx, async (lease) => {
      const write = await prepareDraftAck(lease, "room", "message");
      expect(write).toBeTruthy();
      await commitVaultBatch(lease, [write!]);
    });
    const after = await readComposerDraft(ctx, "room");
    expect(draftText(after, "tab")).toBe("更新的输入");
    expect(after.sends).toMatchObject([
      { clientMsgId: "message", acknowledged: true, version: { revision: 1 } },
    ]);
  });
});
