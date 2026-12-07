import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMessages, mapMessage } from "../../api/chat";
import { enqueueSend, settleSend } from "../../store/outboxSync";
import { persistMessages } from "../../store/messageLocalSync";
import {
  clearMessageTimers,
  setMessageMockMode,
  useMessageStore,
  type ChatMessage,
} from "../../store/messageStore";
import { getMessage } from "../../localdb/messages";
import { getOutbox } from "../../localdb/outbox";
import { putConversations } from "../../localdb/conversations";
import { defaultVaultRuntime } from "../runtime";
import type { VaultContext } from "../types";
import { makeTestVault, resetTestStorage } from "./fixtures";
import { deferred } from "./fixtures";
import { flushStoreRequests } from "./storeFixtures";
import { setNativeVaultProvider } from "../nativeProvider";
import { setVaultFileStorage } from "../chunks";
import { idbVaultFiles } from "../idbFiles";
import { chatSocket } from "../../ws/chatSocket";
import * as filesApi from "../../api/files";
import { VaultError } from "../types";

const convId = "store-conversation";
let ctx: VaultContext;
const draft: ChatMessage = {
  id: "durable-cid",
  clientMsgId: "durable-cid",
  conversationId: convId,
  senderId: "store-user",
  kind: "text",
  isSelf: true,
  text: "重启不丢正文",
  time: "08:00",
  status: "sending",
  createdAtMs: 1000,
};

beforeEach(async () => {
  defaultVaultRuntime.close();
  resetTestStorage();
  ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId: "store-user" });
  setMessageMockMode(false);
  useMessageStore.setState({ messagesByConv: {}, hasMoreByConv: {}, typingByConv: {} });
  await putConversations(ctx, [
    {
      id: convId,
      dto: {
        id: convId,
        name: "Peer",
        type: "private",
        peerId: "peer",
        unreadCount: 0,
        isMuted: false,
      },
      maxSeq: 0,
      clearedBeforeSeq: 0,
      updatedAt: 1000,
    },
  ]);
});
afterEach(() => {
  clearMessageTimers();
  setNativeVaultProvider(null);
  setVaultFileStorage(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  defaultVaultRuntime.close();
  resetTestStorage();
});

describe("消息Store持久化先于UI", () => {
  it("确认落盘但UI尚未发布时，迟到发送准备不能再发帧", async () => {
    const ready = deferred<void>();
    const resume = deferred<void>();
    const actual = enqueueSend;
    vi.spyOn(await import("../../store/outboxSync"), "enqueueSend").mockImplementation(
      async (intent) => {
        const prepared = await actual(intent);
        ready.resolve();
        await resume.promise;
        return prepared;
      },
    );
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    const cid = useMessageStore.getState().sendText(convId, "竞争发送");
    await ready.promise;
    await settleSend(ctx, cid, {
      ...draft,
      id: "ack-before-ui",
      clientMsgId: cid,
      seq: 1,
      status: "sent",
    });
    expect(useMessageStore.getState().messagesByConv[convId][0].status).toBe("sending");
    resume.resolve();
    await flushStoreRequests();
    expect(chatSocket.send).not.toHaveBeenCalled();
    expect(await getOutbox(ctx, cid)).toBeNull();
  });

  it("原生附件暂存失败不能继续上传或发送", async () => {
    setNativeVaultProvider({
      create: async () => {
        throw new Error("unused");
      },
      unlock: async () => {
        throw new Error("unused");
      },
    });
    setVaultFileStorage({
      ...idbVaultFiles,
      write: async () => {
        throw new VaultError("quota");
      },
    });
    vi.stubGlobal("URL", { createObjectURL: () => "blob:stage-failure", revokeObjectURL: vi.fn() });
    vi.spyOn(filesApi, "getUploadUrl").mockResolvedValue({
      uploadUrl: "https://put",
      objectKey: "files/failure",
    });
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    await useMessageStore
      .getState()
      .sendFile(convId, new File(["test"], "failure.txt", { type: "text/plain" }));
    expect(filesApi.getUploadUrl).not.toHaveBeenCalled();
    expect(chatSocket.send).not.toHaveBeenCalled();
  });

  it("锁定后迟到上传结果不能改新界面或发消息", async () => {
    const uploaded = deferred<void>();
    const entered = deferred<void>();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:late-upload", revokeObjectURL: vi.fn() });
    vi.spyOn(filesApi, "getUploadUrl").mockResolvedValue({
      uploadUrl: "https://put",
      objectKey: "files/late",
    });
    vi.spyOn(filesApi, "uploadToTicket").mockImplementation(async () => {
      entered.resolve();
      await uploaded.promise;
    });
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    const sending = useMessageStore
      .getState()
      .sendFile(convId, new File(["old"], "old.txt", { type: "text/plain" }));
    await entered.promise;
    defaultVaultRuntime.close();
    useMessageStore.setState({
      messagesByConv: { [convId]: [{ ...draft, id: "new-sentinel", text: "新界面" }] },
    });
    uploaded.resolve();
    await sending;
    expect(chatSocket.send).not.toHaveBeenCalled();
    expect(useMessageStore.getState().messagesByConv[convId][0]).toMatchObject({
      id: "new-sentinel",
      text: "新界面",
    });
  });

  it("重试使用已存精确密文，不重新生成正文载荷", async () => {
    const payload = {
      client_msg_id: draft.clientMsgId!,
      conversation_id: convId,
      content: {
        type: "e2ee" as const,
        ratchet_key: "fixed",
        n: 3,
        pn: 1,
        nonce: "nonce",
        ciphertext: "ciphertext",
      },
    };
    await enqueueSend({ context: ctx, draft, payload });
    useMessageStore.setState({
      messagesByConv: { [convId]: [{ ...draft, text: "不能替换已存密文", status: "failed" }] },
    });
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    useMessageStore.getState().retrySend(convId, draft.id);
    await flushStoreRequests();
    expect(chatSocket.send).toHaveBeenCalledWith("message.send", payload);
    expect((await getOutbox(ctx, draft.id))?.payload).toEqual(payload);
  });

  it("语音上传沿用录音产物MIME与匹配扩展名", async () => {
    const blob = new Blob(["aac"], { type: "audio/mp4" });
    vi.stubGlobal("URL", { createObjectURL: () => "blob:voice-mime", revokeObjectURL: vi.fn() });
    vi.spyOn(filesApi, "getUploadUrl").mockResolvedValue({
      uploadUrl: "https://put",
      objectKey: "voices/a.m4a",
    });
    vi.spyOn(filesApi, "uploadToTicket").mockResolvedValue(undefined);
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    await useMessageStore.getState().sendVoice(convId, blob, 1);
    expect(filesApi.getUploadUrl).toHaveBeenCalledWith("voice.m4a", "audio/mp4", blob.size);
    expect(filesApi.uploadToTicket).toHaveBeenCalledWith(expect.anything(), blob, "audio/mp4");
  });

  it.each([
    ["audio/webm;codecs=opus", "audio/webm", "webm"],
    ["audio/ogg;codecs=opus", "audio/ogg", "ogg"],
    ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "m4a"],
    [" AuDiO/WeBm ; codecs=Opus ", "audio/webm", "webm"],
    [" AuDiO/OGG ; codecs=Opus ", "audio/ogg", "ogg"],
    [" AuDiO/Mp4 ; codecs=mp4a.40.2 ", "audio/mp4", "m4a"],
  ])("语音产物 %s 使用同一容器base签票据和PUT，原Blob不改", async (raw, mime, extension) => {
    const blob = new Blob(["voice-container-bytes"], { type: raw });
    const originalType = blob.type;
    vi.stubGlobal("URL", { createObjectURL: () => "blob:voice-base", revokeObjectURL: vi.fn() });
    const ticket = { uploadUrl: "https://put", objectKey: `voices/a.${extension}` };
    vi.spyOn(filesApi, "getUploadUrl").mockResolvedValue(ticket);
    vi.spyOn(filesApi, "uploadToTicket").mockResolvedValue(undefined);
    vi.spyOn(chatSocket, "send").mockReturnValue(true);
    await useMessageStore.getState().sendVoice(convId, blob, 1);
    expect(filesApi.getUploadUrl).toHaveBeenCalledWith(`voice.${extension}`, mime, blob.size);
    expect(filesApi.uploadToTicket).toHaveBeenCalledWith(ticket, blob, mime);
    expect(blob.type).toBe(originalType);
    expect(useMessageStore.getState().messagesByConv[convId][0].uploadMimeType).toBe(originalType);
  });

  it("旧作用域typing超时不能清除新作用域同会话状态", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useMessageStore.getState().setTyping(convId, "旧用户");
    defaultVaultRuntime.close();
    await makeTestVault({ runtime: defaultVaultRuntime, userId: "another-user" });
    useMessageStore.setState({ typingByConv: { [convId]: "新用户" } });
    vi.advanceTimersByTime(4000);
    expect(useMessageStore.getState().typingByConv[convId]).toBe("新用户");
  });

  it("重启后内存没有草稿的ACK仍从已存精确意图恢复正文并出队", async () => {
    await enqueueSend({
      context: ctx,
      draft,
      payload: {
        client_msg_id: draft.clientMsgId!,
        conversation_id: convId,
        content: { type: "text", text: draft.text! },
      },
    });
    expect(useMessageStore.getState().messagesByConv[convId]).toBeUndefined();
    await useMessageStore.getState().applyAck(draft.clientMsgId!, "confirmed-id", convId, 1, 2000);
    expect((await getMessage(ctx, "confirmed-id"))?.dto).toMatchObject({
      text: "重启不丢正文",
      status: "sent",
      seq: 1,
    });
    expect(await getOutbox(ctx, draft.clientMsgId!)).toBeNull();
    expect(useMessageStore.getState().messagesByConv[convId]).toContainEqual(
      expect.objectContaining({ id: "confirmed-id", text: "重启不丢正文" }),
    );
  });

  it("冷启动REST加密历史占位不覆盖已认证本机正文", async () => {
    const local: ChatMessage = {
      id: "received-id",
      conversationId: convId,
      senderId: "peer",
      kind: "text",
      isSelf: false,
      text: "本机已经解密",
      transport: "e2ee",
      availability: "decrypted",
      seq: 1,
      time: "08:00",
    };
    await persistMessages(ctx, convId, [local]);
    const unavailable = mapMessage(
      {
        id: local.id,
        conversation_id: convId,
        sender_id: "peer",
        sender_nickname: "Peer",
        seq: 1,
        message_type: 7,
        content: "{}",
        status: 0,
        created_at: "2026-11-24T08:00:00Z",
      },
      ctx.userId,
    );
    vi.spyOn(await import("../../api/chat"), "fetchMessages").mockResolvedValue({
      messages: [unavailable],
      hasMore: false,
    });
    await useMessageStore.getState().loadHistory(convId);
    expect(useMessageStore.getState().messagesByConv[convId][0]).toMatchObject({
      text: "本机已经解密",
      availability: "decrypted",
    });
    expect((await getMessage(ctx, local.id))?.dto).toMatchObject({ text: "本机已经解密" });
    expect(fetchMessages).toHaveBeenCalled();
  });
});
