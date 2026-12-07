import { fromBase64 } from "../crypto/primitives";
import { reqDone, txDone } from "../localdb/db";
import { createVaultId } from "./codec";
import {
  LIFECYCLE_ADDRESS,
  CONTENT_CLEAR_ADDRESS,
  VAULT_PRIMARY_KEYS,
  assertVaultAddress,
  parseVaultControl,
  sameVaultRow,
  storageError,
} from "./db";
import { getVaultFileStorage, readVaultFile, stageVaultFile, VAULT_CHUNK_BYTES } from "./chunks";
import {
  getVaultHandle,
  prepareVaultRef,
  publishVaultMigrationResult,
  type createVaultRuntime,
} from "./runtime";
import {
  commitVaultBatch,
  prepareVaultWrite,
  prepareVaultDelete,
  vaultDeletionGuard,
  readAuthenticatedLifecycle,
  readVaultRow,
  withVaultWrite,
} from "./writer";
import {
  VaultError,
  type ChunkManifest,
  type RowAddress,
  type VaultContext,
  type VaultFileRef,
  type VaultScope,
} from "./types";
import {
  assertLegacyAuthorized,
  authorizeLegacyContext,
  claimLegacySources,
  getLegacyNativeFiles,
  inspectLegacySources,
  legacyDigest,
  legacyEntries,
  legacySourceId,
  removeLegacyEntry,
  serializeLegacy,
  verifyLegacyWebClients,
  type LegacyDecision,
  type LegacyEntry,
  type LegacyNativeFile,
  type LegacyPreconditions,
  type LegacySource,
} from "./legacySources";

/** 所有范围认证且源已清理才允许后续启动聊天。 */
export interface MigrationReport {
  complete: boolean;
  remainingSourceIds: string[];
}
/** 故障注入仅用于测试恢复；生产不安装 hook。 */
export type MigrationStage =
  | "prepare"
  | "target-write"
  | "verify"
  | "before-source-delete"
  | "source-delete"
  | "file-finish"
  | "finalize";
let testCheckpoint: ((stage: MigrationStage) => void | Promise<void>) | undefined;
/** 内部测试安装单次故障，不能绕过认证或清理条件。 */
export function setMigrationCheckpointForTests(
  hook?: (stage: MigrationStage) => void | Promise<void>,
): void {
  testCheckpoint = hook;
}
async function checkpoint(stage: MigrationStage): Promise<void> {
  await testCheckpoint?.(stage);
}
const address = (key: string): RowAddress => ({ store: "legacyArchive", key, index: {} });
const itemId = (entry: LegacyEntry) => legacyDigest(JSON.stringify([entry.store, entry.key]));
interface SourcePlan {
  action: LegacyDecision["action"];
  entries: Array<{ id: string; digest: string }>;
  watermarks: Record<string, number>;
}
interface RawMaterial {
  raw?: string;
  manifest?: ChunkManifest;
}
interface NativePointer {
  target: RowAddress;
  manifest: ChunkManifest;
  sha256: string;
  targetEpoch?: number;
}
interface Journal {
  digest: string;
  target?: RowAddress;
  targetDigest?: string;
  targetEpoch?: number;
  projectionFile?: ChunkManifest;
  raw: RawMaterial;
  file?: VaultFileRef;
  cleanupFile?: ChunkManifest;
  cleanupFiles?: ChunkManifest[];
  archive: boolean;
  corrupt: boolean;
  done: boolean;
}

async function put(
  ctx: VaultContext,
  target: RowAddress,
  value: unknown,
  revision: number | null,
): Promise<void> {
  await withVaultWrite(ctx, async (lease) => {
    await commitVaultBatch(lease, [await prepareVaultWrite(ctx, target, value, revision)]);
  });
}
async function rawBytes(ctx: VaultContext, raw: RawMaterial): Promise<string> {
  if (raw.raw !== undefined) return raw.raw;
  if (!raw.manifest) throw new VaultError("corrupt");
  const bytes = await readVaultFile(ctx, raw.manifest);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}
async function sealRaw(ctx: VaultContext, raw: string, file: VaultFileRef): Promise<RawMaterial> {
  const bytes = new TextEncoder().encode(raw);
  if (bytes.length < 1024 * 1024) return { raw };
  const manifest = expectedManifest(file, bytes);
  try {
    await readVaultFile(ctx, manifest);
  } catch (error) {
    if (!(error instanceof VaultError) || !["corrupt", "stale"].includes(error.code)) throw error;
    await readVaultRow(ctx, LIFECYCLE_ADDRESS);
    // 本 journal 独占这代临时文件；源仍完整，未完成代可以原位重做。
    await getVaultFileStorage().remove(ctx, file);
    await stageVaultFile(ctx, file, bytes);
  }
  await checkpoint("file-finish");
  const verified = await readVaultFile(ctx, manifest);
  if (legacyDigest(verified) !== legacyDigest(bytes)) throw new VaultError("corrupt");
  verified.fill(0);
  bytes.fill(0);
  return { manifest };
}
function expectedManifest(file: VaultFileRef, bytes: Uint8Array): ChunkManifest {
  return {
    ...file,
    format: 1,
    plainBytes: bytes.length,
    chunkBytes: VAULT_CHUNK_BYTES,
    count: Math.ceil(bytes.length / VAULT_CHUNK_BYTES),
    sha256: legacyDigest(bytes),
  };
}
function base64(value: unknown, bytes: number): void {
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) ||
    fromBase64(value).length !== bytes
  )
    throw new VaultError("corrupt");
}
function counter(value: unknown): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new VaultError("corrupt");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new VaultError("corrupt");
  return value as Record<string, unknown>;
}
function keyValue(ctx: VaultContext, entry: LegacyEntry): { target: RowAddress; value: unknown } {
  const id = entry.key.slice(`yuanchat-e2ee:${ctx.userId}:`.length);
  if (id === "enabled") {
    if (entry.raw !== "1") throw new VaultError("corrupt");
    return { target: { store: "keys", key: id, index: {} }, value: true };
  }
  const value = object(JSON.parse(entry.raw));
  if (id === "identity") {
    for (const field of [
      "identityDHPub",
      "identityDHSec",
      "identitySignPub",
      "identitySignSec",
      "signedPreKeyPub",
      "signedPreKeySec",
    ])
      base64(value[field], 32);
    base64(value.signedPreKeySignature, 64);
    counter(value.signedPreKeyId);
    counter(value.nextOneTimeKeyId);
    if (!Array.isArray(value.oneTimePreKeys)) throw new VaultError("corrupt");
    const seen = new Set<number>();
    for (const item of value.oneTimePreKeys) {
      const k = object(item);
      counter(k.id);
      base64(k.pub, 32);
      base64(k.sec, 32);
      if (seen.has(k.id as number)) throw new VaultError("corrupt");
      seen.add(k.id as number);
    }
  } else if (id.startsWith("session:") && id.length > 8) {
    for (const field of ["rootKey", "sendingPub", "sendingSec"]) base64(value[field], 32);
    for (const field of ["receivingKey", "sendChainKey", "recvChainKey"])
      if (value[field] !== undefined) base64(value[field], 32);
    for (const field of ["ns", "nr", "pn"]) counter(value[field]);
    if (!Array.isArray(value.skipped) || value.skipped.length > 1000)
      throw new VaultError("corrupt");
    for (const item of value.skipped) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string")
        throw new VaultError("corrupt");
      base64(item[1], 32);
    }
  } else throw new VaultError("corrupt");
  return { target: { store: "keys", key: id, index: {} }, value };
}

async function sourcePlan(
  ctx: VaultContext,
  kind: LegacySource["kind"],
  decision: LegacyDecision,
): Promise<SourcePlan> {
  const target = address(`migration-source:${decision.sourceId}`);
  const existing = await readVaultRow<SourcePlan>(ctx, target);
  const entries: SourcePlan["entries"] = [];
  const sequences = new Map<string, Set<number>>();
  const floors: Record<string, number> = {};
  for await (const entry of legacyEntries(ctx, kind)) {
    entries.push({ id: itemId(entry), digest: legacyDigest(entry.raw) });
    if (kind === "l1" && entry.store === "messages") {
      const row =
        entry.value && typeof entry.value === "object"
          ? (entry.value as Record<string, unknown>)
          : {};
      if (typeof row.conversationId === "string" && Number.isSafeInteger(row.seq)) {
        const seqs = sequences.get(row.conversationId) ?? new Set<number>();
        seqs.add(row.seq as number);
        sequences.set(row.conversationId, seqs);
      }
    }
    if (kind === "l1" && entry.store === "conversations") {
      const row =
        entry.value && typeof entry.value === "object"
          ? (entry.value as Record<string, unknown>)
          : {};
      if (typeof row.id === "string" && Number.isSafeInteger(row.clearedBeforeSeq))
        floors[row.id] = row.clearedBeforeSeq as number;
    }
  }
  if (existing) {
    if (existing.value.action !== decision.action) throw new VaultError("conflict");
    const original = new Map(existing.value.entries.map((e) => [e.id, e.digest]));
    for (const entry of entries)
      if (original.get(entry.id) !== entry.digest) throw new VaultError("conflict");
    // 已消失的源只能由已验证 journal 解释，不能把外部删除当作迁移成功。
    const remaining = new Set(entries.map((e) => e.id));
    for (const entry of existing.value.entries)
      if (!remaining.has(entry.id)) {
        const journal = await readVaultRow<Journal>(
          ctx,
          address(`migration-item:${decision.sourceId}:${entry.id}`),
        );
        if (!journal || journal.value.digest !== entry.digest || !journal.value.targetDigest)
          throw new VaultError("conflict");
      }
    return existing.value;
  }
  const watermarks: Record<string, number> = {};
  for (const [conv, seqs] of sequences) {
    let seq = floors[conv] ?? 0;
    while (seqs.has(seq + 1)) seq++;
    watermarks[conv] = seq;
  }
  const plan = { action: decision.action, entries, watermarks };
  await put(ctx, target, plan, null);
  return plan;
}

/** 先认领仍完整的来源再建立首个 master；恢复永远复用固定目标。 */
export async function prepareLegacyMigration(
  runtime: ReturnType<typeof createVaultRuntime>,
  scope: VaultScope,
  sessionId: string,
  decisions: readonly LegacyDecision[],
  preconditions: LegacyPreconditions,
  password?: string,
): Promise<VaultContext> {
  const ref = await prepareVaultRef(scope);
  await claimLegacySources(ref, decisions, preconditions);
  await checkpoint("prepare");
  const phase = await runtime.openVaultSession(scope, sessionId, password, { phase: "migrating" });
  const snapshot = runtime.getVaultSnapshot();
  if ((phase !== "migrating" && phase !== "ready") || !snapshot.context)
    throw new VaultError(snapshot.error ?? (phase === "locked" ? "locked" : "unavailable"));
  authorizeLegacyContext(ref, snapshot.context);
  return snapshot.context;
}

async function nativeBytes(file: LegacyNativeFile): Promise<Uint8Array> {
  const source = getLegacyNativeFiles();
  const bytes = new Uint8Array(file.bytes);
  for (let offset = 0; offset < bytes.length; ) {
    const part = await source.read(file, offset);
    if (!part.length || part.length > VAULT_CHUNK_BYTES || offset + part.length > bytes.length)
      throw new VaultError("corrupt");
    bytes.set(part, offset);
    offset += part.length;
  }
  if (legacyDigest(bytes) !== file.sha256) throw new VaultError("conflict");
  return bytes;
}

async function projection(
  ctx: VaultContext,
  entry: LegacyEntry,
  kind: LegacySource["kind"],
  plan: SourcePlan,
  file: VaultFileRef,
): Promise<{ target: RowAddress; value: unknown }> {
  if (kind === "e2ee-localStorage") return keyValue(ctx, entry);
  const row = object(entry.value);
  const store = entry.store as RowAddress["store"];
  if (
    !(store in VAULT_PRIMARY_KEYS) ||
    row[VAULT_PRIMARY_KEYS[store]] !== entry.key ||
    entry.key === "lifecycle"
  )
    throw new VaultError("corrupt");
  const index: Record<string, string | number> = {};
  const fields =
    store === "messages"
      ? ["conversationId", "seq"]
      : store === "conversations"
        ? ["updatedAt"]
        : store === "outbox"
          ? ["createdAt"]
          : store === "media"
            ? ["bytes", "lastAccessAt"]
            : [];
  for (const field of fields) index[field] = row[field] as string | number;
  const target = {
    store,
    key: store === "meta" ? `legacy-meta:${legacyDigest(entry.key)}` : entry.key,
    index,
  };
  assertVaultAddress(target);
  let value = { ...row };
  if (store === "messages") value = { ...value, protectionOrigin: "legacy-unknown" };
  if (store === "conversations") {
    counter(row.clearedBeforeSeq);
    counter(row.maxSeq);
    value.maxSeq = Math.min(
      row.maxSeq as number,
      plan.watermarks[entry.key] ?? (row.clearedBeforeSeq as number),
    );
  }
  if (store === "media") {
    if (!(row.buf instanceof ArrayBuffer) || row.buf.byteLength !== row.bytes)
      throw new VaultError("corrupt");
    const bytes = new Uint8Array(row.buf);
    const manifest = expectedManifest(file, bytes);
    try {
      await readVaultFile(ctx, manifest);
    } catch (error) {
      if (!(error instanceof VaultError) || !["corrupt", "stale"].includes(error.code)) throw error;
      await readVaultRow(ctx, LIFECYCLE_ADDRESS);
      await getVaultFileStorage().remove(ctx, file);
      await stageVaultFile(ctx, file, bytes);
    }
    await checkpoint("file-finish");
    await readVaultFile(ctx, manifest);
    delete value.buf;
    value.manifest = manifest;
  }
  if (store === "outbox" && row.draft) {
    const draft = object(row.draft);
    const name =
      draft.kind === "image"
        ? "img"
        : draft.kind === "voice"
          ? "voice.webm"
          : draft.file && typeof draft.file === "object"
            ? (draft.file as Record<string, unknown>).name
            : undefined;
    if (typeof name === "string") {
      for await (const item of legacyEntries(ctx, "native-outbox")) {
        const old = item.value as LegacyNativeFile;
        if (old.name !== `${entry.key}-${name.replace(/[\\/]/g, "_")}`) continue;
        const bytes = await nativeBytes(old);
        const manifest = expectedManifest(file, bytes);
        try {
          await readVaultFile(ctx, manifest);
        } catch (error) {
          if (!(error instanceof VaultError) || !["corrupt", "stale"].includes(error.code))
            throw error;
          await readVaultRow(ctx, LIFECYCLE_ADDRESS);
          await getVaultFileStorage().remove(ctx, file);
          await stageVaultFile(ctx, file, bytes);
        }
        await checkpoint("file-finish");
        await readVaultFile(ctx, manifest);
        bytes.fill(0);
        value.vaultFile = manifest;
        const pointer = address(`migration-native:${old.id}`);
        const saved = await readVaultRow(ctx, pointer);
        if (!saved)
          await put(
            ctx,
            pointer,
            { target, manifest, sha256: old.sha256, targetEpoch: ctx.projectionEpoch },
            null,
          );
        break;
      }
    }
  }
  // 只有目录句柄是能力引用；文件名、原 key、版本信息和路径继续留在密文中。
  async function capabilities(item: unknown, fields: string[]): Promise<unknown> {
    if (!item || typeof item !== "object") return item;
    if (item instanceof ArrayBuffer || item instanceof Uint8Array)
      return JSON.parse(serializeLegacy(item));
    if (item instanceof Date) return item.toJSON();
    if ("isSameEntry" in item && typeof item.isSameEntry === "function") {
      if (!("kind" in item) || item.kind !== "directory") return { legacyFileHandle: true };
      const key = `legacy:${legacyDigest(JSON.stringify([entry.store, entry.key, ...fields]))}`;
      await withVaultWrite(ctx, async (lease) => {
        const handle = getVaultHandle(ctx);
        const proof = await readAuthenticatedLifecycle(handle);
        const tx = handle.db.transaction(["vaultControl", "meta", "capabilities"], "readwrite");
        const done = txDone(tx);
        void done.catch(() => undefined);
        try {
          const control = parseVaultControl(
            await reqDone(tx.objectStore("vaultControl").get("state")),
            ctx,
          );
          const lifecycle = await reqDone(tx.objectStore("meta").get("lifecycle"));
          if (
            getVaultHandle(ctx) !== handle ||
            lease.signal.aborted ||
            control.owner !== lease.owner ||
            control.fence !== lease.fence ||
            control.expiresAt <= Date.now() ||
            !sameVaultRow(lifecycle, proof.row)
          )
            throw new VaultError("stale");
          tx.objectStore("capabilities").put({ key, handle: item });
          await done;
        } catch (error) {
          try {
            tx.abort();
          } catch {
            /* 事务可能已结束。 */
          }
          await done.catch(() => undefined);
          throw storageError(error);
        }
      });
      return { capability: key };
    }
    if (Array.isArray(item))
      return Promise.all(item.map((child, i) => capabilities(child, [...fields, String(i)])));
    const output: Record<string, unknown> = {};
    for (const [field, child] of Object.entries(item))
      if (child !== undefined) output[field] = await capabilities(child, [...fields, field]);
    return output;
  }
  value = JSON.parse(JSON.stringify(await capabilities(value, []))) as Record<string, unknown>;
  if (new TextEncoder().encode(JSON.stringify(value)).length > 4 * 1024 * 1024)
    throw new VaultError("corrupt");
  return { target, value };
}

async function contentWasCleared(ctx: VaultContext, epoch: number | undefined): Promise<boolean> {
  if (epoch === undefined) return false;
  const cleared = await readVaultRow<{ projectionEpoch: number }>(ctx, CONTENT_CLEAR_ADDRESS);
  return (
    !!cleared &&
    Number.isSafeInteger(cleared.value.projectionEpoch) &&
    cleared.value.projectionEpoch >= epoch
  );
}

async function verifyJournal(ctx: VaultContext, journal: Journal): Promise<void> {
  if (!journal.target || !journal.targetDigest) throw new VaultError("corrupt");
  const target = await readVaultRow(ctx, journal.target);
  const value = target?.value;
  if (
    !target &&
    !journal.archive &&
    journal.target.store !== "keys" &&
    (await contentWasCleared(ctx, journal.targetEpoch))
  ) {
    // 已完成导入的正常内容遵守登出清理；未完成项只读取受保护的临时恢复材料。
    if (journal.done) return;
    if (!(journal.raw.raw !== undefined || journal.raw.manifest)) throw new VaultError("corrupt");
    if (legacyDigest(await rawBytes(ctx, journal.raw)) !== journal.digest)
      throw new VaultError("corrupt");
    if (journal.projectionFile) await readVaultFile(ctx, journal.projectionFile);
    return;
  }
  if (value === undefined || legacyDigest(serializeLegacy(value)) !== journal.targetDigest)
    throw new VaultError("conflict");
  if (journal.raw.raw !== undefined || journal.raw.manifest) {
    if (legacyDigest(await rawBytes(ctx, journal.raw)) !== journal.digest)
      throw new VaultError("corrupt");
  }
  const projected = value as {
    manifest?: ChunkManifest;
    vaultFile?: ChunkManifest;
    quarantineId?: string;
  };
  if (projected.quarantineId) await getLegacyNativeFiles().verifyQuarantine(projected.quarantineId);
  else if (!journal.done && journal.target.key.startsWith("legacy-native:")) {
    const pointer = await readVaultRow<NativePointer>(
      ctx,
      address(`migration-native:${journal.target.key.slice("legacy-native:".length)}`),
    );
    if (!pointer) throw new VaultError("conflict");
    const linked = await readVaultRow<{ vaultFile?: ChunkManifest }>(ctx, pointer.value.target);
    if (
      linked
        ? serializeLegacy(linked.value.vaultFile) !== serializeLegacy(pointer.value.manifest)
        : !(await contentWasCleared(ctx, pointer.value.targetEpoch))
    )
      throw new VaultError("conflict");
    const bytes = await readVaultFile(ctx, pointer.value.manifest);
    try {
      if (legacyDigest(bytes) !== pointer.value.sha256) throw new VaultError("corrupt");
    } finally {
      bytes.fill(0);
    }
  }
  if (!journal.archive && (projected.manifest || projected.vaultFile))
    await readVaultFile(ctx, (projected.manifest ?? projected.vaultFile)!);
}

async function migrateItem(
  ctx: VaultContext,
  kind: LegacySource["kind"],
  decision: LegacyDecision,
  plan: SourcePlan,
  entry: LegacyEntry,
): Promise<boolean> {
  const target = address(`migration-item:${decision.sourceId}:${itemId(entry)}`);
  let record = await readVaultRow<Journal>(ctx, target);
  const digest = legacyDigest(entry.raw);
  if (record && record.value.digest !== digest) throw new VaultError("conflict");
  if (!record) {
    const value: Journal = {
      digest,
      raw: {},
      file: { fileId: createVaultId(), generation: createVaultId() },
      archive: decision.action === "archive",
      corrupt: false,
      done: false,
    };
    await put(ctx, target, value, null);
    record = (await readVaultRow<Journal>(ctx, target))!;
  }
  let journal = record.value;
  if (journal.done) throw new VaultError("conflict");
  if (!journal.targetDigest) {
    const rawFile = { fileId: journal.file!.generation, generation: journal.file!.fileId };
    const raw = await sealRaw(ctx, entry.raw, rawFile);
    let result: { target: RowAddress; value: unknown };
    let corrupt = false;
    let retiredFile: ChunkManifest | undefined;
    if (kind === "native-outbox") {
      const old = entry.value as LegacyNativeFile;
      let pointer = await readVaultRow<NativePointer>(ctx, address(`migration-native:${old.id}`));
      if (pointer) {
        const row = await readVaultRow<{ vaultFile?: ChunkManifest }>(ctx, pointer.value.target);
        if (!row && (await contentWasCleared(ctx, pointer.value.targetEpoch))) {
          retiredFile = pointer.value.manifest;
          pointer = null;
        }
      }
      if (pointer) {
        const row = await readVaultRow<{ vaultFile?: ChunkManifest }>(ctx, pointer.value.target);
        if (
          !row ||
          serializeLegacy(row.value.vaultFile) !== serializeLegacy(pointer.value.manifest) ||
          pointer.value.sha256 !== old.sha256
        )
          throw new VaultError("conflict");
        const bytes = await readVaultFile(ctx, pointer.value.manifest);
        if (legacyDigest(bytes) !== old.sha256) throw new VaultError("corrupt");
        bytes.fill(0);
      } else {
        // 未知文件只用应用固定隔离钥匙，不借当前账号 master 推断归属。
        if (!(await getLegacyNativeFiles().quarantine(old))) return false;
      }
      result = {
        target: address(`legacy-native:${old.id}`),
        value: { sourceDigest: digest, ...(pointer ? {} : { quarantineId: old.id }) },
      };
    } else {
      try {
        // 封存坏密钥也保留 corrupt，不能借“封存”动作重建身份。
        if (kind === "e2ee-localStorage") keyValue(ctx, entry);
        result =
          decision.action === "archive" || kind === "api-cache"
            ? { target: address(`legacy:${decision.sourceId}:${itemId(entry)}`), value: raw }
            : await projection(ctx, entry, kind, plan, journal.file!);
      } catch (error) {
        if (
          !(error instanceof SyntaxError) &&
          !(error instanceof VaultError && error.code === "corrupt")
        )
          throw error;
        corrupt = true;
        result = { target: address(`legacy:${decision.sourceId}:${itemId(entry)}`), value: raw };
      }
    }
    const projectedFile =
      (result.value as { manifest?: ChunkManifest; vaultFile?: ChunkManifest }).manifest ??
      (result.value as { vaultFile?: ChunkManifest }).vaultFile;
    journal = {
      ...journal,
      raw: kind === "native-outbox" ? {} : raw,
      target: result.target,
      targetDigest: legacyDigest(serializeLegacy(result.value)),
      targetEpoch: ctx.projectionEpoch,
      ...(!corrupt && decision.action === "import" && kind !== "native-outbox" && projectedFile
        ? { projectionFile: projectedFile }
        : {}),
      ...(retiredFile ? { cleanupFile: retiredFile } : {}),
      archive:
        decision.action === "archive" ||
        corrupt ||
        kind === "api-cache" ||
        kind === "native-outbox",
      corrupt,
    };
    // 目标与恢复 journal 原子提交；已有身份/棘轮不被 CAS 覆盖。
    await withVaultWrite(ctx, async (lease) => {
      const prior = await readVaultRow(ctx, result.target);
      if (prior) throw new VaultError("conflict");
      await commitVaultBatch(lease, [
        await prepareVaultWrite(ctx, result.target, result.value, null),
        await prepareVaultWrite(ctx, target, journal, record!.revision),
      ]);
    });
    await checkpoint("target-write");
  }
  if (kind === "native-outbox") {
    const saved = (await readVaultRow<{ quarantineId?: string }>(ctx, journal.target!))!;
    if (!saved.value.quarantineId) {
      const old = entry.value as LegacyNativeFile;
      const pointer = await readVaultRow<NativePointer>(ctx, address(`migration-native:${old.id}`));
      if (!pointer) throw new VaultError("conflict");
      if (!(await readVaultRow(ctx, pointer.value.target))) {
        if (!(await contentWasCleared(ctx, pointer.value.targetEpoch)))
          throw new VaultError("conflict");
        // 摘要 journal 已写但源仍在时，退休后的附件转为独立隔离，不能只凭摘要删掉唯一来源。
        if (!(await getLegacyNativeFiles().quarantine(old))) return false;
        await getLegacyNativeFiles().verifyQuarantine(old.id);
        const value = { sourceDigest: digest, quarantineId: old.id };
        journal = {
          ...journal,
          targetDigest: legacyDigest(serializeLegacy(value)),
          cleanupFile: pointer.value.manifest,
        };
        const current = (await readVaultRow<Journal>(ctx, target))!;
        await withVaultWrite(ctx, async (lease) => {
          await commitVaultBatch(lease, [
            await prepareVaultWrite(ctx, journal.target!, value, saved.revision),
            await prepareVaultWrite(ctx, target, journal, current.revision),
          ]);
        });
      }
    }
  }
  if (
    journal.target &&
    !journal.archive &&
    journal.target.store !== "keys" &&
    !(await readVaultRow(ctx, journal.target)) &&
    (await contentWasCleared(ctx, journal.targetEpoch))
  ) {
    await verifyJournal(ctx, journal);
    // 源仍在时重新取得目录 capability；退休已清掉句柄，密文投影里的摘要不能替代能力。
    if (kind !== "l1") throw new VaultError("corrupt");
    const restoredValue = (await projection(ctx, entry, kind, plan, journal.file!)).value;
    if (legacyDigest(serializeLegacy(restoredValue)) !== journal.targetDigest)
      throw new VaultError("conflict");
    const restored = { ...journal, targetEpoch: ctx.projectionEpoch };
    const current = (await readVaultRow<Journal>(ctx, target))!;
    await withVaultWrite(ctx, async (lease) => {
      await commitVaultBatch(lease, [
        await prepareVaultWrite(ctx, journal.target!, restoredValue, null),
        await prepareVaultWrite(ctx, target, restored, current.revision),
      ]);
    });
    journal = restored;
  }
  await verifyJournal(ctx, journal);
  await checkpoint("verify");
  if (journal.corrupt) throw new VaultError("corrupt");
  await checkpoint("before-source-delete");
  const removed = await withVaultWrite(ctx, async (lease) => {
    await verifyJournal(ctx, journal);
    return removeLegacyEntry(ctx, kind, entry, vaultDeletionGuard(lease));
  });
  if (!removed) return false;
  await checkpoint("source-delete");
  return finishJournal(ctx, target);
}

async function finishJournal(ctx: VaultContext, target: RowAddress): Promise<boolean> {
  let record = (await readVaultRow<Journal>(ctx, target))!;
  if (!record.value.done) {
    const cleanupFiles = [...(record.value.cleanupFiles ?? [])];
    if (record.value.cleanupFile) cleanupFiles.push(record.value.cleanupFile);
    if (!record.value.archive && record.value.raw.manifest)
      cleanupFiles.push(record.value.raw.manifest);
    if (
      record.value.projectionFile &&
      record.value.target &&
      !(await readVaultRow(ctx, record.value.target)) &&
      (await contentWasCleared(ctx, record.value.targetEpoch))
    ) {
      // 删除已派发后退休可能清掉目标；恢复材料完成认证后也遵守普通内容清理。
      cleanupFiles.push(record.value.projectionFile);
    }
    const completed = { ...record.value };
    delete completed.projectionFile;
    delete completed.cleanupFile;
    await put(
      ctx,
      target,
      {
        ...completed,
        done: true,
        raw: record.value.archive ? record.value.raw : {},
        ...(cleanupFiles.length ? { cleanupFiles } : {}),
      },
      record.revision,
    );
    record = (await readVaultRow<Journal>(ctx, target))!;
  }
  // 兼容中断时仍使用单文件字段的 journal，清理进度逐项持久化，可安全重入。
  let files =
    record.value.cleanupFiles ?? (record.value.cleanupFile ? [record.value.cleanupFile] : []);
  while (files.length) {
    try {
      await getVaultFileStorage().remove(ctx, files[0]);
    } catch (error) {
      if (error instanceof VaultError && ["corrupt", "stale", "locked"].includes(error.code))
        throw error;
      return false;
    }
    const value = { ...record.value };
    delete value.cleanupFile;
    files = files.slice(1);
    if (files.length) value.cleanupFiles = files;
    else delete value.cleanupFiles;
    await put(ctx, target, value, record.revision);
    record = (await readVaultRow<Journal>(ctx, target))!;
  }
  if (record.value.target?.key.startsWith("legacy-native:")) {
    const pointer = address(
      `migration-native:${record.value.target.key.slice("legacy-native:".length)}`,
    );
    const old = await readVaultRow<NativePointer>(ctx, pointer);
    if (old) {
      if (
        !(await readVaultRow(ctx, old.value.target)) &&
        (await contentWasCleared(ctx, old.value.targetEpoch))
      )
        await getVaultFileStorage().remove(ctx, old.value.manifest);
      await withVaultWrite(ctx, async (lease) => {
        await commitVaultBatch(lease, [await prepareVaultDelete(ctx, pointer, old.revision)]);
      });
    }
  }
  return true;
}

/** 固定快照、加密目标、认证读回、源 CAS；本能力不挂生产启动链。 */
export async function migrateLegacySources(
  ctx: VaultContext,
  decisions: readonly LegacyDecision[],
): Promise<MigrationReport> {
  assertLegacyAuthorized(ctx, decisions);
  try {
    const plans: Array<{ decision: LegacyDecision; kind: LegacySource["kind"]; plan: SourcePlan }> =
      [];
    // 所有来源先固定快照，避免先删身份后才发现另一来源变化。
    for (const decision of decisions) {
      const kind = decision.sourceId.split(":")[0] as LegacySource["kind"];
      if (legacySourceId(ctx, kind) !== decision.sourceId) throw new VaultError("conflict");
      plans.push({ decision, kind, plan: await sourcePlan(ctx, kind, decision) });
    }
    const incomplete = new Set<string>();
    // 先迁 L1 草稿使已知文件有认证指针；原生隔离最后执行。
    plans.sort((a, b) => Number(a.kind === "native-outbox") - Number(b.kind === "native-outbox"));
    for (const { decision, kind, plan } of plans) {
      const expected = new Map(plan.entries.map((e) => [e.id, e.digest]));
      for await (const entry of legacyEntries(ctx, kind)) {
        if (expected.get(itemId(entry)) !== legacyDigest(entry.raw))
          throw new VaultError("conflict");
        if (!(await migrateItem(ctx, kind, decision, plan, entry)))
          incomplete.add(decision.sourceId);
      }
      // 删除与完成标记之间崩溃时认证既有目标，补上同一 journal，不产生新身份。
      for (const item of plan.entries) {
        const target = address(`migration-item:${decision.sourceId}:${item.id}`);
        const record = await readVaultRow<Journal>(ctx, target);
        if (!record || !record.value.targetDigest) {
          incomplete.add(decision.sourceId);
          continue;
        }
        await verifyJournal(ctx, record.value);
        if (record.value.corrupt) throw new VaultError("corrupt");
        if (!incomplete.has(decision.sourceId) && !(await finishJournal(ctx, target)))
          incomplete.add(decision.sourceId);
      }
    }
    for (const source of await inspectLegacySources(ctx)) incomplete.add(source.id);
    await checkpoint("finalize");
    if (incomplete.size === 0) {
      await verifyLegacyWebClients(ctx);
      await publishVaultMigrationResult(ctx, "ready");
    }
    return { complete: incomplete.size === 0, remainingSourceIds: [...incomplete] };
  } catch (error) {
    const failure = storageError(error);
    if (failure.code === "corrupt") await publishVaultMigrationResult(ctx, "corrupt");
    throw failure;
  }
}
