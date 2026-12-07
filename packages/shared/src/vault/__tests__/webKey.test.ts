import { afterEach, describe, expect, it, vi } from "vitest";
import { openJson, sealJson } from "../codec";
import { createWebMaster, rewrapWebMaster, unwrapWebMaster } from "../webKey";
import type { VaultRef } from "../types";

const ref: VaultRef = { serverScope: "a".repeat(64), userId: "user-a", vaultId: "b".repeat(32) };
const password = "  只属于本机的 local password  ";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Web 口令保护独立主密钥", () => {
  it("只持久化包装后的随机 master，正确口令可以重开同一份密文", async () => {
    const first = await createWebMaster(ref, password);
    const second = await createWebMaster(ref, password);
    expect(first.master).toHaveLength(32);
    expect(first.master).not.toEqual(second.master);
    expect(first.wrapper.salt).not.toEqual(second.wrapper.salt);
    expect(JSON.stringify(first.wrapper)).not.toContain(password);
    expect(first.wrapper.ciphertext).not.toEqual(first.master);
    const message = {
      store: "messages" as const,
      key: "m1",
      index: { conversationId: "c1", seq: 1 },
    };
    const sealed = sealJson(ref, first.master, message, 1, { text: "重启后仍可读的哨兵" });
    const restored = await unwrapWebMaster(ref, password, first.wrapper);
    expect(openJson(ref, restored, message, 1, sealed)).toEqual({ text: "重启后仍可读的哨兵" });
  });

  it("不修剪或规范化口令，错误口令也不会改写已有封套", async () => {
    const original = await createWebMaster(ref, password);
    const before = JSON.stringify(original.wrapper);
    await expect(unwrapWebMaster(ref, password.trim(), original.wrapper)).rejects.toMatchObject({
      code: "locked",
    });
    await expect(
      unwrapWebMaster(ref, "wrong local password", original.wrapper),
    ).rejects.toMatchObject({ code: "locked" });
    expect(JSON.stringify(original.wrapper)).toBe(before);
    expect(await unwrapWebMaster(ref, password, original.wrapper)).toEqual(original.master);
    const composed = await createWebMaster(ref, "phrase with café inside");
    await expect(
      unwrapWebMaster(ref, "phrase with cafe\u0301 inside", composed.wrapper),
    ).rejects.toMatchObject({ code: "locked" });
  });

  it("包裹可由独立的标准 PBKDF2-SHA256 600000 次派生解开", async () => {
    const { wrapper, master } = await createWebMaster(ref, password);
    const material = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    const kek = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: wrapper.salt, iterations: 600000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const associated = new TextEncoder().encode(
      JSON.stringify([
        "yuanchat-vault-master",
        1,
        "web",
        "a".repeat(64),
        "user-a",
        "b".repeat(32),
        "PBKDF2-SHA256",
        600000,
        Array.from(wrapper.salt),
      ]),
    );
    const restored = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: wrapper.nonce, additionalData: associated, tagLength: 128 },
      kek,
      wrapper.ciphertext,
    );
    expect(new Uint8Array(restored)).toEqual(master);
  });

  it("改本地口令只重新包裹已有 master，不更换数据密钥", async () => {
    const original = await createWebMaster(ref, password);
    const next = await rewrapWebMaster(ref, original.master, "another local passphrase");
    expect(await unwrapWebMaster(ref, "another local passphrase", next)).toEqual(original.master);
    await expect(unwrapWebMaster(ref, password, next)).rejects.toMatchObject({ code: "locked" });
    await expect(rewrapWebMaster(ref, original.master, "short")).rejects.toMatchObject({
      code: "locked",
    });
    expect(await unwrapWebMaster(ref, password, original.wrapper)).toEqual(original.master);
  });

  it.each([
    { ...ref, userId: "user-b" },
    { ...ref, serverScope: "c".repeat(64) },
    { ...ref, vaultId: "d".repeat(32) },
  ])("同口令不能跨账号、服务或保险库移用 master 包裹 %#", async (otherRef) => {
    const original = await createWebMaster(ref, password);
    await expect(unwrapWebMaster(otherRef, password, original.wrapper)).rejects.toMatchObject({
      code: "locked",
    });
  });

  it("包裹数据任何认证位发生变化都拒绝解锁", async () => {
    const { wrapper } = await createWebMaster(ref, password);
    for (const field of ["salt", "nonce", "ciphertext"] as const) {
      const altered = { ...wrapper, [field]: wrapper[field].slice() };
      altered[field][altered[field].length - 1] ^= 1;
      await expect(unwrapWebMaster(ref, password, altered)).rejects.toMatchObject({
        code: "locked",
      });
    }
  });

  it("未知格式和恶意 KDF 参数在使用平台 KDF 前拒绝", async () => {
    const { wrapper } = await createWebMaster(ref, password);
    vi.spyOn(crypto.subtle, "deriveKey").mockRejectedValue(new Error("unexpected KDF"));
    await expect(unwrapWebMaster(ref, password, { ...wrapper, format: 9 })).rejects.toMatchObject({
      code: "unsupported-version",
    });
    for (const bad of [
      null,
      { ...wrapper, iterations: 1e12 },
      { ...wrapper, iterations: 1 },
      { ...wrapper, kdf: "PBKDF2-SHA1" },
      { ...wrapper, salt: new Uint8Array(15) },
      { ...wrapper, nonce: new Uint8Array(13) },
      { ...wrapper, ciphertext: new Uint8Array(49) },
    ]) {
      await expect(unwrapWebMaster(ref, password, bad)).rejects.toMatchObject({ code: "corrupt" });
    }
  });

  it("初始口令按 Unicode 字符计数，并在 UTF-8 字节上限内保留原字符", async () => {
    await expect(createWebMaster(ref, "😀".repeat(11))).rejects.toMatchObject({ code: "locked" });
    const twelve = await createWebMaster(ref, "😀".repeat(12));
    expect(await unwrapWebMaster(ref, "😀".repeat(12), twelve.wrapper)).toEqual(twelve.master);
    await expect(createWebMaster(ref, "中".repeat(342))).rejects.toMatchObject({ code: "locked" });
    await expect(createWebMaster(ref, "broken surrogate \uD800")).rejects.toMatchObject({
      code: "locked",
    });
    await expect(createWebMaster(ref, "broken surrogate \uDC00")).rejects.toMatchObject({
      code: "locked",
    });
  });

  it("WebCrypto 或随机源不可用时不能生成可持久化明文替代品", async () => {
    vi.stubGlobal("crypto", undefined);
    await expect(createWebMaster(ref, password)).rejects.toMatchObject({ code: "unavailable" });
    vi.stubGlobal("crypto", {
      getRandomValues: () => {
        throw new Error("random unavailable");
      },
    });
    await expect(createWebMaster(ref, password)).rejects.toMatchObject({ code: "unavailable" });
  });
});
