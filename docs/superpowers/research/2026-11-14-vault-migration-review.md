# Task3 迁移层独立审查

日期：2026-11-14。审查基准为 `task-3-brief-20261112.md`、本地保险库权威设计和本层交付报告。

冻结差异：`.superpowers/sdd/2026-11-08-local-vault/task-3-review-20261114.diff`，36 个文件，SHA-256 为 `41070e969cefffe26f5e7214702f549f3ba48fc86b5277a46f45037edf9ec690`。审查开始时已逐 hunk 核对当前文件与冻结新版本一致。先使用 codebase-memory 搜索/trace，再按实际源码追踪读写与删除路径；没有以图中的泛化调用边替代源码。

**Spec compliance：不通过。** 来源认领、首个 master、正常中断恢复、原生隔离和旧缓存保护的主要流程已实现，但存在两项违反已确认数据保留/生命周期要求的 P1。

**Quality：需要修改后重审。** 四个独立最小 probe 均复现失败，包含已封存且旧源已删除的正文在普通登出后丢失。不能将本层现有测试通过视为迁移能力可交付。

## P1：大体积封存材料会被普通登出删除

涉及新增逻辑：`packages/shared/src/vault/migration.ts:120` 的 `sealRaw`、`:542` 的封存投影，以及 `packages/shared/src/vault/chunks.ts:30` 的默认 IDB 文件存储。触发清理位于既有 `packages/shared/src/vault/writer.ts:497`，其中 `:503–506` 无条件清空 `vaultChunks`。

最小触发条件：

1. Web 迁移一条原始序列化字节达到 1 MiB 的旧 API 响应，用户选择封存。
2. `sealRaw` 将完整正文写入 `vaultChunks`；`legacyArchive` 行只保存认证 manifest。迁移验证成功并删除旧缓存源，返回 `complete: true`。
3. 普通登出调用 `endVaultSession(ctx)`，清空所有 `vaultChunks`，但保留 `legacyArchive` 行。
4. 再登录后仍能读到 archive 行，重组正文失败为 `corrupt`，原始缓存也已不存在。

独立 probe 使用 1,048,577 字节夹具，迁移完成后先实际认证读回全部字节，再登出和重新打开同一保险库，观察结果为：

```json
{
  "operation": "archived-chunks-after-logout",
  "sourceExists": false,
  "archiveRowExists": true,
  "readResult": "corrupt"
}
```

这是本层新引入的归档分块与既有清内容策略没有对齐，不能因为 `writer.ts` 不在本层冻结差异中而排除。小于阈值的内联 archive 正文仍在，因此现有小材料/只关闭 runtime 的测试没有覆盖此问题。

修复要求：普通登出必须保留仍被 `legacyArchive` 引用的认证分块，同时正常清理账号内容分块；引用与清理决定须来自已认证材料。补“封存 → 源已删 → 普通登出 → 新会话认证读回原字节”的回归，覆盖至少一个超过 JSON 行上限的响应。不能用保留空 manifest、重建空内容或仍能查到 archive 行代替字节恢复。

## P1：验证之后锁定/退休，旧迁移仍继续删源

主要位置：`packages/shared/src/vault/migration.ts:578–585`；被调用的 `packages/shared/src/vault/legacySources.ts:355–405` 仅接收 `VaultScope`，没有验证 `VaultContext`、运行时 epoch、持久生命周期或写租约。

实际顺序是 `verifyJournal` 认证目标，然后经过异步检查点，直接调用 `removeLegacyEntry`。L1 删除事务只复查源原值；localStorage 路径只比较文本后 `removeItem`；API 缓存和原生文件也由该入口直接派发。目标验证之后完成的锁定或退休无法阻止这个删除。随后的 `finishJournal` 才因旧上下文失效抛 `stale`，这时副作用已经发生。

独立 probe 分别在 `before-source-delete` 点完整等待 `runtime.lockVault()` 与 `runtime.endVaultSession(ctx)`。两者都先使运行时进入 locked，迁移最终也抛出 stale，但旧身份已删除：

```json
{"operation":"lock","retired":true,"phase":"locked","identityExists":false}
{"operation":"retire","retired":true,"phase":"locked","identityExists":false}
```

另一个 L1 probe 在会话目标已验证时登出。退休先清空目标 conversations，迟到迁移再删除旧会话；重新登录执行同一迁移时，既有 journal 指向的目标已不存在，`verifyJournal` 在 `migration.ts:462–466` 持续返回 conflict：

```json
{ "operation": "retire-l1", "remainingConversations": 0, "recovery": "conflict" }
```

此时部分原始校验材料仍可能留在密封 journal 中，因此不把该结果一概描述成全部字节已物理消失；已确认的是锁定后仍发生删除，以及正常恢复接口无法完成。现有 `migration.test.ts:400–407` 只测试开始迁移前已锁定，不能覆盖该时序。

修复要求：将目标验证到源清理纳入有效迁移授权/退休协调，确保每个异步边界后的删除仍属于当前上下文；L1、localStorage、API-cache、native-outbox 都要覆盖。只在迁移入口多检查一次不能修复该间隔。还需让普通退休与未完成迁移 journal 的恢复语义一致，防目标被清掉后留下不可恢复的已完成目标摘要。

## 其余要求的核对

以下是对冻结实现和现有测试的检查结果，范围不等于真实平台验收通过。

| 要求                               | 实际数据流与证据                                                                                                                                                                                                                                | 结论                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 来源 claim、目标与首个 master 顺序 | `migration.ts:282–289` 先 `prepareVaultRef` 固定 preparing 标识，再 `claimLegacySources`，最后 `openVaultSession` 创建/恢复 master。`runtime.ts:111–123` 拒绝目标已有密文但 wrapper 丢失的情况；`:304–328` 读回校验初始 master。                | 正常流程符合；没有提前删除旧源。                                        |
| 同物理源跨服务器认领               | `legacySources.ts:95–104` 的标识依赖旧物理位置；`:286–313` 同一短 RW 事务检查 vaultId/server/user/action 后唯一添加。只有 userId 的来源为 unclaimed，显式 import 才确认归属。                                                                   | 符合已定义确认模型。                                                    |
| 501 行不 prune、过期 outbox 不删   | `legacyEntries` 在 `legacySources.ts:144–180` 每批最多 50 JSON 或一条媒体；迁移直接写投影，不调用旧保留窗口/过期清理。`migration.test.ts:78–168` 从无 master 开始保留 501 条消息、既有身份、旧附件及 null/expired 草稿。                        | 现有完整夹具与实现一致；没有额外 prune。                                |
| 七中断点和去重                     | `migration.test.ts:171–196` 覆盖 prepare/target-write/verify/before-source-delete/source-delete/file-finish/finalize；`sourcePlan` 固定摘要、目标和 journal 同事务提交，恢复复用随机 file/generation 和原身份。                                 | 普通抛错恢复有覆盖；不包含上文锁定/退休并发。                           |
| 损坏与丢 key 不当 missing          | `migration.ts:166–209` 校验旧身份/session；`:545–580` 封存原材料并保留 corrupt、阻止删源。`runtime.ts:295–333` 使用既有 wrapper；`migration.test.ts:197–213`、`:241–266` 覆盖坏 JSON/长度与已建目标后丢系统 key。                               | 已检查路径符合；系统 key 真实服务仍属 Task5。                           |
| ready 门禁                         | `migration.ts:647–665` 重验 journal、枚举剩余来源并再次握手后才发布 ready；`runtime.ts:401–405` 常规业务仅能取得 ready 上下文。                                                                                                                 | 内部能力门禁存在；缺少生产 bootstrap 是明确 Task4 边界。                |
| 目标事务与 fence/revision          | `prepareVaultWrite` 的认证/加密在提交事务之外；`writer.ts:412–449` 的短 RW 事务检查 owner/fence/期限、认证生命周期副本与所有读入行，再执行准备好的写。`migration.ts:414–446` 的目录 capability 写同样比较已认证生命周期。                       | 目标行提交符合；源清理不受同等协调，是第二项 P1。                       |
| 原生 outbox 根与防逃逸             | `fileSink.ts:38` 的旧路径为 AppLocalData/outbox；`local_vault.rs:493–508` 从框架取得同一应用根并检查 main。`legacy.rs:39–59` 固定 outbox/文件名边界；`files.rs:120–141` 使用相对 openat/O_NOFOLLOW，`:211–239` 拒绝非普通文件、硬链接/reparse。 | 源路径相符，不扫描 downloads；Linux实现与对应 Rust 夹具已审读。         |
| 未知文件独立隔离与完整 manifest    | `legacy.rs:28–36` 固定应用 quarantine ref；`local_vault.rs:545–552` 通过既有系统材料接口获取独立 key。`legacy.rs:324–409` 密封来源描述并复用同一代次，完整认证 manifest/每块 AAD/总长/摘要；`:420–447` 可在旧源已删后独立验证。                 | 未把未知文件归入当前账号聊天；实际平台 key/IPC 执行未在本审查重验。     |
| SW 保源与页面握手                  | `service-worker.ts:51–80` 请求同 scope 页面版本，不响应则不 ready；activate 只 claim 页面，未删 `yuanchat-api-get`。旧 API NetworkFirst 已删除，app shell/公开头像保留。`legacyCache.ts:22–47` 检查当前 active controller 及超时。              | 明确的旧写者关闭前置和准备/最终双握手符合本层边界，不宣称能控制旧代码。 |
| 完整响应、大小与删前比较           | `legacyCache.ts:51–85` 封存 URL/status/statusText/headers/body，删前再次比较完整快照；`sealRaw` 对大材料用认证 chunks 而非截断；`vault-cache.spec.ts:103–167` 使用 4 MiB+7 字节真实 CacheStorage。                                              | 初次迁移字节验证路径成立；跨登出保留被第一项 P1 否定。                  |
| no-store 与媒体保护错误            | `api/client.ts:76` 覆盖调用方 cache；`api/files.ts:620–643` 保留 VaultError 并给私有 GET no-store。`minio.go` 两个预签名 GET 均签 response-cache-control，附件仍保留 Content-Disposition。`minio_test.go:111–142` 断言真实 HTTP 响应头。        | 修改及测试目的匹配；未复跑报告已通过的 MinIO 集成。                     |

## 独立验证与范围

未重新运行交付报告已通过的整包/整目录测试。只增加隔离审查夹具与日志，不修改生产实现、既有测试或 Git index：

- `.superpowers/sdd/2026-11-08-local-vault/review-probes-20261114.test.ts`
- `.superpowers/sdd/2026-11-08-local-vault/review-probes-20261114.log`

复现命令（Node 22.23.0、LANG=C.UTF-8）：

```sh
pnpm --filter @yuanchat/shared exec vitest run \
  --root /home/liaojie1314/code/project/yuanchat \
  --config /home/liaojie1314/code/project/yuanchat/packages/shared/vitest.config.ts \
  .superpowers/sdd/2026-11-08-local-vault/review-probes-20261114.test.ts
```

最终退出码 **1**，**4 项失败**，均为上述保留要求的断言失败，无环境/导入错误；使用专用 fake-indexeddb 和真实密码包装/认证加密，没有读写真实账号。较早两项和三项运行是同组 probe 的逐步扩展，不是重复整包测试。

未启停服务、浏览器或设备，未执行 Git 操作。生产 bootstrap/VaultGate 接线、真实 Secret Service/Android Keystore、Android 新命令的新 APK 实测、Windows/macOS 和 ARM 设备均属于 Task4/5，未把这些范围当本层新增缺陷。修复上述两项后，应重跑对应独立复现与受影响生命周期/迁移回归，再给明确通过结论。
