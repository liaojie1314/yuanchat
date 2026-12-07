import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPreKeyBundle, fetchPreKeyCount, uploadKeys } from "../../api/e2ee";
import { decryptFrom, encryptFor, initE2EE, replenishOneTimeKeys } from "../../crypto/e2eeManager";
import {
  deserializeKeyMaterial,
  loadKeyMaterial,
  serializeKeyMaterial,
} from "../../crypto/keyStore";
import { makeTestVault, resetTestStorage } from "./fixtures";
import { makeE2eePair } from "./messagingFixtures";
import { withVaultWrite } from "../writer";

vi.mock("../../api/e2ee", () => ({
  fetchPreKeyBundle: vi.fn(),
  fetchPreKeyCount: vi.fn(),
  uploadKeys: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const uploaded = { uploaded: true, one_time_prekeys_remaining: 100 };
beforeEach(() => {
  resetTestStorage();
  vi.resetAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetTestStorage();
});

describe("网络等待期间的发布与发送协调", () => {
  it("身份发布在网络等待期间释放 writer，重启不重传已尝试的 OTK", async () => {
    const ctx = await makeTestVault();
    const request = deferred<typeof uploaded>();
    vi.mocked(uploadKeys).mockReturnValueOnce(request.promise).mockResolvedValue(uploaded);
    const pending = initE2EE(ctx);
    await vi.waitFor(() => expect(uploadKeys).toHaveBeenCalledTimes(1));
    let entered = false;
    const probe = withVaultWrite(ctx, async () => {
      entered = true;
    });
    try {
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 500 });
    } finally {
      request.resolve(uploaded);
      await pending;
      await probe;
    }
    const second = await makeTestVault({ sessionId: ctx.sessionId });
    await initE2EE(second);
    expect(vi.mocked(uploadKeys).mock.calls[0][0].one_time_prekeys).toHaveLength(100);
    expect(vi.mocked(uploadKeys).mock.calls[1][0].one_time_prekeys).toBeUndefined();
  });

  it("补充请求未返回时仍可接收首帧，迟到响应不复活已消费 OTK", async () => {
    const pair = await makeE2eePair();
    const request = deferred<typeof uploaded>();
    vi.mocked(fetchPreKeyCount).mockResolvedValue({ remaining: 0 });
    vi.mocked(uploadKeys).mockReturnValue(request.promise);
    const pending = replenishOneTimeKeys(pair.bob);
    await vi.waitFor(() => expect(uploadKeys).toHaveBeenCalledTimes(1));
    let received = false;
    const receiving = decryptFrom(pair.bob, pair.deliver(pair.firstCipher("发布期间接收"))).then(
      (message) => {
        expect(message.text).toBe("发布期间接收");
        received = true;
      },
    );
    try {
      await vi.waitFor(() => expect(received).toBe(true), { timeout: 500 });
    } finally {
      request.resolve(uploaded);
      await pending;
      await receiving;
    }
    const material = (await loadKeyMaterial(pair.bob))!;
    expect(material.oneTimePreKeys.some((key) => key.id === 1)).toBe(false);
    expect(material.oneTimePreKeys).toHaveLength(101);
    expect(material.nextOneTimeKeyId).toBe(103);
  });

  it("上传失败与新标签重试保留身份和旧私钥，只用新编号补充", async () => {
    const ctx = await makeTestVault();
    vi.mocked(uploadKeys)
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue(uploaded);
    await expect(initE2EE(ctx)).rejects.toThrow("response lost");
    const initial = (await loadKeyMaterial(ctx))!;
    const next = await makeTestVault({ sessionId: ctx.sessionId });
    await initE2EE(next);
    expect(vi.mocked(uploadKeys).mock.calls[1][0].one_time_prekeys).toBeUndefined();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    vi.mocked(fetchPreKeyCount).mockResolvedValue({ remaining: 0 });
    await replenishOneTimeKeys(next);
    const material = (await loadKeyMaterial(next))!;
    expect(material.identity).toEqual(initial.identity);
    expect(material.oneTimePreKeys.slice(0, 100)).toEqual(initial.oneTimePreKeys);
    expect(material.oneTimePreKeys).toHaveLength(200);
    expect(vi.mocked(uploadKeys).mock.calls[2][0].one_time_prekeys![0].key_id).toBe(101);
  });

  it.each([
    { uploaded: false, one_time_prekeys_remaining: 100 },
    { uploaded: true, one_time_prekeys_remaining: -1 },
    null,
  ])("非成功上传响应不能清发布意图或宣称初始化完成：%o", async (response) => {
    const ctx = await makeTestVault();
    vi.mocked(uploadKeys).mockResolvedValue(response as typeof uploaded);
    await expect(initE2EE(ctx).then(() => undefined)).rejects.toMatchObject({
      code: "unavailable",
    });
    const material = (await loadKeyMaterial(ctx))!;
    expect(material.publication?.attempted).toBe(true);
    expect(material.oneTimePreKeys).toHaveLength(100);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])("拒绝无效发布到期值 %s", async (expiresAt) => {
    const pair = await makeE2eePair();
    const value = serializeKeyMaterial(pair.bobMaterial);
    value.publication = { ids: [1], attempted: true, expiresAt };
    expect(() => deserializeKeyMaterial(value)).toThrow(
      expect.objectContaining({ code: "corrupt" }),
    );
  });

  it("另一标签不能并发补充未到期意图，旧响应也不能清除新批次", async () => {
    const pair = await makeE2eePair();
    const other = await makeTestVault({ userId: "bob", sessionId: "b" });
    const first = deferred<typeof uploaded>();
    const second = deferred<typeof uploaded>();
    vi.mocked(fetchPreKeyCount).mockResolvedValue({ remaining: 0 });
    vi.mocked(uploadKeys).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const pending = replenishOneTimeKeys(pair.bob);
    await vi.waitFor(() => expect(uploadKeys).toHaveBeenCalledTimes(1));
    try {
      await expect(replenishOneTimeKeys(other)).rejects.toMatchObject({ code: "busy" });
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
      const next = replenishOneTimeKeys(other);
      await vi.waitFor(() => expect(uploadKeys).toHaveBeenCalledTimes(2));
      const marker = (await loadKeyMaterial(other))!.publication;
      first.resolve(uploaded);
      await pending;
      expect((await loadKeyMaterial(other))!.publication).toEqual(marker);
      expect(vi.mocked(uploadKeys).mock.calls[1][0].one_time_prekeys![0].key_id).toBe(103);
      second.resolve(uploaded);
      await next;
      expect((await loadKeyMaterial(other))!.publication).toBeUndefined();
      expect((await loadKeyMaterial(other))!.oneTimePreKeys).toHaveLength(202);
    } finally {
      first.resolve(uploaded);
      second.resolve(uploaded);
      await pending;
    }
  });

  it("首次 bundle 请求等待时第二标签可发送，迟到请求重读棘轮而不重建会话", async () => {
    const pair = await makeE2eePair();
    const other = await makeTestVault({ userId: "alice", sessionId: "a" });
    const first = deferred<typeof pair.remoteBundle>();
    vi.mocked(fetchPreKeyBundle)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(pair.remoteBundle);
    const pending = encryptFor(pair.makeIntent("迟到", "late"));
    await vi.waitFor(() => expect(fetchPreKeyBundle).toHaveBeenCalledTimes(1));
    let completed = false;
    const next = encryptFor({ ...pair.makeIntent("先发", "early"), context: other }).then(
      (payload) => {
        completed = true;
        return payload;
      },
    );
    try {
      await vi.waitFor(() => expect(completed).toBe(true), { timeout: 500 });
    } finally {
      first.resolve(pair.remoteBundle);
    }
    const early = await next;
    const late = await pending;
    expect(early.content).toMatchObject({ type: "e2ee", n: 0 });
    expect(late.content).toMatchObject({ type: "e2ee", n: 1 });
    expect(await decryptFrom(pair.bob, pair.deliver(early, 1))).toMatchObject({ text: "先发" });
    expect(await decryptFrom(pair.bob, pair.deliver(late, 2))).toMatchObject({ text: "迟到" });
  });
});
