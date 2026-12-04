# 管理端媒体、灰度编辑与前端可达性审计

审计日期：2026-11-07。代码基线为本地 `dev` 的 `1196df9`；当前
`feature/data-and-media-hardening` 的 `78c5476` 与该基线代码相同，差异为文档整理。
本记录汇总两轮静态只读审计，不是 fresh 测试、浏览器实测或全站无障碍认证。

审计遵循仓库 `AGENTS.md`、Claude 项目记忆与 codebase-memory 图谱探索流程；
无障碍部分另参考 accessibility-compliance 技能。未启动服务、访问生产后台、
修改产品代码或重跑覆盖率。以下代码行号对应上述代码基线。

## 1. 结论与执行边界

- 管理端图片灰块存在确定性加载死锁；视频缺失前后端完整读链，不能只改样式。
- 灰度已有范围校验与失败回滚，主要需要明确百分比、显式保存及可靠的反馈状态。
- J1/J9 已有部分实现，不能按旧债描述从零重做；J8 发现启动时也会触发的字号变量错误。
- B7/B8 已有覆盖率门禁、UI 测试初始化与后端隔离夹具，但仍缺若干前端质量基础。
- 推荐按完整功能组交付，每组通过对应测试与真实验收后再收口；不把全站 J1–J9
  或 WCAG AA 一次性标记完成，不把四语 key 校验当作 ja/ko 母语校对。

本记录中的尺寸、交互方案属于推荐设计；最终范围由对应 design/plan 确认。
文档清单的当前状态只能依据实际代码、fresh 检查及独立验收记录更新。

## 2. 管理端媒体预览

### 2.1 已确认的问题

| 问题                     | 代码证据                                                                                                                                                 | 影响                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 图片加载死锁             | `apps/admin/src/components/MessageMedia.tsx:72` 初始化 loading；`:81` 签名成功只写 URL；`:108` 在 loading 时不挂载 img；`:114` 仅 img.onLoad 能写 loaded | 请求成功也永久停在 Skeleton，缩小尺寸不能修复            |
| 图片/贴纸撑高行          | 同文件 `:20`、`:22` 固定为 160×120、96×96                                                                                                                | 表格密度低，且没有点击查看原图入口                       |
| 音频控件与恢复不足       | 同文件 `:124`–`:145` 使用原生 audio controls，只请求一次                                                                                                 | 出现原生黑条；无媒体解码错误反馈、失败重试及签名过期恢复 |
| 视频前端缺失             | 同文件 `:190` 的 switch 与 `:213` 的 TYPE_LABEL 均没有 type=5                                                                                            | 合法视频内容回退为空文本                                 |
| 视频后端缺失             | `server/internal/service/admin_service.go:535` 的 ExtractMessageMedia 只放行图片、文件、语音、贴纸                                                       | 只加视频 UI 仍会得到 404；响应也没有封面 URL             |
| 内容审核未复用媒体单元格 | `apps/admin/src/pages/MessageAudit.tsx:45` 使用 MessageMediaCell；`ModerationQueue.tsx:62` 只取 content.text                                             | 命中消息 tab 的媒体内容仍可能为空                        |
| 文件失败静默             | `MessageMedia.tsx:152`–`:161` 吞掉签名失败                                                                                                               | 操作者只看到按钮恢复，无法判断失败原因或结果             |

### 2.2 推荐完整行为

列表采用固定 48×48 px 缩略区，配类型、文件名或时长等必要信息。图片、贴纸与视频
保持紧凑行高；视频封面叠播放标记。列表不直接放大图或完整播放器。

- 图片拿到 URL 后立即挂载 img，由同尺寸 Skeleton 覆盖到 load；API 与媒体加载
  错误均显示可重试状态。重试清旧 URL、重新签名，卸载或消息变化后忽略迟到响应。
- 点击图片/贴纸打开大图；点击视频按需获取新签名并打开播放浮层，关闭即停播。
  视频缺封面时显示固定图标，不阻断原视频播放。
- 语音使用设计系统按钮、时长与播放状态，播新停旧；请求中防重复触发，失败可重试，
  离页/登出停止。现有 voicePlayer 的同 ID 再点击是“停止并回到开头”，若直接复用，
  控件必须表达停止语义，不能用暂停图标暗示保留播放位置。
- 命中消息 tab 复用 MessageMediaCell。文件保留文件名与下载入口，只补必要的
  加载/失败反馈，不增加在线文档阅读器或举报详情系统。
- 空列表、无媒体、缺封面、坏数据和请求失败分别处理；不得用空白或永久骨架替代。

### 2.3 复用与授权边界

`packages/ui/src/index.ts:51` 已导出 ImageLightbox、VideoPlaybackOverlay，admin 也已
声明 `@yuanchat/ui` 依赖。可以复用展示壳，但现有浮层并不具备完整加载、错误、重试
和焦点管理：`ImageLightbox.tsx:120` 是裸 img，`VideoPlaybackOverlay.tsx:65` 是原生
video。补共享能力时保持原调用方式兼容，并回归聊天/相册等调用方。

不能原样复用内部调用普通用户下载 API 的 MessageVideo、MediaVoiceRow。
`ConversationMediaView.tsx:297` 的 MediaVoiceRow 调用 getDownloadUrl(key)，它要求普通
成员授权；管理端必须继续从自身 API 获取 URL。`chat/voicePlayer.ts:89` 接收 URL，
没有成员鉴权耦合，可以复用，但异步媒体错误当前只停播，需给 UI 可见失败反馈。

服务端沿用 `GET /api/v1/admin/messages/:id/media`，增加视频类型及可选 `thumb_url`；
封面键只能从目标消息的 content.thumb_key 提取，不增加客户端任意 key 签名入口。
封面失败不应连带阻断可播放的原视频。

- `server/internal/router/router.go:462`、`:485` 已真实注册 JWT + RequireAdmin 的专用
  管理端读通道。`middleware/admin.go:37` 每请求查库校验 role/status。
- `repository/admin_repo.go:130` 的 FindMessage 通过 GORM 排除软删除；撤回后的拒签
  依赖消息 content 已清空。验收需覆盖撤回与软删除后不再签发，不能只查一个 status。
- text/system/E2EE/坏数据继续不可预览，不为展示绕过授权或解密边界。
- `handler/admin.go:45` 的 URL TTL 为 600 秒，已签出的 URL 在 TTL 内不能即时追回。
  前端不持久化签名，打开和重试重新请求鉴权。
- 协议变动同步 `docs/CHAT_API.md:1183`；普通用户 ObjectACL 规则保持独立。

### 2.4 测试与真实验收

当前 admin 只有 Releases.test.tsx、api401.test.ts，没有 MessageMediaCell 测试、
admin MSW handlers 或 admin E2E。服务端 `service/flagged_ugc_test.go:472` 与 `:507`
覆盖四类提取及软删后的拒读，未覆盖视频、封面和真实 HTTP 鉴权/对象读取。

需要补齐：

1. 组件测试断言签名成功后 img 已挂载，再触发 load/error；覆盖重试、卸载、过期、
   无封面视频、语音播新停旧及文件错误。不能只断言 Skeleton 存在。
2. MSW 覆盖正常/空/错误/加载；使用可真实加载的媒体夹具，避免虚构 URL 掩盖问题。
3. 后端覆盖匿名 401、普通用户/降权 403、管理员成功、软删/撤回/坏数据拒绝及视频封面。
4. 无 Mock 的 admin → Go → PostgreSQL → MinIO 验收：真实图片、贴纸、音频、视频、
   文件读到字节并能打开/播放；验证重试、签名过期、离页停播和慢网固定占位。

真实对象是否存在、Content-Type、Range、CORS 与编解码能力尚未实测。图片加载死锁
可由源码独立确认，不能因此推断线上媒体链不存在其它问题。

## 3. 版本分发灰度编辑

`apps/admin/src/pages/Releases.tsx:459` 使用微型 number 输入，`:469` 失焦即保存，
没有百分号。`:197` 已有非空整数 0–100 校验、重复提交锁和失败恢复原值，应保留。
新建表单 `:364` 也使用 number，`:369` 直接 Number(value)，清空会立即变成 0，需一起处理。

推荐常态显示明确的百分比与编辑入口；编辑态采用固定宽度整数输入、百分号、保存/取消。
复用现有 Input/Button 和主题，不加滑块或数值控件依赖。

- 显式保存，Enter 保存、Esc 取消，失焦不写远端。输入阶段保留字符串；保存时拒绝
  空值、小数、负数、101、指数形式，0 与 100 为合法边界。
- 本地校验失败留在编辑态并关联提示；保存中锁定操作，成功响应后刷新服务端值。
- 请求失败保留已生效值和可重试草稿，明确标识保存失败，不能把草稿当作已生效值。
- 写成功但列表刷新失败须表达“已保存，列表刷新失败”，不能误报写失败或显示空列表。
- 0% 表示暂停下发，100% 表示全量。发布/回滚继续沿用现有确认流程。
- 保持按记录编辑：`server/internal/service/release_service.go:145` 的桌面分发要求
  基础记录和格式变体灰度同时命中，不能把变体比例显示成简单继承基础值。

PATCH 无需改协议。`handler/admin_release.go:59` 已有指针整数与范围校验，
`service/admin_release.go:119` 写审计。平台/架构/版本/对象键仍不可改。

现有 `apps/admin/src/__tests__/Releases.test.tsx:70` 主要覆盖失败、空值/小数、
发布/回滚失败与重复登记。应追加成功保存、键盘行为、防重复、刷新失败、四态及新建表单
边界。真实验收使用隔离测试版本验证 100 → 部分 → 0、刷新持久化、审计和基础/变体双灰度，
不修改生产正式版本作测试。

## 4. 共同列表状态问题

`apps/admin/src/hooks/usePagedQuery.ts:28` 在 catch 中把 list/total 清零，未暴露 error，
因此失败会冒充空态。该 hook 有 10 个调用方，覆盖用户、会话、消息、审核、表情包、
版本和日志等页面。

最小修订是补错误状态、重试、旧数据保留及迟到请求防护；各调用方正确区分首屏加载、
真实空结果、带旧数据刷新和失败。共享 hook 修改后回归所有调用方分页/筛选，不能只在
Releases 外面加一条错误文案。

## 5. J1–J9 与 B7/B8 的连贯执行组

### 5.1 测试基础与门禁（B7/B8）

已完成部分不得重做：UI 的 `src/__tests__/setup.ts:1` 已统一初始化 i18n、固定 en-US，
并处理主题持久化语言；后端 testutil 隔离夹具已有独立完成记录。

当前前端剩余工作：

- 没有统一 render helper；先收敛本轮涉及的 Router、Store、locale、挂载/清理方式，
  不机械重写全仓测试，不建立无需求的通用测试框架。
- `.github/workflows/ci.yml:33` 仍临时 pnpm add coverage-v8，依赖未正式登记 root/lockfile。
- UI 阈值仅 statements/lines=53，design-system 仅 statements/lines=46，缺函数/分支门禁；
  shared 已有四种维度阈值。
- design-system 当前仅 tokens、i18nDocumentLang 两份测试；skins.ts 与
  legacyWebViewCompat.ts 确实未补测。
- CI `:47` 显式类型检查只有 web/desktop，admin 未覆盖。

先跑 fresh coverage，再针对真实缺口补测、上调阈值；MASTER_PLAN 中旧覆盖率百分比不能
作为当前证据。验收 frozen-lockfile 安装不修改锁文件、LANG=C.UTF-8 测试/coverage及相关
包类型检查。helper 必须证明用例间没有登录态、locale、Store、定时器泄漏。

### 5.2 浮层键盘与读屏（J1/J2）

已有 ConfirmDialog 焦点循环、Esc、初始焦点、关闭恢复及测试（组件 `:51`，测试 `:63`）；
CloseBehaviorDialog 也有循环。Android 返回已在部分浮层和父层内部栈处理，
例如 `ContactsScreen.tsx:63` 会先关闭加好友，不能按“子组件未注册”认定手机返回全部缺失。

真实缺口包括 AddContactModal 缺 Esc/焦点陷阱/恢复；多个群组、邀请、改密、服务器弹窗
分别自绘；CommandPalette 的键盘处理在输入框，没有完整模态焦点约束。
MainLayout `:192`、`:301` 的 Outlet 容器为普通 div，未发现 skip link，导航当前项也未
统一 aria-current。`:284` 主题按钮 title 仍硬编码中文，应补四语。

从已有焦点纪律提炼最小共享处理，逐个接入弹窗/抽屉：初始焦点、Tab/Shift+Tab、仅最顶层
消费 Esc、焦点恢复、嵌套浮层。保持 Android 返回优先级；搜索的路由页/原生窗口模式
不能错误套用模态陷阱。新增 Web API 前确认旧 WebView 兼容性，不能仅靠新浏览器 inert。

Toast 已有 role=status，NetworkBanner 已有 polite live region；聊天虚拟消息流
`ChatWindow.tsx:549` 没有新消息播报。应使用独立稳定区域，只播新到达消息和相关在线变化，
排除历史补页、离线恢复、自身发送与切会话重绘，不能给虚拟列表整体加 live 后重复读整页。

验收分开记录键盘逐流程、真实浏览器 axe 与可用 Android TalkBack/返回实测。
自动扫描通过不等于全站 WCAG AA 或全部屏幕阅读器验收。

### 5.3 字号与动效（J7/J8）

字号存在启动即触发的接线错误：`themeStore.ts:80`、`:166` 将 FontScale 的 normal/large
字符串写入 --font-scale；`tokens.ts:173` 已有数值映射；`tailwind.config.ts:74` 却使用
calc(rem \* var(--font-scale))，该值不合法。setFontScale 当前只有测试调用，没有设置 UI；
测试 `themeStore.test.ts:98` 仅断言 Store，没有断言 CSS 数值/实际字体。

先复用映射修两个写入点、验证默认字号，再接通用设置字号选择与预览。字体修复会改变
全站实际排版，必须单独完整验证；保持根字号 14px 的既有刻度及 px 触控下限。

动效只有 NetworkBanner 的 motion-safe 处理。global.css 没有 reduced-motion 全局规则；
光球 `:317`、扫描光带 `:386` 持续运行，Web/Desktop 登录仍监听 mousemove。
MessageBubble.tsx:938 声称 TypingIndicator 由全局降级，但实现未兑现。

用系统 prefers-reduced-motion 关闭装饰动画/跟随，保留静态加载提示，响应偏好运行时变化，
不增加动画库。验证各字号档、冷启动、浏览器 200% 缩放、窄屏与 Android 大字体；重点查
对话框、表单、输入区、导航、表格滚动和关键动作可达，不能只断言 CSS 变量。

### 5.4 帮助与状态一致性（J3/J4/J5/J6/J9）

- J3：搜索组合自定义已做（ShortcutSection.tsx:12），手机隐藏。补基于现有行为的
  快捷键一览，显示实际保存的搜索组合，保留 IME/保留键校验。不创造新快捷键。
  若条目仍要求“所有动作可自定义”，仅补一览不能宣称这一扩展目标完成。
- J4：会话、消息、朋友圈、相册、商城、搜索、admin 已有局部 Skeleton；复用并按页面
  清单补漏。管理端图片死锁和共享媒体浮层属于确定缺口。MASTER_PLAN 的 CLS<0.1
  低于当前 AGENTS 的零 CLS 要求，本轮图片/列表按后者验收。
- J5：未发现通用 EmptyState/ErrorState，已有 ChatScreen 局部 EmptyState、admin
  EmptyRow 等。收敛小型展示组件，保留业务文案与重试；不得混淆暂无数据、鉴权与网络错误。
- J6：未发现首次使用引导，与 MASTER_PLAN 一致。最小形态为可跳过欢迎卡，连接
  添加好友、聊天/搜索、通用设置；按账号与服务器记住关闭，并可在帮助重开。
  不做引导框架，不在引导里申请权限。
- J9：NetworkBanner.tsx:28 已实现三态与断网恢复提示，旧“静默重连”描述应修正。
  剩余主动入口复用 useNetworkStatus，在设置/状态入口展示已连接、连接中、离线。
  `useNetworkStatus.ts:72` 只反映 navigator + WS，不能描述为网速/延迟或全后端健康检测，
  不另起轮询。

## 6. 验收与未做范围

每组新增/修改文案维护 zh-CN、en-US、ja-JP、ko-KR；正常/空/错/加载 MSW 用于开发和自动
测试，不代替真实后端验收。现有 web E2E 只启动 5173 用户端 Mock，不能替代 admin 实测。

本次没有 fresh 单元/集成/E2E/coverage，没有真实浏览器/读屏/Android 大字体结果，
也没有生产对象读取或媒体播放结果。后续报告应按页面、浏览器/设备、数据源和提交记录
完成范围，不能外推全部平台。

J10 的 ja/ko 母语校对属于外部人员验收；本轮只能保证翻译 key 与工程呈现，不能自行
标成母语校对通过。未新增视频转码、在线文档阅读器、举报详情、网络诊断服务、
全动作快捷键体系或通用 onboarding 框架。
