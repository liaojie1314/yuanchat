import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { resetTestStorage, TEST_PASSWORD } from "./fixtures";

let dispose = () => {};
let runtime: typeof import("../runtime").defaultVaultRuntime;
let auth: typeof import("../../store/authStore").useAuthStore;
let vault: typeof import("../../store/vaultStore").useVaultStore;
let messages: typeof import("../../store/messageStore").useMessageStore;

beforeEach(async () => {
  resetTestStorage();
  vi.resetModules();
  vi.stubGlobal("window", {
    localStorage,
    location: { reload: vi.fn() },
    addEventListener() {},
    removeEventListener() {},
  });
  ({ useAuthStore: auth } = await import("../../store/authStore"));
  ({ defaultVaultRuntime: runtime } = await import("../runtime"));
  ({ useVaultStore: vault } = await import("../../store/vaultStore"));
  ({ useMessageStore: messages } = await import("../../store/messageStore"));
  const { installVaultLifecycle } = await import("../../store/localStoreLifecycle");
  dispose = installVaultLifecycle();
  auth.setState({
    user: { id: "lifecycle-a", nickname: "A" },
    sessionId: "session-a",
    accessToken: "access-a",
    refreshToken: "refresh-a",
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
  await vault.getState().prepare();
  await vault.getState().open({ password: TEST_PASSWORD });
});

afterEach(() => {
  dispose();
  runtime?.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 保留可读内容同时记录原始密文，以区别正确清理与无条件删库。 */
async function seed() {
  const ctx = runtime.currentVault();
  const { withVaultWrite, prepareVaultWrite, commitVaultBatch } = await import("../writer");
  const content = { store: "meta" as const, key: "test-private", index: {} };
  const key = { store: "keys" as const, key: "test-identity", index: {} };
  const archive = { store: "legacyArchive" as const, key: "test-archive", index: {} };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(
      lease,
      await Promise.all([
        prepareVaultWrite(ctx, content, "本地正文", null),
        prepareVaultWrite(ctx, key, "本地身份", null),
        prepareVaultWrite(ctx, archive, "隔离材料", null),
      ]),
    );
  });
  messages.setState({
    messagesByConv: {
      chat: [
        {
          id: "visible",
          conversationId: "chat",
          kind: "text",
          isSelf: true,
          text: "可见正文",
          time: "",
        },
      ],
    },
  });
  return { ctx, content, key, archive };
}

it("手动锁定立即清画面但保留磁盘内容，正确解锁能读回正文", async () => {
  const { content } = await seed();
  const locking = vault.getState().lock();
  expect(messages.getState().messagesByConv).toEqual({});
  expect(() => runtime.currentVault()).toThrow();
  await locking;
  await vault.getState().open({ password: TEST_PASSWORD });
  const { readVaultRow } = await import("../writer");
  expect((await readVaultRow(runtime.currentVault(), content))?.value).toBe("本地正文");
});

it("主动 clearSession 清内容，保留身份与隔离档案，同账号新登录不采用旧正文", async () => {
  const { ctx, content, key, archive } = await seed();
  auth.getState().clearSession("session-a");
  expect(messages.getState().messagesByConv).toEqual({});
  expect(() => runtime.currentVault()).toThrow();
  const { openVaultDb } = await import("../db");
  const { reqDone } = await import("../../localdb/db");
  await vi.waitFor(async () => {
    const db = await openVaultDb(ctx);
    try {
      expect(
        (await reqDone(db.transaction("vaultControl").objectStore("vaultControl").get("state")))
          .activeSessionId,
      ).toBe("");
    } finally {
      db.close();
    }
  });
  auth.setState({
    user: { id: "lifecycle-a", nickname: "A" },
    sessionId: "session-new",
    accessToken: "access-new",
    refreshToken: "refresh-new",
    isAuthenticated: true,
  });
  await vault.getState().prepare();
  await vault.getState().open({ password: TEST_PASSWORD });
  const { readVaultRow } = await import("../writer");
  expect(await readVaultRow(runtime.currentVault(), content)).toBeNull();
  expect((await readVaultRow(runtime.currentVault(), key))?.value).toBe("本地身份");
  expect((await readVaultRow(runtime.currentVault(), archive))?.value).toBe("隔离材料");
});

it("共享登录退休保持认证Store原态，仍同步清画面、失效保险库并执行原宿主动作", async () => {
  const { ctx } = await seed();
  const { setSessionRetirementHandler } = await import("../../store/authStore");
  const host = vi.fn();
  setSessionRetirementHandler(host);
  localStorage.setItem(
    "yuanchat-auth",
    JSON.stringify({
      version: 0,
      state: {
        user: { id: "lifecycle-a" },
        sessionId: "other-window-session",
        accessToken: "other-access",
        isAuthenticated: true,
      },
    }),
  );
  expect(auth.getState().isCurrentSession("session-a")).toBe(false);
  expect(auth.getState().isAuthenticated).toBe(true);
  expect(auth.getState().sessionId).toBe("session-a");
  expect(messages.getState().messagesByConv).toEqual({});
  expect(() => runtime.currentVault()).toThrow();
  expect(host).toHaveBeenCalledOnce();
  const { openVaultDb } = await import("../db");
  const { reqDone } = await import("../../localdb/db");
  const db = await openVaultDb(ctx);
  try {
    expect(
      await reqDone(db.transaction("meta").objectStore("meta").get("test-private")),
    ).toBeDefined();
  } finally {
    db.close();
  }
});

it("运行时换同账号 session 同步阻断旧句柄，迟到读不能回填", async () => {
  const { ctx, content } = await seed();
  auth.setState({ sessionId: "replacement-session", accessToken: "replacement-access" });
  expect(messages.getState().messagesByConv).toEqual({});
  expect(vault.getState().snapshot.phase).not.toBe("ready");
  const { readVaultRow } = await import("../writer");
  await expect(readVaultRow(ctx, content)).rejects.toMatchObject({ code: "stale" });
});

it("同账号锁定后的迟到 REST 成功响应不能回填原正文 Store", async () => {
  let respond!: (value: Response) => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      started();
      return new Promise<Response>((resolve) => {
        respond = resolve;
      });
    }),
  );
  const { apiGet } = await import("../../api/client");
  const request = apiGet("/api/v1/users/me");
  const rejected = expect(request).rejects.toMatchObject({ code: "stale" });
  await began;
  await vault.getState().lock();
  respond(Response.json({ code: 0, data: { nickname: "迟到私有资料" } }));
  await rejected;
  expect(vault.getState().snapshot.phase).toBe("locked");
});

it("没有 BroadcastChannel 时显式锁定仍发布不含正文的持久提示", async () => {
  dispose();
  vi.stubGlobal("BroadcastChannel", undefined);
  const { installVaultLifecycle } = await import("../../store/localStoreLifecycle");
  dispose = installVaultLifecycle();
  const { ctx } = await seed();
  await vault.getState().lock();
  const raw = localStorage.getItem("yuanchat-vault-lifecycle");
  expect(raw).not.toBeNull();
  expect(JSON.parse(raw!)).toMatchObject({
    serverScope: ctx.serverScope,
    userId: ctx.userId,
    vaultId: ctx.vaultId,
  });
  expect(raw).not.toContain("本地正文");
  expect(raw).not.toContain("本地身份");
});

it("锁定通知漏达且没有活跃聊天时，回到窗口仍认证磁盘并清掉旧正文", async () => {
  dispose();
  vi.stubGlobal("BroadcastChannel", undefined);
  const surface = Object.assign(new EventTarget(), { localStorage, location: { reload: vi.fn() } });
  vi.stubGlobal("window", surface);
  const { installVaultLifecycle } = await import("../../store/localStoreLifecycle");
  dispose = installVaultLifecycle();
  const { ctx } = await seed();
  const { createVaultRuntime } = await import("../runtime");
  const other = createVaultRuntime();
  try {
    expect(await other.openVaultSession(ctx, ctx.sessionId, TEST_PASSWORD)).toBe("ready");
    await other.lockVault();
    expect(vault.getState().snapshot.phase).toBe("ready");
    surface.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(vault.getState().snapshot.phase).toBe("locked"));
    expect(messages.getState().messagesByConv).toEqual({});
  } finally {
    other.close();
  }
});
