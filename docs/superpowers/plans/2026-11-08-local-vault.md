# 本地保险库与多标签并发 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 已授权的子 agent 仅按完整功能组或完整层使用 gpt-6-astra，不逐步骤派发；主 agent 同时承担实现、集成和验收。

**Goal:** 在不丢现存历史、不破坏认证退休边界的前提下，保护三端本地敏感数据，并把棘轮、消息及待发队列变成同一受保护、可恢复的提交。

**Architecture:** 保留 IDB、X3DH/Double Ratchet 和现有 REST/WS 格式，在新服务器/账号作用域库内统一封套及事务。Web 本地口令包裹随机 master，原生系统服务保护 master；所有写入共用 IDB fencing。旧源先验证迁移或隔离封存，再清理明文，解锁后才启动聊天。

**Tech Stack:** React 19、Zustand、TypeScript、WebCrypto PBKDF2、现有 noble AES-GCM/HKDF、IndexedDB、Tauri 2、keyring 3.6.3、AndroidKeyStore、Vitest/fake-indexeddb、Playwright、Go/MinIO。

**Spec:** [本地保险库设计](../specs/2026-11-07-local-vault-design.md)，同时读取 [总设计](../specs/2026-11-07-data-and-media-hardening-design.md) 与 [总执行计划](2026-11-07-data-and-media-hardening.md)。

## Global Constraints

- 实施基于 `feature/data-and-media-hardening@516ba4e`；认证组已通过自动回归与适用客户端真实验收并提交。按已确认的总计划继续实施，不重复征询已有产品决定。
- 不创建/切换分支，不动其他工作区；未来实现仍在 `feature/data-and-media-hardening`，完整功能组测试后提交 Conventional Commits，不逐点提交。
- 只允许按总计划集成并推送 dev；main、tag、release、生产部署不包含在本轮授权。
- 代码探索先 codebase-memory MCP：search → snippet → trace；图中泛化调用边需用当前文件校验。编辑前读取目标文件。
- 注释使用中文；所有导出函数、组件、Store、Hook 与 Go 导出项有 JSDoc/godoc，先写意图注释。
- 用户可见文案走 react-i18next，并维护 zh-CN、en-US、ja-JP、ko-KR 四语。
- Vite `build.target=es2019`；新增 Web API 做能力检测，不能只依赖 TypeScript 编译通过。
- 前端 API 有 MSW 正常、空、错误、加载四态；图片和列表固定骨架占位，目标零 CLS。
- 保持单体、现有 Hub 和 E2EE 线上字段；不新建传输协议、通用存储框架、永久历史或跨物理设备密钥同步。
- `RETENTION_PER_CONV=500`、outbox 24 小时 expired 不自动删、null payload 不自动补发、媒体 200 MiB/80% 淘汰继续适用；迁移不触发这些淘汰。
- 登出清内容、保留 keys/保险库控制/未归属封存；手动锁定保留磁盘全部内容。未知来源不得自动绑定账号或删除。
- 既有稳定 sessionId、一次性 retired、isCurrentSession 和 setSessionRetirementHandler 保持；退休旧上下文不得水合新账号、purge 新数据或重开旧参数子窗。
- 无可靠随机数、IDB、WebCrypto 或系统密钥服务时显示不可用；不以明文持久化、删库、空水合或重生身份“恢复”。认证 token 存储本身不是本组整改范围。
- 每组测试通过后才进入下一组；所有生产接线完成前，基础模块不标为已交付产品，不运行旧链路上的真实迁移。
- 前端测试与覆盖率统一 `LANG=C.UTF-8`，不降低断言/门槛/既有包并发。真实验收连接真实后端，MSW 结果单列。
- 原生重新构建安装；Android 先记录系统、ABI、WebView、包版本。模拟器不外推 ARM/ROM，Linux 不外推 Windows/macOS。
- 完成后同步 `docs/FEATURE_MECHANISMS.md` 的图表与文字及相关架构/开发/排错说明；最初编写计划时仅修改计划和指定设计，已授权的实施阶段按下列完整组执行。

## 代码事实、文件边界与依赖

已核实 `encryptFor` 先保存 session、再返回帧，`enqueueSend` 不等待落盘；`decryptFrom` 在认证前独立消费 OTK；`mapMessage` 将 E2EE 历史变为翻译后的占位；`openLocalDb` 会在失败后删旧库。这些是必须一起移除的断点。

额外发现两个落盘/重试旁路：生产 SW 的 `yuanchat-api-get` 明文缓存全部 GET API；服务端 OTK 是 DELETE 后发出，含 OTK 的请求不能在响应丢失后盲重传同编号。后者用客户端单次发布意图解决，不增加服务端 schema。

| 完整组                | 文件边界                                                                                                                                                                        | 交付与后续依赖                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1. 封套与写协调       | 新 `packages/shared/src/vault/{types,codec,webKey,db,writer,runtime}.ts`、`vault/__tests__/`；现有 `crypto/primitives.ts`、`localdb/db.ts` 仅复用请求工具                       | 无生产入口的受保护数据库和事务；供 2–4 使用                      |
| 2. 原生保护与文件     | 新 `vault/{nativeProvider,chunks}.ts`、`apps/desktop/src/vault/{provider,files}.ts`、`src-tauri/src/local_vault.rs`、Android `LocalVaultPlugin.kt`；Cargo、build.rs、capability | 系统 key 与有界密文文件；供 3–4 使用                             |
| 3. 保护旧数据         | 新 `vault/{migration,legacySources}.ts`、Web `src/vault/legacyCache.ts`；原生迁移命令；SW、请求 no-store、MinIO 私有响应头                                                      | 可中断迁移、来源 claim、隔离封存和旁路关闭；暂不挂生产 bootstrap |
| 4. 完整收发与生命周期 | 全部 localdb/crypto/store/hook 接线、共享 UI VaultGate/E2EE、Web/Desktop 入口、四语、既有测试和 MSW                                                                             | 唯一生产切换点；消息/棘轮/preview/outbox/文件/历史/锁定完整可用  |
| 5. 真后端验收与交付   | 仓库 E2E、专用三端证据、FEATURE_MECHANISMS/架构/开发/排错文档；总计划状态由主 agent 写                                                                                          | 三端已验边界和当前 SHA 全量 CI；纳入总计划 dev 集成              |

原生依赖已只读核实：当前未装 keyring；[3.6.3 官方元数据](https://crates.io/api/v1/crates/keyring/3.6.3) 给出 rust-version=1.75（项目为 1.77.2），公开 crate 源码确认 `Entry::new`、`set_secret`、`get_secret`。Linux `pkg-config dbus-1` 为 1.12.20，使用 libdbus，不增 libsecret 依赖；完整依赖图仍必须实际构建。普通技术选择按下述固定值执行，不再征询产品授权。

## 共用接口契约

以下是需要实现的接口，不是已经存在的 API。类型集中在 `vault/types.ts`；内部模块直接 import，只有 UI/平台所需项从 `packages/shared/src/index.ts` 导出。不要把 master 或任意 IDBDatabase 暴露给 UI。

```ts
type VaultPhase =
  | "unconfigured"
  | "preparing"
  | "migrating"
  | "locked"
  | "ready"
  | "unavailable"
  | "corrupt";
type VaultErrorCode =
  | "locked"
  | "unavailable"
  | "corrupt"
  | "unsupported-version"
  | "quota"
  | "busy"
  | "stale"
  | "source-unclaimed"
  | "conflict";
interface VaultScope {
  serverScope: string;
  userId: string;
}
interface VaultRef extends VaultScope {
  vaultId: string;
}
interface VaultContext extends VaultRef {
  sessionId: string;
  runtimeEpoch: number;
  projectionEpoch: number;
  lockEpoch: number;
}
type SensitiveStore =
  | "messages"
  | "conversations"
  | "outbox"
  | "media"
  | "meta"
  | "keys"
  | "legacyArchive";
interface RowAddress {
  store: SensitiveStore;
  key: string;
  index: Record<string, string | number>;
}
interface SealedValue {
  format: 1;
  vaultId: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}
interface Versioned<T> {
  revision: number;
  value: T;
}
interface PreparedWrite {
  address: RowAddress;
  expectedRevision: number | null;
  next: { revision: number; sealed: SealedValue } | null;
}
interface VaultLease {
  context: VaultContext;
  owner: string;
  fence: number;
  signal: AbortSignal;
}
```

`VaultContext` 是捕获的不可变句柄标识，不含 master。runtime 内部 Map 持有真正句柄/master；`runtimeEpoch` 不匹配即拒绝。`keyEpoch` 从草稿中移除：本组没有轮换 master 功能，不携带永远为 1 的字段；format 已负责未来格式演进。

```ts
// 以下声明的 JSDoc 在实现时补齐中文参数、返回值和错误语义。
function deriveVaultScope(apiBase: string, userId: string): Promise<VaultScope>;
function openVaultDb(ref: VaultRef): Promise<IDBDatabase>;
function readVaultRow<T>(ctx: VaultContext, address: RowAddress): Promise<Versioned<T> | null>;
function prepareVaultWrite<T>(
  ctx: VaultContext,
  address: RowAddress,
  value: T,
  expectedRevision: number | null,
): Promise<PreparedWrite>;
function withVaultWrite<T>(ctx: VaultContext, work: (lease: VaultLease) => Promise<T>): Promise<T>;
function commitVaultBatch(lease: VaultLease, writes: readonly PreparedWrite[]): Promise<void>;
function assertVaultCurrent(ctx: VaultContext): void;
function currentVault(): VaultContext;
function lockVault(): Promise<void>;
function endVaultSession(ctx: VaultContext): Promise<void>;
```

`commitVaultBatch` 接收已完成加密的字节，只有这一个提交入口能写敏感行；需要同时更新会话水位的业务操作把水位放加密 conversations 行一起提交。`next:null` 删除必须带读出并认证过的 revision。capabilities、chunks、迁移/生命周期控制用本模块专用事务函数，不能给业务任意 raw put 的出口。missing 只表示确实不存在，所有损坏/锁定都抛带 code 的 VaultError。

登出清理使用捕获旧scope/sessionId的专用cleanup ticket，不借重新获取currentVault绕过普通失效校验。同步停止新任务和清UI后，清理闭包可短时持有旧master用于验证行/准备删除，15秒内完成或停止并在finally清master引用；不会恢复普通读写。删除副本所需的随机fileRef列表先写加密cleanup journal，随内容清理原子保留，确认实际删完才删除journal。新session先处理旧journal，旧任务只能删除其已记录generation，不能递归删除整个scope目录。没有master的强制退休只清内存/关闭句柄，不尝试purge。

Web 包裹接口：`createWebMaster(ref, password)` 返回 `{master, wrapper}`；`unwrapWebMaster(ref, password, wrapper)` 返回 32 字节；`rewrapWebMaster(ref, master, password)` 返回新 wrapper。wrapper 固定 `{kind:"web", format:1, kdf:"PBKDF2-SHA256", iterations:600000, salt, nonce, ciphertext}`。先校验迭代数恰为 600000、salt=16、nonce=12、密文=48 字节再 KDF。设置至少 12 个 Unicode 码点、最多 1024 个 UTF-8 字节，解锁严格保留原字符，不 trim；超过限制在派生前报错。

原生接口在 `vault/nativeProvider.ts`：

```ts
type NativeWrapper =
  | { kind: "native"; provider: "keyring"; format: 1 }
  | {
      kind: "native";
      provider: "android-keystore";
      format: 1;
      nonce: Uint8Array;
      ciphertext: Uint8Array;
    };
interface NativeVaultProvider {
  create(ref: VaultRef): Promise<{ master: Uint8Array; wrapper: NativeWrapper }>;
  unlock(ref: VaultRef, wrapper: NativeWrapper): Promise<Uint8Array>;
}
function setNativeVaultProvider(provider: NativeVaultProvider): void;
```

首次 create 适用于 preparing 且同一目标 vaultId 从未完成 master 初始化、没有目标受保护内容的情况；旧明文迁移源不属于目标密文，已完成来源 claim并关闭旧写者后，允许在旧消息、传输身份/棘轮、附件仍存在时创建首个master。preparing中断后先读回同一系统条目和已存wrapper，不覆盖已建钥匙、不另换vaultId；已有目标密文或已完成初始化而条目缺失则unavailable，不能以旧源尚存为理由重建。Web/Android wrapper均绑定scope/vaultId AAD；固定验证记录读回成功只代表master初始化完成，有旧源继续migrating，全部迁移完成才ready。原生系统异常只回标准code，不回凭据细节。

## Task 1：可验证封套、Web 包裹和统一写协调

**Files:** 新建共用接口表中六个 vault 文件、`vault/__tests__/fixtures.ts`、`vault/__tests__/{codec,webKey,writer}.test.ts`；复用 `crypto/primitives.ts` 与 `localdb/db.ts` 的 reqDone/txDone，不改旧业务签名。

**Interfaces:** 产出全部共用接口及 `VaultError`；额外提供 runtime 的 `openVaultSession(scope, sessionId, password?) → Promise<VaultPhase>`、`getVaultSnapshot() → {phase,context?:VaultContext,error?:VaultErrorCode}`，仅供后续 UI store 封装；nativeProvider 在组 2 注入。fixture 的 `makeTestVault({userId?,serverBase?,sessionId?}) → Promise<VaultContext>` 创建独立 fake-indexeddb 和测试 master；`readRawRow(ctx,store,key)` 仅测试读原始封套；`expireTestLease(ctx)` 只推进测试时钟，不绕过提交逻辑。

- [x] **Step 1：先写真实断言，再运行失败测试。** 每个 fixture 清自己的 IDB，使用当前 WebCrypto 和 noble，不 mock encrypt/decrypt。以下代表性测试必须实际落在 writer.test.ts，补同服务器不同账号/同账号不同服务器、交换 key/index/revision、错密钥、nonce/tag/长度/版本损坏的参数化用例。

```ts
it("同一 revision 的两个提交只有一个成功", async () => {
  const ctx = await makeTestVault();
  const address = { store: "meta" as const, key: "sample", index: {} };
  const first = await prepareVaultWrite(ctx, address, { text: "隐私哨兵" }, null);
  const second = await prepareVaultWrite(ctx, address, { text: "覆盖" }, null);
  await withVaultWrite(ctx, (lease) => commitVaultBatch(lease, [first]));
  await expect(
    withVaultWrite(ctx, (lease) => commitVaultBatch(lease, [second])),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(JSON.stringify(await readRawRow(ctx, "meta", "sample"))).not.toContain("隐私哨兵");
  expect((await readVaultRow<{ text: string }>(ctx, address))?.value.text).toBe("隐私哨兵");
});
```

Run：`LANG=C.UTF-8 pnpm --filter @yuanchat/shared exec vitest run src/vault/__tests__/codec.test.ts src/vault/__tests__/webKey.test.ts src/vault/__tests__/writer.test.ts`。初次应因模块不存在失败，不能把坏 import 当最终测试。

- [x] **Step 2：实现有边界的格式和密码包裹。** scope 用 `new URL(API_BASE || location.origin)`，拒绝用户名/密码/query/hash，规范化默认端口与尾 `/`，保留 path；SHA-256 UTF-8 URL 得 64 位十六进制 serverScope。随机 vaultId 为 16 字节十六进制，master=32、nonce=12。AAD 用稳定 JSON 数组 `["yuanchat-vault",1,serverScope,userId,vaultId,store,key,sortedIndexPairs,revision]`，不用对象任意插入顺序。noble 的既有 encrypt/decrypt 已接收 AAD，直接复用；未通过结构和认证不得 JSON.parse/deserializeSession。
- [x] **Step 3：实现新库 schema。** 新库名 `yuanchat-vault-v1:<serverScope>:<userId>`；IDB version=1。消息/conversations/outbox/media 保留原索引，行值由公开索引、revision、sealed 组成；新增 keys、vaultControl、vaultChunks、legacyArchive、capabilities。control 只存 vaultId、phase、owner/fence/expiresAt、activeSessionId、projectionEpoch、lockEpoch、迁移游标摘要。最大 JSON 行 4 MiB、控制行 16 KiB、ID/string 索引 1024 UTF-8 字节，超限拒绝且保留源；媒体走 chunks。`onversionchange` 关闭旧句柄，blocked/VersionError 抛类型化错误，绝不 deleteDatabase。

activeSessionId/projectionEpoch/lockEpoch 另在 `meta:lifecycle` 认证保存，公开control仅是查询镜像。解锁/接管/删内容前必须解密该行并比对镜像；commit包含该行的读revision校验，改变epoch时认证副本与镜像同事务更新。坏镜像不得触发自动清理。lease字段仅作有界并发协调，不用其值决定需要删除哪些消息。

- [x] **Step 4：实现单一 lease 与事务提交。** 所有端只拿 IDB lease：15 秒租期、5 秒续租；只有原 owner/fence 可续租，过期后新 owner 在同一控制事务递增 fence。保险库不调用navigator.locks.request，也不按Web Locks可用性分支；删除这项可选外层锁即可让冻结但仍打开的标签不阻挡接管。回调前后与每次 await 后 assertVaultCurrent；同页 FIFO，不递归取锁。提交按以下骨架执行，txDone 必须在可能完成前安装。

```ts
// commitVaultBatch 内：所有非 IDB 异步工作此前完成。
const done = txDone(tx);
const control = await reqDone(tx.objectStore("vaultControl").get("state"));
// 这里逐项比较 lease 的 owner/fence/有效期/三种 epoch/sessionId，失配 abort。
// 每行 get 当前 revision（不存在为 null），与 expectedRevision 比较；全部相等才 put/delete。
// IDB 对同一控制 store 的 readwrite 串行，控制和业务行在一个事务内完成。
await done;
```

加密计算放在 lease 内、事务外；网络 fetch 放 lease 外，取回后重读 session/outbox，不能用 fetch 前的状态。提交 conflict/stale 后丢工作副本，不自动无限重试；业务可在新 lease 下重试一次，再返回可见 busy/conflict。

- [x] **Step 5：补并发、冻结、锁定测试并跑组门禁。** 两个独立runtime/IDB连接同时更新同peer，测试环境两者均提供Web Locks API，单独spy断言保险库操作从未调用request。A取得租约并在事务外暂停未完成的工作Promise，保持连接与页面打开；推进时钟超过15秒，B取得新fence并提交，随后恢复A，断言其续租/提交都拒绝且B的数据仍在。再覆盖API不存在时相同流程；不能通过关闭A或让fake自动结束A工作来模拟冻结。锁定令runtimeEpoch和持久lockEpoch变化，未完成密码派生不能再次发布master；时钟跳变最多影响可用性，旧fence永不恢复。错密码保留wrapper，改密码失败保留旧wrapper，同一master可用新密码解开原消息。
- [x] **Step 6：完整基础模块通过后提交。** 运行上面组测试及 `pnpm --filter @yuanchat/shared typecheck`；只 stage 本组明确文件，由主 agent 集成审查后统一提交 `feat(vault): add authenticated storage and fenced writes`。此时仅内部能力通过，不能开始用户数据迁移。

## Task 2：原生系统密钥与认证分块文件

**Files:** 新 `packages/shared/src/vault/nativeProvider.ts`、`chunks.ts`、`vault/__tests__/chunks.test.ts`；新 `apps/desktop/src/vault/provider.ts`、`files.ts` 及 `src/__tests__/{vaultProvider,vaultFiles}.test.ts`；新 `apps/desktop/src-tauri/src/local_vault.rs`、`gen/android/app/src/main/java/com/yuanchat/desktop/LocalVaultPlugin.kt`；修改 Cargo.toml/Cargo.lock、build.rs、lib.rs；新 main-only `capabilities/local-vault.json`。现有 `apps/desktop/src/fileSink.ts` 的 downloads 行为保留，后续 outbox 改调专用文件适配。

**Interfaces:** 消费 VaultRef/NativeVaultProvider；产出 `installNativeVault():void` 和如下文件接口。shared chunks 使用原有 `kdf` HKDF-SHA256，以 master、随机 generation 和固定 info 派生文件 key；native files 只接收/返回密文字节，不接收明文文件名。

```ts
interface VaultFileRef {
  fileId: string;
  generation: string;
}
interface ChunkManifest extends VaultFileRef {
  format: 1;
  plainBytes: number;
  chunkBytes: number;
  count: number;
  sha256: string;
}
interface VaultFileStorage {
  create(ref: VaultRef, file: VaultFileRef): Promise<void>;
  write(ref: VaultRef, file: VaultFileRef, index: number, sealed: Uint8Array): Promise<void>;
  read(ref: VaultRef, file: VaultFileRef, index: number): Promise<Uint8Array>;
  readManifest(ref: VaultRef, file: VaultFileRef): Promise<Uint8Array>;
  finish(ref: VaultRef, file: VaultFileRef, sealedManifest: Uint8Array): Promise<void>;
  remove(ref: VaultRef, file: VaultFileRef): Promise<void>;
}
function setVaultFileStorage(storage: VaultFileStorage): void;
function stageVaultFile(
  ctx: VaultContext,
  file: VaultFileRef,
  bytes: Uint8Array,
): Promise<ChunkManifest>;
function readVaultFile(ctx: VaultContext, manifest: ChunkManifest): Promise<Uint8Array>;
```

- [ ] **Step 1：先写 provider 和 chunk 失败用例。** Rust测试只用mock keyring backend，系统验证留给组5。测main可用，search/call/login不可用；拒绝任意service、非法scope、路径穿越/符号链接。首次迁移fixture同时保留旧消息/传输身份/附件，目标preparing且系统条目不存在：claim后create必须成功，验证前旧源全在；preparing恢复复用相同vaultId和已建钥匙。另预置目标密文后删测试条目，断言unavailable、create未再次生成钥匙、源/目标摘要均不变；已存在entry不覆写，create→读回不一致不完成初始化。chunk覆盖0、1、边界前后、2 MiB+1字节及翻转/乱序/重复/截断/追加。

```ts
it("交换两块不会向上传器交付任何字节", async () => {
  const ctx = await makeTestVault();
  const file = { fileId: "1".repeat(32), generation: "2".repeat(32) };
  const manifest = await stageVaultFile(ctx, file, new Uint8Array(2 * 1024 * 1024 + 1));
  await swapStoredChunks(ctx, file, 0, 1);
  await expect(readVaultFile(ctx, manifest)).rejects.toMatchObject({ code: "corrupt" });
});
```

`swapStoredChunks(ctx,file,a,b)` 是同组 `vault/__tests__/fixtures.ts` 的测试 storage 操作，交换已密封的原始块；不改 manifest 或伪造成功认证。

- [x] **Step 2：固定真实桌面后端。** 在三个 target dependency section 添加以下版本，不启用无持久化的 linux-native。Cargo.lock 正常解析提交，不手写 transitive 版本。

```toml
[target.'cfg(target_os = "linux")'.dependencies.keyring]
version = "=3.6.3"
default-features = false
features = ["sync-secret-service", "crypto-rust"]
[target.'cfg(target_os = "macos")'.dependencies.keyring]
version = "=3.6.3"
default-features = false
features = ["apple-native"]
[target.'cfg(target_os = "windows")'.dependencies.keyring]
version = "=3.6.3"
default-features = false
features = ["windows-native"]
```

固定 service=`com.yuanchat.local-vault.v1`，account=`<serverScope>:<userId>:<vaultId>`。create/unlock通过spawn_blocking与进程内mutex访问Entry；读已有secret只能返回同值，NoEntry且preparing、目标从未完成master初始化且无目标密文时才首次创建。已claim的旧明文源保持原位，不参与“目标是否已有密文”的判断；Android沿用同一创建/恢复判据，不覆盖已有Keystore alias。alias不由UI任意指定；错误日志不输出master。没有服务/集合未解锁用应用内说明和重试，不自动用文件/环境变量存key。

原生层另在 appLocalData 的固定 vault-meta 范围保存有界初始化记录：只含 ref/provider/状态及 Android 的已包裹 master，不含明文 master。系统写入、读回及此记录持久化都成功才返回创建结果。已存在记录后系统 key 丢失必须 unavailable；Android 重试复用记录中的 wrapped master，不因 IPC 响应丢失重新生成。无记录且系统条目已存在的中断恢复读取/复用原条目。初始化用跨进程文件锁串行化，进程退出自动释放；不能只靠进程内 mutex 防止两份客户端同时覆盖同一系统 key。原生层无法直接读取 WebView IDB，目标无密文和来源 claim 由已认证共享运行时保证，原生记录提供不可混淆的“从未创建/已创建后丢失”边界。

- [x] **Step 3：实现 AndroidKeystore bridge。** Kotlin `KeyGenParameterSpec` 使用 AES/GCM/NoPadding、PURPOSE_ENCRYPT|DECRYPT、随机 IV；alias 由相同固定前缀和 ref 派生。非导出系统 key 只包裹随机 32 字节 master，wrapper AAD 按固定序列编码 ref；解包长度必须恰为32。`containsAlias=false` 在 unlock 路径报 unavailable，不走 create；不要求 StrongBox/生物识别，不申请无关权限。注册模式复用 LocalFilePlugin 的 `register_android_plugin`，Rust 是唯一 main-only入口；iOS 明确返回 unsupported，不能选到 keyring mock。
- [x] **Step 4：实现最窄 IPC 权限。** 命令固定为 `local_vault_create`、`local_vault_unlock`、`local_vault_file_create/write/read/read_manifest/finish/remove`；以实际 `WebviewWindow.label()=="main"` 二次校验。build.rs 使用 `AppManifest::new().commands(&[...])` 生成 allow 权限，只在 local-vault.json 的 main 加权限；现有其他 app commands 权限继续完整，不因启用 app manifest 意外拒绝它们。构建后读取生成权限名/平台 schema 校验，禁止手猜插件名。lib.rs 的 Linux/其他两个 invoke_handler 分支同时注册。
- [x] **Step 5：实现块和提交协议。** 每块明文最大 524,288 字节（512 KiB），封套以 Base64 字符串传 IPC，不使用 JSON 数字数组；请求/响应连同元数据与固定包装预留均不得超过 1,048,576 字节。Tauri 2.11.2 的 Android 固定走 JSON postMessage，桌面 custom protocol 失败也会走同一路径，不能按裸二进制长度声称满足上限。AAD 为 `[format,ref,fileId,generation,index,count,plainBytes]`；每次写入使用全新 generation 和随机 nonce，认证 manifest 包含总长/块数/摘要。native只允许 appLocalData/vault-files 下随机 id 目录，createNew 不覆盖，拒绝 symlink；finish 关闭并验证临时文件后原子 rename 完成标记。只能按已记录 fileRef 删除，不能接受任意绝对路径。 `readManifest` 单独读取完成后封存的认证manifest；读文件先解密并核对它，再读取/认证所有块，不能只相信调用方传来的描述或完成标记存在。
- [x] **Step 6：运行测试和实际构建后提交。** `LANG=C.UTF-8 pnpm --filter @yuanchat/shared exec vitest run src/vault/__tests__/chunks.test.ts`；`LANG=C.UTF-8 pnpm --filter @yuanchat/desktop test -- src/__tests__/vaultProvider.test.ts src/__tests__/vaultFiles.test.ts`；`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml local_vault`；shared/desktop typecheck。Android 通过组5构建命令至少完成新 Kotlin/Rust 编译后，才提交 `feat(vault): protect native keys and staged file chunks`。未运行系统服务读写的结果只能写“单测/构建通过”。

## Task 3：可恢复迁移、旧缓存保护与旁路关闭

**Files:** 新 `packages/shared/src/vault/migration.ts`、`legacySources.ts`、`vault/__tests__/{migration,legacySources}.test.ts`；新 `apps/web/src/vault/legacyCache.ts`、对应 `apps/web/e2e/vault-cache.spec.ts`；修改 `apps/web/src/sw/service-worker.ts`、`packages/shared/src/api/client.ts`、`api/files.ts`；扩展原生 `local_vault.rs`/`vault/files.ts` 的受限旧 outbox 遍历；修改 `server/internal/storage/minio.go`、`minio_test.go`。先读实际测试文件，已有命名不同则沿用同目录既有测试，不另建重复测试套件。

**Interfaces:** `inspectLegacySources(scope):Promise<LegacySource[]>` 只报告来源类型、记录数和归属状态；`migrateLegacySources(ctx, decisions):Promise<MigrationReport>`；`LegacySource={id:string,kind:"l1"|"e2ee-localStorage"|"api-cache"|"native-outbox",ownership:"verified"|"unclaimed"|"conflict"}`；`decisions:ReadonlyArray<{sourceId:string,action:"import"|"archive"}>`；`MigrationReport={complete:boolean,remainingSourceIds:string[]}`。import 仅接受 verified 或用户明确绑定当前服务器的来源；archive 不使内容进入聊天。元数据不包含原文件名、正文、URL/密钥。

- [x] **Step 1：建立旧格式夹具和中断断言。** fixtures.ts 用当前 `yuanchat-l1-<userId>` 五个 stores、当前 localStorage identity/session JSON、一个含原名的 native stagedKey、一个旧 API Response 创建最小真实旧源。保留 501 条消息验证迁移不额外 prune，含文本/图片/语音/文件/视频/贴纸、引用、失败 outbox、legacy-unknown E2EE 正文；源只有 userId 时归属必须为 unclaimed。

```ts
it("目标已验证但源清理中断后重入不重生身份", async () => {
  const ctx = await makeTestVault();
  const source = await seedLegacySources(ctx);
  failMigrationOnce("before-source-delete");
  await expect(
    migrateLegacySources(ctx, [{ sourceId: source.id, action: "import" }]),
  ).rejects.toBeDefined();
  expect(await legacyIdentityExists(source)).toBe(true);
  const identity = await protectedIdentityBytes(ctx);
  await migrateLegacySources(ctx, [{ sourceId: source.id, action: "import" }]);
  expect(await protectedIdentityBytes(ctx)).toEqual(identity);
  expect(await legacyIdentityExists(source)).toBe(false);
});
```

这里的 `seedLegacySources(ctx)` fixture 返回显式 verified 的测试 source；`failMigrationOnce(stage)`、`legacyIdentityExists(source)`、`protectedIdentityBytes(ctx)` 都在本组 fixtures.ts 定义，只改变故障注入点或读测试材料。再参数化在 prepare、target-write、verify、source-delete、file-finish、finalize 中断；损坏 JSON/密钥长度、quota、blocked、源摘要变化时旧源必须保留。

- [x] **Step 2：实现唯一来源 claim 和旧写者前置。** 新控制库 `yuanchat-vault-migrations-v1`，唯一 key 是源类型+旧库名/key 前缀摘要；短 RW 事务绑定唯一目标 vaultId，跨不同 server 的迁移也争同一 claim。密文目标不可读/claim 冲突时不能转交给另一新 vault。生产 Web SW 提供不含秘密的客户端版本握手；有同 scope 旧版/不响应页面时提示关闭旧标签后重试。没有 SW 的浏览器和原生旧进程靠明确的“已关闭旧版本”迁移前置及源快照变更检测，不能宣称能控制旧代码。

首次迁移在claim成功后创建/验证该目标的首个master，旧L1/localStorage身份/附件此时仍应存在；已有wrapper或系统条目先按固定vaultId恢复，不能因为旧源没删再生成一套。迁移集成fixture补“完全没有vault master但三类旧源齐全”，不用makeTestVault预建好的master绕过真实初始化；断言目标验证前源数量/摘要不变、迁移后字节一致。已有目标密文但key丢失的fixture必须停在unavailable并保留两边数据。

- [x] **Step 3：实现逐批保护和删除。** 每批最多50个 JSON行或1条媒体，先固定源主键/序列化原始字节摘要，写加密目标及迁移 journal，再用目标解密结果比对原字节和数量；最后旧 IDB 在同一 RW 事务内复查原值未变才删除。localStorage 在同步比较后删除，依赖旧写者已关闭；源变更则中止。新的目标行 CAS 不覆盖已经迁入并使用的身份或棘轮。迁入会话不能设置超过连续已确认 seq 的水位；metadata 中 download records/实际路径/文件名、草稿全部密封，capability 仅保留必要 directory handle 引用。
- [x] **Step 4：完整处理坏源和未知旧文件。** 解析不了的原始材料加密存 legacyArchive 并验证，不当空数据重生身份；身份/session 坏源使该账号保持 corrupt。旧原生 outbox 只遍历 canonical 应用私有 outbox 根，拒绝 symlink/逃逸；已知 draft 匹配文件先转新 chunks、原子换指针，才删旧明文。未知归属文件用固定应用隔离 key（keyring/AndroidKeystore）和同一 chunks 格式封存到 quarantine，不绑定当前账号、不删唯一来源、不扫描 downloads。文件清理失败使 report.complete=false，可重试同一 journal，不生成新的副本链。
- [x] **Step 5：保护 CacheStorage 后停止旁路。** 删除 SW 的 NetworkFirst API route，保留 app shell/公开 avatars，不在 activate 删除 yuanchat-api-get。页面逐条 `Response.clone().arrayBuffer()` 封存请求URL、status、必要headers、body于加密 legacyArchive；已知归属的缓存也先封存，不覆盖消息投影。用户确认“封存，不导入”后才处理无账号标记的缓存，目标验证后只删除摘要仍一致的源。新旧 SW 控制握手通过后才允许 ready；本组无生产 bootstrap 接线，因此仍不自动触发迁移。

大于JSON行上限的原始响应/坏材料复用组2分块格式，legacyArchive只存加密manifest；不为满足4MiB限制截断旧字节。旧源清理前对认证manifest和完整重组摘要做比对。迁移控制摘要及原生隔离key是保护恢复材料所需的最小索引，不做全文搜索/浏览器。

- [x] **Step 6：阻止 HTTP 自动磁盘缓存继续产生旁路。** client.doFetch 的 fetch init 强制 `cache:"no-store"`，保留认证组的 session guard；files.resolveObjectUrl 的私有 GET 同样 no-store，locked/corrupt 不能被 catch 当普通 cache miss 后绕过 VaultGate。MinIO PresignGet 和 PresignGetAttachment 都加签名查询 `response-cache-control=private, no-store`，保留原 Content-Disposition；这也覆盖直接绑定 `<audio>/<video>/<img>` 的私有响应。公开 avatars/封面行为不变。用实际 MinIO GET 检查响应头，不能只断言URL有查询参数。
- [x] **Step 7：运行门禁并提交迁移能力。** `LANG=C.UTF-8 pnpm --filter @yuanchat/shared exec vitest run src/vault/__tests__/migration.test.ts src/vault/__tests__/legacySources.test.ts src/__tests__/apiClient.test.ts src/__tests__/mediaCache.test.ts`；`go test ./internal/storage/ -count=1`（server/）；相关原生文件测试、全部相关包 typecheck；`pnpm --filter @yuanchat/web build` 检查 SW 编译。提交 `feat(vault): migrate legacy storage without data loss`。原生/浏览器真实迁移必须等组4完整接线后做，不在旧发送代码仍运行时试迁移。

## Task 4：一次性接入完整收发、历史、锁定与 UI

这一组共同维护一个产品闭环，下面步骤不能拆成互相声称完成的独立“只加密消息”功能。允许主 agent 内部按边界分工，但所有调用方与测试一起验绿后提交。

**Files:**

- `packages/shared/src/localdb/{db,session,types,messages,conversations,outbox,media,index}.ts`：行类型、受保护读写、原子批次；旧 API 的测试全部跟进。
- `packages/shared/src/crypto/{keyStore,e2eeManager,keyBackup}.ts`：异步材料和工作副本；复用 primitives/x3dh/doubleRatchet 的计算与序列化。
- `packages/shared/src/store/{messageStore,messageLocalSync,conversationLocalSync,outboxSync,localStoreLifecycle,resetStores}.ts`、`hooks/useChatBootstrap.ts`、`ws/chatSocket.ts`：持久化先于副作用、FIFO事件、生命周期。
- `packages/shared/src/api/{chat,files}.ts`、`download/{fileSink,downloadStore}.ts`：结构化历史标记、meta 密封、URL缓存生命周期；新增 `store/vaultStore.ts` 与 `vault/__tests__/{atomicMessaging,lifecycle,history}.test.ts`。
- 新 `packages/ui/src/vault/{VaultGate,LocalVaultSection}.tsx`、`vault/__tests__/VaultGate.test.tsx`；修改 `layout/MainLayout.tsx`、`settings/SettingsScreen.tsx`、`e2ee/{E2EESection,E2EEIndicator,SafetyNumberDialog}.tsx`、相关现有测试及 `packages/{shared,ui}/src/index.ts`。
- `apps/desktop/src/main.tsx`、`hooks/useSearchWindow.ts`、`pages/{SearchWindowPage,CallWindowPage}.tsx`、`auth/sessionRetirement.ts` 仅必要接线；`apps/web/src/main.tsx` 接旧缓存源及SW握手。
- `packages/design-system/src/i18n/locales/{zh-CN,en-US,ja-JP,ko-KR}.json`；`packages/shared/src/mocks/handlers.ts`；`apps/web/e2e/fixtures/auth.fixture.ts` 和依赖它的登录/退出用例。

**Interfaces:** localdb 业务函数首参由裸 IDBDatabase 改为 VaultContext；所有原返回 void 的持久写改 Promise<void>，失败向上抛。`initLocalStore/startLocalStore` 只接受当前 ready ctx，不再返回降级 false；localDb 改为内部兼容桥，业务统一 currentVault()，不能保留“null → 跳过落盘照常发”。UI 同步动作可设置乐观气泡，内部 await 准备失败则变 failed，不声称可重启恢复。

`resetStores.ts` 拆出 `clearChatMemory():void` 复用原有各store/URL/铃声清理，仅清内存；锁定只调用它，不调用purge。`localStoreLifecycle.ts` 的 `installVaultLifecycle():void` 安装幂等的认证/可见性订阅，必须在VaultGate之前运行，未解锁/迁移期间也能中止旧任务；移走wireSocket内原订阅，避免双重清理。捕获当前sessionId时保留认证组旧token兼容逻辑，不另造第二种认证身份。

加密事务入口按现有命名改造：

```ts
interface SendIntent {
  context: VaultContext;
  draft: ChatMessage;
  peerId?: string;
  payload: ClientFrames["message.send"];
}
function encryptFor(intent: SendIntent): Promise<ClientFrames["message.send"]>;
function decryptFrom(
  context: VaultContext,
  frame: ServerFrames["message.receive"],
): Promise<ChatMessage>;
function enqueueSend(intent: SendIntent): Promise<ClientFrames["message.send"]>;
function settleSend(
  context: VaultContext,
  clientMsgId: string,
  confirmed: ChatMessage,
): Promise<void>;
function persistMessages(
  context: VaultContext,
  conversationId: string,
  messages: ChatMessage[],
): Promise<void>;
```

`encryptFor` 只负责在 writer 内构建并提交 session+outbox+preview，返回精确已存payload；非单聊/未启用/对端 bundle 确切404走同一 at-rest 路径。`enqueueSend` 委托它，不重复开 lease。`decryptFrom` 原子提交状态和消息后返回投影，wireSocket 只发布该结果，不第二次写库。非 E2EE接收同样经持久消息提交。`keyStore` 的 load/save/list/delete/开关全部返回 Promise，内部 `consumeOneTimePreKey` 改为只改 LocalKeyMaterial 工作副本，不可独立落盘。

keyStore 精确目标签名（`LocalKeyMaterial`、`SessionState` 复用原类型）：

```ts
function loadKeyMaterial(ctx: VaultContext): Promise<LocalKeyMaterial | null>;
function loadSession(ctx: VaultContext, peerId: string): Promise<SessionState | null>;
function listSessionPeers(ctx: VaultContext): Promise<string[]>;
function isE2EEEnabled(ctx: VaultContext): Promise<boolean>;
function setE2EEEnabled(ctx: VaultContext, enabled: boolean): Promise<void>;
function saveKeyMaterial(lease: VaultLease, material: LocalKeyMaterial): Promise<PreparedWrite>;
function saveSession(
  lease: VaultLease,
  peerId: string,
  state: SessionState,
): Promise<PreparedWrite>;
function deleteSession(lease: VaultLease, peerId: string): Promise<PreparedWrite>;
function consumeOneTimePreKey(material: LocalKeyMaterial, keyId: number): OneTimePreKey | undefined;
```

save/delete 只准备写集合，调用方一次 commit；不再有独立保存 session 的隐性副作用。`clearAllKeys` 删除其未使用的生产导出（经 trace 确认仍无调用才删），不新建无用户入口的危险清空API。备份 create/restore、init/enable/disable/reset/safetyNumber 都改为首参 VaultContext、返回 Promise；UI 用 vaultStore 的解锁后快照展示 enabled/hasSession，不能以 locked 映射 false。

- [x] **Step 1：先锁定原子行为测试。** 在 atomicMessaging.test.ts 用两套 X3DH 测试身份和真实 fake-indexeddb 连接；fixture `makeE2eePair()` 返回 `{alice,bob,makeIntent(text,id),deliver(payload)}`：两个 ctx、创建 ChatMessage+ClientFrames 意图、构造带 seq/message_id 的 receive 帧。`reloadTestVault(ctx)` 关所有 JS材料后以同一测试 wrapper 重开，`readSessionBytes(ctx,peerId)` 用 serializeSession 后比对。

```ts
it("重启后重试仍发相同首帧，只推进一次棘轮", async () => {
  const pair = await makeE2eePair();
  const intent = pair.makeIntent("离线可恢复正文", "client-1");
  const prepared = await enqueueSend(intent);
  const before = await readSessionBytes(pair.alice, pair.bob.userId);
  const context = await reloadTestVault(pair.alice);
  const replay = await enqueueSend({ ...intent, context });
  expect(replay).toEqual(prepared);
  expect(replay.content).toMatchObject({ type: "e2ee", identity_key: expect.any(String) });
  expect(await readSessionBytes(context, pair.bob.userId)).toEqual(before);
});
```

另外写：两个标签发送不同意图得到不同 n；重复 receive 只有一次 OTK消费/棘轮推进；坏首帧/commit abort保留原身份、OTK和session；commit失败禁止 chatSocket.send；ACK在发前/发送后/重启/重复回调均不丢正文。运行这些测试确认先失败，再改实现。

- [x] **Step 2：替换全部敏感 IO，保留框架层次。** localdb返回解密后的原 Local\*Row，不让调用方自行识别封套；DTO 用 existing serializers，binary字段明确转 Uint8Array。批量写先准备全部封套，再单事务；cursor按原索引分页，读到坏行报 corrupt并保留行。downloadStore已完成记录/候选SHA/实际路径、fileSink的名字与 snapshot改写 encrypted meta。directory capability随机引用存专用store；删除下载前保留 isSameEntry+size/lastModified/必要摘要检查，不能因不再保存file handle误删同名替换文件。
- [x] **Step 3：一次性修复发送和 ACK。** messageStore 的 maybeEncryptAndSend/sendWithOutbox、image/file/voice/video/sticker派发全部 await durable prepare。writer内先查clientMsgId：已有精确 payload直接复用；新消息工作副本上推进棘轮，首X3DH头随 payload保存，不再使用 pendingHeaders Map。E2EE文本同样保存可恢复 draft，不能只保存附件或仅密文。payload和draft连同session、会话preview同事务，完成后再 WS 发送。自动补发先 fenced 领取每行发送租约，最多重复发相同帧，仍由服务端client_msg_id幂等；不同时保留 chatSocket 旧离线队列和 outbox两套补发真源。
- [x] **Step 4：把附件写盘纳入提交。** stageOutboxFile先保存encrypted meta意图 `{clientMsgId,fileRef,state:"writing"}`，写并验证chunks，再单事务写 draft+manifest引用、state=ready；null payload仍不自动发。readStagedOutboxFile只按加密draft中的fileRef读取且全文件认证后才调用上传器；坏格式禁止回落读取旧平铺文件。ACK在message/outbox原子提交里留下 cleanup 意图，再删自有副本，失败可重试；锁定/换号中断只清当前 generation。Web仍只使用现有内存附件来源，不新增磁盘附件恢复；文本所有端都可恢复。
- [x] **Step 5：接收 FIFO 与一次推进。** ChatSocket 的 Handler允许 `void|Promise<void>`；pong与认证吊销即时处理，其余影响持久化的 frame 进入有界 FIFO，逐条 await，捕获对应 connection sessionId。队列上限256，溢出断开并标需要 after_seq 对账，不继续消费部分棘轮；错误显示存储状态，不跳过失败帧继续宣称连续水位。进writer先按messageId读取并验证sender/conversation/seq；已提交投影复用；新的首帧用材料工作副本消费OTK，GCM成功才提交所有keys/message/preview/maxSeq。UI、通知与已读回执只在提交成功且ctx仍有效后触发。
- [x] **Step 6：统一历史与撤销规则。** ChatMessage增加本地 `transport?:"e2ee"|"plain"|"legacy-unknown"`、`availability?:"decrypted"|"unavailable"`；api.mapMessage 的 type7保留原E2EE载荷给同一解密入口，不再落盘翻译字符串。loadHistory/loadMore/reconcile/replay按id+conversation+seq+sender合并，服务器占位不覆盖可读正文；先经过清空/撤回/成员移除控制，再保留正文。preview记录其来源messageId/seq；新last_seq不得借旧正文冒充新预览。编辑、撤回、清空、保留窗口更新都用writer，先认证mediaKeys和其他消息引用再删chunks；删记录与清空水位同提交。500窗口淘汰不扩大历史可恢复承诺。
- [x] **Step 7：完成身份发布、备份和重置边界。** init仅在真正missing时生成一次身份；OTK生成/nextId/发布状态同事务。身份公钥无OTK可重试；含OTK请求在发前mark attempted，失败或重启后不再发送该批，查询服务端count并必要时新编号补充；旧私钥保留，不把“请求没回”当未分发。并行补充共享writer和单个待处理意图。keyBackup version1、scrypt参数保持；创建在writer下取一致快照后释放锁再加密上传，恢复在完整结构/长度/公私钥配对/签名/seq边界验证后一次导入。已有身份/活跃session/E2EE outbox时拒绝恢复冲突，不覆盖；resetSession有待发时拒绝，空队列才删session且保留本地正文。对应四态MSW都不能把500当无备份/对端未启用。
- [x] **Step 8：接入稳定 sessionId 与锁定。** 复用 useChatBootstrap现有 auth订阅捕获 `prev.sessionId ?? prev.accessToken`；只有真实的主动 clearSession造成 true→false才调用endVaultSession，先同步阻断runtime再异步清捕获scope。退休未清auth state，不进purge分支；现有 setSessionRetirementHandler 的宿主动作保留，新增vault内存释放通过组合而非覆盖注册。activeSessionId 不同的新登录先 fenced 清旧内容再登记新session，最后水合；旧清理提交发现activeSessionId变更立即退出。测试同账号重新登录的迟到ACK/文件写/清理和跨账号登录，两种都不得污染或删除新数据。
- [x] **Step 9：UI只在ready挂聊天子树。** MainLayout外层保留标题栏/退出入口，VaultGate内层才挂现有调用 useChatBootstrap 的内容，不能在conditional JSX之前先运行bootstrap Hook。setup/unlock/migrating/error页用现有Input/Button/Toast、固定占位；密码双输入仅setup/改口令，错误保留旧密文；成功即清密码state。LocalVaultSection放账号与安全，提供状态、Web改本地口令、手动锁定；原生显示系统保护与重试。手动锁定先明确结束通话/关搜索的影响，不在切后台自动锁；尚未ready时不拉联系人/朋友圈/搜索/通话正文。native provider在createRoot之前安装；search仍REST只读、无key/IDB/WS，main锁定时关闭并拒绝迟到导航。
- [x] **Step 10：完整四语、Mock与E2E夹具。** 新vault._ keys覆盖状态、setup/unlock、密码规则、来源确认/隔离、空间不足/损坏/系统存储不可用、历史不可恢复说明、锁定影响；复用common._。以各locale的现有文风翻译，不把错误对象文本展示给用户。MSW复用现有API handlers并补keys/count/bundle/backup以及会话/媒体正常/空/500/延迟四态，UI原生异常用provider fake单列。auth.fixture给稳定sessionId并在setAuth后通过真实VaultGate设置/解锁固定测试口令；需要检查未配置/锁定的用例使用单独seedAuth helper，不用生产旁路跳gate。VaultGate在MSW模式照常执行，只有实际网络由MSW接管。
- [x] **Step 11：回归门禁及完整提交。** 先跑新增atomic/history/lifecycle/UI用例，再 shared、UI、desktop全量，全部workspace typecheck、i18n与Web E2E。重点保留认证组authSessionGuard/authSessionRetirement/callSessionRetirement回归。对本组范围运行 `rg 'localStorage|\.transaction\(|\.put\(|\.setItem\(' packages/shared/src/{crypto,localdb,store,download,vault}`，逐处核对只有旧源读取、明确控制/capability、主题/认证例外或codec写入；`rg 'encryptFor|decryptFrom|loadKeyMaterial|saveSession|enqueueSend|persistMessages|localDb\('`核对所有调用方、测试、导出。完整通过后提交 `feat(vault): integrate protected messaging and lifecycle`，随后立即做组5真实验收，未通过不开始下一子系统。

## Task 5：三端真实验收、机制文档与交付门禁

**Files:** 新 `apps/web/e2e/local-vault.spec.ts`、`local-vault-concurrency.spec.ts`；沿用组3 vault-cache.spec.ts。证据写 `docs/superpowers/research/2026-11-08-local-vault-acceptance.md`（实际执行跨日时用执行日期）；更新 `docs/{ARCHITECTURE,DEVELOPMENT,TROUBLESHOOTING,FEATURE_MECHANISMS}.md`、本计划执行记录；MASTER_PLAN、README和记忆由主 agent 统筹，不并写。

**Interfaces:** 不添加生产测试后门；E2E利用正式 UI、浏览器存储 API 和本轮专用测试账号。故障注入仅 test构建/测试适配，不能把测试provider打进正式 native分支。记录固定源码SHA、包sha256/签名、设备、运行命令、断言、结果与截图/日志索引。

- [ ] **Step 1：写可复跑的浏览器用例。** local-vault.spec覆盖首次setup→普通文本+E2EE→锁定→错误口令→正确解锁→刷新→改口令→旧口令失败→新口令读原正文。concurrency用一个browser context的两个Page，分别独立解锁，共享origin/IDB，两页均保留浏览器真实Web Locks API：A取到IDB租约后在事务外计算阶段冻结并保持打开，B在15秒租约过期后必须成功提交，恢复A后续租/提交被拒且B内容不变；保险库request调用数为0。关闭writer后恢复另列用例，不能代替冻结验收；再覆盖Web Locks API缺失时同一IDB流程。故障用例含clear/logout发生于加密/文件写/ACK期间，以及server同userId切换；新账号哨兵始终保留，旧任务无帧发送/新UI污染。

```ts
// 测试断言通过真实 UI 与原始存储观察，不能把 helper 的返回值当验收结论。
await expect(page.getByText("本轮唯一测试正文", { exact: true })).toBeVisible();
const plaintextFound = await page.evaluate(async () => {
  const cache = await caches.open("yuanchat-api-get");
  const bodies = await Promise.all(
    (await cache.keys()).map(async (request) => (await cache.match(request))?.text()),
  );
  return bodies.some((body) => body?.includes("本轮唯一测试正文"));
});
expect(plaintextFound).toBe(false);
```

另从测试profile的 vault IDB读取原始行，检查测试正文、预览、原文件名、known identity私钥base64、known master字节不作为明文出现；同时确认解锁后仍能读到原数据，防“全部删掉”假通过。CacheStorage、localStorage、IDB、原生 appdata 分别报告；认证token、公开头像、目录capability、用户主动下载、既有OS通知/HTTP旧磁盘页是明确边界，不把它们称作已加密。

- [ ] **Step 2：真实 Web 和生产 SW。** 读 browser-harness 技能，启动 `pnpm dev:server`；用 `VITE_ENABLE_MOCK=false pnpm --filter @yuanchat/web build` 和 `pnpm --filter @yuanchat/web preview --host 127.0.0.1` 运行真实生产构建。仅使用 loopback安全上下文或本轮测试HTTPS，不关浏览器安全。Playwright CLI连接真实后端，至少两个账号的真实好友会话、真实E2EE和附件；关闭整个浏览器后重启解锁，验证历史与失败草稿。旧版测试profile预置真实旧source，升级后迁移中途关页，重开完成；未知来源先展示待处理，不自动绑定。用实际生产SW更新完成后检查API cache不再增加；MinIO响应确有private,no-store。
- [ ] **Step 3：Linux新构建+系统服务。** `pnpm build:pkg` 选择桌面、调试/验收要求对应构建类型、AppImage，保存产物身份并实际启动新包。用真实Secret Service创建且仅读回本轮测试scope条目，退出应用/桌面进程重开仍可读原测试历史；临时使本测试服务连接不可用而非停止用户系统keyring，UI必须unavailable、无明文回退。通过独立测试条目失效验证missing，不删除用户collection。真实search/call窗口invoke master入口被拒；手动锁定清画面并释放通话助手，不重开旧参数窗口。
- [ ] **Step 4：Android新安装/保数据升级。** 先 `adb devices -l`，选择已存在设备；无真机使用已授权AVD并记录模拟器范围。记录 `ro.build.version.release`、`ro.product.cpu.abilist`、`dumpsys webviewupdate`、包名/versionCode/versionName；`pnpm build:pkg` 选择Android、APK、匹配设备ABI并构建。已安装测试包→新包使用同签名 `adb install -r <本轮已核实APK>` 保留数据，不先卸载。真实Keystore初始化、E2EE/普通消息/附件草稿、force-stop→重开→失败气泡→重试ACK→副本清理；迁移每阶段杀进程后恢复。另用本轮测试alias制造失效并确认保留ciphertext；从 `run-as com.yuanchat.desktop` 可访问的测试目录做只读检查，release不可run-as时用专用debug构建，不能宣称检查了不可读目录。补Android aarch64构建仅证明编译，不证明ARM设备通过。

Linux/Android首次升级共同验收：旧版专用测试账号留下消息、传输身份和附件副本，确认目标系统keyring条目/Keystore alias尚不存在后保数据升级；来源claim后能创建首个master，目标认证成功前旧源不删，重启仍能读迁移结果。另在专用测试scope已有目标密文时删除其测试条目，断言unavailable且不新建替代钥匙，源/目标摘要保持原值；不通过卸载或清应用数据准备这两种场景。

- [ ] **Step 5：平台边界和资源测量。** 记录PBKDF2在Web和可用旧WebView的实际耗时/可操作反馈；600000轮不因慢而自动降级。记录501条消息、大媒体迁移、44 MiB以上待发文件的峰值内存、IPC块长度和完成率；本组允许现有整文件JS缓冲，不能写恒定内存。Windows/macOS凭据服务、实际冷重启与新构建需对应主机；本轮无硬件时明确未验，不妨碍完成Linux/Android/Web已可做的验证，也不把这些平台标全绿。每段结束清本轮环境；不碰主 agent仍使用的服务。
- [ ] **Step 6：同步机制图与用户边界。** FEATURE_MECHANISMS新增/更新四张图：登录→来源确认→解锁→bootstrap→锁定/登出的状态图；发送/接收的原子提交时序；多标签 lease/fence接管图；旧源→密文验证→源清理/中断恢复流程图。文字覆盖坏密钥、配额、已消费E2EE历史、500窗口、用户导出、旧客户端并行、原生能力例外，不贴源码路径/代码。ARCHITECTURE写scope与密钥分离；DEVELOPMENT补Linux libdbus开发依赖/Secret Service运行要求及实际构建命令；TROUBLESHOOTING补错误口令、系统key丢失、来源冲突、旧版本blocked的无损恢复路径。README仅由主agent在核心页面变化时补真实图，不给小弹窗单独截图。
- [ ] **Step 7：当前SHA全量本地CI。** 按当前workflow核对命令后逐项保存退出码；本组不引用认证组旧测试数。至少执行下列门禁，处理失败后重跑受影响范围和必要全量。

```bash
pnpm check
LANG=C.UTF-8 pnpm test --force
LANG=C.UTF-8 pnpm test:coverage --force
pnpm exec turbo run typecheck --force
pnpm --filter @yuanchat/web exec tsc --noEmit
pnpm --filter @yuanchat/desktop exec tsc --noEmit
pnpm --filter @yuanchat/web test:e2e
```

在 server/：

```bash
go vet ./...
go test ./... -count=1 -coverprofile=coverage.out -covermode=atomic
node ../scripts/check-coverage.mjs 40 coverage.out
go test -race ./internal/ws/ -count=1
```

新增本组Rust/Kotlin测试与实际新包构建也须绿；契约golden不得因本地存储改造改变线上字段。纯文档收尾 `docs(vault): record verified storage boundaries`，实现问题修复按完整问题另提交并复验。feature/dev合并、dev再次CI与推送/远端SHA核对交总计划执行，本子计划不独立推送。

## 覆盖自审与真实待决项

| 设计要求                                       | 计划出口                                     |
| ---------------------------------------------- | -------------------------------------------- |
| 全部敏感数据/密钥/预览/草稿/二进制及服务器隔离 | 1封套；2chunks；4全IO和原子消息              |
| Web本地密码、原生系统服务、不安全降级          | 1密码；2provider；4VaultGate；5真实服务      |
| 多标签、租约失效、退休/换号、旧窗口迟到副作用  | 1统一fence；4生命周期/FIFO；5两Page+原生窗口 |
| 现存历史与E2EE占位、备份/重置、OTK消费/发布    | 3无损迁移；4收发/历史/备份                   |
| 未知来源旧库/坏材料/未知原生文件/API缓存       | 3来源claim/隔离/断点验证；4UI状态            |
| 撤回/清空/退群、共享媒体引用、保留窗口         | 4同事务删除及history测试                     |
| 身份缺失/密码错误/版本/配额/系统key失效        | 1、2、3故障注入；5真端保存数据断言           |
| 中文注释、四语、MSW四态、es2019、零CLS         | 4接线与UI测试；5全量门禁/实际页面            |
| 非CRUD机制文档、平台真实边界、dev集成          | 5机制图及总计划交接                          |

正常实施没有必须重新征询的产品选择。已授权“原生系统存储/Web独立密码”与既有清理/保留规则继续执行。PBKDF2固定参数、keyring版本、统一fence、分块大小、隔离封存是技术选择；不把技术选择包装成审批。

唯一可选的新增产品决定是：密钥/本地口令永久丢失后，是否允许保留不可读旧档案并新建独立保险库继续使用。推荐本组先不提供破坏性重置，仅保留/重试/退出和明确说明；正常设置、迁移、改口令、空库PIN恢复不受阻。若要加入恢复后继续使用流程，额外成本是归档索引/用户双重确认/旧数据保留和恢复测试，需单独核实与历史保留政策的交互。不能用该未决扩展阻挡已授权主体，也不能擅自删除旧档案。

本计划跳过通用孤儿文件管理器、本地全文搜索、跨设备传输会话同步、master轮换、后台定时自动锁、生物识别和改变通知预览策略。它们不属于本次最小完整保护闭环。

## 执行记录

- 2026-12-04：旧来源确认移到设置账号与安全。生产 Web 验证真实附件与旧 API 响应的中断恢复，
  Android 验证保数据升级、七处中断恢复、冷启动及 44 MiB ZIP 的重试和 ACK 清理。
  三端剩余出口与当次源码范围见[验收记录](../research/2026-12-04-local-vault-acceptance.md)。

- 2026-11-08：仅完成静态核实、设计修订和本计划。代码图可用；keyring官方元数据与本地libdbus已只读核实。未修改业务代码、未安装依赖、未构建/启停服务、未迁移用户数据、未提交。认证组仍由主 agent 完成验收；此处所有实现/真实验证复选框保持未完成。
- 2026-11-08：按独立审阅关闭两处计划阻断：区分旧明文源与目标受保护内容，允许首次迁移创建master；删除保险库外层Web Locks，只用IDB lease/fence。补齐原生首次升级/丢目标钥匙、双标签冻结未关闭时接管的验收断言。此次仅修文档，未执行测试或平台验收；仍待认证组验收后再进入实现。

- 2026-11-08：认证组在 `516ba4e` 收口，进入本计划第一组。主 agent 负责共用类型、记录封套与 Web 口令包裹，子 agent 负责新 IDB schema、运行时与 fenced writer；第一组联合测试/审阅通过后再接原生能力与迁移。

- 2026-11-08：第一组内部基础层完成。记录封套与 Web 口令保护、原子读写、控制镜像认证、fence/CAS、锁定和旧会话清理联合 80 项通过，shared 类型、整组 lint/格式通过。原生作用域散列使用现有 noble SHA-256，Web 口令保护仍要求 WebCrypto。新增真实红绿覆盖身份隐式转换、排序索引更新、KDF 迟到、初始化计数溢出及清理超时；隔离突变确认缺 AAD 和错误 KDF 工作量被阻断。独立审阅发现的“过期后墙钟回拨复活租约”已永久 abort 修复，并经范围复核，Spec/Quality 均通过。当前没有生产入口，旧库/用户数据未迁移，本地保险库产品尚未交付。

- 2026-11-08：Task2 预检读取了锁定版本 Tauri 2.11.2 的 IPC 序列化源码，修正分块为512 KiB与Base64，避免Android JSON通道将数组放大越界；同时明确原生初始化记录和跨进程锁，保证重试/丢系统key时不重生master。相关实现和构建尚未开始。

- 2026-11-12：Task 2 原生系统密钥与认证分块整组独立审查通过（Spec/Quality），共享层 109 项、桌面 IPC 25 项、Rust 18 项在当前源码重新通过；shared/desktop 类型、定向 lint、格式及差异检查通过。此前同源码 Android x86_64 编译已成功，本次 Linux 开发包也完成编译并实际启动。主窗权限、系统钥匙丢失不重生和分块认证为已验证内部能力；完整来源 claim 夹具按 Task 3 建立，真实系统服务和三端产品验收仍由 Task 5 完成，明文存储债未关闭。新 Kotlin 的冗余 Elvis 警告在下次必要 Android 构建时消除。

- 2026-11-14：Task 3 完整迁移层通过范围复审（Spec compliant / Quality Approved）。来源认领、首次 master、501 行不裁剪、旧响应完整封存、原生隔离与七中断点已覆盖；修复大档案跨登出保留及锁定/退休与源清理协调。修复波 shared 191、desktop 29、Chromium 7、原独立探针 4 项通过；Rust 25 项及真实 MinIO 为本层未变更部分的既有结果。此提交只交付内部能力，没有生产 bootstrap 和真实账号迁移，Task 4/5 保持未完成。报告与复审见 `../research/2026-11-14-vault-migration-{report,rereview}.md`。

- 2026-11-25 续作：从原会话恢复 Task 4 的未提交整组接线，主目标仍是 MASTER_PLAN
  全部既有债务。此前资料、认证、更新说明、手机视口、商城滚动与字号提交保留，不重复
  核销。当前只在功能分支实施与本地提交，未进行 dev/main 合并、推送、发版或部署。
- 本轮已复现并修复网络占写租约、迟到发布响应回写已消费 OTK、联系人与设置未等待
  持久化、旧输入提示超时污染新作用域、备份格式错误及撤回引用残留。新发布意图使用
  兼容旧记录的可选 15 秒到期值，失败只补全新编号；网络前材料不用于迟到回写。
  显式锁定在广播能力缺失时写无正文提示，focus/visibility 独立认证磁盘，不以活跃聊天
  或通知必达为前提。
- 定向核心 124、UI 129、桌面窗口 43、附件下载 57 已通过，随后根线程消费者 116 和
  生命周期/运行时/前台 32 项通过。共享层首次整包 1144 项通过后又补了两条锁定通知
  回归，因此该数字不是最后全仓结果。全仓首轮还发现旧 UI/Desktop 测试夹具与异步
  调用遗漏，正在修复；Task 4 独立审查、全仓门禁和 Task 5 真实升级验收仍在进行，
  本地明文和多标签债尚未关闭。日志在本机 `20261125-vault-{core,ui,download,integration}`。

- 2026-11-25：Task 4 整组接线门禁收口。首轮独立审查的七项 Important 与一项 Minor
  已修复；限定复审追加的读水位倒退与录音 MIME 白名单两项已通过红绿回归及独立
  复审。接收与历史共用认证入口、保留窗口防自动复活、跨标签媒体撤销与正常关闭
  均已验证。最终单测 199 文件 / 2118 项、覆盖率 196 文件 / 2088 项、全 check、
  四语 935 key 和六包类型检查通过；后端 vet、全量 atomic coverage、WS race
  全绿，覆盖率 51.56%，真实 MinIO 四种 MIME 票据/PUT/GET 无 skip。
- 最终 Chromium 单轮 142 / 142 通过（24.28 分钟），零跳过、重试、错误与 HMR；
  653 个源码/测试/配置/脚本/资源的内容及修改信息前后完全一致。E2E 入口已统一
  在 Playwright 前生成生产 Web 构建，生产 SW 迁移用例不再依赖旧 dist；两个
  原 404 与未运行范围的定向 11 项先通过，再执行上述完整单轮。
- 本轮配额用例使用认证的逻辑占用清单并验证真实小文件加密/读回；未以此声称
  200 MiB 完整分块或峰值内存已验。真实 Web、Linux 系统钥匙、Android 保数据
  升级及大文件测量立即由 Task 5 继续。其复选框和 MASTER_PLAN 的保险库债仍
  不核销。接线结果见[整组门禁记录](../research/2026-11-25-vault-integration-acceptance.md)。

- 2026-11-25 停止安排：按用户最新指示，当前子 agent 已收口并停止。Web 真实普通/E2EE、双方整浏览器冷开与反向棘轮回复，以及独立 200MiB/400 块、501→500 行和固定 PBKDF2 资源测量已验；正式冻结接管仍在首次设置门，未发生 B 写，生产 SW 与 Native 迁移/系统钥匙出口未完成。字号调节按用户决定整体移除，固定排版及侧栏裁剪另经 82 项单测、六包类型和 14 项默认排版 E2E 通过；当前 Native 包未重建。Task5 复选框与两项保险库债保持未核销，详[默认排版与停止记录](../research/2026-11-25-typography-and-vault-pause.md)。
