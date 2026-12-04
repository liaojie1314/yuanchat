import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { vi } from "vitest";
import { reqDone, txDone } from "../../localdb/db";
import { deriveVaultScope } from "../codec";
import { openVaultDb } from "../db";
import { createVaultRuntime } from "../runtime";
import type { VaultContext } from "../types";

export const TEST_PASSWORD = "test-only-local-password";
const runtimes: ReturnType<typeof createVaultRuntime>[] = [];

/** 每个用例使用独立 IDB 工厂，不触碰真实库。 */
export function resetTestStorage(): void {
  for (const runtime of runtimes.splice(0)) runtime.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return local.size;
    },
    key: (index: number) => [...local.keys()][index] ?? null,
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => {
      local.set(key, value);
    },
    removeItem: (key: string) => {
      local.delete(key);
    },
    clear: () => local.clear(),
  });
}

/** 建立与另一个标签同等隔离的运行时实例。 */
export function makeTestRuntime(): ReturnType<typeof createVaultRuntime> {
  const runtime = createVaultRuntime();
  runtimes.push(runtime);
  return runtime;
}

/** 使用真实密码包装初始化专用测试保险库。 */
export async function makeTestVault(
  options: {
    userId?: string;
    serverBase?: string;
    sessionId?: string;
    runtime?: ReturnType<typeof createVaultRuntime>;
  } = {},
): Promise<VaultContext> {
  const runtime = options.runtime ?? makeTestRuntime();
  const scope = await deriveVaultScope(
    options.serverBase ?? "https://vault.test/api",
    options.userId ?? "alice",
  );
  const phase = await runtime.openVaultSession(
    scope,
    options.sessionId ?? "session-a",
    TEST_PASSWORD,
  );
  if (phase !== "ready") throw new Error(`fixture did not unlock: ${phase}`);
  return runtime.currentVault();
}

/** 仅测试从独立连接读取原始行，随后关闭连接。 */
export async function readRawRow(ctx: VaultContext, store: string, key: string): Promise<unknown> {
  const db = await openVaultDb(ctx);
  try {
    const tx = db.transaction(store);
    const done = txDone(tx);
    const value = await reqDone(tx.objectStore(store).get(key));
    await done;
    return value;
  } finally {
    db.close();
  }
}

/** 模拟离线磁盘改写；不作为生产存取 API。 */
export async function changeRawRow(
  ctx: VaultContext,
  store: string,
  key: string,
  change: (row: Record<string, unknown>) => void,
): Promise<void> {
  const db = await openVaultDb(ctx);
  try {
    const tx = db.transaction(store, "readwrite");
    const done = txDone(tx);
    const row = await reqDone(tx.objectStore(store).get(key));
    change(row);
    tx.objectStore(store).put(row);
    await done;
  } finally {
    db.close();
  }
}

/** 模拟冻结的标签没有执行续租计时器，单纯推进墙钟。 */
export function expireTestLease(): void {
  vi.setSystemTime(Date.now() + 15_001);
}

/** 在事务外暂停真实工作，不关闭连接或释放租约。 */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 旧五 store 与真实 localStorage 序列化夹具，不预先建立保险库 master。 */
export async function seedLegacySources(scope: import("../types").VaultScope, count = 501) {
  const { openLocalDb } = await import("../../localdb/db");
  const { serializeKeyMaterial } = await import("../../crypto/keyStore");
  const { generateIdentityKeyPair, generateSignedPreKey, generateOneTimePreKeys } =
    await import("../../crypto/x3dh");
  const { initSessionAsSender, serializeSession } = await import("../../crypto/doubleRatchet");
  const { generateDHKeyPair } = await import("../../crypto/primitives");
  const { legacySourceId } = await import("../legacySources");
  const identity = generateIdentityKeyPair();
  localStorage.setItem(
    `yuanchat-e2ee:${scope.userId}:identity`,
    JSON.stringify(
      serializeKeyMaterial({
        identity,
        signedPreKey: generateSignedPreKey(identity, 1),
        oneTimePreKeys: generateOneTimePreKeys(1, 2),
        nextOneTimeKeyId: 3,
      }),
    ),
  );
  localStorage.setItem(
    `yuanchat-e2ee:${scope.userId}:session:peer`,
    JSON.stringify(
      serializeSession(
        initSessionAsSender(new Uint8Array(32).fill(8), generateDHKeyPair().publicKey),
      ),
    ),
  );
  const db = (await openLocalDb(scope.userId))!;
  const tx = db.transaction(["conversations", "messages", "outbox", "media", "meta"], "readwrite");
  const done = txDone(tx);
  tx.objectStore("meta").put({ key: "serverScope", value: scope.serverScope });
  tx.objectStore("meta").put({
    key: "downloads",
    value: [{ path: "/private/报告.txt", name: "报告.txt" }],
  });
  tx.objectStore("conversations").put({
    id: "conv",
    dto: {
      id: "conv",
      type: 1,
      name: "",
      member_count: 2,
      unread_count: 0,
      is_muted: false,
      last_seq: count,
      my_last_read_seq: 0,
      last_message: {
        preview: "秘密预览",
        preview_kind: "text",
        sender_nickname: "测试",
        created_at: "2026-11-14T00:00:00Z",
      },
      updated_at: "2026-11-14T00:00:00Z",
    },
    maxSeq: 999,
    clearedBeforeSeq: 0,
    updatedAt: 42,
  });
  const contents = [
    { text: "秘密正文" },
    { key: "image-key", width: 20, height: 30 },
    { key: "file-key", name: "报告.txt", size: 4 },
    { key: "voice-key", duration: 2 },
    { key: "video-key", thumb_key: "thumb-key", duration: 2, width: 20, height: 30 },
    { key: "sticker-key", width: 20, height: 20 },
  ];
  for (let n = 1; n <= count; n++) {
    const id = `m-${String(n).padStart(4, "0")}`;
    tx.objectStore("messages").put({
      id,
      conversationId: "conv",
      seq: n,
      dto: {
        id,
        conversation_id: "conv",
        sender_id: "peer",
        seq: n,
        message_type: [1, 2, 3, 4, 5, 8][(n - 1) % 6],
        content: JSON.stringify(contents[(n - 1) % 6]),
        status: 1,
        reply_to_id: n > 1 ? "m-0001" : null,
        created_at: "2026-11-14T00:00:00Z",
        sender_nickname: "测试",
      },
      mediaKeys: [],
    });
  }
  tx.objectStore("outbox").put({
    clientMsgId: "draft-1",
    conversationId: "conv",
    payload: null,
    draft: {
      id: "draft-1",
      conversationId: "conv",
      kind: "file",
      uploadMimeType: "text/plain",
      file: { name: "报告.txt", size: "28 B", ext: "TXT", localUrl: undefined },
      seq: undefined,
      status: "failed",
      isSelf: true,
      time: "00:00",
    },
    createdAt: 1,
    status: "expired",
    attempts: 2,
  });
  tx.objectStore("media").put({
    objectKey: "media-test",
    buf: new Uint8Array([1, 2, 3, 4]).buffer,
    bytes: 4,
    mimeType: "image/png",
    lastAccessAt: 1,
  });
  await done;
  db.close();
  return {
    id: legacySourceId(scope, "l1"),
    identity: localStorage.getItem(`yuanchat-e2ee:${scope.userId}:identity`)!,
    decisions: [
      { sourceId: legacySourceId(scope, "l1"), action: "import" as const },
      { sourceId: legacySourceId(scope, "e2ee-localStorage"), action: "import" as const },
    ] as import("../legacySources").LegacyDecision[],
  };
}

/** 只改变一个恢复故障点，不提供认证捷径。 */
export async function failMigrationOnce(
  stage: import("../migration").MigrationStage,
): Promise<void> {
  const { setMigrationCheckpointForTests } = await import("../migration");
  let failed = false;
  setMigrationCheckpointForTests((current) => {
    if (!failed && current === stage) {
      failed = true;
      throw new Error("test-only interrupted migration");
    }
  });
}
/** 断言旧身份是否仍为唯一可恢复来源。 */
export function legacyIdentityExists(scope: import("../types").VaultScope): boolean {
  return localStorage.getItem(`yuanchat-e2ee:${scope.userId}:identity`) !== null;
}
/** 读取认证后的身份内容，测试不接触真实用户材料。 */
export async function protectedIdentityBytes(ctx: VaultContext): Promise<string | null> {
  const { readVaultRow } = await import("../writer");
  const row = await readVaultRow(ctx, { store: "keys", key: "identity", index: {} });
  return row ? JSON.stringify(row.value) : null;
}
