# 元聊 (YuanChat) — 即时通讯软件 总体计划书

## 一、项目概述

元聊是使用共享 React 界面的即时通讯软件，覆盖 Web、Windows、macOS、Linux 和 Android。
iOS 打包与分发见未做清单。

## 二、技术架构

- Web 和管理端使用 React、TypeScript 和 Vite。Tauri 2 为桌面和 Android 提供原生能力，构建目标为 ES2019。
- Go 单体在 8085 提供 REST、8086 提供 WebSocket、9090 提供指标。单实例默认使用进程内消息分发。
- PostgreSQL 存储业务数据和全文检索索引，Redis 用于临时状态和可配置的跨实例通信，MinIO 保存对象，Docker Compose 编排开发与生产服务。

## 三、系统架构图

客户端、服务端、数据层与消息时序见[系统架构](ARCHITECTURE.md)。
交互和跨端状态机见[功能机制](FEATURE_MECHANISMS.md)，接口和实时帧见[聊天协议](CHAT_API.md)。

## 四、项目目录结构

| 目录                                                 | 职责                               |
| ---------------------------------------------------- | ---------------------------------- |
| apps/web、apps/desktop、apps/admin                   | Web、原生客户端与管理后台入口      |
| packages/ui、packages/design-system、packages/shared | 共享页面、设计系统、业务状态及协议 |
| server、contracts                                    | Go 服务、数据库迁移和跨端契约      |
| deploy、docs                                         | 部署编排和项目文档                 |

## 五、核心功能清单

### 阶段一：基础能力（MVP）

- [x] 用户注册与登录（邮箱验证码注册、邮箱/元聊号密码登录与会话自动续期）
- [x] 单聊消息（文本、图片、文件、语音与表情回应）
- [x] 联系人管理（搜索、好友申请、接受/拒绝与分组列表）
- [x] 在线状态
- [x] Web 端基础界面与响应式聊天布局
- [x] 消息持久化存储

### 阶段二：核心体验

- [x] 群组聊天（建群、改名、邀请、踢人、退群与解散）
- [x] 图片与文件消息
- [x] 语音消息
- [x] 消息已读回执与未读角标
- [x] Web 离线消息推送
- [x] 桌面端基础版本
- [x] 全局与会话内消息全文搜索
- [x] 桌面系统通知

### 阶段三：进阶功能

- [x] 单聊与群聊语音/视频通话
- [x] 单聊端到端加密
- [x] 多设备消息与已读状态同步
- [x] Android 移动端基础版本
- [ ] 聊天机器人与自动化
- [x] 消息引用与回复
- [x] 消息撤回与重新编辑
- [x] 表情回应
- [x] 消息转发、@ 提及与收藏
- [x] 贴纸与收藏表情
- [x] ZIP 批量导入个人收藏与发布商城
- [x] 消息就地编辑与编辑历史
- [ ] 定时发送与稍后提醒
- [ ] 消息翻译
- [x] 视频文件消息
- [x] 会话媒体相册与类型筛选
- [x] 语音消息倍速播放
- [x] 贴纸 DIY
- [ ] 群投票与接龙
- [x] 个人状态
- [x] 朋友圈
- [ ] 阅后即焚
- [x] 草稿云同步
- [x] 桌面托盘与系统未读角标
- [x] 命令面板与搜索快捷键自定义
- [x] 应用内文件下载、进度、取消与重试
- [x] 分类搜索、类型筛选、媒体缩略图与文件名检索
- [x] Web 客户端下载入口与平台推荐
- [ ] 视频消息录制与服务端转码

### 阶段四：企业级特性

- [ ] 组织架构与企业通讯录
- [ ] 企业审批应用
- [ ] 开放 API 与 Webhook
- [ ] 数据统计面板
- [x] 管理员后台
- [x] 审计日志
- [x] 内容安全与举报处理
- [ ] 系统压测
- [ ] 设备管理与远程登出
- [ ] 新设备登录通知
- [ ] 聊天记录导出与备份
- [ ] 多账号切换
- [ ] WCAG 2.1 AA 无障碍支持
- [ ] 性能与容量量化
- [x] 自建 OTA 更新服务（渠道、灰度、回滚与 Android 自动更新）
- [ ] 远程操控电脑
- [ ] 国际化文案母语校对

### 未做清单总览（单一真源）

在这里登记未完成的产品范围、验收条件和技术债。候选事项保留实施前提，目标版本在发版范围确认后登记。执行计划在开工前编写。[迭代路线图](ROADMAP.md)

#### 4. 用户体验与无障碍

- 系统验收 WCAG 2.1 AA。核查键盘顺序、可见焦点、弹层焦点捕获与归还、跳转主内容、对比度、读屏播报、减少动效及系统大字体，配套关键页面的自动化扫描。
- 补全搜索以外的桌面快捷键和快捷键一览，覆盖会话切换、标记已读和输入法冲突。
- 补齐骨架屏和页面级重试，统一加载、空态与错误态。为首次使用提供可跳过的引导，补充主动查看连接状态的入口。
- 评估移动端会话手势、返回手势和触感，并在旧 WebView 上复核横屏、安全区及系统手势冲突。
- 补充日语、韩语文案的母语校对。

#### 5. 性能与容量

- 先建立首屏包体、启动到可交互、长列表帧率和内存基线，再确定优化范围和预算门禁。
- 测量旧 Android WebView 的冷启动和内存，复核长会话切换、图片解码、预签名请求去重与缓存淘汰，验证断线重连按水位补齐。
- 量化 PostgreSQL 慢查、WebSocket 并发连接、消息扇出和 P99，输出可重跑的压测与容量记录。
- 在单实例基线之后，验证 Redis 分发的多副本单体、WS 会话配置以及扩容收益，再评估独立伸缩的必要性。

#### 6. 工程质量与平台分发

- 收敛接口文档、错误码与 API 契约，逐步扩展帧与接口的回归测试。
- 补前端统一渲染测试辅助和薄弱路径覆盖，评估提交信息自动校验。覆盖率目标见 6.2。
- macOS 公证与 Windows 系统代码签名依赖相应证书。iOS 打包和 TestFlight 分发依赖 Apple Developer 账户、签名及实际安装验收。

#### 7. 远程操控电脑

面向聊天用户的桌面协助，由被控方授权，并提供全程可见提示、随时断开和会话审计。观看、输入和剪贴板权限由被控方分别确认，升级权限需重新授权。实施前明确 Linux Wayland 屏幕分享的系统授权边界，并先验证设备会话和审计能力。

#### 8. 产品扩展

| 范围       | 待实现事项与依赖                                                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 账号与隐私 | 设备管理、逐设备登出、新设备登录通知和多账号切换共用设备会话与数据隔离。群聊端到端加密需单独设计，阅后即焚需厘清端到端删除、对象回收和审计。 |
| 聊天与媒体 | 定时发送与稍后提醒、消息翻译、语音转文字、视频消息录制与转码、聊天记录导出与备份、群投票与接龙。                                             |
| 自动化     | 聊天机器人、开放 API 与 Webhook。                                                                                                            |
| 团队与运营 | 组织架构与企业通讯录、企业审批和独立的数据统计面板。管理端已有运营概览。                                                                     |
| 部署       | 有多集群编排需求时再评估 Kubernetes 部署。                                                                                                   |

#### 分级技术债

🔴 数据或安全风险，优先处理。🟡 体验或可维护性问题。⚪ 增强项或当前设计边界。

| 级别 | 范围               | 条目                                                                                                                                                                                                                                                                         |
| ---- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ⚪   | 认证与会话         | 多设备会话管理与「单设备登出」：无 device/session 表，`logout` 只能全量踢或不踢，本批次选不踢                                                                                                                                                                                |
| ⚪   | 认证与会话         | `verification_codes` 表只写审计不读，无审计查询入口                                                                                                                                                                                                                          |
| ⚪   | 认证与会话         | Swagger 文档：Task 11 按 D3 不引 swaggo，**记债给 B7** 统一补                                                                                                                                                                                                                |
| ⚪   | 认证与会话         | `scan` / `confirm` 两端点未加 `LimitByIP`（spec 未给额度，未自造数值）。两者都要 Bearer 令牌，滥用面已受限，待有真实流量数据再定                                                                                                                                             |
| ⚪   | 认证与会话         | 改密后当前设备也会被登出（`token_version` 全量递增）。若要保留当前会话，需在改密响应里下发新令牌对                                                                                                                                                                           |
| ⚪   | 贴纸商城           | 发布上限 20 / 单包贴纸上限 500 的校验是「先 COUNT 后 INSERT」两步，同一用户并发连发可少量越过上限（TOCTOU）。上限是防滥用软护栏、越界量以并发度为界、且全是用户自伤面，收紧需事务内 advisory lock（`pg_advisory_xact_lock(owner_id)`）或 serializable 重试，待有真实滥用再上 |
| ⚪   | 贴纸商城           | 商城分类 / 搜索 / 热度排序未做（H1b-i 有意不做，需要时再加）                                                                                                                                                                                                                 |
| ⚪   | 贴纸商城           | H1c 付费贴纸为候选，未立项（数据模型未预留 price 字段）                                                                                                                                                                                                                      |
| ⚪   | 媒体与相册         | 视频消息**不支持录制**（裁决 M1 仅文件选择）；也不做服务端转码/多码率，等真实出现「大视频发不动」再上                                                                                                                                                                        |
| ⚪   | 媒体与相册         | 相册无搜索 / 时间范围过滤 / 按大小排序（seq 游标够用；spec §7 明确不做）                                                                                                                                                                                                     |
| ⚪   | 媒体与相册         | 相册 `has_more = len(items)==limit`，当页若有脏 content 被跳过会偏保守报 `false`，可能提前截断分页。脏 content 属病态数据，且「单条坏数据不使整页失败」是有意取舍                                                                                                            |
| ⚪   | 媒体与相册         | 转发视频消息不重建实时帧（`contentPayloadFromMessage` 对 video 返回 false，沿用既有语义）：目标会话要刷新后经 REST 历史才看到                                                                                                                                                |
| ⚪   | 媒体与相册         | 相册组件测试用 `vi.mock("@yuanchat/shared")` 而非 MSW（`packages/ui` 未引 msw 依赖）；MSW 四态由 shared 包单测与 E2E 覆盖                                                                                                                                                    |
| ⚪   | 媒体与相册         | 视频消息不进全文检索、不进内容审核（与 image/file/voice/sticker 现状一致，审核仅对文本生效）                                                                                                                                                                                 |
| ⚪   | 媒体与相册         | `content->>'thumb_key'` 无表达式索引：`CanRead` 的 `key OR thumb_key` 与 GC 的 `IN` 都走不到 `idx_messages_content_key`。两处均为低频路径，等实测慢查询再补索引                                                                                                              |
| ⚪   | 消息编辑与通用附件 | **`mockServiceWorker.js` 进了生产 dist**：它是 `public/` 静态资源原样复制，未经 vite 转译（内含 `?.`），但 MSW 启动被 `import.meta.env.DEV` 静态门禁掉、生产从不注册它，故只是 ~8KB 死重量，不构成 es2019 违规                                                               |
| ⚪   | 消息编辑与通用附件 | **编辑不改 `seq`、不重排消息位置**（有意：编辑不是新消息），故编辑一条旧消息不会把它顶到会话底部；会话列表预览仅当被编辑的是最后一条时才变                                                                                                                                   |
| ⚪   | 消息编辑与通用附件 | **编辑历史无分页**：`MaxEditCount=20` 已是天然上限，一次全量返回                                                                                                                                                                                                             |
| ⚪   | 消息编辑与通用附件 | **E2EE 消息不可编辑**（服务端无明文，无法重跑审核也无法比对差异），与撤回一致                                                                                                                                                                                                |
| ⚪   | 通话               | **群通话中途加入最多等 2s 才出画面**：靠 `keyframe-max-dist=30`（15fps）周期性关键帧，未在新对端加入时主动 force-keyframe。加入 `GstForceKeyUnit` 上行事件即可缩短                                                                                                           |
| ⚪   | 通话               | **MJPEG 帧走 JPEG 而非零拷贝**：每帧在助手进程编码 JPEG、再由 WebView 解码，1v1 640×480 实测约 225KB/s 本机环回。够用，但比共享内存/`gtksink` 方案多一轮编解码                                                                                                               |
| ⚪   | 通话               | **助手进程崩溃不自动重启**：`ensure_helper` 只在下次命令时重建，当前通话不会自愈（表现为这一通电话没有声音/画面，挂断重拨即恢复）                                                                                                                                            |
| ⚪   | 通话               | **`native_rtc_available` 每次都真的 make 一次元件**：四个元件各实例化一遍，仅在装载与探测时调用，未做缓存                                                                                                                                                                    |
| ⚪   | 群头像             | `GroupAvatar` 三列布局（5 人及以上）的空头像格只出色块不写字：格子仅外框 1/3 宽，写字必糊。两列及以内才取昵称首字                                                                                                                                                            |
| 🔴   | 媒体对象权限       | 明文媒体消息写入对象引用前缺少上传归属或读取授权校验。需覆盖历史对象、转发与跨端待发，再复核消息引用与下载签名的授权链。                                                                                                                                                     |
| 🟡   | Android 本地保险库 | 模拟器换账号后在商城选文件时出现一次保险库会话失效提示，点「重试」后恢复。需隔离复现触发条件并核对从系统选择器返回的会话恢复。                                                                                                                                               |
| ⚪   | 对象存储与桌面集成 | `downloadCache` 的 key 改成了 `key + "\n" + name`，附件与内联各占一条缓存。同一对象既内联渲染又点下载时会签两次 URL —— 两条签名的查询串不同，本就不能复用，属必要代价                                                                                                        |
| ⚪   | 对象存储与桌面集成 | `tauri-plugin-shell` 的 JS `open` 已被上游标记废弃、推荐 `tauri-plugin-opener`。换过去后 `open_external` 命令与 `openExternal` 的注入点可一起删掉，前端无需改动                                                                                                              |
| ⚪   | 离线消息           | **离线发送仅限文本**：图片/文件/语音依赖预签名 URL（需联网），outbox 暂不入队非文本消息                                                                                                                                                                                      |
| ⚪   | 下载、搜索与托盘   | **下载目录迁移开关（低优先级改进，2026-11-07）**：在目录设置处选择是否将已有下载移动到新位置；尚未实现，当前只改变后续下载目标、旧文件保留原位                                                                                                                               |
| ⚪   | 下载、搜索与托盘   | Android 下载默认保存在应用私有目录，原件随应用卸载移除。用户已可手动另存公共副本，自动保存公共下载目录仍待实现。                                                                                                                                                             |
| ⚪   | 下载、搜索与托盘   | **本地库离线搜索**：只抽了 `searchSource` 接口层，实现仍只有服务端                                                                                                                                                                                                           |
| ⚪   | 下载、搜索与托盘   | **命令面板无拼音首字母匹配**（中文模糊匹配是独立课题，刻意不自造）                                                                                                                                                                                                           |
| ⚪   | 下载、搜索与托盘   | **Linux 托盘 tooltip 不可见**：libayatana 不导出该属性，`setTooltip` 在 Linux 实际为空操作，未读数由托盘菜单项承载                                                                                                                                                           |
| ⚪   | 下载、搜索与托盘   | **Web 默认保存回落**：未授权目录或浏览器不支持时由浏览器接管，应用不能确认其最终保存或取消系统保存提示；授权目录直写不受此限制                                                                                                                                               |
| ⚪   | 下载、搜索与托盘   | **GNOME 上托盘左键行为依 shell 扩展而定**：libayatana 的 SNI 项在部分 GNOME 版本上左键弹菜单而非直接 Activate，「打开元聊」菜单项走同一条 activate 路径兜底                                                                                                                  |

### 已解决的技术债

更早的修复明细与当时的测试结果见 [v0.7.2 发版时的主计划](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md)。

#### 认证与会话

- 统一注册与登录路由和新密码校验规则，完成手机号移除和邮箱或元聊号登录。扫码轮询绑定发起端，通过浏览器预检并在取消时终止。无内容响应已跳过 JSON 解析。[认证历史验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L330-L399) · [客户端与认证交付](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)
- 改密、重置或封禁后，旧凭据的 REST 请求和 WebSocket 连接及时失效，迟到的撤销事件跳过新会话。找回密码统一已注册和未注册邮箱的响应，验证码并发只允许一次有效发送与一次票据消费。[认证执行记录](superpowers/plans/2026-11-07-auth-reliability.md#执行记录)
- 离线、服务端错误或刷新响应格式异常时保留登录并允许重试。明确失效时仅清理发出请求的原会话。[离线刷新验收](superpowers/research/2026-11-24-auth-refresh-acceptance.md)

#### 本地数据与文件

- 本地保险库已保护密钥、可读历史和待发记录，迁移确认入口收敛到「设置 → 账号与安全」。Web 验证服务工作线程接管，Linux 验证冷启动回读与子窗口隔离，Android 验证同签名升级和密钥缺失时保留密文。[保险库验收](superpowers/research/2026-12-04-local-vault-acceptance.md#web-与原生存储)
- 同源双标签使用存储租约与写代次隔离旧写者。真实 Chromium 分别在启用和禁用 Web Locks 时冻结首标签，验证第二标签接管并收到消息确认，旧标签恢复后写入被拒绝。[双标签冻结接管](superpowers/research/2026-12-04-local-vault-acceptance.md#web-双标签冻结接管)
- 重连保留待发及失败消息。原生附件重启后可手动重试，收到服务端确认后清理待发记录。原生文件单次 IPC 读写限制为 1 MiB。Android 已验证 PNG 打开时的 MIME 与临时读权限，以及摘要不匹配的安装包被拒绝并删除。[下载与重试实测](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)
- Android 冷启动可读取下载目录，失败可重试。聊天附件和设置可定位到应用内记录并打开或另存副本。桌面可切换或恢复默认目录，Web 授权目录可保存并查看位置。未确认附件隐藏不可用的下载按钮和进度占位，失败提示贴近气泡。[跨端下载机制](FEATURE_MECHANISMS.md#7-应用内下载与跨端保存) · [失败提示间距](superpowers/research/2026-11-25-typography-and-vault-pause.md#文件消息提示间距)

#### 消息、媒体与通话

- 同一消息版本的并发编辑仅提交一次正文与历史。编辑重新审核，实时和历史时间统一到 UTC 微秒。已修复刷新后引用内容丢失、编辑光标错位、编辑角标触控区域过小、Mock 菜单缺项及退页时的 WebSocket 误报。[消息编辑回归](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L516-L555)
- 修复普通文本发送与编辑超长时缺少明确提示。三端验证 4,001 个 Unicode 码点被拦截并保留输入，4,000 个可提交。[长度边界验收](superpowers/research/2026-12-07-sticker-tools-and-drafts-acceptance.md#草稿长文本与下载签名)
- 核实已有的同对象下载签名去重。Web 同签名用途的八次并发读取只产生一次真实请求，单测验证失败后可重试。[下载签名验收](superpowers/research/2026-12-07-sticker-tools-and-drafts-acceptance.md#草稿长文本与下载签名)
- 修复贴纸直传缺少上传账号校验与换选坏 ZIP 后旧候选仍可提交。服务端绑定图片票据，收藏保留已有授权路径。客户端撤销旧 ZIP 选择，同时保留商城手选项。[贴纸双入口验收](superpowers/research/2026-12-07-sticker-tools-and-drafts-acceptance.md#zip-到收藏与商城)
- 群聊双勾以其他当前成员的最低已读水位为准，实时回执与重载一致。本人消息从本人未读中扣除。会话列表已批量查询对端和最后一条可见消息，250 会话的 PostgreSQL 样本由 452 次 SQL 降至 4 次。[已读实测](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L713-L720) · [群聊与查询验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1335-L1339)
- 贴纸目录、商城与收藏使用稳定复合游标，表情选择器可续页及重试，发送时校验使用权限。贴纸封面已纳入回收引用并修复缓存命中后的占位。视频封面已补对象授权与回收引用，视频抽帧黑屏和演示语音加载已修复。[贴纸与媒体历史记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L401-L475) · [分页验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1336)
- 修复生产 TURN 配置和 Linux 首次 Opus 协商失败。摄像头关闭时切黑帧并释放设备，重开后等待首帧，丢包时调整码率。Linux AppImage 通话助手已在同一 AppRun 环境通过宿主 GStreamer 能力探测。[通话历史验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L562-L588) · [Linux 通话回归](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1340-L1341)

#### 客户端体验与版本分发

- Android 冷启动曾在系统图标退场和登录页出现之间短暂白闪。改为首屏可绘制后交接，Android 13 真机三次冷启动共 736 帧未检出空白帧。[真机复验](superpowers/research/2026-12-24-client-acceptance.md#android-冷启动)
- 登录页的服务器地址弹窗缺少完整遮罩并出现滚动条，草稿版本选择紧贴输入框。已修正弹窗层级、键盘可用高度与版本按钮间距，Linux 540×640 原生窗口和 Web 窄屏均已复验。[客户端验收](superpowers/research/2026-12-24-client-acceptance.md)
- 桌面重复点击会话内搜索可复用并聚焦已打开的窗口。WebView 默认右键菜单已关闭，消息菜单和键盘复制粘贴仍可用。托盘唤回已同步未读状态。[Linux 原生验收](superpowers/research/2026-11-14-desktop-fixes-acceptance.md#真实界面结果) · [搜索和托盘记录](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)
- 桌面改密弹窗恢复遮罩。保险库与端到端加密卡片统一样式及间距，保险库锁定确认框的遮罩覆盖整个应用视口。[改密弹窗验收](superpowers/plans/2026-11-07-auth-reliability.md#执行记录) · [保险库设置验收](superpowers/research/2026-12-04-local-vault-acceptance.md#设置入口)
- Android 修复输入区随键盘开合回弹闪动、聊天与资料等页面状态栏留白，以及早期发送后未滚底和窄屏气泡溢出。桌面贴纸商城使用静态首帧、预取和离屏卸载改善滚动。移除应用内字号偏好后，侧栏标签按默认排版完整显示。[移动端与商城实测](superpowers/research/2026-11-24-mobile-layout-and-sticker-scroll.md#真实平台证据) · [窄屏历史验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L721-L756) · [默认排版验收](superpowers/research/2026-11-25-typography-and-vault-pause.md#默认排版与侧栏)
- 客户端下载目录统一版本、文件名、大小与下载入口，长文件名在中间省略，加载骨架保持行布局。桌面和 Android 恢复更新说明，窄屏可换行并独立滚动。[下载目录验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1332) · [更新说明验收](superpowers/research/2026-11-24-update-notes-acceptance.md)
- OTA 版本优先级按 SemVer 比较，Android 自建源和 GitHub 按设备 ABI 选包并提供通用包兜底。Android 15 x86_64 模拟器验证了自建源同签名升级、重启及无更新响应，GitHub 选包独立核对发布资产和摘要。[OTA 核销记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1276-L1286)

#### 管理端与公开资料

- 管理消息和审核列表支持媒体预览、附件下载、签名重试及撤回后的权限失效。灰度变更可明确保存或取消，分页区分空态、失败和权限不足，审计已用真实 PostgreSQL 验证。[管理端验收](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L1333-L1334)
- 贴纸与公开内容的审核缺口已补齐，删除消息同步清理收藏，个人状态的清除和审计同事务完成。公开头像与昵称能实时同步到其他设备、联系人列表与消息气泡，清空头像恢复占位。朋友圈角标裁剪及迟到快照重亮已修复。[治理历史记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L423-L435) · [个人状态审核](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L783) · [公开资料验收](superpowers/research/2026-11-24-profile-debt-closure.md#真实客户端) · [朋友圈回归](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L625-L656)

#### 部署与工程质量

- 修复公网对象存储不可达和预签名失败，内网读写与公网预签名分别配置。修复原生附件打开和保存名称，REST 使用跨域白名单，桌面和生产网关分别补齐 CSP 和 HSTS。[对象存储历史核销](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L394) · [生产实测](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L696-L767) · [安全头记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L338)
- 已补独立 TypeScript 检查、ES2019 对齐与覆盖率门禁，集成测试使用隔离的数据库和 Redis 夹具。限流采用 Redis 原子令牌桶，消息分发可配置 Redis 后端。[类型与门禁记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L550-L553) · [后端与夹具记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L772-L785)
- 缩小 Docker 构建上下文，修复 Linux GStreamer 依赖、macOS 通用包漏装通话助手、Android 下载下架 SDK 工具三处打包故障。[打包历史记录](https://github.com/liaojie1314/yuanchat/blob/v0.7.2/docs/MASTER_PLAN.md#L665-L694)

### 功能与验收记录

#### 2.12 生产上线与真机实测

生产反向代理和第一批原生安装验证随 v0.6.0 完成。涉及宽度、换行和溢出的 UI 修复在 E2E 中核对实际布局尺寸。[部署指南](deploy/self-hosted.md)

#### 3. 数据安全与可靠性

账号吊销、扫码与找回、附件访问、消息编辑和部分媒体问题已完成相应回归。[认证验收](superpowers/plans/2026-11-07-auth-reliability.md#执行记录) · [数据与媒体治理](superpowers/specs/2026-11-07-data-and-media-hardening-design.md)

#### 9. 离线本地消息库与运营仪表盘

离线历史、待发恢复与管理端运营概览已实现。保险库旧数据接管、Web Worker、原生存储和多标签暂停恢复的验证详见实测记录。[离线设计与落地](superpowers/plans/2026-09-26-offline-store-and-ops-console.md) · [保险库验收](superpowers/research/2026-12-04-local-vault-acceptance.md)

#### 10. 搜索体验与命令面板

全局和会话内搜索覆盖桌面、手机和 Web 的各自入口。桌面会话内搜索会复用窗口并请求前台聚焦。[搜索执行记录](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度) · [聊天协议](CHAT_API.md)

#### 11. 自建 OTA 更新服务

已实现渠道、灰度、回滚和安装包匹配。Android 自建源与 GitHub 的安装证据按设备和版本记录，具体范围见执行与部署记录。[OTA 实测](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度) · [发版指南](RELEASE.md)

#### 12. 部署架构决策

沿用 Go 单体。先量化单实例瓶颈并验证多副本分发，再根据真实负载评估独立伸缩的子域。[系统架构](ARCHITECTURE.md)

#### 13. 应用内下载

桌面可配置下载目录并定位文件。Android 支持打开应用内文件和另存副本，Web 支持授权目录与浏览器保存。目录、重试、资源所有权和各平台验收见现有机制与记录。[功能机制](FEATURE_MECHANISMS.md) · [下载执行记录](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)

#### 14. 托盘、命令面板、OTA 分发与认证

托盘、快捷键、客户端分发和邮箱或元聊号登录已交付。v0.7.1 的 Linux 与 Android 正式安装及旧生产环境验收，按执行记录中的具体设备、安装格式和来源计算。[正式验收](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)

#### 15. 技术债集中复核

本轮完成本地保险库、Android 启动屏、Linux 通话摄像头选择，以及认证、媒体、公开资料、移动端布局和后台相关回归。格式与平台边界分别见相应记录。[保险库](superpowers/research/2026-12-04-local-vault-acceptance.md) · [移动端冷启动](FEATURE_MECHANISMS.md#163-移动端冷启动画面) · [移动端布局与贴纸](superpowers/research/2026-11-24-mobile-layout-and-sticker-scroll.md) · [公开资料](superpowers/research/2026-11-24-profile-debt-closure.md)

#### 16. 贴纸工具与草稿同步

贴纸 ZIP 可批量加入个人收藏或直接发布到商城，保留 GIF 和 WebP 动画。贴纸 DIY 支持裁剪、加字与透明 PNG。个人草稿在符合条件的会话按版本跨设备续写，端到端加密单聊留在设备本地。[执行计划](superpowers/plans/2026-12-07-sticker-tools-and-drafts.md) · [三端验收](superpowers/research/2026-12-07-sticker-tools-and-drafts-acceptance.md) · [草稿版本选择复验](superpowers/research/2026-12-24-client-acceptance.md#草稿冲突与项目截图)

其他已交付能力的细节见[认证设计](superpowers/specs/2026-08-23-auth-completion-design.md)、[贴纸商城记录](superpowers/plans/2026-08-09-h1b-sticker-market.md)、[会话媒体设计](superpowers/specs/2026-09-02-media-album-video-design.md)、[消息编辑设计](superpowers/specs/2026-09-05-message-edit-design.md)、[通话设计](superpowers/specs/2026-09-06-voice-video-call-design.md)和[朋友圈设计](superpowers/specs/2026-09-13-moments-design.md)。

## 六、设计原则

### 6.1 视觉设计

采用独立的现代简约风格，覆盖明暗主题与不同屏幕尺寸。组件可达性目标为 WCAG 2.1 AA，完成度见未做清单。[设计规范](design/)

### 6.2 工程规范

维护四语种、旧 WebView 兼容和项目测试门禁。后端 80%、前端 60% 是长期覆盖率目标，当前阈值随各包基线逐步推进。[项目约束](../AGENTS.md) · [当前测试门禁](DEVELOPMENT.md)

## 七、GitFlow 分支规范

使用 main 作为发布主分支、dev 作为开发主线。开发与合并规则见[项目指南](../AGENTS.md)。

## 八、Commit 信息规范

采用 Conventional Commits，按完整功能或修复提交。[提交约定](../AGENTS.md)

## 九、开发环境配置

依赖版本、本地启动、打包、测试和停止命令见[开发指南](DEVELOPMENT.md)。

## 十、数据存储

PostgreSQL 保存持久数据并提供全文检索，Redis 保存临时状态，MinIO 保存对象。[架构与数据流](ARCHITECTURE.md) · [数据库设计](DB_SCHEMA.md)

## 十一、安全设计

使用 HTTPS、访问令牌和轮换刷新令牌保护账号、对象和长连接。浏览器鉴权走 Authorization 请求头，引入 Cookie 鉴权时需补相应的 CSRF 策略。证书和响应头以部署配置为准，本地保险库与单聊端到端加密的边界见机制文档。[部署安全](deploy/self-hosted.md) · [功能机制](FEATURE_MECHANISMS.md)

## 十二、交付节奏

版本号与交付内容随实际发版记录，安装包和变更说明见 [GitHub Releases](https://github.com/liaojie1314/yuanchat/releases) 与 [CHANGELOG](../CHANGELOG.md)。发版门禁见[发版指南](RELEASE.md)。

2026-12-07 正式发布 v0.7.2。合入 `main` 的 `dev` 提交 `2347819` 已通过全量本地和远端 CI，
发版前已在本地构建 Linux Deb、AppImage、RPM 和 Android ARM64 包。`release-it` 发布的标签和
远端 `main` 指向 `217cb72`。GitHub 五项打包均通过，20 个发布附件及七项桌面更新条目的地址
和签名已核对。生产服务待迁移。[开发分支 CI](https://github.com/liaojie1314/yuanchat/actions/runs/47331512234) · [发布作业](https://github.com/liaojie1314/yuanchat/actions/runs/47776383860) · [安装包](https://github.com/liaojie1314/yuanchat/releases/tag/v0.7.2)

## 十三、文档索引

- [迭代依赖](ROADMAP.md)
- [系统架构](ARCHITECTURE.md)、[功能机制](FEATURE_MECHANISMS.md)、[聊天协议](CHAT_API.md)、[数据库设计](DB_SCHEMA.md)
- [开发与测试](DEVELOPMENT.md)、[故障排查](TROUBLESHOOTING.md)、[发版](RELEASE.md)
- [自托管](deploy/self-hosted.md)、[环境变量](deploy/env.md)、[服务器与域名](deploy/server-and-domain.md)、[日志](observability/logging.md)
