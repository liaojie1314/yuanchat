审计基线：本地 `dev=1196df9`；当前 `feature/data-and-media-hardening=78c5476` 与该基线代码相同。本文件是静态审计，不是当前改动的 fresh 验收记录。

# 客户端存储、下载、通话与性能审计

审计日期：2026-11-07。范围为下载目录与文件定位、Android 公共导出、OTA 分包与说明、客户端下载列表、大文件内存、Linux 原生通话，以及 MASTER_PLAN 的 C5–C9/B9。代码定位先使用 codebase-memory MCP，再定点读取源码；未启动测试服务、模拟器或摄像头，未执行新的运行验收。

本文件供总设计与实施分组使用，不替代 `docs/MASTER_PLAN.md` 的状态登记，也不把历史成功记录当作后续源码的测试结果。行号以本次基线为准，后续应以符号名核对。

## 已确认的方案前提

- 用户已确认原生端使用系统安全存储、Web 使用本地密码；本文件未独立审计该安全存储方案，只记录与后续存储工作的接口边界。
- Android 普通附件采用“另存为＋应用内下载列表”。保留应用私有下载副本；另存为导出一份到用户选择的位置，不能默认为所有用户迁移旧文件或改变 OTA 安装目录。
- 客户端下载面板两组行使用统一宽度约束和信息格式；长文件名中间省略、保留后缀；消除截图中的横向滚动，不以裁掉操作按钮掩盖溢出。长列表仍须可纵向访问。
- 手机下载目录、ABI 选包及更新说明的原反馈没有提供当前安装版本、机型或系统版本。截图能证明界面问题，不能独自确认底层根因。

## 已有能力与过时债务

| 能力                                               | 静态证据                                                                                                  | 后续应保留的边界                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 三端应用内下载、取消、失败重试、同名避让、完成记录 | `packages/shared/src/download/downloadStore.ts`；`download/fileSink.ts`；`apps/desktop/src/fileSink.ts`   | 账号/服务器隔离；目录变化不搬旧文件；失权不能误判为删除；取消只清理本次产物                |
| 原生文件 IPC 单次不超过 1 MiB                      | `apps/desktop/src/fileSink.ts:41`，`writeAndClose` / `readChunks`                                         | 已有短读、短写、提前 EOF、文件增长与关闭句柄处理；不等于总内存恒定                         |
| 附件重启后的重试与 MIME 恢复                       | `packages/shared/src/store/outboxSync.ts`，`stageOutboxFile` / `readStagedOutboxFile`；MASTER_PLAN §13/14 | 上传前私有副本和草稿持久化，ACK 清理；不能因下载流式改造破坏发送重试                       |
| Android 普通附件打开                               | `apps/desktop/src-tauri/src/local_file.rs:187`；`LocalFilePlugin.kt:28`                                   | FileProvider、正确 MIME、临时读权限；当前行为是打开文件，不是打开系统文件夹                |
| Android 和 Linux 正式 OTA 主链路                   | MASTER_PLAN §11/14；2026-10-11 OTA 实施计划开头的正式发版记录                                             | 已有历史安装证据；新 ABI、内存、UI 改动仍需新验收                                          |
| 路由懒加载                                         | `apps/web/src/App.tsx:6`；`apps/desktop/src/App.tsx:33`                                                   | C5 无需重新实现所有路由拆包；仍缺首屏实际资源量与预算                                      |
| 虚拟滚动、图片懒加载                               | `packages/ui/src/chat/ChatWindow.tsx:157`；`MessageImage.tsx:66`                                          | overscan 为 5，图片有 300px 预取缓冲；仍缺解码并发与字节预算                               |
| 对象 URL 去重、复用与有限淘汰                      | `packages/shared/src/api/files.ts:549`；`mediaCache.test.ts:114`                                          | 同 key 在途请求已去重，Blob URL 超过 200 项时淘汰；“同 key 并发 8 次必发 8 请求”是过时描述 |
| 群会话头像批量读取                                 | `conversation_service.go:225`，`fillMemberAvatars`                                                        | 已批量查询，勿与仍存在的会话列表 N+1 一起重写                                              |

## 下载与 OTA 的完整实施范围

### 客户端下载面板

`packages/ui/src/download/DownloadPanel.tsx:133` 的两组行共用 `packageLink`。推荐行在第 154 行展示版本，其他行展示 `fileNameOf(url)`，长文件名暴露了网格最小内容宽度问题。两处 `ul` 只有 `grid gap-2`，`li` 和链接也缺少明确收缩约束；第 214 行的容器仅设置 `overflow-y-auto`。

建议在原组件内完成：

1. 两组统一为“平台＋架构 / 文件名＋大小”，推荐只改变边框和底色。
2. 两处网格明确为单列 `minmax(0,1fr)`，行、列表项、文字容器都能收缩；禁止横向溢出。
3. 复用 `packages/shared/src/api/chat.ts:289` 的 `splitFileName` 和 `MessageBubble.tsx:545` 的布局：主干截断、后缀常驻，大小与下载操作保留空间，不对整条副文案一起截断。
4. 保留受限高度和纵向滚动，覆盖多架构、无包行和小屏；骨架与结果的外框尺寸一致。

`CatalogEntry`（`packages/shared/src/api/releases.ts:41`）没有 filename 字段，已有 `version/size/url`。`fileNameOf` 从 URL pathname 解码文件名，当前需求不必改 API。现有 `splitFileName` 只保留最后一个后缀，例如 `.tar.gz` 分为 `a.tar` 与 `.gz`，测试已固定此语义，不顺手改变全部调用方。

入口是 `MainLayout` 和手机 Web 的 `SettingsScreen`。复用 `DownloadPanel.test.tsx` 的分组、推荐和四态覆盖；`apps/web/e2e/download-entry.spec.ts:44` 目前只测高度/位置稳定，需补长文件名、行宽、后缀与按钮可见，以及真实布局 `scrollWidth <= clientWidth`。

### Android 目录状态与下载列表

`useIsDesktop.ts:4` 首次返回 false，effect 后才识别 Tauri；`DownloadDirectorySection.tsx:20` 的 loading 只由首次 `canChoose` 初始化。能力后续变为 false 时 effect 直接退出，没有结束 loading。因此存在“骨架仍在、选择按钮消失”的状态转换缺口，但尚未在反馈设备上复现它。

必须避免错误归因：`apps/desktop/src/fileSink.ts:98` 在 Android 不注入 `downloadDirectory.get/choose/reset`，所以不能直接断言是原生目录 IPC 挂住。现有组件测试固定 mock 平台识别，未覆盖真实挂载转换。

最小修复应让加载、完成、失败和重试由当前能力及当前请求决定，拒绝迟到结果覆盖新状态。没有目录选择能力时可直接显示“应用专用下载目录”，无需为显示文案新增异步选择链路。新下载列表复用已有账号/服务器隔离的完成记录，识别缺失文件，保留打开和另存为入口；不要扫描任意用户目录或让旧账号的文件记录串到新账号。

### Android 另存为与私有目录定位

`BaseDirectory.Download` 实际是 `Android/data/<package>/files/Download`。Android 11+ 的文件管理器通常无法进入，卸载会删除；详见 `2026-10-11-android-fileprovider-preflight.md:49`。当前源码没有 SAF 或 MediaStore 导出能力。

按已确认方案，扩展现有 LocalFilePlugin，经 `ACTION_CREATE_DOCUMENT` 让用户选择公共保存位置，再用 ContentResolver 输出流按块复制。原私有副本保留；仅成功关闭输出后报告完成，取消和失败不能破坏源文件或误报成功。无需 `MANAGE_EXTERNAL_STORAGE`，也不能把系统文件选择器替换成虚假的自绘授权。

调用范围包括 `MessageBubble`、`ConversationMediaView`、下载列表、共享 FileSink 能力、原生 Rust/Kotlin 桥接与四语文案。保留 Rust 的 canonical 路径检查。`install_apk` 当前复用 `open_local_file`，普通附件的新操作必须保持 APK 的 MIME、路径与系统安装流程不变。

### Android ABI 选包与旧客户端兼容

当前 `otaUpdater.ts:29` 固定请求 `android/aarch64`；`releases.ts:135` 只选 GitHub 通用 APK。正式 0.7.1 的 arm64 包为 24,239,367 字节、x86_64 包为 23,895,310 字节，通用包为 80,912,356 字节，分包收益明确。

两个兼容陷阱必须进入总设计：

- 所有旧 Android 客户端都请求 `android/aarch64`，生产该槽实际指向 universal。直接把这个槽换成 arm64 APK，会破坏旧 x86/arm 客户端升级。
- `release_repo.go:36` 只给 macOS 做 universal 回退。新客户端直接改请求真实 arch，当前服务端可能返回 204；`checkAndroidUpdate` 必须尊重 204，不能继续 GitHub。

建议使用兼容的 ABI 能力参数或请求形态，保留旧请求的通用包行为。原生读取有序 `Build.SUPPORTED_ABIS`，服务器和 GitHub 均按设备实际兼容 ABI 选包；只有缺少匹配包时才回退通用包。分包选择必须处于同一次版本、灰度和回滚决定内，不能把 204 当“换一个槽继续查询”的依据。保留大小、磁盘 SHA-256、官方 GitHub 来源限制与同签名系统升级校验。

闭环包括客户端、共享更新 API、Go resolver/handler、登记/镜像操作与文档；不是只改 `OTA_ARCH`。复用 `otaSources.test.ts`、`otaUpdater.test.ts`、`update_test.go` 和 `release_service_test.go`，补四 ABI、优先级、缺包回退、旧请求、灰度/回滚停止及坏元数据拒绝。

### 更新说明与大文件内存

`AndroidUpdateCard.tsx:167` 直接以 `<p className="whitespace-pre-wrap">` 显示 notes，未解析 Markdown，未处理长链接。源码与依赖清单未发现可直接复用的 Markdown renderer；不能在计划中假定已有安全组件。采用成熟解析方案渲染 React 节点，支持标题、列表、强调、链接与代码文本，禁原始 HTML 和危险协议；长内容可换行，手机大字体下操作可达。无需为这项追加远程图片或桌面 notes 功能，桌面 `UpdateChecker` 目前不展示 notes。

大文件的 1 MiB IPC 问题已修，但 `downloadStore.ts:390` 仍累积全部 chunks，再分配完整字节数组；`readChunks` 也分配完整文件，`isValidDownload:72` 与 OTA 会整文件读回算摘要。默认附件上限为 100 MiB，多下载并发会叠加内存。

若要完成总内存债，范围必须覆盖“读取→有界落盘→增量摘要→完成副本核验→OTA 磁盘校验”。复用已有 store/UI、原生文件能力与 `@noble/hashes`，保留 outbox 读回语义及旧 WebView 无流分支。只减小 IPC 块或只改下载循环都不构成闭环。测试继续覆盖短写、同名并发、取消清理、磁盘字节被改动、坏 SHA 拒装和重启附件重试。

## Linux 原生通话

架构约束来自 `docs/superpowers/specs/2026-09-06-voice-video-call-design.md` §3.11a：WebKitGTK 不提供 WebRTC，媒体在独立 GStreamer 助手，信令仍走 shared PeerMesh。不能把助手并入主进程，否则 libsoup2/3 冲突会导致 abort。摄像头只采集一次、编码一次，再分发给多个 peer；本端预览来自同一采集，WebView 不得再打开同一摄像头。

### 采集、设备与首帧

| 问题                             | 当前证据                                                                                                   | 最小连续改造                                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 关闭摄像头仍采集                 | `apps/desktop/src-tauri/src/call_helper.rs:227` 同时运行真实源与黑帧源；`set_camera_off:346` 只切 selector | 保留黑帧持续输出，真实摄像头源可单独停启；关闭立即切黑并释放设备，开启显示启动状态，失败保持通话并提示 |
| 默认设备不能选择                 | `ensure_capture` 使用未设置 device 的 `v4l2src`                                                            | 原生枚举可采集设备，选择复用同一停启路径；device 通过属性设置，不把前端文本拼入 pipeline 描述          |
| 新参与者等待周期关键帧           | `ensure_capture` 的 `keyframe-max-dist=30`；`create_peer:430` 无主动关键帧请求                             | 新接收端已可接收时向共享编码链请求一次关键帧，不能只在过早的创建时刻触发                               |
| 摄像头不可用的提示未形成 UI 闭环 | 助手发送无 peer_id 的 warn；Rust PeerEvent 不传 error，`nativeRtc.ts:70` 按 peer_id 查实例                 | 增加通话级采集状态/错误回报；不能把“已 emit warn”当用户已经看见失败原因                                |

最后一个视频 peer 退出时，现有 `stop_capture:332` 会置 pipeline 为 Null 并释放设备；这条正确清理路径应保留。设备切换、关闭、再次开启和失败重试共用同一生命周期，不拆成互相竞争的采集实现。

推荐产品行为为关闭即真正停采，允许重新开启约 1–2 秒并显示启动状态。该行为尚待总方案确认，不默认继续以指示灯常亮换取无感重开。

### 助手崩溃与探测缓存

`apps/desktop/src-tauri/src/native_rtc.rs:103` 只在下一条命令时检查助手并重建；stdout EOF 没有清理全部等待 RPC 或广播退出，fatal 事件被忽略，调用在第 211 行最多等待 15 秒。重启还会使旧 peer 和 `nativeRtc.ts` 中缓存的 MJPEG `videoBase` 失效。

`packages/shared/src/webrtc/peerMesh.ts:193` 对 failed 连接只删除，没有恢复协商流程。因此不能只加自动 spawn 就声称当前通话自愈。

推荐闭环为：退出时立即拒绝在途请求并报告生命周期事件；仍有当前通话时最多恢复一次，刷新 MJPEG 地址、重建 peer 并重新协商，保留静音、关闭摄像头与已选设备状态；旧进程或旧协商的迟到结果不能污染新实例。再次失败则明确停止恢复并提供重拨。若最终选择“结束本通话并提示重拨”，应按该行为验收，不能把自动恢复债标成已完成。

低风险的 `available` 缓存可并入此组：`call_helper.rs:640` 每次都实例化全部元件，可按助手进程生命周期缓存并在重启时重测；不要把摄像头可用性也永久缓存。

### 弱网质量与 MJPEG

固定 640×480@15 和缺少码率自适应仍属未完成项。现有共享编码意味着一个接收者网络恶化时，降低发送质量会影响其他接收者；逐对端独立编码又会增加 CPU 成本。当前 native 垫片没有完整 getStats/拥塞反馈回路，本机也未装 `rtpgccbwe`。

先测两人/四人通话的 CPU、RTP 丢包、往返延迟、接收帧率及首帧耗时，再决定有上下界、迟滞和恢复条件的码率调整，必要时降低一档帧率/分辨率，优先保住音频。固定“低画质”选项不能充当自适应。总方案需确认群通话是否接受共享画质随最弱接收者下降；推荐接受，避免直接扩张为 simulcast 或多路编码。

MJPEG 约 225 KB/s 是旧 1v1 记录，不是本轮基线。先测当前 CPU、复制与环回占用；无瓶颈时可在总设计中明确保留这种显示方式，不应为了清债替换整套跨进程架构，也不能把它写成已实现零拷贝。

复用测试：`apps/desktop/src/__tests__/nativeRtc.test.ts`、`packages/shared/src/__tests__/peerMesh.test.ts`、通话 UI/动作测试；原生层补停启、选设备、失败状态、旧实例隔离和恢复次数上限。真实验收必须检查实际设备释放与媒体恢复，单测不能证明摄像头指示灯和真实首帧行为。

## C5–C9 与 B9：先建立基线，再优化

MASTER_PLAN §5 明确要求先测量后优化。未发现覆盖这组任务的现成性能/容量基线脚本；`docs/superpowers/plans/2026-08-19-v0.3.0-search-perf-observability.md` 是历史规划约束书，其中“首屏 JS gzip < 200 KB”没有对应当前测量或 CI 门禁，不能作为已达成结果。

| 项目           | 推荐首个测量                                                                                | 有证据支持的改造范围                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| C5 首屏/包体   | 生产构建的真实入口资源、压缩体积、依赖组成、冷启动与路由首次加载；区分网络缓存和 PWA 预缓存 | 保留已有 lazy；只按产物图处理仍进入首屏的大依赖或页面；增加明确预算和 CI 检查，继续 es2019 / chrome74 CSS 目标 |
| C6 图片/长列表 | 固定真实图片会话往返滚动，记录下载/解码并发、JS 与 renderer 内存、离开后收敛、帧时间        | 在现有资源入口增加按字节预算和受控并发；管理共享 URL 的活跃使用者，不能组件卸载便 revoke 其他页面仍使用的资源  |
| C7 数据库      | 固定数据集的 SQL 次数、接口分位延迟、`EXPLAIN (ANALYZE, BUFFERS)`、数据库统计               | 先消除已确认的会话列表 N+1，随后按执行计划决定索引或查询形态                                                   |
| C8 WS 容量     | 阶梯连接数、消息发送率与群扇出；发送→ACK→目标收到的延迟、丢失、顺序、错误率                 | 只针对实际瓶颈优化；区分限流、慢消费者、发送队列饱和和处理能力，不能关闭保护后声称得到实际容量                 |
| C9 Android     | 核实 WebView provider 后测冷启动可交互、应用＋renderer 峰值、首屏及长会话操作               | API 29/Chrome 74 做兼容验证；现代宿主模拟器的性能不代表低端手机                                                |
| B9 容量文档    | 与上述测量一同记录                                                                          | 固定提交、硬件、数据规模、负载、时长、参数、分位值、错误率、资源曲线和复跑命令，不能最后只写“通过”             |

### C7 已确认的 N+1

`server/internal/service/conversation_service.go:156` 的 List 循环对每个单聊执行 `GetPeerUser`，对每个会话执行 `GetLastMessage`；额外查询随会话数增长，约为会话数加单聊数。`server/internal/repository/conversation_repo.go:56` 的成员/未读子查询还需独立看执行计划，SQL 请求数减少不自动代表数据库工作减少。

批量取对端和各会话最后一条可见消息时，必须保留每个成员的 `cleared_before_seq`、未读排除本人消息、软删/可见性及错误处理。现有 `message_repo.go:306` 的 GetLastMessage 委托 ListBefore，不可直接用不带作用域的全表 MAX(seq) 替代。群头像已批量读取，不需要重新实现。

以真实 PG 建立优化前后对照，补恒定查询次数及清空水位/预览内容回归。源码未发现已接入的 `pg_stat_statements/shared_preload_libraries` 配置；应先在专用测试 PG 启用，不能把开关配置直接应用到生产并造成重启。

### 复用工具与资源约束

- `server/internal/metrics/metrics.go` 已提供 HTTP 延迟、WS 活跃连接/消息量、限流和 Redis 分发计数；可直接复用，但它们不包含端到端消息延迟和丢失证明。
- Go、现有 WebSocket 依赖、真实 PG 测试种子、Playwright、GStreamer、ffmpeg/ffprobe 和 perf 可作为基础工具。未发现现成容量程序，k6/wrk/hey 未在当前 PATH；无需同时建设多套压测工具。
- Go 实际路径为 `/home/liaojie1314/env/go/go/bin/go`；ADB 和 emulator 在 `/home/liaojie1314/env/Android/Sdk/`，不能仅因交互 PATH 未包含它们而判断未安装。
- 性能预算必须关联实际测量和环境。没有用户指定规模/SLO时，可先给容量曲线与约束，不自造“支持万人”或“低端机流畅”的承诺。
- 保留单体与现有 Dispatcher 边界；容量结果不自动授权拆微服务。生产和用户业务数据不作为破坏性基准夹具。

## 验收资料与设备边界

### 历史资料可证明什么

- `.superpowers/sdd/2026-10-11-tray-palette-ota/final-acceptance-20261107/native-acceptance.json`：Android 35/x86_64 下，43,866,277 字节坏 SHA APK 拒装删除；outbox 强停重启后真实 ACK 清理；PNG 由 Google Photos 打开。不是新改动验收，也不是 ARM 证明。
- 同目录的 `ota-bad-sha-green.json`、`android-file-open-check.py` 和 outbox 记录提供上述原始证据入口。
- `release-20261107/android-release-ota-v0.7.1.json`：80,912,356 字节通用 APK 的正式服务器源升级，以及修复源码 QA 基线的 GitHub 兜底升级；目标应用无新增 OOM。公网慢速阶段使用过独立 QA 网络路径，不证明普通网络速度或恒定内存。
- `release-20261107/server-ota-publish-v0.7.1.json`：Android 的 aarch64 发布槽指向 universal，是旧客户端兼容设计的真实数据依据。
- `release-20261107/github-release-assets-v0.7.1.json`：四 ABI 分包与通用包的名称、大小资料。
- 用户问题截图为 `release-20261107/android-user-download-directory-loading.jpg`、`android-user-update-notes-overflow.jpg`；客户端下载列表新截图为 `/tmp/codex-clipboard-48a0d394-b3f9-4ee1-adf1-770ed45401f4.png`。临时剪贴板路径不保证长期保留。

上方 `release-20261107/` 均位于 `.superpowers/sdd/2026-10-11-tray-palette-ota/`。这些是本机证据目录，不因本文引用而自动变成仓库内可移植测试夹具。

### 当前可用设备与旧脚本限制

- `/dev/video0`、`/dev/video1` 指向同一颗 USB Integrated Camera；UDEV 只给 video0 标记 capture。只能据此确认一颗物理摄像头，未启动实际采集。
- `/dev/kvm` 存在，Medium_Phone AVD 可用；当前 adb 无连接设备。SDK 有 Android 35/x86_64 与 Android 29/x86 镜像；后者仍须在运行后核实实际 WebView provider 版本。
- Linux 图形会话可达；没有新增 Windows/macOS、ARM 手机或第二颗物理摄像头证据。
- `scripts/manual/call-*.mjs` 有可复用的真实登录、接听和 getStats 框架，但写死了已移除的手机号账号，不能直接作为当前验收程序。
- `call-linux-native.mjs:47` 注入 `window.__pcs`，第 103 行却读取 `__yuanchatPeers`，必须修复；`call-peer.mjs` 已使用一致的 `__pcs` 读取，但账号仍需更新。
- 浏览器对端脚本使用 fake media，可作稳定协议对端；不能据此声称 Linux 摄像头、多摄像头切换或 Android 真机通过。

### 新实施的完成条件

| 环境       | 必须新验的结果                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Web        | 真实 catalog 的两组同行宽、长文件名后缀和操作可见、无横向滚动；窄屏、多架构、四态与骨架稳定；授权目录/失权/重载不回归                       |
| Linux 桌面 | 真实附件保存、目录切换与重启恢复；打开文件夹；取消/失败无半成品且不覆盖旧文件；真实摄像头停采释放、重开、失败反馈、新参与者首个解码帧       |
| Android    | 冷启动/重进设置不残留骨架；下载列表与另存为成功、取消、错误、重启；导出文件在系统中可访问；两更新源选择正确 ABI、同签名系统安装及冷启动复查 |
| 助手恢复   | 实际终止助手，检查设备释放、RPC失败、UI状态、一次恢复、静音/关闭摄像头保持和重复崩溃停止；不能只 mock 成功回调                              |
| 内存/容量  | 最大支持文件与并发的应用＋renderer峰值；重复滚动后资源收敛；真实数据库和 WS 负载的分位延迟/丢失/错误率；每次结果绑定源码与环境              |

物理设备缺失的分支应准确列为未实测；协议与状态机可以先用替代输入验证，但不得升级为硬件成功结论。每组完成后关闭自己启动的服务、模拟器和测试进程，保留用户原有数据及环境。

## 建议分组与仍需总方案确定的行为

1. 下载/OTA 组：客户端下载布局、目录状态、下载列表与 SAF 另存为、兼容 ABI 协议、说明排版、下载与磁盘校验的内存闭环。
2. Linux 通话组：采集生命周期、设备选择、关键帧、助手退出与有界恢复；能力探测缓存并入此组。
3. 性能/容量组：先冻结基线，再做 C5/C6 资源与首屏、C7 批量查询、C8/C9 实测并同步交付 B9；弱网策略以通话测量为前置。

Android 导出与下载列表已经选择，无需重复询问。剩余产品行为是摄像头是否关闭即停采并接受重开等待、助手故障是否自动重连一次、群视频是否允许共享质量随最弱接收者降低。技术细节如 ABI 映射、204 权威语义、SHA 校验、私有源文件保留和测试隔离应直接纳入正确实现，不作为可随意关闭的选项。
