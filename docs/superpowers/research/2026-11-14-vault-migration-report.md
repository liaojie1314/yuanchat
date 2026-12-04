# 本地保险库 Task3 迁移层交付记录

日期：2026-11-14。基线为 `feature/data-and-media-hardening@6574232`，Task1 `5122f0d`、Task2 `795adc5`。

状态：原冻结快照的两项 P1 已在修复波 1 解决，主线程完成独立范围复审，Spec compliance / Quality 均通过，见 [复审记录](2026-11-14-vault-migration-rereview.md)。本层内部能力可以提交；没有接入生产 bootstrap，没有迁移真实账号数据。Task4/5 与整个分支 CI 不在本层完成范围内，首次审查的失败证据仍保留。

## 修复波 1：归档保留与退休协调

本轮针对独立复现的两项 P1 整体修复，没有改动原审查探针或原失败日志。

- 普通内容清理先分批认证 legacyArchive 的文件引用，再在同一退休事务中复查行数与每行快照。快照只保留原行元数据和密文字节的 SHA-256，不把全库归档正文留在内存。仅保留完整、受认证 manifest 指向的归档/未完成恢复块，其余普通 chunks 与消息、会话、outbox、媒体、目录能力正常清除；裸 `fileId/generation` 不是保留凭据。认证失败或快照变化时清理事务整体拒绝。
- 源删除在目标验证后取得真实写租约。L1 开库与目录身份检查后重新核实持久生命周期、owner/fence/期限；源事务读取后、localStorage 比较后再同步检查运行时。Web 完整响应比较完成后、原生 IPC 派发前都执行同一 guard。锁定与退休不能借早先的验证继续派发新删除。
- 普通退休写受认证内容清理水位，journal 记录目标 epoch。未完成迁移只临时保留原始密封材料和必要文件 manifest，不复制整份 JSON 投影。源仍在时，按原始固定快照重建目标并核对原目标摘要；目录 capability 从仍在的源重新获得，不能把摘要当句柄。已完成正常内容被合法清理后不因 journal 存在而恢复聊天内容。
- 已派发的单次源事务、CacheStorage 删除或原生命令不能撤销。若它与退休重叠，临时认证材料保证恢复可判断已清理目标，并在恢复完成后清掉正常内容的临时块。已知原生附件源仍在但 outbox 已合法清除时，先转独立隔离并验证，再删源；正常附件清理完成后移除迁移 helper，避免永久保留普通文件。
- 新增 15 项 shared 生命周期回归，覆盖同运行时与其他运行时锁定/退休、L1 开库窗口、localStorage 同步窗口、Cache/native 适配器窗口、超过 4 MiB 的归档跨登出逐字节读回、正常内容清理、并发改写 CAS、媒体与原生附件删除派发前后恢复。真实 Chromium 增补缓存异步快照及目录句柄退休恢复，desktop 增补真实 guard 阻止原生 IPC 派发。

最终定向复验（2026-11-14 20:21–20:22，Asia/Shanghai）：

| 命令或范围                                               | 退出码 | 本波结果                                                               |
| -------------------------------------------------------- | ------ | ---------------------------------------------------------------------- |
| shared vault 全目录 + apiClient/mediaCache（下方原命令） | 0      | 12 文件，191/191 项；包括新增生命周期 15 项                            |
| desktop vaultFiles/vaultProvider（下方原命令）           | 0      | 2 文件，29/29 项；IPC 为测试替身，guard 使用真实 runtime/IDB           |
| Chromium vault-cache.spec.ts（下方原命令）               | 0      | 7/7 项；实际 CacheStorage、SW、目录句柄及迁移 bundle                   |
| 原始独立 review-probes-20261114.test.ts                  | 0      | 4/4 项；身份源保留、旧会话数 1 且恢复完成、归档 1,048,577 字节完整读回 |
| shared、desktop、web typecheck                           | 0      | 三包最终类型检查通过                                                   |
| 下方定向 ESLint、Prettier 与空白检查                     | 0      | 无 lint 警告或格式错误                                                 |

日志保存在 `.superpowers/sdd/2026-11-08-local-vault/task-3-fix-1-{shared,desktop,chromium}-20261114.log`；独立复验另存 `review-probes-fix-1-20261114.log`，原 `review-probes-20261114.log` 仍是四项失败的证据。桌面新用例首次在 jsdom 运行时因加密夹具的跨 realm 值导致初始化 corrupt；这组无 DOM 的 IPC 测试已声明 Node 环境，随后完整 29 项通过，未放宽断言。

本波没有 Rust 或后端变更，未重跑原 Rust/MinIO 测试或平台打包；下表中这些结果仅属于原冻结快照。这里的派发窗口验证不能替代真实 Secret Service/Android Keystore、原生进程或 Android 新 APK 验收；这些范围继续留到 Task5。本波复审差异为 `task-3-review-fix-1-20261114.diff`，基于原 Task3 冻结后像，仅列本次 10 个文件的修订。

## 实施结果

- 旧 L1、localStorage E2EE、API CacheStorage、应用私有 outbox 均有来源清单。清单只含摘要标识、类型、数量和归属；仅有 userId 的来源不自动认定服务器。独立控制库用短事务认领唯一目标，同一来源不能被另一服务器或新 vault 接管。
- `prepareVaultRef` 先固定 preparing 目标，确认旧写者退出和 Web 页面协议后认领来源，再创建或恢复该目标的首个 master。Web 与原生 provider 的首次初始化夹具都从没有 master、501 条旧消息、既有传输身份和旧附件开始。已有目标密文但系统 key 不可用时保持 unavailable，不重建身份或覆盖两边数据。
- 固定来源快照，每次最多读取 50 条 JSON 或一条媒体。目标密文与恢复 journal 原子提交，认证读回后再比较原值删源。七个中断点可重入；配额、blocked、坏 JSON/密钥长度、源变化、已使用的目标身份以及文件删除失败均不会冒充完成。迁移不 prune、不 expire、不自动补发 null payload。
- 正常投影保留原 DTO，消息增加 `protectionOrigin: "legacy-unknown"`；会话水位不超过旧值与可证明连续序列。媒体原缓冲改为认证 `manifest`，已知原生附件的 outbox 行增加 `vaultFile`。草稿、引用、MIME、失败/expired 状态均保留。
- 旧 meta 主键可能含服务器 URL、路径或文件名，目标统一使用 `legacy-meta:<SHA256(旧 key)>`，旧 key 与完整值均密封。只有必要目录句柄保留在 capabilities；写入受 fence 和认证生命周期约束。实际浏览器验证了目录身份保留，以及同名不同目录不能通过删源检查。
- 无法解析的材料被密封为 legacyArchive，坏身份/session 仍阻止 ready 并显示 corrupt。大于 JSON 行上限的响应/材料复用分块格式，不截断。普通导入的原始校验材料在删源后清理，封存材料保留。
- 原生只通过应用根相对目录句柄访问旧 outbox，拒绝符号链接、硬链接、特殊节点和嵌套目录，不扫描 downloads。未知文件使用固定应用系统 key，在独立 quarantine 保存同一分块格式及密封来源描述；不进入账号聊天。受保护 checkpoint 复用同一随机代次，源删除后另有窄验证命令重新认证完整隔离副本。系统 key 缺失、密文损坏和清理失败均保源或报未完成。
- SW 删除 GET API 的 NetworkFirst 路由，保留 app shell 和公开 avatars。activate 不删除旧 API 缓存。页面逐响应保留 URL、status/statusText、headers 与完整 body，验证后才删摘要仍一致的源。SW 与同 scope 所有页面都通过版本握手后才允许最终 ready；不响应页面要求先关闭。没有 SW 的宿主依赖明确旧写者关闭前置和快照变化检测。
- 认证 API fetch 及私有媒体 GET 使用 `cache: "no-store"`；VaultError 不降级成普通 cache miss。MinIO 普通 GET 与附件预签名增加 `response-cache-control=private, no-store`，保留原附件文件名头；已通过实际 MinIO 响应验证。

## 验证命令与结果

以下为原冻结快照的测试记录，不能替代上方修复波 1 的复验，也不能推翻独立审查中的缺陷。所有前端命令均使用 `LANG=C.UTF-8`，没有把跳过的用例记作通过。

| 命令                                                                                                                                               | 退出码 | 结果与范围                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared exec vitest run src/vault/__tests__ src/__tests__/apiClient.test.ts src/__tests__/mediaCache.test.ts` | 0      | 11 文件、176 项；真实 WebCrypto/noble 加密与 fake-indexeddb，包含迁移 22、来源 7、Web 分块 4，及既有 writer/runtime/codec/key/provider/媒体回归             |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/desktop exec vitest run src/__tests__/vaultFiles.test.ts src/__tests__/vaultProvider.test.ts`                | 0      | 27 项；原生 IPC 参数、主窗口边界、Base64 总字节上限、来源分页和独立隔离命令；IPC 为测试替身                                                                 |
| `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib local_vault -- --nocapture`                                                    | 0      | Linux Rust 实际编译，25 项：既有 18 项与新增 7 项；真实临时目录读写、防链接逃逸、隔离/中断/损坏与共享 HKDF/AAD 字节互通                                     |
| `PLAYWRIGHT_BROWSERS_PATH=/home/liaojie1314/env/playwright LANG=C.UTF-8 pnpm --filter @yuanchat/web test:e2e vault-cache.spec.ts --workers=1`      | 0      | Chromium 4 项；真实 CacheStorage、生产构建 SW、4 MiB+ 响应、页面握手、源变化、目录句柄身份。独立测试站点，不加载聊天 bootstrap 或 MSW，不是实际账号迁移验收 |
| `PATH=/home/liaojie1314/env/go/go/bin:$PATH go test ./internal/storage/ -count=1 -v`（`server/`）                                                  | 0      | 实际连接现有 localhost:9002 MinIO，没有跳过集成测试；普通 GET 与附件 GET 的真实响应头及附件 Content-Disposition 均符合预期，测试对象按既有测试清理          |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared typecheck`                                                                                            | 0      | shared 最终类型检查                                                                                                                                         |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/desktop typecheck`                                                                                           | 0      | desktop 最终类型检查                                                                                                                                        |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/web typecheck`                                                                                               | 0      | web 最终类型检查                                                                                                                                            |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/web build`                                                                                                   | 0      | ES2019 Web 与生产 SW 编译通过；保留既有大 chunk 提示，未降低构建门槛                                                                                        |
| 下方定向 ESLint、Prettier 与 `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml -- --check`                                              | 0      | 无 lint warning；格式通过                                                                                                                                   |
| `git diff --check`                                                                                                                                 | 0      | 未发现空白错误；只读检查，没有变更 index                                                                                                                    |

定向静态检查完整命令：

```sh
pnpm exec eslint packages/shared/src/vault packages/shared/src/__tests__/apiClient.test.ts packages/shared/src/__tests__/mediaCache.test.ts packages/shared/src/api/client.ts packages/shared/src/api/files.ts apps/web/src/vault/legacyCache.ts apps/web/src/sw/service-worker.ts apps/web/e2e/vault-cache.spec.ts apps/desktop/src/vault/files.ts apps/desktop/src/vault/ipc.ts apps/desktop/src/__tests__/vaultFiles.test.ts
pnpm exec prettier --check packages/shared/src/vault packages/shared/package.json apps/desktop/src/vault/files.ts apps/desktop/src/vault/ipc.ts apps/desktop/src/__tests__/vaultFiles.test.ts apps/web/src/vault/legacyCache.ts apps/web/src/sw/service-worker.ts apps/web/e2e/vault-cache.spec.ts apps/desktop/src-tauri/capabilities/local-vault.json
```

探索先使用 codebase-memory 的 schema/search/snippet/trace；后续连接两次返回 Transport closed 后按已确定范围读取当前文件，未用旧图代替当前源码。初次 Go 命令因非交互 PATH 缺 go 退出 127，随后改用已安装工具链的 PATH 并通过真实集成测试。早期 TypeScript 跨包 `sha256` 推断问题已通过显式 Uint8Array 修复；最终 shared/web/desktop 类型检查均通过。

原生修改曾按主 agent 的 Android 构建协调要求暂缓。主 agent 连接断流后，只读进程检查确认没有 cargo/rustc/tauri android build/GradleWrapperMain 活动，仅剩 Gradle/Kotlin daemon；通知主 agent 后才落盘并运行本层 cargo 测试。未停止任何主线程服务、设备或应用。

## Task4 消费约定与边界

1. 宿主在聊天启动之前安装来源能力。Web 安装 `legacyApiCache` 和页面版本监听；原生安装 `nativeLegacyFiles`。当前没有新增这些生产调用。先展示来源与明确动作，再执行 prepare/migrate；只有 report.complete 与 runtime ready 同时成立才水合聊天。
2. keys 的 `identity` 保留旧 StoredIdentity JSON；`session:<peer>` 保留 SerializedSession；`enabled` 为布尔值。不能把旧 JSON 验证失败映射成不存在。metadata 的原 key 和 value 在密文内，适配器需按 `legacy-meta:<digest>` 查找或分页认证后分类。
3. 私有媒体从 `manifest` 读认证块；已知旧附件从 outbox.vaultFile 读。旧草稿里的文件名实际位于 `draft.file.name`，上传 MIME 位于 `draft.uploadMimeType`。目录 capability 只用于重开加密元数据指定的文件，不扩大目录扫描范围。
4. 未知原生文件的内容和原名由独立应用 key 保管，账号侧只有摘要关联，不赋予聊天归属；迁移控制 claim 用于阻止同一来源重复迁移。源删除后 `verifyQuarantine` 仍能认证对应的固定隔离材料，不创建或替换丢失的系统钥匙。
5. 旧版本程序不服从新 IDB fence。关闭旧写者、Web 协议握手和源变化检测是支持边界；重新运行旧版可能重新产生明文，现有来源快照会拒绝默默混入变化的数据。目录句柄身份使用异步 isSameEntry 核实，随后在源 RW 事务复查原始 JSON；该范围同样依赖旧写者已关闭。
6. 本层仍允许现有上传器/旧媒体行使用整文件缓冲；加密和 IPC 按 512 KiB 块处理，不宣称 JS 总内存恒定。不保证磁盘旧页、WAL、系统备份或用户导出文件的取证级擦除。

未验范围：实际 Secret Service/Android Keystore 读写、原生进程真实升级迁移、此次新命令的 Android 新 APK 编译安装、Windows/macOS 实机和打包，均保留到 Task5。Rust 单测的系统材料来自专用夹具，不能替代系统服务验收。本轮未运行整仓 coverage、完整 E2E、全后端/竞态、发版打包或远端 CI。

## 本层冻结文件清单

以下为本层完整清单，其他并行任务文件及主线程 Android 生成的 assets 不归本层提交或清理。`ring` 已存在于锁文件；这里只显式加入根 crate 的直接依赖，未变更任何锁定版本。

原冻结快照共 36 个文件；修复波 1 另纳入既有 `db.ts`、`writer.ts` 与新增生命周期测试，当前本层清单共 39 个文件（含本报告）：

- `packages/shared/package.json`
- `packages/shared/src/api/client.ts`
- `packages/shared/src/api/files.ts`
- `packages/shared/src/__tests__/apiClient.test.ts`
- `packages/shared/src/__tests__/mediaCache.test.ts`
- `packages/shared/src/vault/db.ts`
- `packages/shared/src/vault/writer.ts`
- `packages/shared/src/vault/runtime.ts`
- `packages/shared/src/vault/chunks.ts`
- `packages/shared/src/vault/migration.ts`
- `packages/shared/src/vault/legacySources.ts`
- `packages/shared/src/vault/idbFiles.ts`
- `packages/shared/src/vault/__tests__/fixtures.ts`
- `packages/shared/src/vault/__tests__/migration.test.ts`
- `packages/shared/src/vault/__tests__/migrationLifecycle.test.ts`
- `packages/shared/src/vault/__tests__/legacySources.test.ts`
- `packages/shared/src/vault/__tests__/idbFiles.test.ts`
- `apps/web/src/sw/service-worker.ts`
- `apps/web/src/vault/legacyCache.ts`
- `apps/web/e2e/vault-cache.spec.ts`
- `apps/desktop/src/vault/files.ts`
- `apps/desktop/src/vault/ipc.ts`
- `apps/desktop/src/__tests__/vaultFiles.test.ts`
- `apps/desktop/src-tauri/Cargo.toml`
- `apps/desktop/src-tauri/Cargo.lock`
- `apps/desktop/src-tauri/build.rs`
- `apps/desktop/src-tauri/capabilities/local-vault.json`
- `apps/desktop/src-tauri/src/lib.rs`
- `apps/desktop/src-tauri/src/local_vault.rs`
- `apps/desktop/src-tauri/src/local_vault/files.rs`
- `apps/desktop/src-tauri/src/local_vault/legacy.rs`
- `apps/desktop/src-tauri/permissions/autogenerated/local_vault_legacy_list.toml`
- `apps/desktop/src-tauri/permissions/autogenerated/local_vault_legacy_read.toml`
- `apps/desktop/src-tauri/permissions/autogenerated/local_vault_legacy_remove.toml`
- `apps/desktop/src-tauri/permissions/autogenerated/local_vault_legacy_quarantine.toml`
- `apps/desktop/src-tauri/permissions/autogenerated/local_vault_quarantine_verify.toml`
- `server/internal/storage/minio.go`
- `server/internal/storage/minio_test.go`
- `docs/superpowers/research/2026-11-14-vault-migration-report.md`
