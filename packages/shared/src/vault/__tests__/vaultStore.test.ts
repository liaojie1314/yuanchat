import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetTestStorage, TEST_PASSWORD } from "./fixtures";

let store: typeof import("../../store/vaultStore").useVaultStore;
let auth: typeof import("../../store/authStore").useAuthStore;
let runtime: typeof import("../runtime").defaultVaultRuntime;

beforeEach(async () => {
  resetTestStorage();
  vi.resetModules();
  vi.stubGlobal("window", { localStorage, location: { reload: vi.fn() }, addEventListener() {} });
  ({ useAuthStore: auth } = await import("../../store/authStore"));
  ({ defaultVaultRuntime: runtime } = await import("../runtime"));
  ({ useVaultStore: store } = await import("../../store/vaultStore"));
  auth.setState({
    user: { id: "vault-ui-account", nickname: "A" },
    sessionId: "vault-ui-session",
    accessToken: "test-access",
    refreshToken: "test-refresh",
    expiresAt: Date.now() + 900_000,
    isAuthenticated: true,
  });
});

afterEach(() => {
  runtime?.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 真实旧五表来源仅含一条私有资料，供来源确认和删源中断验收。 */
async function seedOldMeta(): Promise<void> {
  const request = indexedDB.open("yuanchat-l1-vault-ui-account", 1);
  request.onupgradeneeded = () => {
    for (const name of ["messages", "conversations", "outbox", "media", "meta"])
      request.result.createObjectStore(name, { keyPath: name === "meta" ? "key" : "id" });
  };
  const db = await new Promise<IDBDatabase>(
    (resolve) => (request.onsuccess = () => resolve(request.result)),
  );
  const tx = db.transaction("meta", "readwrite");
  tx.objectStore("meta").put({ key: "legacy-private", value: "旧资料" });
  await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()));
  db.close();
}

it("尚未检查来源不创建主密钥，首次 Web 只呈现设置状态", async () => {
  expect(store.getState().sources).toBeNull();
  await store.getState().prepare();
  expect(store.getState()).toMatchObject({
    snapshot: { phase: "unconfigured" },
    sources: [],
    native: false,
    busy: false,
    e2eeEnabled: null,
  });
});

it("正式设置、锁定、错误口令和正确解锁沿同一个运行时，磁盘正文保留", async () => {
  await store.getState().prepare();
  await store.getState().open({ password: TEST_PASSWORD });
  const ctx = runtime.currentVault();
  const { withVaultWrite, prepareVaultWrite, commitVaultBatch, readVaultRow } =
    await import("../writer");
  const address = { store: "meta" as const, key: "test-private", index: {} };
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [await prepareVaultWrite(ctx, address, "保留正文", null)]);
  });
  expect(store.getState().snapshot.context).toBe(ctx);
  await store.getState().lock();
  expect(store.getState()).toMatchObject({ snapshot: { phase: "locked" }, e2eeEnabled: null });
  expect(() => runtime.currentVault()).toThrow();
  await store.getState().open({ password: "wrong-local-password" });
  expect(store.getState().snapshot.phase).toBe("locked");
  await store.getState().open({ password: TEST_PASSWORD });
  expect((await readVaultRow(runtime.currentVault(), address))?.value).toBe("保留正文");
});

it("本地改口令保持原保险库身份和数据，旧口令不再解锁", async () => {
  await store.getState().prepare();
  await store.getState().open({ password: TEST_PASSWORD });
  const id = runtime.currentVault().vaultId;
  await store.getState().changePassword("another-local-password");
  await store.getState().lock();
  await store.getState().open({ password: TEST_PASSWORD });
  expect(store.getState().snapshot.phase).toBe("locked");
  await store.getState().open({ password: "another-local-password" });
  expect(runtime.currentVault().vaultId).toBe(id);
});

it("重载解锁等待现有写者退出，期间不提前发布 ready", async () => {
  await store.getState().prepare();
  await store.getState().open({ password: TEST_PASSWORD });
  const ctx = runtime.currentVault();
  const { createVaultRuntime } = await import("../runtime");
  const { withVaultWrite } = await import("../writer");
  const { deferred } = await import("./fixtures");
  const other = createVaultRuntime();
  expect(await other.openVaultSession(ctx, ctx.sessionId, TEST_PASSWORD)).toBe("ready");
  const entered = deferred();
  const resume = deferred();
  const held = withVaultWrite(other.currentVault(), async () => {
    entered.resolve();
    await resume.promise;
  });
  await entered.promise;
  runtime.close();
  await store.getState().prepare();
  let complete = false;
  const opening = store
    .getState()
    .open({ password: TEST_PASSWORD })
    .then(() => {
      complete = true;
    });
  try {
    await vi.waitFor(() => expect(runtime.getVaultSnapshot().phase).toBe("ready"));
    const { flushStoreRequests } = await import("./storeFixtures");
    await flushStoreRequests();
    expect(complete).toBe(false);
    expect(store.getState()).toMatchObject({ busy: true, snapshot: { phase: "preparing" } });
    resume.resolve();
    await held;
    await opening;
    expect(store.getState()).toMatchObject({ busy: false, snapshot: { phase: "ready" } });
  } finally {
    resume.resolve();
    await held;
    await opening;
    other.close();
  }
});

it("原生来源确认前不调用系统 create，确认封存后才首次初始化", async () => {
  const { setNativeVaultProvider } = await import("../nativeProvider");
  const master = crypto.getRandomValues(new Uint8Array(32));
  const create = vi.fn(async () => ({
    master: master.slice(),
    wrapper: { kind: "native" as const, provider: "keyring" as const, format: 1 as const },
  }));
  setNativeVaultProvider({ create, unlock: async () => master.slice() });
  await seedOldMeta();
  await store.getState().prepare();
  expect(create).not.toHaveBeenCalled();
  const sources = store.getState().sources!;
  expect(sources).toHaveLength(1);
  await store
    .getState()
    .open({ decisions: sources.map((s) => ({ sourceId: s.id, action: "archive" })) });
  expect(create).not.toHaveBeenCalled();
  expect(store.getState().error).toBe("busy");
  await store.getState().open({
    decisions: sources.map((s) => ({ sourceId: s.id, action: "archive" })),
    oldWritersClosed: true,
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(store.getState().snapshot.phase).toBe("ready");
});

it.each([
  [401, false, false],
  [503, true, false],
  [200, true, true],
])("临近过期的迁移会话在刷新返回 %i 后才决定是否处理旧来源", async (code, signedIn, ready) => {
  await seedOldMeta();
  auth.setState({ expiresAt: Date.now() - 1 });
  const refresh = vi.fn(async () =>
    Response.json(
      code === 200
        ? {
            code: 0,
            data: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 900 },
          }
        : { code, message: "test refresh failure" },
      { status: code },
    ),
  );
  vi.stubGlobal("fetch", refresh);
  await store.getState().prepare();
  const decisions = store
    .getState()
    .sources!.map((source) => ({ sourceId: source.id, action: "archive" as const }));
  await store.getState().open({ password: TEST_PASSWORD, decisions, oldWritersClosed: true });

  expect(refresh).toHaveBeenCalledTimes(1);
  expect(auth.getState().isAuthenticated).toBe(signedIn);
  expect(store.getState().snapshot.phase === "ready").toBe(ready);
  const { deriveVaultScope } = await import("../codec");
  const { API_BASE } = await import("../../api/client");
  const { inspectLegacySources } = await import("../legacySources");
  const sources = await inspectLegacySources(await deriveVaultScope(API_BASE, "vault-ui-account"));
  expect(sources).toHaveLength(ready ? 0 : 1);
});

it("系统服务不可用保留原生保护，不呈现 Web 密码降级", async () => {
  const { setNativeVaultProvider } = await import("../nativeProvider");
  const { VaultError } = await import("../types");
  setNativeVaultProvider({
    create: async () => {
      throw new VaultError("unavailable");
    },
    unlock: async () => {
      throw new VaultError("unavailable");
    },
  });
  await store.getState().prepare();
  expect(store.getState()).toMatchObject({ native: true, snapshot: { phase: "unavailable" } });
});

it("口令派生期间换会话，迟到的 ready 不回填新账号状态", async () => {
  await store.getState().prepare();
  const opening = store.getState().open({ password: TEST_PASSWORD });
  auth.setState({
    user: { id: "next-account", nickname: "B" },
    sessionId: "next-session",
    accessToken: "next-access",
  });
  await opening;
  expect(store.getState().snapshot.phase).not.toBe("ready");
  expect(store.getState().e2eeEnabled).toBeNull();
  expect(() => runtime.currentVault()).toThrow();
});

it("源已删但完成标记未写时重开，沿原已确认选择完成 journal", async () => {
  await seedOldMeta();
  await store.getState().prepare();
  const decisions = store
    .getState()
    .sources!.map((s) => ({ sourceId: s.id, action: "archive" as const }));
  const { setMigrationCheckpointForTests } = await import("../migration");
  setMigrationCheckpointForTests((stage) => {
    if (stage === "source-delete") {
      setMigrationCheckpointForTests();
      throw new Error("test interruption after source deletion");
    }
  });
  await store.getState().open({ password: TEST_PASSWORD, decisions, oldWritersClosed: true });
  expect(store.getState().error).toBe("unavailable");
  await store.getState().lock();
  await store.getState().prepare();
  expect(store.getState().sources).toEqual([]);
  await store.getState().open({ password: TEST_PASSWORD });
  expect(store.getState().snapshot.phase).toBe("ready");
  const ctx = runtime.currentVault();
  const { openVaultDb } = await import("../db");
  const { reqDone } = await import("../../localdb/db");
  const { readVaultRow } = await import("../writer");
  const db = await openVaultDb(ctx);
  const keys = await reqDone(
    db.transaction("legacyArchive").objectStore("legacyArchive").getAllKeys(),
  );
  db.close();
  const journals = keys.filter((key) => String(key).startsWith("migration-item:"));
  expect(journals).toHaveLength(1);
  const journal = await readVaultRow<{ done: boolean }>(ctx, {
    store: "legacyArchive",
    key: String(journals[0]),
    index: {},
  });
  expect(journal?.value.done).toBe(true);
});
