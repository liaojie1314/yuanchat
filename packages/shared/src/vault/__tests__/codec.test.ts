import { afterEach, describe, expect, it, vi } from "vitest";
import { decrypt, encrypt, utf8ToBytes } from "../../crypto/primitives";
import { createVaultId, deriveVaultScope, openJson, sealJson } from "../codec";
import type { RowAddress, VaultRef } from "../types";

const ref: VaultRef = { serverScope: "a".repeat(64), userId: "user-a", vaultId: "b".repeat(32) };
const master = new Uint8Array(32).fill(7);
const address: RowAddress = {
  store: "messages",
  key: "message-a",
  index: { seq: 7, conversationId: "room-a" },
};
const value = { text: "只留在保险库里的哨兵 🔐", reply: null, tags: ["中文", 3, false] };

afterEach(() => vi.unstubAllGlobals());

describe("记录封套与作用域", () => {
  it("规范化主机、默认端口和尾斜杠，同时保留账号与服务路径", async () => {
    const scope = await deriveVaultScope("HTTPS://EXAMPLE.TEST:443/api///", "user-a");
    expect(scope).toEqual({
      serverScope: "066c887c55bc422605d7b5dd62443bcff0dbfb13bb965b4a981a372b94a7367d",
      userId: "user-a",
    });
    expect(await deriveVaultScope("https://example.test/api/", "user-a")).toEqual(scope);
    for (const url of [
      "http://example.test/api",
      "https://example.test:444/api",
      "https://example.test/api/v2",
    ]) {
      expect((await deriveVaultScope(url, "user-a")).serverScope).not.toBe(scope.serverScope);
    }
    expect((await deriveVaultScope("https://example.test/api", "user-b")).userId).toBe("user-b");
  });

  it.each([
    "file:///private",
    "/api",
    "https://user:password@example.test",
    "https://example.test/?token=x",
    "https://example.test/#x",
  ])("拒绝不适合隔离 REST 数据的基址 %s", async (url) => {
    await expect(deriveVaultScope(url, "user-a")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("记录使用独立随机 nonce，读回保持 JSON 内容且不暴露正文", () => {
    const first = sealJson(ref, master, address, 1, value);
    const second = sealJson(ref, master, address, 1, value);
    expect(first.nonce).not.toEqual(second.nonce);
    expect(first.ciphertext).not.toEqual(second.ciphertext);
    expect(JSON.stringify(first)).not.toContain(value.text);
    expect(openJson(ref, master, address, 1, first)).toEqual(value);
    expect(openJson(ref, master, address, 1, second)).toEqual(value);
    expect(createVaultId()).not.toBe(createVaultId());
  });

  it("索引插入顺序不改变认证语义，AAD 采用稳定的版本化字段顺序", () => {
    const sealed = sealJson(ref, master, address, 1, value);
    const reversed: RowAddress = { ...address, index: { conversationId: "room-a", seq: 7 } };
    expect(openJson(ref, master, reversed, 1, sealed)).toEqual(value);
    const aad = utf8ToBytes(
      JSON.stringify([
        "yuanchat-vault",
        1,
        "a".repeat(64),
        "user-a",
        "b".repeat(32),
        "messages",
        "message-a",
        [
          ["conversationId", "room-a"],
          ["seq", 7],
        ],
        1,
      ]),
    );
    expect(
      JSON.parse(new TextDecoder().decode(decrypt(master, sealed.nonce, sealed.ciphertext, aad))),
    ).toEqual(value);
  });

  it.each([
    ["账号", { ...ref, userId: "user-b" }, address, 1],
    ["服务", { ...ref, serverScope: "c".repeat(64) }, address, 1],
    ["保险库", { ...ref, vaultId: "d".repeat(32) }, address, 1],
    ["集合", ref, { ...address, store: "outbox" as const }, 1],
    ["主键", ref, { ...address, key: "message-b" }, 1],
    ["会话", ref, { ...address, index: { ...address.index, conversationId: "room-b" } }, 1],
    ["序号", ref, { ...address, index: { ...address.index, seq: 8 } }, 1],
    ["版本", ref, address, 2],
  ] as const)("密文挪到不同%s必须拒绝", (_name, otherRef, otherAddress, revision) => {
    const sealed = sealJson(ref, master, address, 1, value);
    expect(() => openJson(otherRef, master, otherAddress, revision, sealed)).toThrowError(
      "corrupt",
    );
  });

  it("作用域散列不依赖仅安全上下文提供的 SubtleCrypto", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    await expect(deriveVaultScope("https://example.test/api", "user-a")).resolves.toEqual({
      serverScope: "066c887c55bc422605d7b5dd62443bcff0dbfb13bb965b4a981a372b94a7367d",
      userId: "user-a",
    });
  });

  it("错主密钥、nonce、密文和认证标签都不能读出正文", () => {
    const sealed = sealJson(ref, master, address, 1, value);
    expect(() => openJson(ref, new Uint8Array(32).fill(8), address, 1, sealed)).toThrowError(
      "corrupt",
    );
    for (const field of ["nonce", "ciphertext"] as const) {
      for (const index of [0, sealed[field].length - 1]) {
        const changed = { ...sealed, [field]: sealed[field].slice() };
        changed[field][index] ^= 1;
        expect(() => openJson(ref, master, address, 1, changed)).toThrowError("corrupt");
      }
    }
  });

  it("拒绝未知版本、截断和过大的封套，不修改原封套", () => {
    const sealed = sealJson(ref, master, address, 1, value);
    expect(() => openJson(ref, master, address, 1, { ...sealed, format: 2 })).toThrowError(
      "unsupported-version",
    );
    for (const changed of [
      null,
      { ...sealed, nonce: [1, 2] },
      { ...sealed, ciphertext: new Uint8Array(15) },
      { ...sealed, ciphertext: new Uint8Array(4 * 1024 * 1024 + 17) },
    ]) {
      expect(() => openJson(ref, master, address, 1, changed)).toThrowError("corrupt");
    }
    expect(openJson(ref, master, address, 1, sealed)).toEqual(value);
  });

  it("认证成功但不是有效 JSON 的记录仍保留为损坏，不返回空值", () => {
    const aad = utf8ToBytes(
      JSON.stringify([
        "yuanchat-vault",
        1,
        ref.serverScope,
        ref.userId,
        ref.vaultId,
        "messages",
        "message-a",
        [
          ["conversationId", "room-a"],
          ["seq", 7],
        ],
        1,
      ]),
    );
    for (const bytes of [utf8ToBytes("{broken"), new Uint8Array([34, 0xc3, 0x28, 34])]) {
      const sealed = { format: 1, vaultId: ref.vaultId, ...encrypt(master, bytes, aad) };
      expect(() => openJson(ref, master, address, 1, sealed)).toThrowError("corrupt");
    }
  });

  it.each([
    { input: undefined },
    { input: { dropped: undefined } },
    { input: { invalid: NaN } },
    { input: new Date(0) },
    { input: new Map() },
    { input: [() => 1] },
    { input: Array(2) },
  ])("不能静默丢弃或改写非 JSON 数据 %#", ({ input }) => {
    expect(() => sealJson(ref, master, address, 1, input)).toThrowError("corrupt");
  });

  it.each(["serverScope", "vaultId"] as const)("%s 不能通过隐式转换冒充字符串身份", (field) => {
    const malformed = { ...ref, [field]: [ref[field]] } as unknown as VaultRef;
    expect(() => sealJson(malformed, master, address, 1, value)).toThrowError("corrupt");
  });

  it("索引和正文必须有界，循环结构也不得进入持久化", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const input of [cyclic, "中".repeat(1400000)])
      expect(() => sealJson(ref, master, address, 1, input)).toThrowError("corrupt");
    expect(() =>
      sealJson(ref, master, { ...address, key: "中".repeat(400) }, 1, value),
    ).toThrowError("corrupt");
    expect(() =>
      sealJson(ref, master, { ...address, index: { seq: Infinity } }, 1, value),
    ).toThrowError("corrupt");
    expect(() => sealJson(ref, master, address, -1, value)).toThrowError("corrupt");
  });

  it("没有安全随机源时不返回封套或固定标识", () => {
    vi.stubGlobal("crypto", undefined);
    expect(() => createVaultId()).toThrowError("unavailable");
    expect(() => sealJson(ref, master, address, 1, value)).toThrowError("unavailable");
  });
});
