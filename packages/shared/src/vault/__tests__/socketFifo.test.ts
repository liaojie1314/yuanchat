import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatSocket } from "../../ws/chatSocket";

/** 只替代网络表面，帧排序和断开均由实际 ChatSocket 实现。 */
class Socket {
  static OPEN = 1;
  static latest: Socket;
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  constructor(_url: string) {
    Socket.latest = this;
  }
  send(value: string) {
    this.sent.push(value);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.readyState = Socket.OPEN;
    this.onopen?.();
  }
  frame(seq: number) {
    this.onmessage?.({
      data: JSON.stringify({
        type: "message.read",
        payload: { conversation_id: "c", user_id: "u", seq },
      }),
    });
  }
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", Socket);
  chatSocket.setTokenProvider(
    () => "test-token",
    () => "test-session",
  );
});
afterEach(() => {
  chatSocket.disconnect();
  chatSocket.onConnected = null;
  chatSocket.onReconnect = null;
  chatSocket.onFrameError = null;
  vi.unstubAllGlobals();
});

it("后到帧必须等待前一帧的异步提交，保持服务端顺序", async () => {
  let release!: () => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  chatSocket.setHandlers({
    "message.read": async (p) => {
      seen.push(`start-${p.seq}`);
      if (p.seq === 1) {
        started();
        await hold;
      }
      seen.push(`end-${p.seq}`);
    },
  });
  chatSocket.connect();
  Socket.latest.open();
  Socket.latest.frame(1);
  await began;
  Socket.latest.frame(2);
  expect(seen).toEqual(["start-1"]);
  release();
  await vi.waitFor(() => expect(seen).toEqual(["start-1", "end-1", "start-2", "end-2"]));
});

it("有界队列溢出即断开，冻结帧后的队列不再继续推进", async () => {
  let release!: () => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: number[] = [];
  chatSocket.setHandlers({
    "message.read": async (p) => {
      seen.push(p.seq);
      started();
      await hold;
    },
  });
  chatSocket.onFrameError = vi.fn();
  chatSocket.connect();
  Socket.latest.open();
  Socket.latest.frame(1);
  await began;
  for (let seq = 2; seq <= 257; seq++) Socket.latest.frame(seq);
  expect(Socket.latest.readyState).toBe(3);
  release();
  await Promise.resolve();
  await Promise.resolve();
  expect(seen).toEqual([1]);
  expect(chatSocket.onFrameError).toHaveBeenCalledOnce();
});

it("离线消息只有持久 outbox 重发源，连接建立不另发内存帧副本", () => {
  chatSocket.send("message.send", {
    conversation_id: "c",
    client_msg_id: "cid",
    content: { type: "text", text: "once" },
  });
  Socket.latest.open();
  expect(Socket.latest.sent).toEqual([]);
});
