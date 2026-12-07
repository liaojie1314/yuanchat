/** 本地保险库的可见生命周期；ready 才能启动正常聊天持久化。 */
export type VaultPhase =
  | "unconfigured"
  | "preparing"
  | "migrating"
  | "locked"
  | "ready"
  | "unavailable"
  | "corrupt";

/** 可映射为界面提示的错误类别，不携带口令、密钥或原始记录。 */
export type VaultErrorCode =
  | "locked"
  | "unavailable"
  | "corrupt"
  | "unsupported-version"
  | "quota"
  | "busy"
  | "stale"
  | "source-unclaimed"
  | "conflict";

/** 保险库失败；调用方必须区分不可用与真正不存在，不能据此删库或重新生成身份。 */
export class VaultError extends Error {
  readonly code: VaultErrorCode;

  /** 仅保留固定错误类别，避免上游日志意外收集敏感数据。 */
  constructor(code: VaultErrorCode) {
    super(code);
    this.name = "VaultError";
    this.code = code;
  }
}

/** 规范化 REST 服务标识和账号共同限定本地数据归属。 */
export interface VaultScope {
  readonly serverScope: string;
  readonly userId: string;
}

/** 每次独立初始化的保险库标识，绑定系统密钥与全部记录封套。 */
export interface VaultRef extends VaultScope {
  readonly vaultId: string;
}

/** 异步工作捕获的不可变身份；不含主密钥或数据库句柄。 */
export interface VaultContext extends VaultRef {
  readonly sessionId: string;
  readonly runtimeEpoch: number;
  readonly projectionEpoch: number;
  readonly lockEpoch: number;
}

/** 必须认证加密的记录集合；原生文件和媒体分块有独立提交入口。 */
export type SensitiveStore =
  | "messages"
  | "conversations"
  | "outbox"
  | "media"
  | "meta"
  | "keys"
  | "legacyArchive";

/** 主键和查询索引同时参与认证，防止密文跨行或跨会话挪用。 */
export interface RowAddress {
  readonly store: SensitiveStore;
  readonly key: string;
  readonly index: Readonly<Record<string, string | number>>;
}

/** 首版 AES-GCM 记录封套；只允许认证成功后解析其中的明文。 */
export interface SealedValue {
  format: 1;
  vaultId: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/** 已认证的记录与其乐观并发版本。 */
export interface Versioned<T> {
  revision: number;
  value: T;
}

/** 事务外准备好的更新；删除同样必须验证读入版本。 */
export interface PreparedWrite {
  address: RowAddress;
  expectedRevision: number | null;
  next: { revision: number; sealed: SealedValue } | null;
}

/** 短 IDB 事务授予的写租约；fence 防止暂停的旧持有者恢复后覆盖新提交。 */
export interface VaultLease {
  readonly context: VaultContext;
  readonly owner: string;
  readonly fence: number;
  readonly signal: AbortSignal;
}

/** 公开的 Web 主密钥包裹参数；口令和派生密钥不持久化。 */
export interface WebWrapper {
  kind: "web";
  format: 1;
  kdf: "PBKDF2-SHA256";
  iterations: 600000;
  salt: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

/** 系统服务保管或包裹的主密钥引用；普通文件中不保存可直接解密的秘密。 */
export type NativeWrapper =
  | { kind: "native"; provider: "keyring"; format: 1 }
  | {
      kind: "native";
      provider: "android-keystore";
      format: 1;
      nonce: Uint8Array;
      ciphertext: Uint8Array;
    };

/** 由原生主窗口注入的最窄密钥能力，不能使用任意系统 service 或 account。 */
export interface NativeVaultProvider {
  create(ref: VaultRef): Promise<{ master: Uint8Array; wrapper: NativeWrapper }>;
  unlock(ref: VaultRef, wrapper: NativeWrapper): Promise<Uint8Array>;
}

/** 随机文件身份和本次写入代次，不能用用户文件名构造本地路径。 */
export interface VaultFileRef {
  readonly fileId: string;
  readonly generation: string;
}

/** 文件总量与摘要都由认证 manifest 约束，普通调用参数不作为读取依据。 */
export interface ChunkManifest extends VaultFileRef {
  readonly format: 1;
  readonly plainBytes: number;
  readonly chunkBytes: number;
  readonly count: number;
  readonly sha256: string;
}

/** 存储端只收密文；完成后禁止改写，读取 manifest 时检查缺块及额外文件。 */
export interface VaultFileStorage {
  create(ref: VaultRef, file: VaultFileRef): Promise<void>;
  write(ref: VaultRef, file: VaultFileRef, index: number, sealed: Uint8Array): Promise<void>;
  read(ref: VaultRef, file: VaultFileRef, index: number): Promise<Uint8Array>;
  readManifest(ref: VaultRef, file: VaultFileRef): Promise<Uint8Array>;
  finish(ref: VaultRef, file: VaultFileRef, sealedManifest: Uint8Array): Promise<void>;
  remove(ref: VaultRef, file: VaultFileRef): Promise<void>;
}
