# 消息与贴纸一致性：实施前审计

日期：2026-11-15。状态：只读源码审计完成，设计及计划待主线程 review；不是功能验收报告。

配套：[最小设计](../specs/2026-11-15-message-sticker-consistency-design.md)、[执行计划](../plans/2026-11-15-message-sticker-consistency.md)。

## 1. 范围、取证与限制

- 依据：根目录 AGENTS、Claude 项目 memory、[总计划](../plans/2026-11-07-data-and-media-hardening.md)、[总设计](../specs/2026-11-07-data-and-media-hardening-design.md)、MASTER_PLAN 债表，以及 11 月 7 日认证与消息审计。旧审计只作为查找线索，结论重新落到源码。
- 第 5 组包含编辑 CAS、视频转发、相册坏行、贴纸分页及数量事务、长文本、群最小已读水位；同一调用链的低等级问题一并核查。不加入录制、转码、付费贴纸、DIY、商城搜索、相册筛选、服务端编辑 E2EE 等产品能力。
- 本轮唯一写入是本审计及上方两份新文档。未改其它文档、生产代码、记忆或依赖；未执行 Git、构建、业务测试、数据库请求、服务启停、浏览器或设备操作。
- codebase-memory 的 `list_projects` 本轮成功，但只返回 yuanai；针对元聊的 `search_graph` 返回 `project not found or not indexed`。不是本轮复现了 `Transport closed`。因此无法取得元聊调用图；按授权改用定向 `rg` 搜索定义/调用者，再按行读取文件。未建索引，以免超出唯一写范围。
- 审计对象是并行主线程的共享工作树，不是已冻结的提交。没有用 Git 读取或推定提交身份。行号是本轮读取位置；实施前必须复核主线程新改动，尤其头像同步触及的契约、bootstrap 和 Store。
- 下文“证实”表示源码控制流或夹具已读到；不表示 SQL、竞争、真实媒体或设备已运行通过。文末记录静态检查，不挪用旧测试数字。

## 2. 总览

| 项目           | 当前源码结论                                                     | 最小处理                                           |
| -------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| CAS 与编辑投影 | 已有条件更新和历史事务；多连接证据不足，客户端另有无条件降版路径 | 保留 CAS 算法，补竞争测试及消费端版本/撤回闸门     |
| 视频转发       | 可落库，但视频被实时组帧显式排除                                 | 补现有视频内容映射；同时覆盖来源清空和部分成功出口 |
| 相册           | 原始行 LIMIT 后跳坏行，再用有效条数猜续页                        | 服务端有效条目 lookahead；修复消费端失败续页       |
| 贴纸分页       | 已有分页接口，时间戳并不唯一；面板仍全量消费                     | 稳定复合游标、保留旧顺序、接入现有分页 API         |
| 数量           | 发布 20、包内 500、个人收藏 500 都有事务外计数窗口               | 所属行锁内计数与写入，保留收藏去重和原错误码       |
| 长文本         | 后端拒绝，但 REST/WS 不易区分原因；输入区先清空普通发送          | 4000 码点前置校验及稳定错误标识，不截断草稿        |
| 群已读         | 单人回执先改全群气泡；未来 seq 可入库，自己旧回执也可覆盖状态    | 权威水位、接收者视角聚合、快照顺序及成员变化回归   |

## 3. 编辑 CAS 已有事务，消费侧仍可降版

### 3.1 已核实调用链

`PATCH /api/v1/messages/:id` → `MessageHandler.Edit` → `MessageService.Edit` → `MessageRepository.EditWithHistory` → 成功后 `message.edited` → bootstrap / message Store；重载另走 REST 历史和编辑历史。

- `server/internal/service/message_edit.go:75`：本人、类型、状态、5 分钟、20 次、正文差异等检查；134 行传入读到的 `EditCount`。CAS 未命中映射为 `ErrEditNoChange`，不是自动覆盖重试。
- `server/internal/repository/message_repo.go:240`：同一事务先用 ID、normal 状态和预期编辑次数更新，再写旧正文历史；CAS 未命中回滚。历史写失败也应回滚正文。
- `server/internal/database/migrations/017_message_edit.sql:1`：历史版本有 `(message_id, version)` 唯一索引。不要把它替换成应用层互斥锁。
- `server/internal/repository/message_edit_repo_test.go:112` 只顺序调用旧计数；`server/internal/service/message_edit_test.go:28` 的 `newEditFixture` 用事务句柄，不能直接拿它证明多连接竞争。
- `server/internal/handler/message_edit_test.go:18` 的 `captureDispatcher` 是无锁 slice 记录器，只适合这里的顺序组帧测试，不能直接用于并发 HTTP 收集。
- `packages/shared/src/store/messageStore.ts:1065` 的 `applyEdited` 无条件替换正文和 editCount，不比较已有版本，也不排除已撤回消息。`packages/shared/src/hooks/useChatBootstrap.ts:317` 又无条件用帧正文更新最后消息预览；只修气泡 reducer 会留下旧预览。
- `packages/shared/src/store/messageLocalSync.ts:223` 的 `replayEdit` 先读后写，既无版本比较，也不是一个 IDB 读写事务。`packages/shared/src/localdb/messages.ts:74` 的读取与 28 行的覆盖写入分属两个事务；存在“读到旧行 → 撤回删除 → 编辑把旧行写回”的静态交错窗口，未运行复现。
- `messageStore.ts:396/424/465` 的定位、首屏历史、续页在请求结束后直接替换或拼接；`messageLocalSync.ts:105/167` 的历史投影和补齐也会覆盖落盘。新编辑/撤回与旧 REST 页竞争时，仅给 WS reducer 加判断仍不完整。REST 客户端已有登录身份校验，但本地水合及请求后的 Store/IDB 操作还需检查归属和请求代次，不能把这些混同为“REST 完全没有账号保护”。

### 3.2 必须补的证据

仓储测试让 N 个连接使用同一个预期计数：恰一成功，正文与赢家一致、计数增一、历史恰一行。服务测试让 N 个调用提交同一新正文：恰一成功，其余 `ErrEditNoChange`；不能让不同正文的调用也强制“只能成功一次”，后到者读到新版本后再次合法编辑是现有语义。

另测历史插入故障回滚、撤回/软删竞争不复活消息、不同消息不被全局锁串行化、失败不发编辑帧。撤回竞争可以在服务预检查或 CAS 两处失败，不武断要求所有失败都是同一种错误。测试只读回结构化 JSON 字段，不比较 JSONB 原始空白。

真实 HTTP/WS 出口还需验证两个同账号连接同时编辑、另一个账号收到最终版本；重复/乱序帧不把正文退回旧版本，重载与编辑历史一致。本人之外编辑应拒绝；历史仍受成员和清空水位限制。以上均未执行。

消费端最小闭环：只接纳更高 editCount；撤回是终态；气泡与预览使用同一接纳结果。落盘版本比较与修改必须在同一 IDB 事务，编辑不得新建已删除行。历史请求按会话变更代次失效，旧页若覆盖期间收到的编辑/撤回则丢弃并以原游标重取；尚未在内存中的消息也不能漏掉失效通知。新消息、待发条目、去重与当前已读状态在合并时保留。已有 `messageEdit.test.ts`、`messageReplay.test.ts`、`messageLocalSync.test.ts` 提供扩展位置，不另造离线事件系统。

底层 CAS 暂无已证实的丢更新，优先只补测试；这不等于整个编辑能力只缺测试。IDB 读写属于第 2 组共享边界，实施前交接其最新封装，不绕过保险库或同时改同一文件。

## 4. 视频转发：缺实时投影，另有两条同路径边界

### 4.1 根因及触达

- `server/internal/service/message_service.go:332` 的 `Forward` 允许视频，逐目标调用 `SendContent` 复制原始 content，返回已成功的结果。
- `server/internal/handler/forward.go:126` 的 `contentPayloadFromMessage` 没有 video 分支；96 行转换失败即跳推送。不是缺少视频消息类型，也不是客户端完全不会渲染视频。
- `server/internal/model/message.go:91` 的 `MessageContentVideo` 已是正确落库形状，包含 key、thumb_key、name、size、duration、width、height。不要误用带遗留 URL 字段的 image/file model。
- `server/internal/ws/protocol.go:274` 已有视频字段；`packages/shared/src/hooks/useChatBootstrap.ts:158`、199 行已有视频接收映射；REST 映射已有视频覆盖，见 `packages/shared/src/__tests__/chatApi.test.ts:580`。
- `server/internal/handler/forward_content_test.go:75` 仍明确断言 video 不可重建，必须改这个旧负例，而不只加一个新正例。
- REST 客户端是 `packages/shared/src/api/chat.ts:855` 的 `forwardMessage`，唯一 UI 发送点是 `packages/ui/src/chat/ForwardModal.tsx:77`；路由在 `server/internal/router/router.go:422`。管理后台的同名函数不是此调用链。

### 4.2 不能遗漏的边界

1. **清空后转发**：来源目前只做 `IsMember`，未比较来源 seq 与调用者的 `ClearedBeforeSeq`；与 `GetHistory` 的来源可见性不一致。已核实静态窗口，不代表已向真实服务器尝试。最小修复是复用成员读取，已清空来源不再复制到新会话获得新引用。
2. **部分成功无推送**：service 的循环中途失败会返回先前已落库的 results 和 error；handler 在处理 results 前就返回 error。因此即使补 video case，也会遗漏这些已提交目标。必须先对实际成功结果投递，再保留既有失败响应；不把转发改成跨会话总事务，不新增批量幂等协议。
3. **对象授权**：`server/internal/repository/object_acl_repo.go:47` 从当前可见消息的 key / thumb_key 判断许可。转发后目标引用独立存在，来源后来撤回不能同步删掉共用字节；目标也撤回且没有其它可见引用后，新签名才应拒绝。已有有效预签名 URL 的剩余 TTL 不会被即时追回。

验收必须比较成功目标的数据库 ID/seq/content 与接收帧，覆盖正常视频、缺可选封面、坏形状、空 key、system/E2EE 拒绝、非成员/已清空来源、目标拉黑导致的部分成功。视频播放需真实对象与新签名；静音 WAV mock 不能证明视频有画面。

## 5. 相册：分页断在“原始行”和“有效条目”的交界

### 5.1 已核实链路

`GET /api/v1/conversations/:id/media` → `MessageHandler.Media` → `MessageService.GetMedia` → `MessageRepository.ListMedia` → shared `fetchConversationMedia` → `ConversationMediaView`。

- `server/internal/repository/message_repo.go:181`：按 seq 降序 LIMIT，过滤软删、撤回、类型和清空水位。
- `server/internal/service/message_service.go:508`：只取一次原始页，反序列化失败后跳过。`[]` 会被跳过；`null`、`{}`、非字符串 key 尚可能产出不可用的空 key 条目，不能把“所有坏 content 都已过滤”当事实。
- `server/internal/handler/message.go:140`：以过滤后 `len(items) == limit` 猜 `has_more`，原始满页混坏行会提前宣告结束。
- `server/internal/service/message_media_test.go:207` 已有合法 JSONB `[]` 夹具，但没有证明“首批全坏、后面仍有正常条目”可继续到达。
- `packages/shared/src/api/chat.ts:698` 返回 `{items, hasMore}`；`packages/ui/src/chat/ConversationMediaView.tsx:365` 的下一页游标只来自有效条目。仅改 handler 的布尔值无法解决首批全坏、游标仍为 Infinity 的问题。
- 同一视图 524 行在续页失败时把已有页整个换成错误面板，529 行重试从 0 开始，而旧最小 seq 未在此复位；这会使重试后再次续页跳段。372 行已有请求序号，可复用，不新建分页 Store。

### 5.2 最小修复与验证出口

服务层逐批按最后一条**原始行**的 seq 继续扫，累计到 limit+1 个有非空字符串 key 的可用条目，或真正耗尽原始行。可选元数据缺失不应让主对象可用的视频整条消失。返回有效页和准确 hasMore；HTTP 仍为 `{items,has_more}`，下一页仍传最后返回条目的 seq，lookahead 行不能被永久吞掉。

每批查询与内存页都有上界，遵守请求取消；查询失败不能伪装成最后一页。连续坏行会增加查询次数，这是待测耗时，不通过扫描固定次数后谎报“没有更多”来缩短耗时。

消费端区分首屏失败与页尾失败，页尾保留已加载行、重试相同 cursor；切类型、换会话、关视图或换账号后，旧成功和旧失败都不能覆盖新状态。请求序号只是局部失效机制，不能代替 API 的登录归属检查。

必须覆盖混坏页、整批全坏后有好行、全坏到底、恰好 limit 条、limit+1、末页不足、连续两页无漏无重，以及撤回/软删/清空/非成员。真实多账号查看相同会话时，清空者与未清空者结果应不同；媒体打开仍经过对象 ACL。

## 6. 贴纸稳定分页：接口已存在，排序和消费尚未闭环

### 6.1 确认的问题与调用者

- `server/internal/repository/sticker_repo.go:162` 的 `ListVisible`：全量按 `sort ASC, created_at ASC`，分页却只按 `created_at ASC`，续页只用 `created_at > cursor`。直接让面板使用当前分页接口会同时引入排序变化与同时间戳漏包。
- `server/internal/service/sticker_service.go:307` 的 `ListPacks` 已有 limit+1、批量取包内贴纸和 `next_cursor`；不是从零实现分页。`server/internal/handler/sticker.go:150` 保留缺省全量的兼容入口。
- `server/internal/service/sticker_pack_service_test.go:746` 故意让各包相差一分钟，并把游标解析为 RFC3339；稳定游标修复必须更新该假设并新增同微秒碰撞夹具。
- `packages/shared/src/api/stickers.ts:196` 已有 `listStickerPacksPaged`；`packages/ui/src/chat/EmojiPicker.tsx:111` 仍调用全量 wrapper，188 行把所有包展开为一个网格。面板有显式四态和固定格子骨架，缺续页状态及请求失效控制。
- `packages/shared/src/mocks/handlers.ts:1250` 同样只按时间比较游标，不能让真实接口改完后 mock 继续使用旧协议。

同根旁支也已核实，应随本组稳定分页完整收口，而非宣称只改一个接口就解决“贴纸稳定分页”：

| 既有入口 | 相同缺口                                                                                               | 消费边界                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| 商城     | `ListMarket` 在 `sticker_repo.go:205` 用时间戳倒序和严格小于；“时间戳全局唯一”的注释没有数据库约束支持 | `StickerService.Market`、shared `listMarketPacks` 和 `StickerMarketView` 已透传 nextCursor，无须新增产品页面    |
| 个人收藏 | `ListMine` 在 `sticker_repo.go:142` 也只有时间戳游标                                                   | 默认页大小与收藏上限都是 500；`listMyStickers` 见 `api/stickers.ts:161`，遇 has_more 只告警，历史越额可能被截短 |

个人收藏的生产调用者是 EmojiPicker、`packages/ui/src/stickers/StickerPublishView.tsx:67`、`packages/ui/src/stickers/StickerPackEditView.tsx:56`；不是展示纯 props 的 StickerSourcePicker。管理端 `apps/admin/src/api.ts` 的同名 `listStickerPacks` 是独立分页接口，本组不改它。

### 6.2 最小契约方向

新游标带版本、入口类别和完整排序键：可见包 `(sort, created_at, id)` 升序；商城和收藏 `(created_at, id)` 降序。时间采用数据库回读精度，ID 作唯一兜底。游标独立携带定位值，锚点行被删也不必回查它；每次请求仍重新应用当前账号的可见性条件。

无参数全量入口保留；旧时间游标明确走原有时间顺序的兼容分支，不在续页中悄悄切到 sort 顺序。旧游标无法补回它已经丢掉的同时间戳边界，稳定保证属于新游标链，必须如实说明。商城与收藏也保留旧参数名；收藏响应可追加 `next_cursor`，不删除 `has_more`。

面板分页沿用当前网格，首屏/页尾错误分开，空包占了一页但无图片时仍能继续加载。为短内容提供可达的“加载更多”，不能只等不存在的滚动事件。收藏 wrapper 保持返回数组，必要时消费后续新游标，避免存量越额条目被静默藏掉；缺游标却声称 has_more 应报结构错误，不能无限循环或伪称完整。

已有全部贴纸、商城排序和发送权限不改：可见包可保留下架/打标包，但发送仍由服务端拒绝，这是现有不同操作的边界。新页失败重试、切 tab、卸载、换服务器/账号的迟到响应必须隔离。

## 7. 贴纸数量事务：三个计数窗口，不能只锁一个 INSERT

- `server/internal/service/sticker_service.go:739` 在事务外检查已发布数，随后 `PublishPack` 只保证包与内容一起落库；并发可越过 20 包。
- 同文件 823 行 `AddPackSticker` 在事务外计数，随后 `server/internal/repository/sticker_repo.go:328` 单独插入；并发可越过 500 张。
- 同文件 183 行个人收藏 `Add` 也先计数再 `AddOwned`。`sticker_repo.go:28` 的冲突去重仅约束同 owner/hash，不约束不同 hash 的总数；它还支撑“默认一页可装全收藏”的假设，应一并修复。
- 实际常量见 `sticker_service.go:37`；handler 收藏分页注释仍写 100/200，不能拿它当实际限制。发布超限是 HTTP 400 / code 4003，包内和收藏超限是 HTTP 409 / code 409，见两个 sticker handler。

最小机制：发布与收藏锁当前 owner 的真实用户行，包内追加锁目标包行；计数、所属关系复核、写入使用同一个事务句柄。复用当前 GORM 事务和唯一约束，不引进 Redis 锁、advisory UUID 哈希或全局锁。repo 不反向依赖 service，事务结果由 service 映射成已有错误。

对象存在性、来源归属、尺寸/hash、封面、审核仍要校验；网络检查放在持锁前，锁内再次确认目标尚存在及属于当前账号。保留包内容 owner/pack 互斥约束、包删除级联，以及满额时重复收藏同一 hash 仍成功。失败不得留下空包、部分贴纸或悬空行；不得自动删掉存量超额内容。

真实连接池夹具应分别从 19 包、499 张包内贴纸、499 张收藏起跑，8 个竞争请求只能占用一个剩余额度；收藏同 hash 则都指向同一条已有记录。另测不同 owner/pack 独立完成、并发删包/删除用户、素材无效、批量插入触发既有约束而全量回滚、删除后额度释放。当前没有执行这些验证，也没有查询真实库是否已越额。

## 8. 长文本：校验口径已明确，提示与草稿保护缺闭环

- `server/internal/ws/handler.go:350` 的 text 分支把空文本和超过 4000 rune 合成通用 code 400；`server/internal/service/message_edit.go:83` 已按 rune 拒绝超长。
- `server/internal/handler/message.go:204` 的 `EditBody` 带 `required,max=4000`，超长先被 binding 转成 `invalid text`，到不了 256 行的专门 service 错误分支。
- `packages/ui/src/chat/Composer.tsx:255` 先 trim，再提交并立即清空普通发送；没有上限前置检查。507 行的 Enter 发送没有 IME 合成保护，新增长度提示不能让选字 Enter 触发发送或错误提示。
- `packages/ui/src/chat/ChatWindow.tsx:339` 实际已保留非过期错误下的编辑草稿，只是把 4004 显示为通用编辑错误；不要按其过时的“成功失败都退出”注释重复修已有逻辑。
- `packages/shared/src/hooks/useChatBootstrap.ts:73` 的 `applyErrorFrame` 已能把匹配消息标失败，再分通用错误提示；不是所有错误帧都丢失。`packages/shared/src/api/client.ts:27` 的 `ApiError` 保留 code 和 message，已有条件可识别稳定错误标识。

最小方案是沿用 4000 **Unicode 码点**，在现有 `packages/shared/src/utils/validation.ts` 补一个消息长度检查，在 Composer 的发送/保存共同出口调用。不要用 `textarea.maxLength=4000`，它按 UTF-16 码元处理，会提前挡 emoji。普通发送的 Store 返回消息 ID 合约无需因此改变；UI 校验必须发生在调用 Store、清 mentions/quote 和写 outbox 之前。

REST 移除遮蔽服务错误的长度 binding，保留必填及 JSON 类型检查；使用现有错误信封。设计建议 REST 仍 code 4004、WS 仍 code 400，二者 message 使用拟新增的 `TEXT_TOO_LONG`，无需争抢一个新数字业务码。本轮对 server/packages/contracts 的定向检索未发现此标识；它是提案，不是现有协议。前端先识别标识，再走旧码兜底；错误文本仍不直接展示给用户。

必须测试 3999/4000/4001 码点、中文/emoji/组合字符、粘贴、按钮/Enter/Shift+Enter、IME 选字、发送与编辑、REST/WS 绕过 UI。拒绝时原输入、光标、引用和提及不被截断/拆分；远端失败不把旧草稿强塞进用户刚输入的新文本。四语提示共用同一上限；编辑窗口、次数、审核及 E2EE 边界不变。

## 9. 群已读：需要处理提交顺序，不只是加一个 min 字段

### 9.1 已核实问题

- `server/internal/repository/conversation_repo.go:66`：REST 列表取除接收者自己外的成员最小水位，没有其他成员时为 0。
- `server/internal/service/message_service.go:586` 的 `MarkRead` 只验成员，未拒绝负数或超过会话 last_seq 的水位；`conversation_repo.go:123` 只保证该方法的更新不回退。
- `server/internal/ws/handler.go:510` 把请求的原始 seq 广播，不是数据库实际水位；`ReadReceiptPayload` 在 `protocol.go:337` 只有 conversation_id/user_id/seq。
- `packages/shared/src/hooks/useChatBootstrap.ts:273`：他人回执先无条件 `applyRead`，之后才判断 private 并更新会话 min；群里一人读过就提前显示全员已读。本人回执还无条件把 unread 清零并覆盖 `myLastReadSeq`。
- `packages/shared/src/store/messageStore.ts:1027` 的 `applyRead` 只把 sent 提升为 read，不能纠正成员集合改变后的旧 read；REST 重载则由 `api/chat.ts:443` 的 `mapMessage` 重新计算，造成两条出口不一致。
- `packages/shared/src/store/conversationStore.ts:165` 的列表重拉已有 session 防护，但会整体替换会话数组。较旧 REST 响应仍可能覆盖较新的同账号 WS 已读状态，不能把账号防护误当成事件版本防护。
- `messageStore.ts:396/424/465` 在定位、首屏历史和续页请求开始前传入当前 min，`api/chat.ts:595` 在响应后仍用这个旧值映射；请求期间收到新回执后，历史响应又能覆盖气泡状态。`fetchMessagesAfter` 的补齐甚至默认 min=0，最终合并必须按当前有效读快照重算。

### 9.2 所有水位写入与成员变化

`server/internal/service/conversation_experience.go:23` 的 `ClearHistory` 是另一条水位写入口：先读取会话 last_seq，再直接赋给 last_read_seq。并发新已读先提交时，这次较晚清空可能把 read 水位写回较小值；其 handler 在 `server/internal/handler/conversation_experience.go:87` 也未推回执。只改 MarkRead 不够，清空必须保留更大已读值，成功后复用权威快照同步。

同一读路径还会无条件清 `mention_unread`（`conversation_repo.go:123`），所以“本人部分回执不抹掉后续提及”不能只修前端后再信任 REST。另一个写者是 `message_service.go:277`：消息提交后才调用 `SetMentionUnread`，后者不比较该消息 seq；迟到打标可重新点亮已读提及。最小处理是锁当前成员行后重新读取、单调更新并按未读区间核算提及；打标只作用于该消息仍未读的成员。同步修改唯一生产调用点并回归发送幂等，不另建未读计数系统。锁后查询要是新语句，不能把锁前的快照拿来清除刚到的提及。

`server/internal/service/conversation_manage.go:199` 的邀请在事务中写成员并追加系统消息，新成员初始 read 使用邀请前的 seq；踢人和退群也在事务中修改成员并追加系统消息。相对某接收者的 min 在集合改变后可能下降，尤其仅剩本人时应回到 0，不能永远取 max。建群和接受好友申请的初始推进还有独立写点，已定位于 `conversation_service.go:415`、`contact_service.go:305`，应保持其既有初始化语义。

### 9.3 设计需要明确的并发条件

1. 读进度校验及写入先完成提交，再读取一次含成员水位和会话 last_seq 的一致快照。**不能让两个独立事务都在提交前计算 min**：B、C 同时已读时彼此尚不可见，两帧都可能带旧 min，之后再无事件纠正。
2. 回执按接收用户定制 min，同用户多个连接收到相同视角。seq 保持“读者实际水位”，不能改成全群 min。
3. 拟在 read 帧尾部追加 `others_min_read_seq` 与 `read_state_seq` 两个可选整数指针；后者是快照的会话 last_seq，不是读者水位，也不是新建数据库版本列。用它区分成员集合改变前后的快照，同一快照序号内再做单调合并。
4. REST 已有 last_seq，可作为同样的快照序号；成员变化的现有通知触发权威重拉。客户端独立记录已接纳读快照的序号，不能直接拿被新消息推进过的列表 lastSeq 冒充它。更旧帧/响应不能覆盖较新快照，新集合的权威 min 可以下调并重算已加载的 sent/read 气泡。成员通知目前只更新列表字段（`useChatBootstrap.ts:397`），重拉和期间的失效保护是待实现内容；通知没有版本时须让在途旧请求失效，重拉完成前保守显示，不能假定它自带 seq。
5. 本人多设备旧 seq 不倒退；只读到部分历史时不能抹掉之后的未读或提及。未知会话、已移出会话、旧登录的迟到帧不创建幽灵状态。
6. 旧帧缺聚合字段时单聊沿用兼容路径，群聊保守等待现有 REST 快照。旧客户端自身的群误判不能靠服务端加字段治好，必须升级客户端。

本轮源码不存在 `read_state_seq`，这是为乱序与成员变化提出的最小兼容扩展，需主线程协议 review；不是待用户选择的新产品能力。若另选方案，必须先证明上述并发条件，不能退回“每帧无条件取 max”。

### 9.4 Golden 与验收缺口

`contracts/server-frames.golden.json` 当前没有 message.read；Go golden 的解码 switch 和 `payloadPrototypes` 也未登记。新增完整样本必须同步三处及 TS 契约测试。Go 字段集测试要求**每个 golden 样本**字段集完整；旧字段缺省兼容用单独的解码/序列化测试验证，不为旧样本放松全局字段集门禁。需验证可选指针的显式 0 不被省略。

三账号 A/B/C 群：A 发消息，B 读后 A 仍 sent，C 读后才 read；A 双连接、不同接收者排除自身、同 seq 多读者并发、重复/乱序、REST 迟到、清空竞争、部分已读与新提及/迟到打标、成员加入/离开/踢出/仅剩本人、负数和未来 seq、移出与换号迟到帧均需覆盖。既有未来水位或越额数据是否存在未查询；实施准入要先只读检查，禁止擅自全库修数据。

## 10. 既有低等级记录与跨组依赖

| 债表旧说法                              | 本轮核查结论                                                                                                | 本组处理                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| handler 测试污染 dev 数据库             | `server/internal/handler/sticker_pack_test.go:26` 已用 `testutil.NewDB`                                     | 不重复建测试框架；真实并发另用连接池                                          |
| 任意未添加/下架包可凭 ID 发贴纸         | `sticker_repo.go:100` 的 `FindSendableInPack`、`sticker_service.go:241` 的 `ResolveSendable` 已限制来源     | 保留官方/已添加、打标/下架、本人收藏的策略回归，不改产品规则                  |
| 我的表情包完全无分页                    | 服务端/shared 已存在，面板未消费且稳定性有缺口                                                              | 按第 6 节修剩余部分                                                           |
| edited_at 两出口时区/精度不同           | `message_edit.go:132` 已 UTC+微秒；`message_repo.go:81` 有回读转换；`message_edit_test.go:381` 已有出口测试 | 只回归，不重写时间方案                                                        |
| demo 语音只得到 SVG                     | `packages/shared/src/mocks/handlers.ts:133` 已返回静音 WAV，视频也暂用 WAV                                  | 旧语音说法过时；视频真实播放仍未被 mock 证明                                  |
| UI 相册测试不是 MSW                     | 当前组件用模块替身，shared 的 stickers/stickerPacks 主要是 fetch 桩                                         | 保留组件隔离测试，新增使用现有 MSW handlers 的四态测试；不把 fetch 桩称为 MSW |
| WS 卸载误报 Sentry                      | `packages/shared/src/ws/chatSocket.ts:582` 已有 unloading 判断，`wsUnloadAbort.test.ts` 已存在              | 只回归；不借此重写重连或遥测                                                  |
| 同 key 下载签名不去重                   | `packages/shared/src/api/files.ts:136` 已有缓存及在途 Promise 去重                                          | 不再新增缓存；账号失效边界见下文                                              |
| 编辑不改 seq、历史无分页、E2EE 不可编辑 | 分别是顺序不变、最多 20 次、服务端无明文的现有边界                                                          | 保留；不以“清债”名义增加新机制                                                |

### 缓存失效是跨组准入项，不可用“已去重”掩盖

`files.ts:140` 的签名缓存只按对象 key/附件名索引，命中时直接返回；`__resetDownloadUrlCache` 与 `__resetObjectUrlInflight` 在 packages/apps 的调用者检索中只有测试，没有生产调用。`packages/shared/src/store/resetStores.ts:14` 清聊天 Store 和下载任务，但不清这两个缓存。

因此“登出 A 后同进程 B 请求相同 key 仍命中 A 的有效签名”这条静态路径存在；没有在真实账号或对象上验证可读结果。API 请求的 session 防护不能保护一个没有发请求的缓存命中。不能声称媒体多账号隔离已经通过。

这属于本地安全/下载组与本组共享的验收前置，先由主线程明确单一写入者：沿用现有缓存失效入口，登录/服务器变化清缓存并失效在途任务，旧请求不得回填，旧 finally 不得删掉新请求记录。还须覆盖 blob URL 释放，不重建一套缓存。对应回归位置是现有 `filesApi.test.ts`、`mediaCache.test.ts`、账号与 reset 测试。主线程若交给本组，须先交接 `files.ts`、`resetStores.ts` 的写权；未交接前只记录，不能并写。此项未解决时，媒体“多账号验收”不得勾选。

## 11. 已核实的验证基础与未执行项

- `server/internal/testutil/db.go:52` 返回一个外层事务；91 行的 `NewPooledDB` 才是多连接池，181 行池上限 8。使用共享起跑屏障及结构化结果回收，不在 goroutine 里调用 Fatal，不在单连接事务上制造“假并发”。
- 此夹具会建独立数据库、运行迁移并清理库，且 bootstrap 会清扫超过 24 小时的同前缀陈库；**运行它不是只读探针**。本轮没有运行。实施时必须与主线程确认数据库测试时段，不能终止其验收链路。
- `server/internal/service/message_send_idempotent_test.go:20` 有可复用的连接池并发模式。`server/internal/router/auth_revocation_test.go:39` 有 `NewPooledDB`、真实 REST/WS listener、真实登录和多连接 fixture；它的 request helper 只解 `data`，新增错误断言还要读取 code，不能误把 HTTP 状态当业务码。
- `packages/shared/src/__tests__/searchApi.test.ts:11` 已用 `setupServer(...handlers)`；无需新增 MSW 依赖。组件层可沿用现有 Testing Library/模块替身，但契约四态必须真的经过 MSW。
- `packages/ui/src/__tests__/ProfileSocketSync.test.tsx:1` 提供真实 bootstrap 分发、替身 WebSocket 和 session 夹具的参照；本组复用测试方式，不并写主线程正在验收的资料同步测试。
- `apps/web/e2e/playwright.config.ts:1` 的标准 E2E 会启动/复用 5173 的 Vite，默认 MSW，不能在当前主线程浏览器上运行，更不能称为真实后端验收。
- 已读取 package scripts 和 `.github/workflows/ci.yml`。CI 覆盖率步骤还临时安装 coverage-v8；这次没有装依赖，计划不会把该遗留写操作伪装成只读检查。数据库不可达时现有 helper 会 Skip，退出码 0 不能替代“所需数据库用例实际执行且零跳过”。

未执行：Go/Vitest/Playwright、数据库/Redis/MinIO探针、任何真实多连接收发、Linux/Android交互、旧 WebView、现存越额/未来水位调查。只核实命令入口和测试代码存在；正式验收出口见执行计划。

## 12. 源码对照点与审阅结论

以下 SHA-256 在 2026-11-15 17:15:32 +08:00 只读计算，用于主线程交接对照，不是 Git 提交身份，也不等于整个工作树的原子快照。

| 文件                                            | SHA-256                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `server/internal/repository/message_repo.go`    | `889ba487ddb66aa3f623eace08e8645922b889963154b2e9025f9661c96babf5` |
| `server/internal/repository/sticker_repo.go`    | `2dfdd12e73cc1df25892d5aeb9792568ec7c5173963240cd9abc0bfda8c2ca13` |
| `server/internal/service/message_service.go`    | `d613f6f280988a5e98606e5684919e25296b7af9723c996bb9ce515539f4ff57` |
| `server/internal/ws/handler.go`                 | `c22b23e9f9185b8c82764c5ec6982cf427762a460da6705c8446a0ab3d6e3329` |
| `server/internal/ws/protocol.go`                | `1332866e8fa146ea0d97ba94902371d53fdd11904987d86bd19cb5a271763937` |
| `packages/shared/src/hooks/useChatBootstrap.ts` | `f08456cb1ff6419da7cdc4d8a358ed74a5bb86f25e5fb3a1ad08d35a39f5039a` |
| `packages/ui/src/chat/Composer.tsx`             | `48dce5047bf7a1d4ec00c3dfeb94a102eb25b8bf4d88b219abb0eec06fb186b6` |
| `packages/ui/src/chat/EmojiPicker.tsx`          | `dba6fa35eadfa1da24c4144004e9100a89dcbb1a960d781afca48895b51e1507` |

没有新的产品选择必须询问用户。4000 码点拒绝、20/500 上限、群最小水位、保留部分成功与既有可见性均已有依据。需要主线程 review 的是技术边界：同根旁支是否按此完整收口、两个可选 read 字段的协议设计、媒体缓存跨组写权。review 未结束前不进入实施，不代为更新 MASTER_PLAN 或提交。
