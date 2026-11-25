# 本地保险库与多标签并发设计

日期：2026-11-07；2026-11-08 核实修订。工作分支 `feature/data-and-media-hardening`，实施基线为已完成认证组的 `516ba4e`。遵循 [总设计](2026-11-07-data-and-media-hardening-design.md)，执行见 [本地保险库计划](../plans/2026-11-08-local-vault.md)。本文描述设计，不是保险库实现或平台验收记录；当前实施进度和结果见执行计划。

11 月 7 日草稿曾因代码图连接关闭而定向读源码；11 月 8 日 `list_projects → search_graph → get_code_snippet → trace_path` 已恢复可用，并结合当前文件核实发送、解密、IDB、认证及原生边界。未读取用户实际凭据、密钥或消息库，未启动设备或测试服务。

## 1. 决策与不变量

用户已确认：原生端使用系统安全存储，Web 使用独立本地密码。保持三端共用 IDB、现有 X3DH/Double Ratchet 传输格式和服务端接口。本地主密钥独立随机生成，不使用身份私钥、棘轮链密钥、登录密码、JWT 或现有备份 PIN 代替。

保护范围包括消息 DTO、会话预览、待发正文/附件草稿/待发帧、私有媒体缓存、原生 appdata 待发副本、身份私钥、prekey 与全部当前棘轮状态。迁移时不能只保护标注 E2EE 的正文：旧实时解密后已变成普通文本，来源标记丢失。

安全目标是降低离线窃取应用存储后的泄露风险，不承诺防住已解锁页面中的 XSS、恶意客户端、已解锁系统账户或全盘快照回滚。ID、序号、排序时间、大小等必要索引元数据仍可见；正文、预览、原文件名、私钥和主密钥不得明文落盘。原生 master 的短暂 IPC/JS 内存暴露须限制生命周期，不声称硬件内永不导出。

以下现有值与行为继续适用：

| 现有约定                                     | 本设计处理                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 本地每会话 `RETENTION_PER_CONV=500`          | 保留；不因加密扩成永久档案，也不在迁移中额外执行淘汰。原会话离开/冷启动保留窗口语义继续使用 |
| outbox 24 小时过期                           | 保留，expired 只改状态、不自动删除；`payload=null` 的上传前草稿仍禁止自动补发               |
| 媒体 200 MiB 配额、淘汰到 80%                | 保留产品额度，以明文字节量维持现有口径，同时检查密文实际占用和 IDB 配额失败                 |
| 登出清 L1 历史/媒体/outbox，清内存与预览 URL | 保留内容清理语义；从“删整个数据库”改为选择性清理内容 stores，不能连带删除新迁入的密钥       |
| 登出及关闭 E2EE 不删除身份/prekey/棘轮       | 保留。`clearAllKeys` 当前生产调用链未用于普通登出；关闭 E2EE 只改开关                       |
| 用户明确下载/导出的文件不随登出删除          | 保留；下载目录、SAF 导出和用户主动保存的明文文件不宣称由保险库保护                          |
| 撤回、清空、退群/被踢是本地访问撤销          | 保留，正文与私有媒体关联清理；清空水位阻止迟到历史复活                                      |
| 传输 `MAX_SKIP=1000`、OTK 批量 100/低水位 20 | 保留；不通过无限保留旧消息密钥解决历史问题                                                  |
| PIN 备份版本 1、现有 scrypt 参数及线上字段   | 保持可读与兼容；它备份密钥/当前会话，不备份保险库主密钥或聊天记录                           |

本地 500 条窗口淘汰和登出清历史仍可能使已消费 E2EE 历史无法恢复，这是既有保留策略的实际边界，必须在本地存储说明中说明。修改为永久保留或登出保留历史需要另行决定，不能在本组悄悄改变。

## 2. 当前调用图及必须修复的提交边界

以下路径均相对仓库根目录。

| 链路                                                          | 当前事实                                                                                            | 改造要求                                                                                              |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `crypto/primitives.ts`、`x3dh.ts`、`doubleRatchet.ts`         | 密码学计算同步，Ratchet 函数就地修改传入状态                                                        | 保持同步纯计算；只在工作副本上运算，提交成功后再发布新状态                                            |
| `crypto/keyStore.ts`                                          | 身份/session 的读写、OTK 消费、开关、列会话均同步访问 localStorage；坏数据返回 null                 | 持久化 API 异步且类型化报错；锁定、坏密文、缺系统密钥不得变成“未初始化”并自动生成新身份               |
| `e2eeManager.encryptFor` → `messageStore.maybeEncryptAndSend` | 首次取 bundle 异步；saveSession 先发生，X3DH 首消息头只在 Map；随后 outbox fire-and-forget，再发 WS | 原子提交发送链、首消息头、可恢复明文草稿及精确待发密文；提交成功才发送                                |
| `useChatBootstrap` → 同步 `decryptFrom`                       | 先消费 OTK，再尝试解密；成功单独 saveSession；随后转 text、receiveMessage 异步落盘                  | OTK 消费、棘轮推进、已处理标记、消息及预览同一 IDB 提交；失败不消费 OTK、不推进状态                   |
| `receiveMessage`                                              | 内存去重后仍调用 persistMessages；持久化与 noteIncoming 分离                                        | 去重置于不可逆解密之前；提交消息与连续水位后再发布 UI，不让重复帧覆盖可读正文                         |
| `sendWithOutbox` / `enqueueSend`                              | 入队未等待提交就发 WS                                                                               | 变成可等待的 durable prepare；准备失败保留失败气泡，不伪称重启可恢复                                  |
| `settleOutbox`                                                | outbox 删除＋confirmed message 写入已有单事务                                                       | 保留并扩展到相关预览/水位；密文准备在事务外，事务内不等待 crypto                                      |
| `keyBackup.restoreBackup`                                     | 多次独立保存身份与 session                                                                          | 先完整认证和验证备份，再按一致快照原子导入；禁止部分覆盖和无提示回退活跃棘轮                          |
| `localdb.openLocalDb`                                         | 任意开库失败都会尝试删库重建，降级版本也如此                                                        | 删除自动删库降级路径；损坏、blocked、版本过高、权限失败均保留数据并提示                               |
| `authStore` / `sessionRetirement`                             | 稳定 sessionId，刷新不换身份；旧上下文一次性 retired，主窗 reload、通话释放后关闭、其他子窗关闭     | vault 任务绑定既有 sessionId；退休只关旧上下文，不水合新账号、不 purge 新数据，不替换现有宿主退休动作 |
| `sw/service-worker.ts`                                        | `yuanchat-api-get` 缓存全部 GET API 的明文响应                                                      | 停止 API 的 CacheStorage 缓存；旧缓存先认证封存/迁移再清理；应用离线聊天只读已解锁投影                |
| `e2ee_repo.PopOneTimePreKey`                                  | 发出公钥后物理删行；同编号重新上传可再次入池                                                        | 不盲重传响应丢失的 OTK 批次；身份公钥独立重试，OTK 用新编号补充且保留可能已分发的私钥                 |

关键源码：`keyStore.ts:63/114/125`、`e2eeManager.ts:174/232`、`messageStore.ts:1194/1233`、`useChatBootstrap.ts:121`、`localdb/outbox.ts:69`、`localdb/db.ts`。

## 3. 数据库、密钥与封套

### 3.1 作用域和 stores

新库名称使用 `yuanchat-vault-v1:<serverScope>:<userId>`；`serverScope` 是规范化 REST 基址的 SHA-256。使用实际 API_BASE，保留协议、端口和路径，不把不同后端合并，也不引入服务器网络查询。以 `[serverScope,userId,vaultId]` 绑定密钥与记录；从旧 userId-only 库迁移，后续不继续向旧库写入。

在同一个 vault IDB 中保留现有 conversations/messages/outbox/media/meta，新增受保护的 `keys`、`vaultChunks`、`legacyArchive` 和不含秘密的 `vaultControl`。身份、各 peer session、OTK 池及发送首头在 keys/outbox 中，必须与消息/outbox处于同一个数据库才能原子提交。legacyArchive 仅保存无法安全归属/解析的迁移原始材料，不进入聊天查询，不随普通登出删除。禁止另开一个“密钥库”后声称跨库事务原子。

内容行保留必要主键/索引字段与 revision，其余内容放入认证密文：

```text
messages:     id, conversationId, seq, revision, sealed
conversations:id, updatedAt, revision, sealed
outbox:       clientMsgId, createdAt, revision, sealed
media:        objectKey, bytes, lastAccessAt, revision, sealed
keys:         id, revision, sealed
sealed:       format, vaultId, nonce, ciphertext
```

媒体、消息等依旧按有限游标分页，不一次解密整个库。meta 必须分类：水位、原始路径/文件名、下载完成记录、草稿等敏感值使用封套；锁租约/迁移游标等控制字段可明文。所有可能影响消息作用域、删除范围和关系的字段必须在 AAD 或密文中认证，不能相信被改写的公开索引后直接删除内容。

文件系统句柄是浏览器 capability，无法用公共 API 序列化成可加密字节。必要目录句柄存入单独 `capabilities` store，以随机引用关联加密显示元数据，不持久化可直接暴露原文件名的 FileSystemFileHandle；通过解密后的文件名在授权目录重取文件句柄。现有独立下载目录偏好库的授权能力保留，说明目录 capability/目录名属于元数据例外，不宣称它本身被 AES 加密。不能为“全字段 JSON 加密”破坏浏览器重启后的目录授权；清理产物前仍核对原路径、版本和内容，不能删用户替换的文件。

### 3.2 记录加密

每个 scope 生成 32 字节随机 master，使用现有 AES-256-GCM 原语，记录 nonce 为新生成的 12 字节随机值。AAD 采用稳定版本化编码，至少绑定用途、format、serverScope、userId、vaultId、store、主键、不可变索引和 revision，禁止同一密文跨账号/服务器/行搬用。随机数不可用时失败关闭。

使用严格的封套和明文类型/长度验证。认证失败返回 `corrupt`，与 `missing`、`locked`、`unsupported-version` 区分；不删除坏行、不写空内容、不再生成 key、不明文重试。公开控制字段也须有大小/数值边界，防恶意 KDF 参数、密文长度和索引造成资源耗尽。影响删除和会话接管的 activeSessionId/projectionEpoch/lockEpoch 有同库认证控制副本，公开字段只作镜像；解锁后先认证控制副本并核对镜像，提交再比较其 revision，不能因离线改写公开 sessionId 就触发清库。本组不提供 master 轮换，封套不增加恒定的 keyEpoch 字段。

JS 可以短时持有解锁后的 master 与工作状态；关闭/锁定后清引用、可变字节尽力覆盖，撤销 Blob URL。JS 字符串和 GC 不保证内存硬擦除，本设计不作此承诺。日志/错误上报仅含错误类别及必要操作阶段，不含密码、key、DTO、备份明文或完整封套。

### 3.3 Web 密码包裹

使用独立本地口令，不复用登录密码或 PIN。初始版本选择 WebCrypto `PBKDF2-HMAC-SHA256`，随机 salt 至少 16 字节，固定 600,000 轮、256-bit KEK，再用 AES-GCM 包裹随机 master。参数与算法版本写在公开 header 并绑定 wrapper AAD；先限制可接受算法/轮数/长度再执行 KDF。保留原口令字符，不 trim 或悄悄规范化；初始设置采用长口令提示及至少 12 个 Unicode 码点，避免新增复杂字符组合规则。

WebCrypto、可靠随机数或 IDB 不可用时不给持久化明文后门。普通 REST 登录可成功，但聊天/bootstrap 在设置或解锁保险库后才开始。KDF 异步执行并显示明确状态；测试旧浏览器的耗时与交互，不能为提速自动降低已存参数。

只存 `salt/参数/nonce/wrappedMaster`，不存明文 master、KEK、口令或额外弱口令校验值。改本地口令仅重新包裹同一 master，读回验证后原子替换 wrapper；失败保留旧 wrapper。忘记本地口令不能通过登录密码重置或服务器 PIN 备份解开旧本地历史。重置必须是单独的、明确说明数据后果的用户操作，普通解锁失败不提供隐式清库。

每个新 Web 标签独立解锁；BroadcastChannel 不传 master、密码、DTO 或私钥，只传 scope/revision/状态通知。无需把 master 写 sessionStorage 来实现“记住解锁”。

### 3.4 原生系统服务

平台通过与 FileSink 类似的 shared 注入边界提供 master 保护能力；共享包不导入 Tauri。

- Android：自有 `LocalVaultPlugin` 使用 `AndroidKeyStore` 的不可导出 AES-GCM 包裹 key，master 只以封套存 IDB。使用应用私有 alias，绑定 scope/vaultId；不要求本轮新增生物识别，不把 StrongBox 当必备条件，不宣称模拟器具备硬件背书。系统 key 不存在/失效时保留密文并报错。
- Linux：标准 Secret Service；macOS：Keychain；Windows：Credential Manager。固定 `keyring = "=3.6.3"`，各 target 设置 `default-features=false`，Linux 使用 `sync-secret-service,crypto-rust`，macOS 使用 `apple-native`，Windows 使用 `windows-native`。不启用 `linux-native` 或默认 mock backend，不回落明文 JSON/环境变量。系统调用通过 `spawn_blocking`，每次只访问固定服务名及已验证 scope/vaultId 派生条目，不接收任意 service/account 名称。
- 桌面可由系统服务直接保存随机 master；IDB只存 provider引用。Android provider保存包裹 key，IDB存 wrapped master。两种方式都不把有效解密秘密与内容密文明存于同一普通文件。
- 原生获取/创建/包裹入口仅 main 可调用，Rust 后端校验窗口和作用域，不依赖前端自报权限；搜索/通话/登录辅助窗不获 master。阻塞的系统凭据调用离开 UI 线程。
- 初始化先固定 vaultId 并保存 preparing 控制记录。首次创建 master 的条件是同一目标 vaultId 尚未完成 master 初始化、没有目标受保护内容；已经 claim 且旧写者已关闭的旧明文消息、传输身份/棘轮和附件不构成建 master 的阻碍，旧源保留到目标认证验证成功。preparing 中断恢复先按同一 vaultId 读回系统条目和已存 wrapper，不覆盖已建钥匙、不因旧源仍在另换 vaultId；已有目标密文或已完成初始化而系统钥匙缺失时返回 unavailable，绝不重建。初始化验证完成后，有旧源则继续 migrating，全部迁移完成才 ready。

原生创建结果还需一份固定 appLocalData/vault-meta 范围内的初始化记录，只保存 scope/vaultId、provider、状态及 Android wrapped master，不保存明文 master。系统条目读回和初始化记录落盘后才返回创建结果；响应丢失时复用同一材料。已有初始化记录但系统 key 丢失时拒绝重建；Android 复用保存的封套，不在重试中换 master。跨进程文件锁保护检查/创建/记录提交，进程退出自动释放。共享运行时负责 IDB 目标状态与来源 claim，原生层用自己的记录区分首次创建和系统材料丢失，不把前端传入的“可创建”布尔值当授权。

依赖核实：仓库及本机 Cargo 缓存没有 keyring；11 月 8 日仅从 [crates.io 3.6.3 元数据](https://crates.io/api/v1/crates/keyring/3.6.3) 与该版本公开源码核实 feature、`Entry::new/set_secret/get_secret` 和 Rust 1.75 最低版本（项目声明 1.77.2）。本机 `pkg-config --modversion dbus-1` 为 1.12.20；该同步后端使用 libdbus，不需要 libsecret 开发包。实施时把解析结果提交 Cargo.lock，实际 MSRV/平台构建以完整依赖图为准，不能把顶层 rust-version 当成全图验证。未修改或安装依赖。

此前只读 DBus 检查确认 `org.freedesktop.secrets` 存在，未证明 collection 已解锁或写入成功。Android minSdk=24/targetSdk=36；未启动设备验证 Keystore。Windows/macOS 无本机验收条件。Tauri 的应用命令权限由本地 `tauri-build` 的 `AppManifest::commands` 生成，新增命令只进入 main 专用 capability，并在 Rust 再验窗口 label；不能猜插件权限名或只靠前端隐藏按钮。

## 4. 生命周期、异步 API 与单写协调

### 4.1 启动和锁定

共享状态区分 `unconfigured / preparing / migrating / locked / ready / unavailable / corrupt`。进入 ready 同时满足：正确 scope、主密钥可用、迁移完成；实际写权按操作取得，不能把另一标签正在写入误当作保险库不可用。认证登录与保险库解锁是两件事；UI可显示本地存储设置、解锁、重试和退出，但不能在尚未解锁时提前调用 `startLocalStore`、恢复 outbox 或消费 E2EE 帧。

`localDb()` 可保持同步句柄访问器，但返回的只能是当前已解锁 scope 的库；错误/锁定不得伪装成原先的“无库，跳过持久化仍发送”。所有新增敏感写入走 vault入口，没有“读不出就按明文缓存”的分支。异步错误由调用方转为可重试状态，禁止沿用原 persist函数吞错后继续报成功。

锁定/账号切换/登出先提升内存 scope epoch 并禁止新任务，停止该作用域的 WS 消费与自动补发，取消或收尾在途自有写入，再清 master、工作会话、预览、对象 URL缓存和聊天内存。所有 await 后的 UI更新/文件提交/IDB提交再次核对 epoch。锁定仅关闭读写与清内存，不删除历史或密钥；不能直接调用会 purge 的 `resetChatStores` 实现锁定。

普通登出在有效写权下提升持久 `projectionEpoch`，清内容 stores和内容meta；保留 vault header、keys、E2EE开关、未归属封存材料和必要协调控制。清理持有捕获的 scope/sessionId，不再通过“当前单例”选择删除目标。`vaultControl.activeSessionId` 记录产生当前内容的认证会话：正常重载/刷新保持同一 sessionId，不清历史；新登录接管同 scope 时先完成旧内容清理再原子登记新 sessionId。迟到清理仅在 activeSessionId 仍等于捕获值时有效，不能删除新会话的数据；旧上下文发现其他窗口已经换号，只关闭和擦内存，不提交清理。

登出同步关闭普通读写后，专用清理闭包可短时持有旧master验证和准备清理，完成/超时后清引用；不能恢复用户读写。待删除原生副本的随机引用保存在加密cleanup journal，随内容清理保留，实际删除完成才清journal。只清记录过的generation，不递归删除会被新会话使用的scope目录；强制退休没有可用master时只关闭，下一次有效登录先处理旧journal。

认证主动结束仍立即清 token、断 WS，不等待磁盘成功；复用 `useChatBootstrap` 现有认证订阅，在 `clearSession` 已通过 `ownsSession`、真实状态由已登录变未登录后，捕获旧 vault 上下文并同步失效内存，异步执行受上述条件保护的内容清理。清理失败保留旧 activeSessionId，下次登录先清再水合。另保留一个仅观察当前上下文退休的窄订阅：`ownsSession` 的 retired 分支不改变认证 Store，普通状态订阅无法发现它；观察者同步阻断保险库并清内存，不清共享凭据或内容。它与 `setSessionRetirementHandler` 的宿主动作组合，不能替换该动作，观察者失败也不能阻止宿主退出。绝不复位 retired 或把新凭据 rehydrate 到旧上下文。native 现有主窗 reload、call 释放媒体后关闭及其他子窗关闭继续适用。

订阅从wireSocket移到独立幂等生命周期安装点，先于VaultGate运行；首次解锁或迁移尚未完成时退出，也必须失效旧任务。内存清理从现有resetChatStores中分离，锁定不调用带purge的旧入口。

身份/会话恢复与 `clearAllKeys` 属明确的密钥操作。不得从普通登出、密码错误、IDB升级失败或GCM错误自动调用。服务器认证token生命周期沿用认证组；本地主密钥不用于循环依赖地加密“解锁所必需的认证信息”，也不把本设计误称为认证token全部存储整改。

### 4.2 最小 API 变化

- `keyStore` 的 load/save/list/consume/delete 改为异步受保护存取；consume OTK 不再独立落盘，而是当前解密工作副本的变更。
- `encryptFor` 已异步，但不再独立保存session。发送入口以 `{scope,conversationId,clientMsgId,peerId,text,draft,payload}` 为上下文，返回已持久化的精确帧；纯crypto计算仍同步。
- `decryptFrom` 的业务入口改为异步并接收 messageId、conversationId、seq及发送者身份，用于提交前去重和作用域核验；裸“peer＋content”不足以安全去重。
- `isEnabled/hasSession` 的UI调用改读已解锁状态快照；锁定是独立状态，不是false。`E2EESection`、`E2EEIndicator`、`SafetyNumberDialog` 等调用方相应等待状态/操作。`myIdentityPublicKey`、备份及安全指纹从受保护材料异步读取。
- `enqueueSend/settleSend/persistMessages` 等持久写返回可等待结果；Store 的公开同步UI动作可投递到同一队列，但不得并行重入底层写。内存发布与发送以提交结果为准。
- `chatSocket` 保留pong/连接活性处理的即时路径；消息、ACK、撤回、编辑、清空/移除等影响持久状态的事件进入有序异步队列并捕获错误。不能只把handler标async却仍在 `handleFrame` 中不等待、不排序地调用。

### 4.3 多标签单写与旧 WebView

每个 `[serverScope,userId,vaultId]` 使用同一异步 mutation入口，所有端只使用 vaultControl 的 IDB 租约和递增 fencing token，不增加 Web Locks 外层。租约默认15秒、5秒续期，取锁/续期通过短 IDB事务；每次提交必须在事务内验证owner、token、有效期、activeSessionId、scope/projection epoch和读入revision。即使两个标签都支持 Web Locks，冻结且仍打开的旧标签也不会阻止另一标签在租约过期后取得新 fence；旧标签恢复后不能续租或提交旧 token。此约束仅针对保险库协调，不改变既有下载目录占名使用的 Web Locks。

排他范围包含完整的“读当前棘轮/OTK与已处理状态→运算→准备密文→提交”，不是只锁 put。加解密和网络请求全部在 IDB事务外。读数据和准备期间持有逻辑租约；提交的readwrite事务内只使用IDB请求和已准备字节。revision或租约不符则放弃未提交结果，重新读状态，不能重用已推进的内存会话。

网络等待同时位于逻辑写租约之外。身份和 OTK 发布先持久化单个尝试意图，再释放租约
请求服务器；新意图记录可选的 15 秒到期值，旧的无到期值记录仍视为已尝试。其他连接
在该意图未到期时不生成新批次，到期后重新查询服务器数量，只按全新编号补充，并保留
旧批私钥。响应回来后重新取得写权并读取最新材料，仅清除仍属于该批的发布标记，不能
从请求前副本复活已消费 OTK 或清除新批标记。首次对端 bundle 同样在租约外取得，随后
重读 session 和 outbox，已有会话或发送意图优先于刚返回的 bundle。

同页用FIFO队列，内部调用携带现有写上下文，避免再次获取同一锁造成自锁。不把“后台标签计时器会准时运行”当正确性前提；正确性依赖fence，心跳只改善可用性。每条异步链绑定scope epoch，登出/切号后不得继续发起旧账号副作用。

无需本组重写成共享 WebSocket 服务：多个Web标签可各自收帧，但只有获得写权者推进状态，其余读取已提交结果。同一clientMsgId的自动补发先在事务内领取发送租约，再发送原始已准备帧；失去写权不继续补发。网络无法与IDB形成exactly-once事务，因此仍依靠现有服务端client_msg_id幂等，允许失败窗口里的相同帧重投，绝不重新加密同一发送意图。

跨标签只广播记录已提交/锁定/登出和revision标识，跟随标签自行在解锁后读密文。没有解锁的标签不从广播获得正文或master。手动锁定提升持久 lockEpoch、清除本 scope 各标签内存；消息通知只是加速，读写与回前台检查 lockEpoch 才是边界。BroadcastChannel 不可用时监听只含 scope/revision 的 localStorage 通知并在 focus/visibilitychange 重读控制行，不能依赖通知必达。后台普通切换不自动锁定，避免无请求地改变后台通话行为。

搜索子窗保持现有 REST 搜索，不开本地库、不获 master、不建 WS、不补发；本组不新增本地全文搜索或正文 RPC。main 锁定时关闭 search/call，call 先结束当前通话并释放媒体；这是显式锁定动作的可见说明。退出或窗口退休仍沿用认证组边界，不把原生 master 权限加入通用 `default.json`。

## 5. 收发、历史与删除的原子操作

### 5.1 发送

1. 以clientMsgId查已有outbox。存在则返回该行保存的精确payload，不推进棘轮；用户重试和自动补发相同。
2. 获得写权，读取密钥/session最新revision，在工作副本建立会话或推进发送链；首次X3DH头随本次payload持久化，不依赖 `pendingHeaders` 的进程内Map。
3. 准备 at-rest 加密的session、完整可恢复草稿（包括E2EE文本）、outbox帧和必要preview；同一事务提交。公钥初始化/补充先保存身份、单调 nextOneTimeKeyId 和发布状态。身份公钥单独幂等重试；含 OTK 的批次在发请求前标记 attempted，响应不确定时不重传同编号，改查数量并按新编号补充，保留旧批私钥以接收已分发的首消息。不能因上传失败生成新身份，也不能复活服务端已消费 OTK。
4. 仅事务完成后调用WS发送。崩在提交后、发送前可从outbox恢复；崩在提交前既不发帧也不留下已推进session。
5. ACK读取已准备草稿，原子转为confirmed消息、更新预览/水位并删除outbox。重复ACK幂等；原生副本删除由提交后的可重试清理执行，不能先删唯一字节来源。

E2EE开启但vault锁定、key损坏、key存在却无法解包时是失败，不能返回null触发明文发送。当前传输约定中“用户未启用/群聊/对方确实未启用返回404”仍可走已有非E2EE路径；这些消息的本地持久化仍必须受保险库保护。UI显式编辑重发内容才创建新clientMsgId，不把“重试”偷换成新加密消息。

### 5.2 接收与失败

在writer内先查messageId及已处理状态。已有同一消息的成功投影则直接复用，不能再次消费棘轮。首条消息使用的OTK只从工作副本移除；认证成功后与新session、消息、预览和连续水位一同提交。解密失败、非法header、过大跳号或持久化失败都不推进任何密钥状态。与当前函数会在认证前独立consume OTK的做法不同，这里必须以实际原子测试证明。

自身发送的E2EE回显优先按clientMsgId匹配同一vault的outbox/已提交消息，不能尝试用发送链解自己的密文。其他物理设备产生且本机没有原文的消息保留不可用标记；本组不扩成跨物理设备的身份/会话同步协议。

未成功解密的记录保留结构化状态和可验证的原始传输内容，不把翻译后的“无法解密”字符串当真实正文持久化。未处理的新历史密文可以按已确认水位顺序走同一处理链；已消费旧密文不能为了展示再次推进当前棘轮。仍保留MAX_SKIP和既有补齐页数/保留窗口，超出能力时如实显示不可恢复。

### 5.3 历史占位合并

当前 `api/chat.ts:486` 把type7映射成 `e2ee.historyNotStored`；`messageStore.loadHistory:451` 替换内存并按id覆盖本地行，可能把已经解密的正文抹掉。新增本地结构化标记 `transport=e2ee` 与 `availability=decrypted|unavailable`，不修改网络协议，不靠某种语言的提示字符串识别占位。

统一合并入口应用于loadHistory、loadMore、after_seq对账和实时重复消息：同id/会话/seq/发送者的服务端type7占位不能覆盖已认证的可读本地内容；服务端已读等合法元数据继续更新。迁移的旧普通text记为 `legacy-unknown`，全部先加密保护；遇到对应type7时保留已有可读内容，不假定来源缺失就是明文消息。

撤回、会话移除及清空水位优先于正文保留，不得以“保护历史”为由复活被撤销内容。会话预览绑定其来源seq/消息；同一最后消息的远端E2EE占位不冲掉本地预览，最后消息变化则不得错误沿用旧正文。没有可读本地记录时展示结构化不可用状态。

### 5.4 删除、保留窗口和附件

对撤回/清空/淘汰，先在事务外认证并解出目标行的media关联，再在fenced事务内核对revision并连带删除；清空水位与删除同一提交。最小无正文的撤销/retention floor控制阻止迟到重复数据重新落盘，不创建新的可读历史档案。不得在打开IDB事务后等待AES或native读取。

原生待发文件改用随机opaque文件名，原名/MIME/源引用放加密draft；已确认下载及用户导出仍使用原行为。appdata分支写的是分块认证密文，读取必须认证后才交上传器；坏封套不回退按普通文件读取。新格式每文件随机generation/派生子key，每块不超过1 MiB，AAD绑定scope、文件id、块号、总块数与总长度；认证manifest能发现截断、重排和追加，重写必须新generation，不能复用nonce。

文件系统和IDB不能跨介质原子提交：先写加密操作意图，写临时密文并关闭/验证，再提交draft对正式文件的引用；失败与重启按意图重试/收尾。只有draft和可读密文都提交后才开始上传。ACK先提交messages/outbox，再清理自有副本。Web当前appdata no-op语义保留，不顺带引入新附件跨重启保存功能。

媒体缓存复用同一分块封套，增设只保存密文的 `vaultChunks` store，最后原子提交已完成manifest和配额；读取只认可完整认证manifest。 原生桥固定使用最多512 KiB明文块、Base64传封套，请求和响应均检查含元数据与包装余量的1 MiB上限；Android的Tauri IPC固定使用JSON，不能仅按裸字节计算。原生每块**密文及其封套序列化后**的 IPC 字节也不得超过 1 MiB，不能令 1 MiB 明文再加 GCM tag 后超限。迁移旧单一ArrayBuffer最多一次处理一条旧记录，不同时保留全库或多份完整加密副本。当前上传器/read API 仍可能拼接整文件；本组只承诺加密处理及 IPC 分块，完整下载有界内存由后续下载组完成。

删除消息引用的媒体前，须在同一提交视图中确认没有其他可见消息引用相同 objectKey（例如转发）；不能为一条撤回删掉另一条仍可见消息的缓存。取消或锁定先失效文件意图，迟到块只可清理自身随机 generation，不触及新作用域或用户下载。

## 6. 可重入迁移与恢复

### 6.1 迁移过程

迁移按scope进行，未登录的其他账号不能被宣称已经完成保护。目标使用新库名，避免旧版本 `openLocalDb` 的删库回退直接删除新vault。新代码不再自动删库；遇到更新版本schema只提示使用兼容版本。

1. 在触发bootstrap/WS/outbox之前检测旧L1和 `yuanchat-e2ee:<userId>:` 材料，取得迁移写权，要求旧版本标签/客户端关闭；blocked时不清源。旧代码不遵守新锁，不能保证它并行运行时的安全，支持边界必须明确。
2. 先确认来源并独占claim，再为尚无master/目标密文的固定vaultId建立并验证首个master保护，保存迁移id、源范围、阶段和游标。旧明文源此时必须仍在，旧传输身份不是保险库master，不能要求先删旧源才能初始化。旧库没有服务器字段，不能仅凭相同userId推断来源。只有旧元数据足以确认服务器时才自动绑定；来源缺失、矛盾或已被其他server claim时，需用户明确确认来源服务器，未确认不显示到新scope、不删源、不生成替代身份。迁移记录独占claim，不将同一旧材料自动复制到多个账号。
3. 分批读取旧消息、会话、outbox、media、敏感meta和localStorage身份/session/开关，严格验证后写目标密文。无法解析的原始材料不得当缺失自动重建；可封存原始字节供恢复，状态保持corrupt待处理。
4. 每批先提交目标，再读回认证并核对原始内容/计数与摘要，写完成checkpoint；只有源快照未变化时才清该批源。跨IDB/localStorage没有分布式事务，因此顺序必须“目标验证在先，源删除在后”。重启遇到目标已写、源仍在，验证同一批后继续，不能重加密成冲突身份。
5. 原生待发副本先转为已验证密文并更新指针，最后清原明文副本。迁移期间不额外调用prune/expire/clear，不删除历史以节省空间；配额不足停下并保留已完成checkpoint和未迁移源。
6. 全部范围校验、源明文清理和只读抽检完成才标ready。任一未归属/损坏/未清理项不能标“整个存储已经安全”；允许明确显示当前scope与残留范围。

公开迁移 checkpoint 不含源文件名/正文/URL；源摘要、原始封套、对象关联与恢复信息放受保护的迁移记录。跨旧库与新库的 claim 使用独立的、只含源标识摘要与目标 vaultId 的 `yuanchat-vault-migrations-v1` 控制库，以单事务 CAS 选定唯一目标；不用每个目标自己的锁冒充对同一旧源的排他权。

不得通过屏蔽异常、空数组水合、`deleteDatabase`重建、重新生成身份或明文写入来完成迁移。关闭页面、native进程终止、磁盘/配额失败、密码错误、系统key失效均必须可停在可恢复阶段。

旧版本客户端再次运行可能创建新的旧格式明文，甚至重新登记身份；本设计不能控制旧代码。上线说明要求迁移后不降级运行旧客户端，当前版本再次发现旧写入时提示并重新审计该范围，不默默混合两套真源。已打开旧窗口的版本协调/关闭是迁移前置，不以新版本标签的Web Lock代替它。

### 6.2 生产浏览器缓存旁路

移除 SW 对全部 GET API 的 NetworkFirst 缓存；保留 app shell 与公开头像缓存。请求层使用 `cache: "no-store"` 获取认证 API/私有媒体，直连媒体标签另核实预签名响应的 `Cache-Control`，不能仅改 IDB 就宣称浏览器没有其他明文副本。既有 `yuanchat-api-get` 不能在 activate 中无条件删除：先由已解锁页面逐响应保留 status、必要 headers、原始 body 和请求标识，受保护封存并认证比对后，才删除对应源响应；scope 缺失时只隔离，不导入当前聊天。

旧缓存可能混合账号且未标服务器，UI 对这种材料明确提供“加密封存，不导入聊天”的迁移动作；当前本地密码/系统密钥仅作为封存保护者，不表示材料属于当前登录账号。未确认、quota、损坏或旧 SW 仍控制页面时保留源并停在迁移待处理，不能显示保护完成。新 SW ready 且 controller 已更新后再解锁聊天；旧版客户端的并行运行限制仍适用。联系人等此前仅靠通用 GET 缓存的离线回落不复制成第二套缓存系统；离线聊天数据由已解锁的本地投影提供。

锁定清当前应用内预览、下载 URL/signInflight 缓存和可撤销通知，不广播正文。OS 通知历史、已导出文件、系统备份和旧磁盘页不是 AES 封套可追回的存储；如实列为边界，不把通知数据库扫描或全盘擦除加进本组。用户看得见的系统通知预览策略保持既有语义。

### 6.3 未知归属的旧原生outbox副本

旧 `stagedKey` 只有clientMsgId和文件名，没有账号；旧IDB已被清理时无法证明归属。处理约束是不能挂到当前账号，不能当垃圾删除，只能在确认属于应用私有outbox的范围内封存，保留可恢复字节；下载目录和用户导出绝不参与。

最小实现是一次性迁移步骤：canonical检查应用私有outbox根，拒绝逃逸/符号链接；使用一个应用专用的系统保护封存key和相同分块格式，将未知文件写入固定隔离子目录，原名/源摘要写入加密manifest。逐文件读回认证并核对字节后才移除原明文，checkpoint保证中断重入。封存不是删除，也不是自动恢复到某账号；本组不建设通用孤儿文件浏览/管理系统。

系统密钥不可用、源范围不确定或无法验证封存成功时保留原文件并标未完成，提示处置；不能为交付扫描“全绿”而删除文件或明文降级。隔离key/manifest不随某个账号登出删除，未来恢复必须有明确归属与用户动作。

### 6.4 备份与重置

现有PIN备份继续采用版本1格式和参数，读写端等待受保护key API。创建备份在writer下取一致快照后释放锁，上传现有加密包；不上传master、本地密码或聊天记录。恢复先验证完整结构/密钥长度/版本，在解锁vault中原子导入。

空vault可恢复既有备份。已有身份、活跃session或待发E2EE时，不允许无提示覆盖或回退棘轮；应展示冲突并保留现状，不能用“恢复成功”掩盖旧会话与新身份混合。后续需要替换时必须由用户明确选择并处理待发消息，保留可恢复的受保护旧材料；普通解锁/迁移失败不自动走此流程。

重设本地密码与重置传输会话是不同操作；仅改变口令不换master、不重建身份、不改消息。显式resetSession不得误删本地可读历史；有待发密文时先说明并处理该队列，避免旧发送意图被重新加密。系统key或本地密码真正丢失时，不能承诺仅恢复PIN备份便恢复旧聊天记录。

本组不实现破坏性的“忘记口令后删除旧库继续”或覆盖活跃身份入口；安全默认是保留旧材料，允许重试/退出并解释恢复边界。若需新增丢钥匙后新建独立保险库的产品流程，须先由用户决定旧档案保存和恢复责任。正常设置、解锁、改口令、空库 PIN 恢复不等待这项可选决定。

## 7. 最小文件与依赖边界

| 边界         | 计划修改/新增                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| shared核心   | 新增领域目录 `packages/shared/src/vault/`：状态/封套与Web包装、写协调、迁移、原生provider注入；不建立通用存储框架                                                                                                      |
| IDB          | `localdb/db.ts/session.ts/types.ts/messages.ts/conversations.ts/outbox.ts/media.ts`：新scope、封套读写、事务批量提交及选择性清理                                                                                       |
| crypto       | `keyStore.ts/e2eeManager.ts/keyBackup.ts`：异步受保护IO与原子意图；`primitives/x3dh/doubleRatchet`协议计算保持，最多增加可复用序列化/验证                                                                              |
| 消息接线     | `store/messageStore.ts/messageLocalSync.ts/conversationLocalSync.ts/outboxSync.ts/localStoreLifecycle.ts/resetStores.ts`、`hooks/useChatBootstrap.ts`、`ws/chatSocket.ts`：提交先于副作用、事件顺序、历史合并与epoch   |
| 其他内容读写 | `api/chat.ts`、`api/files.ts`、`download/fileSink.ts/downloadStore.ts`的meta访问，以及原生appdata适配：不遗留绕过codec的直接敏感put                                                                                    |
| UI/宿主      | MainLayout/bootstrap的VaultGate、设置中的本地密码/解锁/状态、E2EE三个组件、Web/Desktop入口注入与SearchWindow边界；四语key同步；Web SW 明文 GET 缓存迁移与停止写入                                                      |
| Native       | 新增 `apps/desktop/src-tauri/src/local_vault.rs`、Android `LocalVaultPlugin.kt`（现有java包目录）；`lib.rs`注册与main-only capability；桌面keyring及对应构建依赖                                                       |
| 文档与测试   | 本组专用计划；完成后更新ARCHITECTURE/DEVELOPMENT/相关安全说明，并在 FEATURE_MECHANISMS 用图表与文字维护生命周期、原子收发、迁移、并发和跨端异常；MASTER_PLAN由主agent维护；新增fence/迁移/封套测试并更新既有调用方测试 |

Web依赖优先使用已有noble和标准WebCrypto，不引入WASM、另一数据库或另一套传输协议。桌面新增一个真实系统密钥服务依赖；Android使用平台Keystore/Cipher API。native权限、crate feature和打包依赖以源码/API和实际构建核实，不能猜权限名。当前REST/WS字段及golden应保持不变；本地来源标记不发送到服务端。

## 8. 验证矩阵与完成门槛

复用 `e2ee.test.ts`、`keyBackup.test.ts`、`localdb.*.test.ts`、`messageLocalSync/messageReconcile/messageReplay`、`outboxSync/fileOutboxRecovery`、`mediaCache`、E2EE UI及SearchWindow测试。旧同步mock必须改成真实可等待边界，不能立即resolve掩盖事务问题。

必测的不变量：

- 错密码、错master、错误AAD/nonce/tag、交换行/账号/服务器、未知版本和坏长度都不降明文、不清库、不重生身份。
- 原生系统服务不可用/锁定/条目丢失；Android Keystore条目失效；当前数据保持可恢复状态，不用假provider结果冒充真机通过。
- 首次升级时系统条目不存在、旧消息/传输身份/附件齐全：claim并关闭旧写者后可以创建首个master并完成迁移；目标验证前旧源不删。preparing恢复复用同一vaultId/已建钥匙；已有目标密文后删除测试条目则unavailable，旧源与目标均不覆盖。
- 两标签同时对同一peer发送，链序号唯一且outbox保留精确payload；两标签收同一message只推进一次；发送/接收/OTK补充交错仍一致。
- 两标签都支持Web Locks：A在事务外计算阶段冻结且保持打开，B在15秒租约过期后能提交；A恢复后续租/提交均被拒。保险库路径不调用navigator.locks.request。锁定或换号时加密尚未完成，旧任务不能更新新账号UI或发旧帧。
- 坏首消息不消费OTK；提交失败不推进棘轮；首条发送在提交/发送之间崩溃后仍带X3DH头；ACK到达各阶段都不丢唯一正文/副本。
- 已解密本地记录经过初次loadHistory、loadMore、after_seq、重复帧与重连仍保留正文；撤回/清空/被踢优先；无正文不能伪造恢复。
- 500条保留、24小时expired、不自动补发null草稿、200MiB媒体预算、登出清内容保留keys、锁定保留全部磁盘内容均有针对性断言。
- 迁移在准备key、目标写入、验证、源清理、文件封存、最终标记各点终止并恢复；最终字节/记录一致，无误删与重复身份；quota/blocked/旧版本并行不冒充完成。
- 应用私有outbox封存只处理确证范围；未知文件不自动归属，坏密文/截断/重复块不上传；用户下载与导出文件不被碰触。

真实验收分别记录：

| 平台          | 最少真实证据                                                                                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web           | HTTPS真实后端下创建本地口令、收发E2EE、关闭浏览器重开解锁；两个真实同源标签竞争、关闭写者后继续；错误密码与迁移中断；专用测试profile的IDB/localStorage检查无测试正文/预览/私钥/master明文 |
| Linux Tauri   | 实际Secret Service新建并读回仅本测试scope条目、进程重启；锁定/不可用状态；新native构建的main/search隔离；私有待发文件可重试且磁盘仅受保护副本                                             |
| Android       | 新APK安装，Keystore包装→强停→重开，真实附件/消息恢复；保留应用数据的升级迁移、进程中断和测试alias失效；检查包/系统/WebView/ABI与app私有目录。模拟器结果只证明该设备配置                   |
| Windows/macOS | 对应Credential Manager/Keychain真实读写重启及打包；无硬件时保持未验，不以Linux provider成功替代                                                                                           |

只使用专用账号、测试密钥和应用自己生成的测试存储检查安全断言，不扫描/输出用户已有凭据。测试删除原生凭据只能删除明确登记的本轮测试alias，不能枚举删除整服务或用户集合。物理存储的旧页/WAL/闪存不能保证取证级擦除，验收证明的是当前应用可访问存储中清除明文及新写入受保护，不声称全盘安全擦除。

实现完成需通过本组测试、类型/i18n/golden、适用真实验收，再纳入总spec要求的完整CI。当前文档没有宣称任何新平台读写、迁移或并发用例已通过；Android/Windows/macOS系统服务仍待运行验证。
