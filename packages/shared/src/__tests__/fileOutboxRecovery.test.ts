/** 附件出站恢复回归：覆盖 MIME、上传前草稿、冷启动重试及 ACK 清理。 */
import "fake-indexeddb/auto";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import * as filesApi from "../api/files";
import { setFileSink, __resetFileSink } from "../download/fileSink";
import { closeLocalStore, initLocalStore, listOutbox } from "../localdb";
import {
  clearMessageTimers,
  setMessageMockMode,
  useMessageStore,
  type ChatMessage,
} from "../store/messageStore";
import { enqueueSend, flushOutbox, restoreOutbox } from "../store/outboxSync";
import { chatSocket } from "../ws/chatSocket";
import { defaultVaultRuntime } from "../vault/runtime";
import { setNativeVaultProvider } from "../vault/nativeProvider";
import { setVaultFileStorage } from "../vault/chunks";
import { makeTestVault, resetTestStorage } from "../vault/__tests__/fixtures";
import { putConversations } from "../localdb/conversations";
import { useVaultStore } from "../store/vaultStore";
import type { VaultContext, VaultFileStorage } from "../vault/types";

const USER = "file-outbox-recovery-test";
const CONV = "file-outbox-conversation";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let disk: Map<string, Uint8Array>;
let storage: VaultFileStorage;
let ctx: VaultContext;

/** 原生边界仅保存业务真正加密的分块和 manifest，不模拟旧明文 appdata。 */
function nativeFiles(): void {
  disk = new Map();
  const masters = new Map<string, Uint8Array>();
  const masterKey = (ref: { serverScope: string; userId: string; vaultId: string }) =>
    `${ref.serverScope}:${ref.userId}:${ref.vaultId}`;
  const key = (file: { fileId: string; generation: string }, index: number | string) =>
    `${file.fileId}:${file.generation}:${index}`;
  storage = {
    create: vi.fn(async () => undefined),
    write: vi.fn(async (_ref, file, index, bytes) => {
      disk.set(key(file, index), bytes.slice());
    }),
    finish: vi.fn(async (_ref, file, bytes) => {
      disk.set(key(file, "manifest"), bytes.slice());
    }),
    read: vi.fn(async (_ref, file, index) => {
      const bytes = disk.get(key(file, index));
      if (!bytes) throw new Error("ENOENT");
      return bytes.slice();
    }),
    readManifest: vi.fn(async (_ref, file) => {
      const bytes = disk.get(key(file, "manifest"));
      if (!bytes) throw new Error("ENOENT");
      return bytes.slice();
    }),
    remove: vi.fn(async (_ref, file) => {
      for (const id of disk.keys())
        if (id.startsWith(`${file.fileId}:${file.generation}:`)) disk.delete(id);
    }),
  };
  // 系统存储边界持有随机 master，冷启动仅按原作用域解包，业务仍认证读回包装和密文。
  setNativeVaultProvider({
    create: async (ref) => {
      const master = crypto.getRandomValues(new Uint8Array(32));
      masters.set(masterKey(ref), master.slice());
      return { master, wrapper: { kind: "native", provider: "keyring", format: 1 } };
    },
    unlock: async (ref) => {
      const master = masters.get(masterKey(ref));
      if (!master) throw new Error("key missing");
      return master.slice();
    },
  });
  setVaultFileStorage(storage);
}

/** 关闭旧运行时后重新用原包装解锁，不沿用内存 master 或乐观消息。 */
async function reopen(userId = USER): Promise<void> {
  clearMessageTimers();
  closeLocalStore();
  defaultVaultRuntime.close();
  ctx = await makeTestVault({ runtime: defaultVaultRuntime, userId });
  await initLocalStore(ctx);
}

/** 保存的一个附件包含独立认证分块和 manifest，均不能等于明文字节。 */
function expectStagedFile(): void {
  expect([...disk.keys()].filter((key) => key.endsWith(":manifest"))).toHaveLength(1);
  expect(disk.size).toBe(2);
  for (const bytes of disk.values()) expect(bytes).not.toEqual(PNG);
}

beforeEach(async () => {
  clearMessageTimers();
  defaultVaultRuntime.close();
  resetTestStorage();
  nativeFiles();
  await reopen();
  useVaultStore.setState({ snapshot: defaultVaultRuntime.getVaultSnapshot(), error: undefined });
  await putConversations(ctx, [
    {
      id: CONV,
      dto: { id: CONV, type: "private", name: "Peer", unreadCount: 0, isMuted: false },
      maxSeq: 0,
      clearedBeforeSeq: 0,
      updatedAt: Date.now(),
    },
  ]);
  setMessageMockMode(false);
  useMessageStore.setState({ messagesByConv: {} });
  // 下载 sink 不再承载原生上传副本，禁止借旧 appdata 接口明文降级。
  setFileSink({
    save: vi.fn(async () => {
      throw new Error("plain appdata forbidden");
    }),
    read: vi.fn(async () => {
      throw new Error("plain appdata forbidden");
    }),
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:expired-file-outbox");
  vi.spyOn(filesApi, "getUploadUrl").mockRejectedValue(new Error("offline"));
  vi.spyOn(filesApi, "uploadToTicket").mockResolvedValue(undefined);
  vi.spyOn(filesApi, "compressImage").mockResolvedValue({
    blob: new Blob([PNG], { type: "image/png" }),
    width: 1,
    height: 1,
  });
  vi.spyOn(chatSocket, "send").mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("blob URL expired")));
});

afterEach(async () => {
  __resetFileSink();
  clearMessageTimers();
  setNativeVaultProvider(null);
  setVaultFileStorage(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useMessageStore.setState({ messagesByConv: {} });
  closeLocalStore();
  defaultVaultRuntime.close();
  resetTestStorage();
});

it.each(["image/png", "application/pdf"])("blob 失效后文件重试保留原始 MIME %s", async (mime) => {
  const file = new File([PNG], "attachment.png", { type: mime });
  await useMessageStore.getState().sendFile(CONV, file);
  const message = useMessageStore.getState().messagesByConv[CONV][0];
  expect(message.status).toBe("failed");
  expectStagedFile();

  useMessageStore.getState().retrySend(CONV, message.id);
  await vi.waitFor(() => expect(filesApi.getUploadUrl).toHaveBeenCalledTimes(2));
  expect(vi.mocked(filesApi.getUploadUrl).mock.calls.map(([, mime]) => mime)).toEqual([mime, mime]);
});

it.each([
  ["file", "image/png"],
  ["image", "image/png"],
  ["voice", "audio/webm"],
] as const)("%s 上传前失败后可冷启动重试，ACK 清理记录和磁盘副本", async (kind, mime) => {
  const file = new File([PNG], "attachment.png", { type: mime });
  const store = useMessageStore.getState();
  if (kind === "file") await store.sendFile(CONV, file);
  else if (kind === "image") await store.sendImage(CONV, file);
  else await store.sendVoice(CONV, file, 1);
  const message = useMessageStore.getState().messagesByConv[CONV][0];
  expect(message.status).toBe("failed");
  expectStagedFile();

  // 清内存并重开同一账号数据库，不能把仍存活的乐观消息冒充冷启动恢复。
  await reopen();
  useMessageStore.setState({ messagesByConv: {} });
  const restored = await restoreOutbox(ctx);
  expect(restored).toContainEqual(
    expect.objectContaining({
      clientMsgId: message.clientMsgId,
      conversationId: CONV,
      kind,
      status: "failed",
    }),
  );
  expect(restored[0].file?.localUrl).toBeUndefined();
  expect(restored[0].image?.localUrl).toBeUndefined();
  expect(restored[0].voice?.localUrl).toBeUndefined();
  useMessageStore.getState().receiveMessage(restored[0]);
  vi.mocked(filesApi.getUploadUrl).mockResolvedValue({
    uploadUrl: "https://upload.invalid",
    objectKey: "uploads/recovered",
  });
  useMessageStore.getState().retrySend(CONV, message.id);
  await vi.waitFor(() =>
    expect(chatSocket.send).toHaveBeenCalledWith(
      "message.send",
      expect.objectContaining({
        content: expect.objectContaining({ type: kind, key: "uploads/recovered" }),
      }),
    ),
  );
  expect(vi.mocked(filesApi.getUploadUrl).mock.calls[1][1]).toBe(mime);
  expect(vi.mocked(filesApi.uploadToTicket).mock.calls[0][1].type).toBe(mime);

  // 上传完成、ACK 尚未到达时再重启，也要恢复气泡以处理 ACK 清理。
  await listOutbox(ctx);
  await reopen();
  useMessageStore.setState({ messagesByConv: {} });
  const uploaded = await restoreOutbox(ctx);
  expect(uploaded).toHaveLength(1);
  useMessageStore.getState().receiveMessage(uploaded[0]);
  const resend = vi.fn(() => true);
  await flushOutbox(ctx, resend);
  expect(resend).toHaveBeenCalledWith(
    expect.objectContaining({
      content: expect.objectContaining({ type: kind, key: "uploads/recovered" }),
    }),
  );
  await useMessageStore
    .getState()
    .applyAck(message.clientMsgId!, "server-recovered", CONV, 1, Date.now());
  await vi.waitFor(async () => {
    expect(await listOutbox(ctx)).toEqual([]);
    expect(disk.size).toBe(0);
  });
  expect(useMessageStore.getState().messagesByConv[CONV][0].status).toBe("sent");
});

it("自动补发跳过未上传草稿，仍发送旧文本和已上传附件载荷", async () => {
  await useMessageStore
    .getState()
    .sendFile(CONV, new File([PNG], "pending.png", { type: "image/png" }));
  const text = {
    client_msg_id: "old-text",
    conversation_id: CONV,
    content: { type: "text" as const, text: "old" },
  };
  const uploaded = {
    client_msg_id: "old-file",
    conversation_id: CONV,
    content: { type: "file" as const, key: "files/old.png", name: "old.png", size: 8 },
  };
  const draft: ChatMessage = {
    id: "old-text",
    clientMsgId: "old-text",
    conversationId: CONV,
    senderId: USER,
    kind: "text",
    text: "old",
    isSelf: true,
    time: "00:00",
    status: "failed",
    createdAtMs: Date.now(),
  };
  await enqueueSend({ context: ctx, draft, payload: text });
  await enqueueSend({
    context: ctx,
    draft: {
      ...draft,
      id: "old-file",
      clientMsgId: "old-file",
      kind: "file",
      text: undefined,
      file: { key: "files/old.png", name: "old.png", ext: "PNG", size: "8 B" },
    },
    payload: uploaded,
  });
  expect(await listOutbox(ctx)).toHaveLength(3);
  const send = vi.fn(() => true);
  await flushOutbox(ctx, send);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith(text);
  expect(send).toHaveBeenCalledWith(uploaded);
});

it("Web 不启用原生分块时不留下无法恢复的上传草稿，也不明文暂存", async () => {
  setNativeVaultProvider(null);
  await reopen("web-file-outbox-user");
  const save = vi.fn(async () => null);
  setFileSink({
    save,
    read: async () => {
      throw new Error("no appdata");
    },
  });
  await useMessageStore
    .getState()
    .sendFile(CONV, new File([PNG], "web.png", { type: "image/png" }));
  expect(await listOutbox(ctx)).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});

it("副本丢失时暂停保险库并保留密封草稿，解锁仍可恢复失败气泡且不发空帧", async () => {
  await useMessageStore
    .getState()
    .sendFile(CONV, new File([PNG], "lost.png", { type: "image/png" }));
  const [draft] = await restoreOutbox(ctx);
  expect(useVaultStore.getState().snapshot.phase).toBe("ready");
  useMessageStore.setState({ messagesByConv: { [CONV]: [draft] } });
  disk.clear();
  useMessageStore.getState().retrySend(CONV, draft.id);
  await vi.waitFor(() => expect(useVaultStore.getState().snapshot.phase).toBe("unavailable"));
  expect(useMessageStore.getState().messagesByConv).toEqual({});
  expect(filesApi.getUploadUrl).toHaveBeenCalledTimes(1);
  expect(chatSocket.send).not.toHaveBeenCalled();
  await reopen();
  expect(await listOutbox(ctx)).toHaveLength(1);
  expect(await restoreOutbox(ctx)).toMatchObject([
    { clientMsgId: draft.clientMsgId, status: "failed" },
  ]);
});

it("换账号期间迟到的写盘不能把上传草稿写进新账号", async () => {
  let entered!: () => void;
  let finish!: () => void;
  const writing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const write = storage.write;
  vi.mocked(storage.write).mockImplementationOnce(async (...args) => {
    entered();
    await finished;
    await write(...args);
  });
  const sending = useMessageStore
    .getState()
    .sendFile(CONV, new File([PNG], "late.png", { type: "image/png" }));
  await writing;
  await reopen("other-file-outbox-user");
  useMessageStore.setState({ messagesByConv: {} });
  finish();
  await sending;
  expect(await listOutbox(ctx)).toEqual([]);
  await reopen();
  expect(await restoreOutbox(ctx)).toEqual([]);
});
