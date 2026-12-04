# 消息与贴纸一致性执行计划

日期：2026-11-15。状态：待主线程 review；本轮仅完成实施前审计和设计，下面的实施、测试、提交均未开始。

依据：[总计划第 5 组](2026-11-07-data-and-media-hardening.md)、[最小设计](../specs/2026-11-15-message-sticker-consistency-design.md)、[当前源码审计](../research/2026-11-15-message-sticker-audit.md)。MASTER_PLAN 债表仍是状态真源，本轮不修改它。

目标：闭环已有 CAS/编辑投影、视频转发、相册坏行、贴纸分页与数量、长文本、群最小已读水位；不新增产品能力。本文的路径以仓库根目录为基准，标为“拟新增”的测试目前不存在；不提供未经核实的生产函数签名。

## 1. 实施准入与唯一写入者

本轮只新增审计、设计、本计划三份文件。未执行 Git、测试、构建、数据库写入、服务启停、浏览器或设备操作。以下命令均为**实施后执行**，不是本轮通过记录。

- [ ] 主线程 review 三份文档，认可同根旁支、读快照兼容字段与功能顺序；技术 review 不替代必要测试。
- [ ] 接收主线程最新源码基线和文件写权，重新用 codebase-memory 查定义/调用链；元聊仍未索引时记录具体失败再定向读取，不未经授权建索引。本轮图工具的失败是 project not found，不是 Transport closed。
- [ ] 主线程完成头像/字号/Android IME/更新说明验收并交接后，才编辑共享文件；没有交接的功能可继续准备审阅材料，不能先绕过依赖实施。
- [ ] 第 2 组交接消息本地投影、保险库/多标签封装；编辑版本保护不得绕过其存储入口。签名和 blob 缓存的跨账号失效由主线程指定第 2/4 组或本组单一负责者，未解决不能宣告媒体多账号验收通过。
- [ ] 确认隔离 PostgreSQL/Redis 测试时段与真实媒体环境。testutil 会建库/迁移/删库并清扫旧测试库，不是只读检查；不得在当前验收时段擅跑。标准 Playwright 会启动/复用 5173，不与主线程浏览器混用。
- [ ] 在批准环境只读核查存量包/收藏越额、坏 content、未来 last_read_seq。只记录计数与脱敏证据；发现需修历史数据时先交主线程批准，不自动删除内容或全库重置水位。

### 交接清单

| 共享区域                                                                                                                                       | 本组用途与冲突边界                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `packages/shared/src/hooks/useChatBootstrap.ts`、`packages/shared/src/store/messageStore.ts`、`packages/shared/src/store/conversationStore.ts` | 编辑、已读、历史合并；保留主线程头像/昵称即时同步及 session 闸门       |
| `packages/shared/src/store/messageLocalSync.ts`、`packages/shared/src/localdb/messages.ts`、`packages/shared/src/store/resetStores.ts`         | 编辑版本事务、迟到页/账号失效；与第 2 组交接后单写                     |
| `server/internal/ws/protocol.go`、`contracts/server-frames.golden.json`                                                                        | read 字段和完整样本；不得覆盖新头像字段或放宽字段集门禁                |
| `packages/ui/src/chat/Composer.tsx`、`packages/ui/src/chat/ChatWindow.tsx`                                                                     | 长文本共同提交出口；不改原生 IME、字号/视口实现                        |
| `packages/shared/src/api/files.ts`                                                                                                             | 签名与对象缓存均在此文件；仅在主线程明确归属后处理缓存隔离，不另建缓存 |
| `packages/shared/src/mocks/handlers.ts`、四语 locale                                                                                           | 各能力串行合入，共用同一协议夹具，不并写大文件                         |

## 2. 依赖、并行边界与提交单元

建议顺序是实施调度，不意味着所有功能彼此代码依赖：

| 顺序 | 完整能力                 | 必须先具备                                           |
| ---- | ------------------------ | ---------------------------------------------------- |
| 1    | CAS 证据与编辑消费一致性 | 本地投影写权；得到后续共用的版本/请求失效机制        |
| 2    | 贴纸数量事务             | 隔离多连接数据库；三个上限一起收口                   |
| 3    | 贴纸稳定分页及消费       | 数量规则明确；包含存量越额的兼容夹具                 |
| 4    | 视频转发完整出口         | REST/WS 契约交接；真实对象；跨账号缓存前置           |
| 5    | 相册坏行与续页恢复       | 第 4 项的真实素材/授权夹具；复用请求失效约束         |
| 6    | 长文本拒绝与草稿保护     | 编辑行为已稳定；主线程交还 Composer/Android 验收时段 |
| 7    | 群权威已读及成员变化     | 第 1 项历史合并；协议/Store 单一写入者               |
| 8    | 组级交叉回归与完整门禁   | 以上每项已经独立验证，不在此首次补真实验收           |

本轮与主线程并行的是**独立文档工作组**，不是并行修改源码。未来每个完整能力内部，互不重叠的后端/前端测试准备可并行，测试也可在不同隔离资源上并行；不能因此禁用默认包并发、删除断言、跳数据库测试或省平台验证。一个能力未绿不得开始下一个能力的实施。

每项按“失败用例 → 最小实现/契约与文档 → 定向测试 → 真实出口 → 主线程 review → 一次完整提交”闭环，不逐测试点提交。建议提交主题写在各项末尾，均由主线程在授权分支操作，本轮不运行任何 Git 命令。

### 复用的验证设施

- `server/internal/testutil/db.go` 的 NewPooledDB 为真实 8 连接池；NewDB 是外层单连接事务。参考 `server/internal/service/message_send_idempotent_test.go` 的起跑屏障和回收方式，goroutine 不调用 Fatal，以超时和结构化结果判断。
- `server/internal/router/auth_revocation_test.go` 的 newAuthRevocationFixture 已装配真实 Setup、登录、HTTP 与 WS，随机监听端口且有清理。可同包复用，但其 request 只返回 data，错误断言需读取业务 code；storage=nil 不能证明真实对象权限/播放。
- 拟新增 `server/internal/router/message_consistency_test.go`，分 TestMessageConsistencyEdit/Sticker/Forward/Text/Read 测试族。复用装配，不修改生产路由来迁就测试，不用无锁 captureDispatcher 收并发事件。
- 拟新增 `packages/ui/src/__tests__/MessageConsistencySocket.test.tsx`，参照现有 ProfileSocketSync 的真实 bootstrap+替身 WS 方式验证编辑/已读，不修改主线程的资料测试。
- shared 已有 MSW setupServer 用例（searchApi.test.ts）与 handlers；在现有相关测试中增加契约四态。组件模块替身与 fetch 桩保留，但不记作 MSW 证据。
- 每条数据库命令检查必需用例实际执行且零 SKIP；保存退出码、失败数及重试原因。不得以不可达后自动 Skip 得到的退出 0 标记完成。

## 3. 能力一：CAS 与编辑消费一致性

**改动面**：`server/internal/repository/message_repo.go` 的 EditWithHistory 原则上不改算法；仓储、service、handler 的现有 `message_edit_repo_test.go` / `message_edit_test.go` 加证据。客户端为 `packages/shared/src/store/messageStore.ts`、`messageLocalSync.ts`、`conversationStore.ts`、`packages/shared/src/hooks/useChatBootstrap.ts` 与 `packages/shared/src/localdb/messages.ts` / `index.ts`，如需新增窄事务入口同步导出。所有短文件名分别位于此处已指明的同目录。

- [ ] 先写真实多连接用例：仓储 N 请求共享同一 expectCount，只能一次更新；service N 请求同一新正文，只能一次有效编辑。验证赢家正文、计数、旧正文历史、原 seq；不同正文的合法后续编辑不误判为冲突。
- [ ] 加历史写失败全回滚、撤回/软删竞争不复活、不同消息独立推进、失败不广播。使用独立库约束/故障夹具，不在生产留故障注入开关。
- [ ] 消费端以 editCount 接纳新版本、撤回优先，预览与气泡同源；本地版本比较/更新为单事务，编辑不造缺失行。
- [ ] 给定位、首屏、续页、水合和补齐加当前 session/库/会话代次保护。覆盖“页内尚无该消息就收到编辑/撤回”、旧页重取、落盘旧版本、重复页去重、保留当前待发和实时消息，不另建事件日志。
- [ ] MSW 延迟历史与真实 bootstrap 替身帧组合，证明乱序 2→1、重复 2、撤回→编辑、旧账号水合→新账号均不污染正文/预览/IDB；正常/空/错误/加载保留当前行为。
- [ ] 真实出口：A 两个登录连接同时通过 REST 编辑同一条消息，B 实时接收；记录最终行、编辑历史、帧版本，A/B 重载后相同。乱序回放在隔离自动化中控制，不注入主线程浏览器。

定向命令（前端 cwd 为仓库根；两条 Go 命令 cwd 为 `server/`）：

```bash
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/messageEdit.test.ts src/__tests__/messageReplay.test.ts src/__tests__/messageLocalSync.test.ts src/__tests__/messageReconcile.test.ts src/__tests__/messageStore.test.ts src/__tests__/localdb.messages.test.ts src/__tests__/resetStores.test.ts
LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/MessageConsistencySocket.test.tsx src/__tests__/ChatWindowEditSave.test.tsx src/__tests__/MessageEditHistoryDialog.test.tsx
go test ./internal/repository ./internal/service ./internal/handler ./internal/router -run 'Test(Edit|EditedAt|ListEdits|MessageConsistencyEdit)' -count=1 -v
go test -race ./internal/repository ./internal/service ./internal/router -run 'Test(Edit|MessageConsistencyEdit)' -count=1 -v
```

隔离 E2E 时段运行 `pnpm --filter @yuanchat/web test:e2e message-edit.spec.ts`，这是 mock 流程回归，不代替上述真实连接。全部通过、review 后建议完整提交 `fix(messages): 保持并发编辑与各端投影一致`；若 CAS SQL 无缺陷，提交中不为了凑实现改它。

## 4. 能力二：三个贴纸上限的数量事务

**改动面**：`server/internal/service/sticker_service.go` 的 Add/Publish/AddPackSticker 及 `server/internal/repository/sticker_repo.go` 的 AddOwned/PublishPack/AddStickerToPack；错误仍经 `server/internal/handler/sticker.go` 与 `sticker_pack.go` 原信封映射。repo 不导入 service 错误类型。具体返回值调整先搜索全部调用者，不猜新签名。

- [ ] 在现有 `server/internal/repository/sticker_pack_repo_test.go`、`server/internal/service/sticker_service_test.go`、`sticker_pack_service_test.go` 补多连接阈值测试；近上限夹具分别为 19 包、499 包内张数、499 本人收藏。
- [ ] 发布/收藏在真实 owner 行锁内计数与写入；包内追加在 pack 行锁内复核权限、计数与插入。对象/尺寸/hash/封面检查仍在，网络检查不长期占锁。所有关联写入使用同一事务句柄。
- [ ] 8 个不同来源争一位恰一成功；同 hash 收藏重试都返回同一行且不多占位。另测零/恰满/存量超额、不同 owner/pack、删除释放额度、并发删目标与批量插入故障回滚。
- [ ] 利用既有 owner/pack 互斥 CHECK 制造合法数据库层失败，不向真实库插坏数据；断言失败没有空包、部分贴纸或孤儿行。事务失败不能误发成功 UI。
- [ ] 保留发布 HTTP400/code4003、追加/收藏 HTTP409/code409；满额重复收藏成功。shared 和 UI 的原四态/失败提示继续通过，不引进新 API。
- [ ] 真实出口：隔离库中 A 多个 HTTP 连接争最后额度，B 同时在另一 owner/pack 正常写入；刷新发布页/收藏面板/包详情，与数据库实际数量相同。真实对象验证与对象不存在拒绝单独记录。

定向命令（Go cwd 为 `server/`）：

```bash
go test ./internal/repository ./internal/service ./internal/handler ./internal/router -run 'Test(Sticker|PublishPack|CountPacks|DeletePack|MessageConsistencySticker)' -count=1 -v
go test -race ./internal/repository ./internal/service ./internal/router -run 'Test(Sticker|PublishPack|MessageConsistencySticker)' -count=1 -v
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/stickers.test.ts src/__tests__/stickerPacks.test.ts
LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/StickerPublishView.test.tsx src/__tests__/StickerPackEditView.test.tsx src/__tests__/EmojiPicker.test.tsx
```

全部通过、review 后建议完整提交 `fix(stickers): 原子约束发布与收藏数量`，再开始分页消费。不得把已出现的越额内容擅自删掉来让测试“恢复正常”。

## 5. 能力三：稳定贴纸分页与面板续页

**改动面**：`server/internal/repository/sticker_repo.go` 的 ListVisible/ListMarket/ListMine，`server/internal/service/sticker_service.go` 的 ListPacks/Market/ListMine，以及 `server/internal/handler/sticker.go`、`sticker_pack.go`。前端为 `packages/shared/src/api/stickers.ts`、`packages/shared/src/mocks/handlers.ts`、`packages/ui/src/chat/EmojiPicker.tsx`；核对 `packages/ui/src/stickers/StickerMarketView.tsx`、`StickerPublishView.tsx`、`StickerPackEditView.tsx` 的现有调用，不改纯 props 的 StickerSourcePicker 或独立 admin API。

- [ ] 先以同一数据库微秒时间创建多于一页的官方/已添加/商城/收藏夹具，含多个 sort 值及唯一 ID。验证稳定顺序、跨页无漏无重、恰满/末页/空页、删除游标锚点后仍可续页。
- [ ] 新链使用完整键与版本/入口类别；可见包按 sort/time/ID 升序，商城/收藏按 time/ID 降序。参数化查询，非法/跨入口/超长游标为 400。标准库编解码，不引入分页包。
- [ ] 旧时间游标沿用旧排序与输出；无参数全量接口继续存在。收藏保留 before/has_more 并追加 next_cursor。更新旧测试把游标必须解析为 RFC3339 的假设，但另外保留旧时间链兼容用例。
- [ ] EmojiPicker 使用已有 listStickerPacksPaged，首屏/页尾四态分开，保留已有网格与固定骨架；只有空包或内容不足滚动也有可达续页按钮。防并发重复加载，成功/失败都检查 tab、会话/登录归属与请求代次。
- [ ] listMyStickers 保持数组返回，消费新游标直到结束；重复/缺失游标和坏结构显式失败。旧服务的超额收藏无可靠新游标时如实报错，不循环、不静默截断；通常不超过 500 的旧服务保持可用。
- [ ] 可见性每页重新判：未添加包不可发送、下架/打标包的展示与发送策略保持原样；切账号不能复用上个账号的页。排序键/集合改变时刷新首屏，不承诺跨请求数据库快照。
- [ ] 在现有 shared 测试补真实 MSW 四态和新旧协议组合；补面板续页失败同游标重试、卸载/换 tab/换号迟到成功与失败、键盘访问及骨架尺寸。新增文案同步四语。
- [ ] 真实出口：A/B 可见包集合不同，在真实后端翻过同时间戳边界；下架/移除/删除锚点后重新拉取正确。Web、Linux、Android 打开面板、续页、发送末页贴纸并由另一账号实时收到，刷新历史仍可显示。

定向命令（Go cwd 为 `server/`）：

```bash
go test ./internal/repository ./internal/service ./internal/handler -run 'Test(ListVisible|ListMarket|Sticker|UserPack)' -count=1 -v
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/stickers.test.ts src/__tests__/stickerPacks.test.ts
LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/EmojiPicker.test.tsx src/__tests__/StickerMarketView.test.tsx src/__tests__/StickerPublishView.test.tsx src/__tests__/StickerPackEditView.test.tsx
node scripts/check-i18n.mjs
```

隔离时段运行 `pnpm --filter @yuanchat/web test:e2e stickers.spec.ts sticker-market.spec.ts`。全部通过、review 后建议完整提交 `fix(stickers): 稳定分页并接通面板续页`。

## 6. 能力四：视频转发的完整实时出口

**改动面**：`server/internal/handler/forward.go` 的 contentPayloadFromMessage 与结果处理顺序；`server/internal/service/message_service.go` 的 Forward 来源可见性/视频可解析性；复用 `server/internal/model/message.go` 的 MessageContentVideo。`packages/shared/src/api/chat.ts` 的 forwardMessage 与 `packages/ui/src/chat/ForwardModal.tsx` 是消费链，保留既有签名和错误外形。

- [ ] 在现有 `server/internal/handler/forward_content_test.go` 把 video 不支持的旧负例改为字段映射正例，保留 system/E2EE/未知类型的防御用例；坏 JSON 形状、空主 key 不得变空气泡。
- [ ] 在 `server/internal/service/message_send_test.go` 和拟新增 router 测试补视频转发：主 key/可选封面/name/size/duration/width/height，真实源/目标成员身份、软删/撤回/清空边界。源视频不可解析或主 key 为空时写入前拒绝，目标零新增行。
- [ ] 使用现有成员读取取得来源清空水位；来源已不可见不能通过转发重新创造引用。并发撤回/清空按明确先后顺序测试，不把事前可见性检查夸大成跨全部目标的全局原子撤销。
- [ ] handler 先为实际成功结果投递，再处理后续 error；目标一成功、目标二被拉黑失败时，第一条历史行及实时帧都存在，第二条零新增。不改成总事务或伪造批次幂等身份。
- [ ] 帧保留当前头像快照等字段，REST 与 WS 转发消息的 ID/seq/content 一致。复用 `packages/shared/src/__tests__/chatApi.test.ts` 的视频映射回归；为 forward/history API 补现有 MSW 正常/空目标/错误/加载场景。
- [ ] 真实出口：A 双连接向与 B/C 的会话转发真实短视频；不用刷新即出现，可播放出实际画面并有正确尺寸/时长；刷新、相册入口也一致。源后来撤回，仍可见的目标引用可新签名；目标也不可见且无其它引用后新签名拒绝。已发有效 URL 的剩余 TTL 单独说明。

定向命令（Go cwd 为 `server/`）：

```bash
go test ./internal/handler ./internal/service ./internal/router -run 'Test(ContentPayloadFromMessage|Forward|MessageConsistencyForward)' -count=1 -v
go test -race ./internal/router -run 'TestMessageConsistencyForward' -count=1 -v
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/chatApi.test.ts src/__tests__/messageStore.test.ts src/__tests__/serverFramesGolden.test.ts src/__tests__/filesApi.test.ts src/__tests__/mediaCache.test.ts
```

隔离时段运行 `pnpm --filter @yuanchat/web test:e2e media.spec.ts`。当前视频 mock 返回 WAV，不能拿该命令证明真视频有画面；真实出口需 Web/Linux/Android 安装版本及素材证据。全部通过、review 后建议完整提交 `fix(messages): 补齐视频转发与部分成功推送`。

## 7. 能力五：相册坏行续扫与错误恢复

**改动面**：`server/internal/repository/message_repo.go` 的 ListMedia、`server/internal/service/message_service.go` 的 GetMedia、`server/internal/handler/message.go` 的 Media；`packages/shared/src/api/chat.ts` 的 fetchConversationMedia、`packages/shared/src/mocks/handlers.ts` 和 `packages/ui/src/chat/ConversationMediaView.tsx`。service 的返回值需表达 hasMore，同步唯一 handler 及测试，不猜现有返回三元组。

- [ ] 在现有 `server/internal/service/message_media_test.go` 追加合法 JSONB 坏形状 `[]`、null、空对象、非字符串/空 key；安排一整批坏行后面仍有好行，不能用数据库不接受的非法 JSON 当夹具。
- [ ] 服务按最后原始行 seq 有界分批扫描，取 limit+1 个有效条目或耗尽；handler 使用服务结论，不再比较过滤后长度。客户端仍以最后返回条目 seq 续页，不跳过 lookahead 行。
- [ ] 覆盖混坏、全坏到底、连续多批坏行、恰好 limit、limit+1、末页不足、取消与中途查询失败；断言完整 ID 集及单调游标。记录长坏区间的查询次数/耗时，不能固定扫几次就虚报结束。
- [ ] 首屏失败与页尾失败分开；页尾保留原列表及 cursor，同 cursor 重试，不重新从 0 拉一页却沿用旧最小 seq。成功/失败均做切 tab、换会话、卸载、换号失效。
- [ ] 保留类型筛选、撤回/软删/个人清空/非成员边界；可选视频封面缺失不能误删可播放的主条目。图片/列表固定骨架、页尾按钮可键盘访问。
- [ ] existing shared chatApi 测试中接入 MSW 四态，组件扩展 `ConversationMediaView.test.tsx` 与 `ConversationMediaViewBackTiming.test.tsx`。权限错误不是空相册；页尾失败后可继续到原来不可达的数据。
- [ ] 真实出口：A/B 同群，A 清空而 B 保留；真实素材混入隔离坏行后，两端第一页和后续页都准确。Web/Linux/Android 的切类型、退回重进、失败重试、图片/视频打开与权限检查有效。

定向命令（Go cwd 为 `server/`）：

```bash
go test ./internal/service -run 'TestGetMedia' -count=1 -v
go test ./internal/handler ./internal/router -count=1 -v
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/chatApi.test.ts
LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/ConversationMediaView.test.tsx src/__tests__/ConversationMediaViewBackTiming.test.tsx
```

隔离时段运行 `pnpm --filter @yuanchat/web test:e2e media.spec.ts chat-experience.spec.ts`。全部通过、review 后建议完整提交 `fix(media): 完整扫描坏行并保留续页重试位置`。

## 8. 能力六：4000 码点拒绝与输入保留

**改动面**：`packages/shared/src/utils/validation.ts` 与 `packages/shared/src/utils/index.ts`；使用已经存在的 `@yuanchat/shared/utils` 导出子路径，不假定根 index 已导出校验器。消费端是 `packages/ui/src/chat/Composer.tsx` / `ChatWindow.tsx`，WS 错误分发在 `packages/shared/src/hooks/useChatBootstrap.ts`。服务端为 `server/internal/ws/handler.go` 与 `server/internal/handler/message.go`，保留 `server/internal/service/message_edit.go` 的实际 rune 校验。

- [ ] 先在 `packages/shared/src/__tests__/validation.test.ts`、`errorFrame.test.ts`，`packages/ui/src/__tests__/ChatWindowEditSave.test.tsx` 及拟新增 `ComposerTextLimit.test.tsx` 写失败用例。增加 Go service/handler 的超长口径与 WS 真帧用例。
- [ ] 客户端沿用 trim 后提交，对实际待提交内容按码点检查；服务端按收到的正文计数，不能新增隐式截断/trim 来放过绕 UI 的超长请求。上限仍 4000，不用 UTF-16 maxLength。
- [ ] 3999/4000/4001、中文、emoji、组合字符、边界空白、粘贴、Enter/按钮/Shift+Enter、IME 合成均覆盖。提交前检查，不调用 onSend/onSaveEdit、不生成 outbox、不清 mentions/quote、不丢原输入或光标。
- [ ] 移除 REST 遮蔽 service 的 max binding，保留必填/类型和后端权限/窗口/次数/审核。拟新增 TEXT_TOO_LONG 标识；REST code4004 与 WS code400 保持，错误帧仍可关联 client_msg_id。
- [ ] 前端先认标识再旧码兜底；四语提示与相同上限一致。编辑非过期失败本就留稿，修正提示和过时注释，不重写保存流程；普通发送远端失败保留现有失败气泡，不覆盖用户新输入。
- [ ] 改动 API 的 MSW 成功、空/非法正文、错误、加载各自验证；直接 REST/WS 绕 UI 仍拒绝 4001，不写消息/历史、不发成功帧。保留消息发送 golden 回归，没改结构就不改其样本。
- [ ] 真实出口：Web/Linux/Android 分别粘贴长中文/emoji，选字 Enter 不发送，缩到合法长度再提交成功并由另一连接收到；编辑被拒仍可继续修改。记录真实键盘与 WebView，不能用 jsdom 冒充 Android 输入验收。

定向命令（Go cwd 为 `server/`）：

```bash
LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/validation.test.ts src/__tests__/errorFrame.test.ts src/__tests__/messageEdit.test.ts src/__tests__/messageSendGolden.test.ts
LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/ComposerTextLimit.test.tsx src/__tests__/ChatWindowEditSave.test.tsx
go test ./internal/service ./internal/handler ./internal/router -run 'Test(Edit|MessageConsistencyText)' -count=1 -v
go test ./internal/ws -count=1 -v
node scripts/check-i18n.mjs
```

隔离时段运行 `pnpm --filter @yuanchat/web test:e2e message-edit.spec.ts`。全部通过、review 后建议完整提交 `fix(messages): 明确长文本拒绝并保护输入草稿`。
