# Task4 产品接线预检与实施 brief

日期：2026-11-14。只读核对基于 `feature/data-and-media-hardening@6574232` 的当前工作区，包含 Task3 修复波 1；该波仍待主线程独立复审，其他 UI 修订仍由主线程收口。本文件不批准 Task4 开工，不替代 [Task4 权威计划](../plans/2026-11-08-local-vault.md#task-4一次性接入完整收发历史锁定与-ui) 和 [保险库设计](../specs/2026-11-07-local-vault-design.md)。本次仅新增本文，未改生产源码或测试、未启停服务/窗口/设备、未执行测试或提交。

Codebase-memory 的 search/schema 均返回 `Transport closed`，随后按已知边界读取当前源码并追踪引用；已读 Claude 项目记忆。下列是现状和需要闭合的接续，不是已实现结果。shared 领域路径省略 `packages/shared/src/` 前缀，UI/宿主按包名标明；完整范围仍以权威计划为准。

## 1. 完整组范围及当前断点

Task4 必须作为“受保护持久化 → 原子收发 → 生命周期 → UI/四语/夹具”的完整组交付，不能先切一半 IO 后让旧发送链上线。

| 边界与当前调用方                                                                                                                                  | 当前事实                                                                                                                                   | 本组必须达到的行为                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `localdb/{db,session,types,messages,conversations,outbox,media,index}.ts` → 三个 LocalSync/outboxSync、`localStoreLifecycle`、`api/files`、下载层 | 裸 `IDBDatabase`，`localDb()===null` 被视为可静默跳过；open 仍有失败删库重建路径                                                           | 业务 IO 首参统一 ready `VaultContext`，认证后返回原业务行，写返回可等待 Promise。只保留旧源读取，不让新业务续写 L1；移除自动删库与明文降级                            |
| `crypto/{keyStore,e2eeManager,keyBackup}.ts` → `messageStore`、`useChatBootstrap`、三个 E2EE UI、shared 导出                                      | keyStore 同步 localStorage；encryptFor 先保存 session，首头在 `pendingHeaders`；decryptFrom 先消费 OTK；备份恢复多次独立写                 | key IO 异步；工作副本计算；session/首头/draft/精确 payload/预览同事务。接收先去重，认证成功后一次提交 OTK/session/message/水位。保留协议与备份 v1 参数                |
| `store/messageStore.ts` → `outboxSync.ts` → `localdb/outbox.ts`                                                                                   | `sendWithOutbox` 入队不可等待，随后立即发送；文本无可靠明文草稿；图片/文件/语音先写旧 appdata；视频/贴纸也走发送路径；ACK 落库与清文件分离 | 全部消息类型准备成功才发送；相同 clientMsgId 复用已存帧；ACK 同事务结算正文、队列、预览与 cleanup 意图；失败不能声称重启可恢复                                        |
| `store/{messageLocalSync,conversationLocalSync,messageStore,conversationStore}.ts` 与 `api/chat.ts`                                               | 持久化/水合吞异常；loadHistory/loadMore/seek/reconcile、重连 replay 均能覆盖已有行；type7 映射为翻译占位；清空、撤回、成员移除各有路径     | 共用身份匹配与结构化可用性合并；撤销控制先于保留正文；watermark/预览来源/消息提交一致。正文与媒体关联先认证，仍被其他消息引用的块不能删                               |
| `ws/chatSocket.ts` ↔ `hooks/useChatBootstrap.ts`                                                                                                  | `FrameHandler` 只声明 void，接收同步派发；内存 `queue` 和磁盘 outbox 两套补发；onopen、重连、前台事件各自启动工作                          | 可等待的有界 FIFO（256），pong/认证吊销即时处理；逐帧捕获 connection sessionId 和 vault ctx。存储失败/溢出停止推进并对账；message.send 只有受保护 outbox 一个重发来源 |
| `api/files.ts`、`download/{downloadStore,fileSink}.ts`、原生 `fileSink.ts`                                                                        | media 仍读 `buf`；下载完成记录/路径/SHA/文件快照直接 meta；Blob/sign/inflight 缓存只暴露测试清理入口                                       | 接 manifest 与密封 meta；锁定清 URL、签名缓存并使迟到 Promise 无法回填；原生待发块改走 vault storage。用户已下载文件与独立下载目录授权保留                            |
| `store/{localStoreLifecycle,resetStores,authStore}.ts`、`useChatBootstrap`、宿主 retirement                                                       | 清理订阅装在 wireSocket，Mock 分支甚至不装；resetChatStores 同时清内存与删库；认证 retirement 不改变 Zustand auth 状态                     | VaultGate 之前幂等安装生命周期；拆清内存与合法旧 session 内容清理；必须观察私有 retired 路径，不能只订阅 auth 的 true→false                                           |
| `ui/layout/MainLayout`、`settings/SettingsScreen`、`e2ee/{E2EESection,E2EEIndicator,SafetyNumberDialog}`；Web/Desktop main/App、搜索/通话宿主     | MainLayout 在 render 中无条件调用 bootstrap；E2EE 开关/会话状态同步查询；桌面 App 的开窗 hook 在 MainLayout 外                             | 外壳保留标题栏/退出，ready 子树才挂 bootstrap/Outlet/正文；E2EE 状态由已解锁快照派生。外层开窗与迟到导航也检查 vault readiness/session                                |

直接引用检查还覆盖：`reconcileOnForeground`、`resetStores`、全部附件 retry/ACK、下载取消/恢复、`SearchWindowHost`、`useCallSocket`、shared/UI index。`browserDirectory.ts` 仅复用 reqDone/txDone 并维护独立授权库，是明确 capability 例外；不能随锁定删除用户授权。`clearAllKeys` 当前没有生产调用，仅移除危险的未用导出；不增加清身份按钮。`myIdentityPublicKey`、`replenishOneTimeKeys` 仍在导出面，异步签名与测试也要纳入，不能漏在旧 userId IO 上。

## 2. Task3 → Task4 数据交接

| 已迁入的受保护值                                                                                              | 需要的读取/写回约定                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keys.identity` 为旧 StoredIdentity JSON，`keys.session:<peer>` 为 SerializedSession，`keys.enabled` 为布尔值 | 复用原序列化并严格校验，统一异步加载。missing 与坏内容/locked/unavailable 分开；初始化只在真正 missing 时生成                                                                                                                                                    |
| 消息行顶层 `protectionOrigin:"legacy-unknown"`，原 `dto` 未改形                                               | 当前 `chatMessageOf` 只返回 row.dto，会丢顶层标记。统一转换到本地 `transport:"legacy-unknown"` 并在后续落盘保留；不把它当网络字段                                                                                                                                |
| 普通消息/会话的 `dto`                                                                                         | 以实际生产写者为准：`localRowOf` 写 ChatMessage，`persistConversationList` 写 Conversation；types 注释及部分 Task3 夹具则称/使用网络 DTO。不得一律二次 mapMessage/mapConversation，也不得只强转未知形状；先用生产序列化夹具锁定适配，再覆盖明确支持的旧 DTO 形状 |
| `media` 去掉 `buf`，增加完整 `manifest`；`outbox` 可能有顶层 `vaultFile`                                      | media 通过 readVaultFile 认证全部块后重建 Blob。附件重试按密封 outbox 的 manifest，不能再拼 `clientMsgId-文件名` 读明文；restoreOutbox 不得在只提取 draft 时丢文件引用。MIME 位于 `draft.uploadMimeType`                                                         |
| `meta[legacy-meta:SHA256(原key)]` 的值仍是原 `{key,value}`                                                    | 做一个受保护 meta 访问层：认证旧 key 与值、保留原下载记录/SHA 候选；当前 `download:<API_BASE>:` 前缀扫描不能直接找到迁入行。已知 key 可摘要定位，批量恢复需分页认证后按原 key 分类，不能另建明文索引                                                             |
| 下载元数据内的旧 `scope`、`{capability:ref}` 和 `{legacyFileHandle:true}`                                     | 旧 scope 含旧 L1 库名，不能直接与新库名比较后丢记录。只能基于已认领且认证的迁移来源适配作用域。目录引用解析 capabilities；file 占位不是 FileSystemFileHandle，不能传给 isSameEntry。重取文件后核对版本/必要摘要；无法证明是自己的原产物时保留文件                |
| `legacyArchive`、迁移 journal、原生 quarantine                                                                | 不进入聊天查询；普通登出保留正式档案。临时恢复文件与 helper 的收尾由 Task3 协议管理，Task4 不另扫目录/清全 vaultChunks。恢复进入 migrating，报告 complete 且 runtime ready 才水合                                                                                |

新消息的 `transport=e2ee|plain` 和 `availability=decrypted|unavailable` 从结构化网络/认证结果产生；type7 原载荷送同一接收入口。按 messageId + conversationId + seq + sender 匹配后，服务器不可用占位不能覆盖已有可读正文。旧文本无法可靠推断 E2EE 来源或是否曾是占位，禁止匹配任意语言提示字符串作判断。清空水位、撤回、成员移除先执行；不同 last_seq 不能借上一条可读正文补新预览。只保存本地窗口内已可读内容，不扩大 500 条保留或已消费历史的恢复承诺。

## 3. vaultStore 的最小状态发布

当前 runtime 无 subscribe/BroadcastChannel；`getVaultSnapshot()` 每次返回新对象，状态写点分布于 invalidate、preparing、密码缺失、解锁结果、异常和 `publishMigrationPhase`。只在 UI 的 await 结束后手动 setState 会漏掉同步失效、迁移结果及别处触发的锁定。

建议最小接续：

1. 在 runtime 内集中一个 `publishSnapshot` 与 listener Set，增加同步 subscribe（返回退订），替换上述全部状态写点。先撤销 handle/epoch，再通知 locked；迟到 KDF/迁移结果仍走既有 generation 检查。通知只含现有 VaultSnapshot，不含 master/DB/DTO。
2. vaultStore 只镜像 runtime 快照并保存 UI 的 busy、来源选择和一次操作编号；不能独立判 ready。可由回调写入 Zustand，避免直接将“每次新对象”的 getter交给 useSyncExternalStore。UI busy 不混入持久 lifecycle。
3. 业务 currentVault、store、prepareLegacyMigration 必须使用同一默认 runtime。当前默认实例私有、prepareLegacyMigration 又收完整 runtime；最小做法是内部导出该实例或等价窄适配供 store 使用，不在 store 再 create 一个实例。测试仍可显式创建独立 runtime。
4. 本地订阅不等于跨标签通知。锁定/退休只广播 scope/epoch/状态信号；接收方先阻断本地工作并认证持久 lifecycle，再关闭过期本地上下文。信号不能解锁或装入新账号；前台恢复也核查，后台不自动锁。无通知 API 时仍靠持久 fence 保证写安全，不能把它说成已清除另一页的可见正文。

## 4. 来源动作与安装顺序

| 来源状态                                             | 产品动作与限制                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 无旧源                                               | 正常设置 Web 本地密码/原生系统解锁；不得创建第二个 runtime                                                                                |
| 可验证或待认领的 L1/E2EE                             | 显示来源类型、数量和归属；待认领必须明确确认当前服务器导入，或选择加密封存。先关闭旧写者、claim，再建/解锁 master；不凭 userId 推断服务器 |
| 已被其他目标认领/归属冲突                            | 保留两边，阻止完成；不覆盖 claim 或清源                                                                                                   |
| API CacheStorage                                     | 只允许“加密封存，不导入聊天”；必须安装真实页面/SW 握手，全部受控页面通过后才准备/最终 ready                                               |
| 原生 outbox                                          | 确认应用旧副本处理范围；匹配已验证 draft 才关联账号，其余用独立应用 quarantine。不能扫描 downloads 或把未知文件直接认作当前账号           |
| 坏身份/密文、配额不足、系统 key 不可用、部分清理失败 | 保留原材料与 checkpoint，显示类型化失败/可重试状态；封存坏身份仍是 corrupt，不能标完成或生成替代身份                                      |

Web：polyfills → 安装 legacyApiCache/页面握手与共享生命周期 → MSW（仅拦 API，不能绕 gate）→ createRoot → 认证后 inspect → 用户动作 → prepare/migrate 或正常 unlock → ready 子树。页面握手在 gate 之外安装，否则待解锁页面彼此不响应。生产 SW 控制器与 API 缓存保护沿用 Task3；开发 MSW 的控制器兼容必须有专门测试，不把 Mock 当保护完成的豁免。

Desktop/Android main：保留既有 `installSessionRetirement`/FileSink → `installNativeVault` + `setLegacyNativeFiles(nativeLegacyFiles)` → 共享生命周期 → createRoot → 同一 gate 流程。原生 `openVaultSession` 可以直接建首个 master，因此有旧源时不能用它先“探测状态”再做 claim。非 Tauri 浏览器运行 desktop SPA 应明确走 Web 保护分支，并安装对应旧缓存源；不能静默变成无 provider 的已保护状态。

所有辅助窗同 bundle，但不能安装/调用 main 的 master 能力或启动 vault/chat bootstrap。搜索保持 REST 只读、无 key/IDB/WS；通话只保留信令/媒体职责。`App.tsx` 的 useSearchWindow/useCallWindow 在 MainLayout 外，必须有 ready 条件和迟到操作检查。

## 5. 锁定与跨窗退休

- 手动锁定：先说明会结束通话/关闭搜索；同步使 runtime 失效、停 WS/补发并清 chat/E2EE/URL/下载内存，再异步提升锁 epoch。保留磁盘与身份；不清 auth，不因切后台自动执行。
- 主动退出/真实 clearSession：捕获 `prev.sessionId ?? prev.accessToken` 和旧 ctx；同步失效，再 endVaultSession 清旧内容。新登录先完成自己的生命周期 CAS 才水合；迟到 ACK、上传/下载、块写、清理只持捕获 ctx/generation，不读取“最新账号”补全旧操作。
- 认证 ownsSession 检测到共享凭据更换时会 `retired=true`，断 WS 并调用宿主回调，但 auth state 保持不变。需要在 authStore 增加最小退休通知/组合点供生命周期释放内存，不能只观察 auth 订阅，更不能 clearSession 导致删新账号。保留 main reload、call 的 `NativeRTCPeerConnection.closeAll()` 后关窗、其他窗关闭的现有宿主动作；不覆盖 setSessionRetirementHandler。
- 当前 search 导航只校验 userId，开窗失效订阅也只比较 userId。同账号重新登录、锁定后再解锁都要拒绝旧窗口/旧队列导航：至少绑定 sessionId 和 vault 投影/锁 epoch。不得向子窗发送 master/消息正文；原生权限依然由 Rust main-only 拒绝。
- `resetChatStores` 拆出的 clearChatMemory 需要覆盖现有资料 profiles、各 store、ringtone/RTC、下载以及 `downloadCache/signInflight/objectUrlInflight/blobUrls`。只 clear Map 不够，迟到签名/读块任务还必须核对 generation 后才能发布 URL。

## 6. 整组验收与交付边界

实施按权威计划的接口执行，不在此重写 11 步。新增 atomicMessaging/history/lifecycle 与 VaultGate 用例先锁定不可逆边界，再一次性更新下列调用方测试；所有前端命令保持 `LANG=C.UTF-8`。

| 已有回归入口                                                                                                                              | 要补的断言                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| shared `localdb.*`、`messageLocalSync`、`conversationLocalSync`、`messageReconcile`、`messageReplay`、`foregroundReconcile`               | 真实受保护 IO，坏行不是空数组；迁入生产 ChatMessage/Conversation 的实际形状、顶层来源标记与密封 meta 可读；撤销与历史占位优先级                         |
| `e2ee`、`keyBackup`、`outboxSync`、`fileOutboxRecovery`、`messageStore`、`chatSocket`                                                     | 首帧重启复用，两个标签不同意图、重复接收只推进一次，坏首帧/abort 不消费 OTK，commit 失败零发送，ACK 各时序，FIFO 溢出；OTK attempted 状态与备份冲突保护 |
| `mediaCache`、download 下 `downloadPersistence/browserFileSink/fileSink/browserDirectory/downloadStore`，desktop `fileSink`               | manifest/vaultFile 恢复、旧 scope/capability 转换，撤销共享媒体保留，取消/锁定后迟到任务无保存/回填；用户下载不删                                       |
| `resetStores`、`authSessionGuard`、`authSessionRetirement`、desktop `sessionRetirement/callSessionRetirement`                             | gate 之前的退休观察、同账号新 session、跨账号/服务器哨兵、宿主回调组合、同步 UI 遮蔽与不清新数据                                                        |
| UI `MainLayout/SettingsScreen`、palette `SearchWindowHost`；desktop `searchNavigation/searchWindow/searchWindowPage/searchPageRoute/tray` | 未 ready 不跑正文请求与开窗，旧搜索拒绝；E2EE 三组件未检出独立测试，需新增异步状态/错误覆盖                                                             |
| Web `fixtures/auth.fixture.ts` 及 login/logout/下载/其余已登录用例                                                                        | 现 fixture 无 sessionId 且 setAuth 直接期待聊天；新增稳定 sessionId，走真实 VaultGate 设置/解锁测试口令。另保留只 seedAuth 的锁定测试；不加生产旁路     |

MSW 当前主 handlers 未检出 E2EE endpoints：补 keys/prekey-count/prekey-bundle/backup 的正常、无数据、500、延迟；现 `api/e2ee.ts` 已仅把确切 404 当缺失，保留该边界。四语补齐 vault/E2EE错误与保留策略文案；原生 provider 错误单列 fake，不用网络 Mock 冒充系统服务。

整组门禁仍是新增专项 → shared/UI/desktop 全量 → 全 workspace typecheck/i18n → Web E2E，并复查所有旧 IO/调用方/导出无旁路。Task3 的 191/29/7/4 通过数不代表 Task4 通过；本文件没有新测试结果。待主线程确认 Task3 复审和本轮 UI 修订提交后再放行实施，完整组通过后才提交并进入 Task5 真实平台验收。
