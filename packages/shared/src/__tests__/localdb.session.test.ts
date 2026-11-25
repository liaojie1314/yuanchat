import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  initLocalStore,
  localDb,
  closeLocalStore,
  purgeLocalStore,
  putMessages,
  listMessagesDesc,
} from "../localdb";
import { defaultVaultRuntime } from "../vault/runtime";
import {
  makeTestVault,
  makeTestRuntime,
  resetTestStorage,
  readRawRow,
} from "../vault/__tests__/fixtures";
import { withVaultWrite, prepareVaultWrite, commitVaultBatch } from "../vault/writer";

beforeEach(() => {
  defaultVaultRuntime.close();
  closeLocalStore();
  resetTestStorage();
});
afterEach(() => {
  defaultVaultRuntime.close();
  closeLocalStore();
  resetTestStorage();
});
describe("认证保险库句柄桥", () => {
  it("未初始化时没有旧L1句柄", () => {
    expect(localDb()).toBeNull();
  });
  it("只接受ready ctx，锁定之后不伪装成未命中", async () => {
    const runtime = makeTestRuntime();
    const ctx = await makeTestVault({ runtime });
    await initLocalStore(ctx);
    expect(localDb()).not.toBeNull();
    await runtime.lockVault();
    expect(() => localDb()).toThrow();
    await expect(initLocalStore(ctx)).rejects.toMatchObject({ code: "stale" });
  });
  it("切换ready ctx不会把另一账号消息读进新作用域", async () => {
    const a = await makeTestVault({ userId: "a" });
    const b = await makeTestVault({ userId: "b" });
    await initLocalStore(a);
    await putMessages(a, [
      {
        id: "a1",
        conversationId: "c",
        seq: 1,
        mediaKeys: [],
        dto: {
          id: "a1",
          conversationId: "c",
          seq: 1,
          kind: "text",
          senderId: "a",
          isSelf: true,
          text: "A",
          time: "00:00",
        },
      },
    ]);
    await initLocalStore(b);
    expect(await listMessagesDesc(b, "c", 0, 10)).toHaveLength(0);
    expect(await listMessagesDesc(a, "c", 0, 10)).toHaveLength(1);
  });
  it("普通退出清内容且保留keys，而非删保险库重建", async () => {
    const ctx = await makeTestVault({ runtime: defaultVaultRuntime });
    await initLocalStore(ctx);
    await withVaultWrite(ctx, async (lease) =>
      commitVaultBatch(lease, [
        await prepareVaultWrite(
          ctx,
          { store: "keys", key: "identity", index: {} },
          "test-only-key",
          null,
        ),
        await prepareVaultWrite(
          ctx,
          { store: "meta", key: "content", index: {} },
          "test-content",
          null,
        ),
      ]),
    );
    await purgeLocalStore();
    expect(localDb()).toBeNull();
    expect(await readRawRow(ctx, "keys", "identity")).toBeDefined();
    expect(await readRawRow(ctx, "meta", "content")).toBeUndefined();
  });
  it("关闭桥只释放引用，未初始化清理幂等", async () => {
    const ctx = await makeTestVault();
    await initLocalStore(ctx);
    closeLocalStore();
    expect(localDb()).toBeNull();
    await expect(purgeLocalStore()).resolves.toBeUndefined();
  });
});
