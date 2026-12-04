/** 管理端审核媒体的加载、重签与关闭回归。 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@yuanchat/design-system/i18n";
import type { AdminMessage, MessageMedia } from "../api";

const getMessageMedia = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ getMessageMedia }));
import { MessageMediaCell } from "../components/MessageMedia";

const thumb = "https://media.example.test/preview";
const fresh = "https://media.example.test/fresh";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  getMessageMedia.mockReset();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function message(message_type: number, id = "message-1"): AdminMessage {
  return {
    id,
    conversation_id: "conversation-1",
    sender_id: "sender-1",
    sender_nickname: "Tester",
    message_type,
    content: '{"key":"images/test.png","name":"test.png","width":640,"height":480}',
    seq: 3,
    created_at: "2026-11-03T00:00:00Z",
  };
}

function signed(url: string, message_type = 2): MessageMedia {
  return { url, expires_in: 600, message_type, object_key: "images/test.png" };
}

function findButton(key: string) {
  return [...document.querySelectorAll("button")].find((item) => {
    const label = i18n.t(key);
    return item.getAttribute("aria-label") === label || item.textContent?.trim() === label;
  });
}

it.each([2, 8])("类型 %i 签名后挂载图片并保留固定大小直到解码", async (type) => {
  getMessageMedia.mockResolvedValue(signed(thumb, type));
  await act(async () => root.render(<MessageMediaCell message={message(type)} />));

  const img = host.querySelector("img");
  expect(img?.src).toBe(thumb);
  expect(img?.width).toBe(48);
  expect(img?.height).toBe(48);
  expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
  await act(async () => img?.dispatchEvent(new Event("load")));
  expect(host.querySelector('[aria-busy="true"]')).toBeNull();
  expect(host.querySelector("img")).toBe(img);
});

it("图片解码失败后重签，打开大图时再检查当前管理权限", async () => {
  getMessageMedia
    .mockResolvedValueOnce(signed(thumb))
    .mockResolvedValueOnce(signed(fresh))
    .mockResolvedValueOnce(signed(`${fresh}/full`));
  await act(async () => root.render(<MessageMediaCell message={message(2)} />));
  await act(async () => host.querySelector("img")?.dispatchEvent(new Event("error")));
  expect(findButton("common.retry")).toBeDefined();
  await act(async () => findButton("common.retry")?.click());
  const retried = host.querySelector("img");
  expect(retried?.src).toBe(fresh);
  await act(async () => retried?.dispatchEvent(new Event("load")));
  await act(async () => findButton("chat.image.open")?.click());
  const dialog = document.querySelector('dialog[open], [role="dialog"]');
  expect(dialog?.querySelector("img")?.src).toBe(`${fresh}/full`);
  await act(async () => findButton("common.close")?.click());
  expect(document.querySelector('dialog[open], [role="dialog"]')).toBeNull();
  expect(getMessageMedia.mock.calls).toEqual([["message-1"], ["message-1"], ["message-1"]]);
});

it("旧行签名晚到时保留新行的图片", async () => {
  let resolveOld!: (value: MessageMedia) => void;
  getMessageMedia
    .mockReturnValueOnce(new Promise<MessageMedia>((resolve) => (resolveOld = resolve)))
    .mockResolvedValueOnce(signed(fresh));
  await act(async () => root.render(<MessageMediaCell message={message(2)} />));
  await act(async () => root.render(<MessageMediaCell message={message(2, "message-2")} />));
  await act(async () => resolveOld(signed(thumb)));
  expect(host.querySelector("img")?.src).toBe(fresh);
});

it("无封面视频仍可播放，离开舞台时销毁视频元素", async () => {
  getMessageMedia.mockResolvedValue(signed(fresh, 5));
  await act(async () => root.render(<MessageMediaCell message={message(5)} />));
  expect(host.querySelector("img")).toBeNull();
  await act(async () => findButton("media.videoPlay")?.click());
  expect(document.querySelector("video")?.src).toBe(fresh);
  await act(async () => root.render(null));
  expect(document.querySelector("video")).toBeNull();
});
