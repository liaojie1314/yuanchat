基线：本地 `dev=1196df9`；核查时功能分支 `feature/data-and-media-hardening=78c5476` 与该基线代码相同，仅增加文档整理。本记录是静态核查结论，不是测试通过或运行验收结论。

# 认证、消息与质量债务审计

核查日期：2026-11-07。依据为 `AGENTS.md`、Claude 项目记忆、`docs/MASTER_PLAN.md`「未做清单总览」及相关 spec/plan、当前源码和 `.github/workflows/ci.yml`。代码发现先用 codebase-memory 的符号检索、源码片段和调用追踪；下列行号对应核查基线，实施后可能移动。旧计划只作为背景，不能覆盖后续代码与明确的新约定。

本记录覆盖认证/个人状态审核、质量门禁、消息/贴纸一致性。E2EE 本地安全存储、下载/OTA、管理端整体 UI 由其他审计与设计负责。本文不是长期待办真源，状态变更仍由主线同步 MASTER_PLAN。

## 1. 认证与个人状态审核

### 1.1 改密后已建立的 WebSocket 未被吊销

- `server/internal/ws/handler.go:136`，`ServeWS` 仅在建连时检查 `token_version`。
- `server/internal/ws/client.go:16`，`Client` 不保存令牌版本或到期时刻；`readPump:38` 只要收到 pong 就延长连接，没有后续版本/过期检查。
- `server/internal/service/auth_service.go:226/303`，`ResetPassword`、`ChangePassword` 只更新密码并递增版本；`server/internal/handler/auth.go:148/192` 成功后返回 204，没有关闭连接。
- 图谱确认 `server/internal/ws/hub.go:223` 的 `DisconnectUser` 唯一调用者是管理员封禁（`server/internal/handler/admin.go:108`）。

因此，已有连接可能在旧 access token 到期后继续保活；这不能用文档已接受的「REST 最长 15 分钟残留」概括。建议作为安全修复优先处理。

最小闭环同时覆盖登录态改密和找回密码：拒绝旧令牌重连、终止旧设备及独立通话窗的既有连接，并处理「建连校验完成后发生改密，随后旧连接才注册」的竞态。单次遍历踢线不足以证明竞态已关闭。若保留 Redis dispatcher 等多实例能力，吊销传播也须明确覆盖，不能把单进程验收外推为多实例通过。

验收：两个设备预先建立连接；第三端分别执行改密和重置；旧连接不得继续发送或接收新消息、旧令牌不能重连、重新登录恢复正常；补建连/吊销并发测试与主窗/通话窗清理回归。

### 1.2 REST 版本检查是需要明确更新的安全口径

`server/internal/middleware/auth.go:22` 的 `AuthRequired` 仅验证签名与 access 类型，不查版本。`docs/superpowers/specs/2026-08-23-auth-completion-design.md:167-183` 明确接受最长 15 分钟残留以换取每请求零数据库往返；MASTER_PLAN:389 已登记。

如果本轮目标升级为「改密立即全站失效」，须一起设计 Redis 版本读取、变更失效传播、并发回填及 Redis 故障语义，复用现有版本来源，不必先建 device/session 表。若保留 15 分钟取舍，应准确记录边界；上一项既有 WS 无期限残留仍须修复。

### 1.3 发码存在重复请求枚举与并发冷却漏洞

`server/internal/service/auth_service.go:108` 的 `SendResetCode` 先检查冷却，再查账号。账号不存在直接成功返回，不建立冷却；已注册账号发送后建立冷却。对应 handler 将冷却错误映射为 429。因此连续请求同一邮箱，可出现「已注册第二次 429、未注册仍 204」，与 `docs/CHAT_API.md:73` 的一致响应承诺冲突。这是静态分支结论，未进行运行攻击验证。

注册 `SendRegisterCode:344` 和找回 `SendResetCode:108` 都使用 `Exists` 后 `TxPipeline.Set`，不是原子抢占。并发请求可能重复发信并覆盖 OTP；失败路径还会无条件删除共享 OTP/冷却键。

最小闭环保持现有请求体：统一存在/不存在账号的外部冷却行为；两条发码链路一起保证原子冷却和失败回滚归属。验收首发、重复、同邮箱多请求竞争、发送失败及重试，断言实际发送次数，失败请求不得删除其他有效请求的状态。Redis 测试可复用 miniredis，供应商真实投递另用授权测试邮箱验收。

### 1.4 不默认重新引入已删除的图形验证码

- `server/internal/pkg/codesender/codesender.go:50` 的工厂已支持 SMTP、Resend；MASTER_PLAN:391/395「只有 LogSender、等真实短信供应商再处理」的理由已经过时。
- `docs/CHAT_API.md:50-52` 明确记录：旧 SVG 图形码及 `GET /api/v1/captcha` 已随邮箱注册改造删除，不保留兼容。
- 当前 `packages/ui/src/auth/ForgotPasswordScreen.tsx:134` 首发/重发共用 `handleSendOtp`；`packages/shared/src/api/auth.ts:62` 发送 `{account}`；`server/internal/handler/auth.go:33` 请求结构也只有 `account`。流程为邮箱 → OTP → 新密码。

新增必填 `captcha_id/captcha_answer` 会让现有 0.7.1 原生客户端无法找回密码，还需重建端点和三端表单，不能当作连接现成组件的小修复。是否恢复人机验证以及旧客户端升级策略需独立明确；WS 吊销、发码原子性和重复请求枚举的修复不依赖该决定。

### 1.5 个人状态审核必须包含后台处置

`server/internal/service/user_service.go:342` 的 `UpdateProfile` 写入 `StatusText`，但审核分支只检查 nickname/bio。`server/internal/model/flagged_ugc.go:30` 的类型常量、`server/internal/service/admin_service.go:410` 的 `ResetFlaggedUGC` 均无 status。

完整范围：status 类型 → 命中台账 → 管理端分类、清除/放行 → 审计 → 四语 → Mock 和真实后端验收。沿用现有「打标不阻断」；建议处置只清状态文本，保留其他资料。待处理旧记录不能误清用户后来已改正的状态。

管理端接点为 `apps/admin/src/pages/ModerationQueue.tsx:303` 的 `FlaggedUGCTab`、`apps/admin/src/api.ts:326` 的 `FlaggedUGC` 说明与对应 locale。整体管理 UI 改造不在本审计范围。验收包括敏感/正常/空文本、重复处置、用户先自行改正、无权限管理员请求和审计落库；核对公开资料/好友视图回读后的实际状态。

## 2. 可复现质量门禁

1. `.github/workflows/ci.yml:33-40` 仍在 frozen install 后临时 `pnpm add -w @vitest/coverage-v8@2.1.9`；根 package.json 和 lockfile 未声明。应正式锁定依赖并删除 CI 临时安装，使用干净 frozen install 验证。
2. CI:47-50 只运行 web/desktop tsc；现有全 workspace `turbo typecheck` 可复用，让 admin/shared/ui/design-system 独立配置也进入门禁。
3. design-system 已有 tsconfig/typecheck，但测试仅 tokens 与 i18nDocumentLang，skins/legacyWebViewCompat 尚无专测；UI coverage 仅 statements/lines 阈值。先取得本次真实基线，补关键行为后分步提高门禁，不把 9 月百分比当现状，也不为凑 80% 写镜像实现的测试。
4. `server/internal/testutil/db.go:91` 已有 `NewPooledDB`，真实 CAS/数量上限竞争直接复用，不新增测试基础设施抽象。`NewDB` 是单个外层事务，不能作为多连接竞争证据。
5. B8 前端统一 render helper 是维护性候选；仅在本次补测确有重复时收敛，不单独为此构造新抽象。

真实数据库验收要求可创建独立测试库、完整 goose 迁移与 pg_trgm；不能把数据库不可达导致的 skip 当通过。本次推送门禁按 AGENTS 的全部本地 CI 执行，前端对齐 `LANG=C.UTF-8`。CI 的 Chromium E2E 为 Mock 模式，认证/审核的真实后端走查另做。旧全绿数量和工具链异常记忆不能代替当前命令成功。

## 3. 消息与贴纸一致性

### 3.1 真正多连接的消息编辑 CAS

现有 `server/internal/repository/message_repo.go:240` 的 `EditWithHistory` 已使用 `status + edit_count` CAS，并在同一事务写历史；`message_edit_repo_test.go:112` 只按顺序验证旧计数失败，缺真实竞争证据。

最小测试组合：

- repo：用 `NewPooledDB`，N 个 goroutine 同时提交相同 expectCount、不同正文，断言恰好一次成功、计数只加一、正文对应赢家、历史恰好一行。
- service：N 个 goroutine 向同一消息提交相同新正文，断言恰好一次成功，其余 `ErrEditNoChange`。这样允许竞争 CAS 或读到赢家的新正文，断言稳定，不需生产测试钩子。
- 检查失败事务不留历史、状态已撤回不被改回、独立消息不相互阻塞；清理连接池夹具。

复用 `server/internal/service/message_send_idempotent_test.go:20` 的真实并发模式。不能让 N 个 service 调用提交不同正文后武断要求只成功一次：后到者若读到新版本，合法连续编辑本来可以成功。`-race` 不替代数据库锁与事务验证。

### 3.2 转发视频实时帧

`server/internal/handler/forward.go:125` 的 `contentPayloadFromMessage` 缺 video；`Forward:91` 在转换失败后跳过推送，导致视频已落库但接收方须刷新。

增加 video case，解析现有 `server/internal/model/message.go:91` 的 `MessageContentVideo`，完整回填 key/thumb_key/name/size/duration/width/height。现有 `ws.ContentPayload` 与 TS 接收分支已支持，无须新建帧或消息类型。保留坏 content 不发伪造帧的处理。

覆盖 `forward_content_test.go`、handler dispatcher 帧及目标会话落库一致性；真实双账号验证转发后无需刷新即见封面并可播放，源撤回/越权仍拒绝。同步 CHAT_API、MASTER_PLAN 的旧限制说明。

### 3.3 相册坏 content 不截断后续页

调用链：`repository/message_repo.go:181 ListMedia` 按原始行 LIMIT → `service/message_service.go:506 GetMedia` 跳过 `[]` 等坏 JSON 形状 → `handler/message.go:140 Media` 按过滤后 `len(items)==limit` 猜 has_more。有效条目少于原始页大小时会提前停止。

最小兼容方案：GetMedia 按原始最小 seq 分批续扫，直到取得 limit+1 个有效条目或源数据结束；service 返回 items/hasMore，handler 使用该结果。HTTP 保持 `{items,has_more}`，前端继续用最后可见条目的 seq，不需要新协议字段。

不能仅改 has_more：`packages/ui/src/chat/ConversationMediaView.tsx:381` 只从有效条目推进游标，首批全坏时 minSeqRef 仍为 Infinity，无法续页。服务端补足有效页同时解决这一边界。

验收：混坏页、首批全坏但后方有正常条目、全坏直到末尾、恰满页、最后不足页；连续翻页无重无漏；撤回、软删、清空水位、非成员隔离不退化。更新现有 `message_media_test.go`、`handler/message_test.go` 及必要的 shared/相册回归。既有坏数据 fixture 在 `message_media_test.go:207`，为合法 JSONB `[]`。

### 3.4 贴纸消费端分页与稳定游标

后端 `StickerService.ListPacks` 和 shared `listStickerPacksPaged` 已存在；`packages/ui/src/chat/EmojiPicker.tsx:111` 仍调用默认全量 wrapper。

接消费端前先修 `server/internal/repository/sticker_repo.go:162 ListVisible`：当前分页只用 created_at 排序并以 `created_at > cursor` 续页，同时间戳的包可能漏失。`service/sticker_pack_service_test.go:746` 的测试特意让各包间隔一分钟，未覆盖此边界。

采用带唯一 ID 的稳定复合游标，分页首屏与续页使用一致排序；保留官方包既有 sort 展示顺序，不在接分页时悄悄改变排序。无 limit 的旧全量入口保持可用，新 cursor 由前端作为不透明字符串透传；若兼容旧时间戳 cursor，明确其续页语义并测试，不混用两种排序导致跳页。

EmojiPicker 改用 `packages/shared/src/api/stickers.ts:196 listStickerPacksPaged`，复用现有滚动容器和状态，页尾错误保留已有页并重试原 cursor，迟到请求不能串 tab。无需新全局 store 或通用分页框架。wrapper 无生产调用后可删除，并同步 exports/tests。

验收：同时间戳跨页、官方/已添加混合排序、页尾删除、第二页失败重试、快速切 tab/关闭后迟到响应、空列表、最后一页；补 shared MSW 四态与 `EmojiPicker.test.tsx`。

### 3.5 贴纸数量上限原子化

`service/sticker_service.go:739 Publish` 在 PublishPack 事务外 count；`AddPackSticker:824` 同样 count 后独立 insert。用户 20 包、单包 500 张上限可被并发突破。

将 count 与 insert 放到同一个 repository 事务：发布按 owner 串行，追加按 pack 串行；现有用户行/包行可作为行锁对象，无需分布式锁服务。保留现有所属权校验与错误码。昂贵 source/媒体验证尽量在加锁前完成，事务内重新保证目标存在、所属权及数量检查的原子性。

验收：19 包并发发布仅一个成功，499 张并发追加仅一个成功；不同 owner/pack 能独立完成；失败不留下空包或部分内容；删除后可再次占用额度。使用 NewPooledDB 并核对实际 DB 数量，不只检查返回码。修改集中于 `sticker_service.go`、`sticker_repo.go` 及既有 service/repository/handler 测试。

### 3.6 超长文本专用提示与草稿保护

`Composer.tsx:255 send` 普通发送后立即清空；`ws/handler.go:342 buildContent` 对空文本/超长共回通用 400；`handler/message.go:229` 的编辑 binding 与 `ChatWindow.tsx:337 handleSaveEdit` 也无法专门提示超长。

沿用后端 4000 Unicode 码点口径。不能只加 textarea.maxLength=4000，因为浏览器按 UTF-16 计数，会提前限制 emoji。Composer 在提交前检查，超长则四语专用提示并保留原文，不产生待发消息或发起编辑保存；服务端继续独立校验，REST/WS 提供可识别的超长错误标识，客户端兜底映射专用提示。编辑失败继续保留草稿，不自动截断或拆消息。

验收：3999/4000/4001 码点、emoji/中文混合、粘贴、Enter/按钮、发送/编辑、IME 合成；绕过 UI 的 REST/WS 请求仍拒绝。接点为 Composer、ChatWindow、shared `applyErrorFrame`、相应单测及四种 locale。错误标识须先确认未与现有业务码冲突，并保持旧客户端可处理的失败响应结构。

### 3.7 群已读实时水位与内存误判

实际问题比旧记录的「等刷新」更严重：`packages/shared/src/hooks/useChatBootstrap.ts:280-281` 在 private 判断前无条件 `applyRead(p.seq)`，群里任意一人读过就把当前气泡标为已读；重拉历史又按 `repository/conversation_repo.go:66` 的其他成员 min 算回未读。`messageStore.ts:1025 applyRead` 本身只负责依水位提升状态。

建议在现有 `ws/protocol.go:327 ReadReceiptPayload` 末尾加可选指针 `others_min_read_seq`，含义与 REST 一致：相对接收者，排除接收者自己的水位。服务端读取当前成员水位，按接收用户发送；不能把单一读者 seq 或包含作者自身的全群 min 填进去。原 user_id/seq 保持语义。

新客户端依据聚合字段同时更新群气泡和 conversation 水位；缺字段时，单聊沿用旧兼容路径，群聊保守等现有 REST 刷新，不再冒充全员已读。老客户端可继续解码，但其旧误判只有升级后才能修复。

`conversation_repo.go:123 UpdateLastReadSeq` 已保证 DB 单调，`ws/handler.go:499 handleRead` 却广播原始 p.seq。应校验负数/超出 last_seq，并使用实际存储水位，避免新聚合字段传播伪造未来已读。自己设备与其他成员的迟到回执都不得导致水位倒退。

验收：三人群 A 发，B 读而 C 未读时 A 仍为已送达；C 读后才已读；重进会话和历史一致；按不同接收者排除自身；重复/乱序回执、同账号多设备、非法未来水位；入群现有 `LastReadSeq=seqBefore`（`conversation_manage.go:206`）保持，退群/踢人后的集合按现有 REST 口径处理。至少一轮真实后端三账号 WS 验收。

同步 Go/TS 类型、`contracts/server-frames.golden.json`、Go golden/TS 契约测试、hooks/store 测试和 CHAT_API，遵守尾部指针加 omitempty 的兼容规则。

### 3.8 实施边界与共享文件

先完成服务端一致性/协议的测试，再接 UI 与真实跨端验收。该组与认证组可能同时触及 `server/internal/ws/handler.go`、`protocol.go`、`packages/shared/src/hooks/useChatBootstrap.ts`、server-frame 契约，必须明确单一写入归属。无需因这些修复新建消息类型、分页框架、分布式锁服务或设备管理体系。

## 4. 历史记录已做或需要收窄

以下只是源码/现有测试的存在性核查，不表示本轮重新运行通过。

| MASTER_PLAN 旧记录                            | 当前事实与证据                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| §2:416 handler 测试污染 dev 库                | 已修。`server/internal/handler/sticker_pack_test.go:26 packTestDB` 使用 testutil.NewDB，与 §6 B8 一致。                                              |
| §2:417 任意表情包贴纸可发                     | 已修。`repository/sticker_repo.go:100 FindSendableInPack` 要求未下架、未打标且官方或发送者已添加；`service/sticker_service_test.go:349` 有策略测试。 |
| §2:415 列表无分页                             | 部分过时。后端与 shared 分页已存在；剩余是 EmojiPicker 全量消费、稳定游标边界，见 §3.4。                                                             |
| §2.6:475 demo 语音失败                        | 已修改。`packages/shared/src/mocks/handlers.ts:133 mockObjectDataUrl` 按后缀返回静音 WAV；视频仍无画面，不能视作真实视频覆盖。                       |
| §2.7:551 edited_at 出口不齐                   | 已修。service UTC+微秒截断，repository 回读 UTC；`handler/message_edit_test.go:381 TestEditedAtIsUTCEverywhere` 覆盖帧/历史。                        |
| §2.7:552 三端 app ES2021                      | 已修。web/desktop/admin 的 tsconfig target/lib 均 ES2019。                                                                                           |
| §2.7:553、§9:984 design-system 无独立类型门禁 | 已修。`packages/design-system/tsconfig.json:9` 与 package.json:20 已有独立严格配置和 typecheck。剩余是 CI 没执行全部独立门禁。                       |
| §2.7:555 卸载 WS 噪声进 Sentry                | 已修。`packages/shared/src/ws/chatSocket.ts:368/547/559` 通过 beforeunload/pagehide 状态抑制，§9:940 已记录；存在 `wsUnloadAbort.test.ts`。          |
| §1:391/395 只有 LogSender、等真实供应商       | 已过时。SMTP/Resend 已实现，captcha 后来主动删除；应改记当前发码防滥用与兼容决策，见 §1.3-1.4。                                                      |
| J9:817 断线静默                               | 描述过时。`packages/ui/src/layout/NetworkBanner.tsx:28` 已展示 offline/connecting/restored，剩余为该节正文承诺的主动查看连接状态入口。               |

朋友圈 §2.9:625 的桌面/Android 全链路走查不能仅凭 README 截图标完。`docs/superpowers/plans/2026-09-13-moments.md:3452` 所列互动、九宫格、键盘、返回与状态到期链路，本轮未找到对应后续完整验收记录。

## 5. 需要独立处理的平台组与产品候选

- Linux 通话三项黄债仍真实：`apps/desktop/src-tauri/src/call_helper.rs:346 set_camera_off` 仅切黑帧，采集不停；`ensure_capture:227` 用默认 v4l2src 与固定采集参数。关闭摄像头仍亮灯涉及隐私预期，应与重启延迟、设备选择、弱网适配组成独立通话组。依据 `docs/superpowers/specs/2026-09-06-voice-video-call-design.md` §3.11a，需真实 V4L2 摄像头、双端通话、弱网及多设备条件，不能靠前端 Mock 标完。
- J1/J2/J7/J8 是已承诺的无障碍质量，需要真实键盘、读屏与系统字号验收，axe 不能替代全部测试。J10 需要 ja/ko 母语校对。J4 的 CLS<0.1 与 AGENTS 零 CLS 不一致，实施按用户更严格要求处理。
- C5-C9+B9 按现有决定先测量后优化。旧 Chrome 74 WebView 启动/内存需要对应设备或明确等效条件，Android 35 模拟器不能代表旧机。
- K2/K4/K5/K9/K10/K13/K14/K15/K16/K17、R1 属产品能力或需选型的功能，不能作为修复上述一致性债的强制前置。设备管理表、多账号切换不是修复旧令牌残留的必要条件。
- macOS 无本地设备，Windows 本轮也无实机证据；构建成功不等于用户交互验收通过。

## 6. 本记录的验收边界

本轮仅阅读代码、文档与记忆并编写本记录；没有运行测试、启停服务、修改实现或提交。安全发现是可定位到具体分支的静态结论，最终状态须以修复后的当前测试和真实后端/平台证据为准。只读审计期间未验证 SMTP 当前生产配置、供应商实际额度或平台硬件可用性，不对这些环境状态作推断。
