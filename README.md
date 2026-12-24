# 元聊 YuanChat

即时通讯软件 — 从零构建的现代 IM 解决方案。

**正式安装包**：[GitHub Releases](https://github.com/liaojie1314/yuanchat/releases/latest)（Web、Desktop 三平台，以及 Android 的 arm64 / arm / x86 / x86_64 四种分架构 APK 和通用 APK，由 GitHub Actions 自动打包）。

功能范围见 [MASTER_PLAN](docs/MASTER_PLAN.md#五核心功能清单)。[发版记录](docs/MASTER_PLAN.md#十二交付节奏) · [分平台安装验收](docs/superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)

## 在线体验

官方服务待迁移。下表列出既有域名和用途。

| 入口        | 地址                                                     | 说明                                                |
| ----------- | -------------------------------------------------------- | --------------------------------------------------- |
| **Web 端**  | **<https://chat.yuanyuan.blog>**                         | 支持 PWA 安装到桌面/手机                            |
| 管理后台    | <https://admin.yuanyuan.blog>                            | 需 `role=admin` 账号                                |
| REST API    | <https://api.yuanyuan.blog>（健康检查 `/api/v1/health`） | 桌面端/安卓端在登录页填这个地址                     |
| WebSocket   | `wss://ws.yuanyuan.blog`                                 | 消息实时收发与通话信令                              |
| 对象存储    | `https://storage.yuanyuan.blog`                          | 图片/文件/语音/视频/头像，预签名读写                |
| TURN / STUN | `turn:chat.yuanyuan.blog:3478`                           | 通话穿透，HMAC 临时凭据由 `/calls/ice-servers` 下发 |

自托管所需的域名与环境变量见项目文档。[部署指南](docs/deploy/self-hosted.md) · [环境变量](docs/deploy/env.md)

## 平台支持（Tauri 2 统一桌面 + 移动端）

| 平台            | 技术                                | 状态                                      |
| --------------- | ----------------------------------- | ----------------------------------------- |
| Web             | React + Vite                        | ✅ 可用（`.tar.gz` 静态部署，PWA 可安装） |
| Desktop Linux   | Tauri 2                             | ✅ 可用（`.deb` + `.AppImage` + `.rpm`）  |
| Desktop Windows | Tauri 2                             | ✅ 可用（`.msi` + `.exe`）                |
| Desktop macOS   | Tauri 2（universal Intel + M 系列） | ✅ 可用（`.dmg`）                         |
| Android         | Tauri 2                             | ✅ 可用（签名 APK）                       |
| iOS             | Tauri 2                             | 📋 计划中（需 Apple 开发者账户）          |

## 界面预览

截图来自连接本机后端的客户端。Web 端与管理后台视口为 1920×1080，Tauri 登录窗口为 540×640，主窗口为 1200×800，安卓端保留设备原始分辨率。
离线页展示断网后重新加载页面时从本地消息库恢复的内容。

### 贴纸制作与发布

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      Web 端 · 裁剪图片并加字<br />
      <img src="docs/screenshots/web-sticker-diy.png" width="480" alt="Web 端在收藏面板中制作贴纸，预览配字和裁剪效果" />
    </td>
    <td width="50%" valign="top">
      Linux 桌面端 · 从 ZIP 发布的表情包<br />
      <img src="docs/screenshots/desktop-sticker-pack.png" width="480" alt="Linux 桌面端展示从 ZIP 发布到商城的 24 张贴纸" />
    </td>
  </tr>
</table>

### Web 端

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      登录<br />
      <img src="docs/screenshots/web-login.png" width="480" alt="Web 登录" />
    </td>
    <td width="50%" valign="top">
      会话列表<br />
      <img src="docs/screenshots/web-chat-list.png" width="480" alt="Web 会话列表" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      聊天窗口 · 草稿版本选择<br />
      <img src="docs/screenshots/web-chat-detail.png" width="480" alt="Web 群聊中另一台设备更新草稿，可使用云端版本或保留本机版本" />
    </td>
    <td width="50%" valign="top">
      通讯录<br />
      <img src="docs/screenshots/web-contacts.png" width="480" alt="Web 通讯录" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      朋友圈<br />
      <img src="docs/screenshots/web-moments.png" width="480" alt="Web 朋友圈" />
    </td>
    <td width="50%" valign="top">
      离线可用<br />
      <img src="docs/screenshots/web-offline.png" width="480" alt="Web 离线整页重载" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      命令面板<br />
      <img src="docs/screenshots/web-command-palette.png" width="480" alt="Web 命令面板" />
    </td>
    <td width="50%" valign="top">
      通用设置<br />
      <img src="docs/screenshots/web-general-settings.png" width="480" alt="Web 通用设置" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      文件下载<br />
      <img src="docs/screenshots/web-file-download.png" width="480" alt="Web 文件下载" />
    </td>
    <td width="50%" valign="top">
      客户端下载<br />
      <img src="docs/screenshots/web-download-entry.png" width="480" alt="Web 客户端下载入口" />
    </td>
  </tr>
</table>

### 桌面端

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      登录<br />
      <img src="docs/screenshots/desktop-login.png" width="480" alt="桌面端登录" />
    </td>
    <td width="50%" valign="top">
      会话列表<br />
      <img src="docs/screenshots/desktop-chat-list.png" width="480" alt="桌面端会话列表" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      聊天窗口 · 跨设备续写<br />
      <img src="docs/screenshots/desktop-chat-detail.png" width="480" alt="桌面端会话列表标注草稿，群聊输入框恢复在 Web 端写下的内容" />
    </td>
    <td width="50%" valign="top">
      朋友圈<br />
      <img src="docs/screenshots/desktop-moments.png" width="480" alt="桌面端朋友圈" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      命令面板<br />
      <img src="docs/screenshots/desktop-command-palette.png" width="480" alt="桌面端主窗口命令面板" />
    </td>
    <td width="50%" valign="top">
      会话内搜索<br />
      <img src="docs/screenshots/desktop-conversation-search.png" width="480" alt="桌面端会话内搜索" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      文件下载<br />
      <img src="docs/screenshots/desktop-file-download.png" width="480" alt="桌面端文件下载与打开所在文件夹" />
    </td>
    <td width="50%" valign="top">
      通用设置<br />
      <img src="docs/screenshots/desktop-general-settings.png" width="480" alt="桌面端通用设置与自定义下载目录" />
    </td>
  </tr>
</table>

### 管理后台

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      登录<br />
      <img src="docs/screenshots/admin-login.png" width="480" alt="管理后台登录" />
    </td>
    <td width="50%" valign="top">
      运营概览<br />
      <img src="docs/screenshots/admin-overview.png" width="480" alt="运营概览" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      内容审核<br />
      <img src="docs/screenshots/admin-moderation.png" width="480" alt="内容审核" />
    </td>
    <td width="50%" valign="top">
      版本分发<br />
      <img src="docs/screenshots/admin-releases.png" width="480" alt="管理后台版本分发" />
    </td>
  </tr>
</table>

### 安卓端

<p>
  <img src="docs/screenshots/android-login.png" width="240" alt="安卓端登录" />
  <img src="docs/screenshots/android-chat-list.png" width="240" alt="安卓端会话列表" />
  <img src="docs/screenshots/android-chat-detail.png" width="240" alt="安卓端聊天窗口" />
  <img src="docs/screenshots/android-sticker-zip.png" width="240" alt="安卓端重新导入 ZIP，识别出 134 张已收藏的贴纸，未重复添加" />
  <img src="docs/screenshots/android-moments.png" width="240" alt="安卓端朋友圈" />
  <img src="docs/screenshots/android-search.png" width="240" alt="安卓端消息搜索" />
  <img src="docs/screenshots/android-general-settings.png" width="240" alt="安卓端通用设置" />
</p>

## 已实现功能

### 认证与用户体系

- 邮箱验证码注册、邮箱或元聊号 + 密码登录；手机号字段与登录入口已移除
- JWT 双 Token 静默刷新（滑动会话轮换 + 401 兜底重试）
- 个人资料（昵称/头像/签名/性别），512px 中心裁方头像上传至 MinIO

### 好友与关系

- 精确搜索（邮箱/元聊号）→ 发送申请（WS 实时推送）→ 同意/拒绝
- 同意即原子建单聊 + 打招呼消息 → 字母分组好友列表
- **删好友**：双向软删 `contacts` 两行，幂等
- **黑名单**：拉黑/解除 + 黑名单列表，被拉黑方单聊发送返回 403 `BLOCKED`，群聊不受影响

### 会话与消息

- 会话列表（未读数 / 置顶 / 免打扰）+ 三端响应式布局（桌面四栏 / 平板抽屉 / 手机栈式）
- 文本消息 WebSocket 实时收发 + 已读回执（双勾）+ 正在输入指示
- **草稿云同步**支持在同一账号的不同设备上续写。遇到版本冲突时可选择保留本机或云端内容。发送成功后只清除已发送的版本。端到端加密单聊的草稿仅保存在本机。[同步与清除规则](docs/FEATURE_MECHANISMS.md#45-个人草稿与多端续写)
- 新建或编辑文本消息时，超过 4,000 个 Unicode 码点会提示并保留输入。
- 历史消息游标分页、断线自动重连、失败重试
- **消息撤回**：发送后 2 分钟内可撤回；自己文本 5 分钟内可「重新编辑」回填输入框
- **图片消息**：canvas 压缩 → MinIO 预签名直传，Lightbox 全屏查看，粘贴/选图发送，PNG 保 alpha
- **文件消息**：任意扩展直传 MinIO，气泡按类型显示 lucide 图标（PDF/Word/表格/演示/压缩/音视频/图片/代码）+ 品类色 + 预签名下载
- **语音消息**：MediaRecorder + audio/webm（1-60s，超 60s 自动截断），录音可暂停/续录，模块级单例播放器 + 播放中波形动画，**支持 1x / 1.5x / 2x 倍速**（全局速率，跨播放保持）
- **视频消息**：文件选择发送（≤120s / ≤100MB），封面由客户端 canvas 抽帧生成（0.5s 处取帧，避开纯黑首帧），气泡显示封面 + 时长角标，点开全屏播放
- **会话媒体相册**：按类型聚合本会话的图片 / 文件 / 语音 / 视频 / 贴纸（`GET /conversations/:id/media`），seq 游标分页 + 滚动续页，图片复用 Lightbox、视频复用播放浮层、语音复用单例播放器；可见性口径与历史消息完全一致（成员校验 + 撤回排除 + 本人清空水位）
- **表情回应 Reactions**：右键菜单快捷 6 emoji 条 + 气泡点击 toggle，全员实时同步 + 历史聚合回填（mine 相对请求者）
- **贴纸与收藏表情**可使用官方表情包、收藏聊天图片，或从 ZIP 批量收藏和发布到商城。重复收藏会自动跳过，GIF 和 WebP 动图保留动画。[三端导入与收发验收](docs/superpowers/research/2026-12-07-sticker-tools-and-drafts-acceptance.md#zip-到收藏与商城)
- **贴纸 DIY**可裁剪静态图片、加字并预览，制作的 512×512 PNG 保留透明区域，可收藏或加入待发布的表情包。[制作与导入流程](docs/FEATURE_MECHANISMS.md#131-zip-导入与贴纸制作)
- **消息菜单**：桌面右键 / 移动端长按 500ms 呼出（位移容差 12px，抬手后的合成事件与 WebView 补发的 `contextmenu` 一并豁免）
- **消息转发**：单条消息一次转发到最多 9 个会话，来源与目标会话都校验操作者身份
- **@提及**：群聊 `@` 选人面板，命中成员落 `mention_unread` 标记 → 会话列表提及角标
- **消息收藏**：任意消息加入收藏夹（`POST/GET/DELETE /favorites`），收藏列表分页浏览
- **消息搜索**：全局搜索 + 会话内搜索，基于 PostgreSQL `pg_trgm` GIN 索引（`GET /messages/search`，仅命中当前用户有权访问的会话）
- **会话维护**：清空聊天记录、群公告（横幅 + 全文弹层）、群内昵称
- **命令面板**：默认 Ctrl/Cmd+K 唤起，非手机布局可在通用设置自定义；空输入显示动作与最近会话，输入后按联系人/群聊/消息/文件与媒体分组，支持类型筛选与缩略图骨架占位。桌面客户端的全局面板在主窗口内弹出，仅会话内搜索使用独立窗口；手机使用 `/search` 搜索页，Web 大屏使用居中弹窗；会话内只查当前会话
- **应用内文件下载**：文件气泡下方显示传输与保存进度，支持取消、失败重试。桌面可选择、记住及恢复默认下载目录，完成后打开所在文件夹；Web 授权目录可直接写盘并查看保存位置，未设置或浏览器不支持时交浏览器保存，应用无法确认最终保存状态；安卓落 app 私有目录并可打开文件，零权限、卸载即删。可核验的完成记录按账号和服务器保留，校验当前目录、实际文件名与 SHA-256；文件改名、修改或丢失后可重新下载且不覆盖现有文件，切回旧目录可复用有效副本
- **发送磁盘副本**：原生端图片/文件/语音上传前保存字节、草稿与 MIME；重启后恢复失败气泡，重试从磁盘读，ACK 后清理

### 群管理

- 建群（好友多选 → 系统消息 + `conversation.created` 帧全员推送）
- 五操作：**改名 / 邀请 / 踢人 / 退群 / 解散**，权限模型（role：0 普通 / 1 管理员 / 2 群主），全部由 `conversation.updated` / `conversation.removed` / `message.receive[system]` 帧驱动
- **角色管理**：群主任命/撤销管理员、转让群主（新群主升 owner、原群主降管理员），`conversation.role_changed` 帧推群内全员

### 语音与视频通话

- **1v1 与群通话**：mesh 全连接拓扑，房间上限 4 人；呼出 / 振铃 / 接听 / 拒绝 / 挂断 / 取消 / 超时 / 忙线全分支，同账号多设备接听时后接的顶替先接的
- **信令走 WebSocket**（8 帧），房间态存 Redis，**服务端不碰媒体字节**；TURN 用 coturn + HMAC 临时凭据（`GET /calls/ice-servers`，TTL 1h）
- **通话中操作**：静音、开关摄像头、前后摄切换（移动端）、最小化为悬浮条；1v1 视频点画中画可与主画面对调，三人及以上自己也占一格进网格
- **通话记录进消息流**：接通显示时长、未接显示未接，预览由客户端按当前语言渲染（服务端不回传中文）
- **桌面端独立通话窗口**；**安卓前台服务保活**（锁屏/切后台不掉线）
- **Linux 桌面端走原生 GStreamer 后端**：WebKitGTK 没编进 GstWebRTC，`RTCPeerConnection` 整个类不存在，故媒体面下沉到独立助手进程，画面经本地 MJPEG 服务送回 WebView（依赖清单见 [DEVELOPMENT.md](docs/DEVELOPMENT.md)）

### 朋友圈与个人状态

- **信息流**：发布图文动态、按可见范围投递，`(created_at, id)` 复合游标分页；发布页、他人主页、媒体网格
- **互动**：点赞（幂等）、评论与回复、互动消息聚合页；`moment.activity` 帧实时推送（前后端共用 golden 契约）
- **可见性单一真源**：好友关系 + 黑名单 + 可见范围全部收敛到唯一的 `VisiblePostsScope`，列表、媒体授权、GC 引用共用同一份判断 —— 读一套写一套就是越权
- **删帖 = 访问撤销**：帖子删除后其媒体对象随即不可读，不留可被直链访问的残留
- **个人状态**：状态 emoji + 文案，带过期时间（服务端读时判定，过期即吐空），头像状态角标
- **治理**：管理后台可删动态/删评论并留审计日志

### 实时状态与通知

- **Presence 在线状态**：Hub 首连/末连回调 → 广播给在线好友；`GET /presence` 快照 + `presence` 帧增量
- **多实例 Presence**：`presence.backend` 取 `local`（进程内）或 `redis`（Redis Pub/Sub 跨实例广播上下线）
- **Web Push 离线推送**：VAPID 订阅（`/push/subscribe`）+ Service Worker 接收，仅推离线收件人并过滤免打扰会话；未配置 VAPID 密钥时推送关闭，只走 WS 实时投递
- **桌面系统通知**：Tauri notification plugin，窗口失焦 + 非免打扰时弹（正文截断 60 字）
- **桌面托盘与未读角标**：托盘图标 + 右键菜单（未读数/打开/退出），左键直达第一个未读会话；角标 macOS/Linux `setBadgeCount`、Windows 任务栏红点 overlay；关窗二选一弹窗（最小化到托盘/退出）可记住选择，设置页可改

### 管理后台与内容安全

- **管理后台**（`apps/admin`，独立 Vite 应用）：用户列表/封禁解封、会话列表/解散、消息检索与删除、举报处理、审计日志；`/api/v1/admin/*` 走 JWT + `role=admin` 双重校验，写操作全部留审计日志
- **运营概览看板**：`GET /admin/stats` 聚合指标 + `GET /admin/stats/timeseries?days=N`（7–90 天）时间序列，分层呈现核心指标卡（含 Sparkline 趋势）、消息量/新增用户/新增会话折线图、消息类型环形图、存储与推送订阅视图；图表为 `packages/ui/src/charts/` 零依赖纯 SVG 组件，带 `role=img` + `aria-label`
- **用户举报**：任意用户举报消息/用户（`POST /reports` 带 IP 限流）→ 进管理后台工单队列
- **敏感词标记**：命中 `moderation.words` 的消息正常投递但标记 `flagged=true` 进审核队列（不阻塞发送）

### 系统能力

- **i18n**：zh-CN / en-US / ja-JP / ko-KR 四语全量覆盖（`react-i18next`，扁平 key，`pnpm check:i18n` 门禁挡漏翻/写错 key/死键），语言选择持久化，重开应用即生效。首次启动**默认简体中文**（仅系统语言为 ja/ko 时自动跟随），英文等其他设备也先给中文，用户可在设置页自行切换
- **主题**：三套皮肤（`yuan` / `ocean` / `forest`，各含亮暗两版）+ 字体缩放（`pnpm check:theme` 校验颜色工具类都在色板里）
- **通用设置**：主题、语言与文件下载目录集中一页，搜索快捷键设置仅在桌面/平板等非手机布局展示；目录卡显示名称和授权状态，支持重新授权及恢复浏览器默认保存
- **端到端加密 E2EE**：X3DH 协商 + Double Ratchet 棘轮（`packages/shared/src/crypto/`），设置页内按用户开关，仅单聊；对方未启用时自动降级明文，支持密钥备份/恢复
- **PWA**：生产构建注入自定义 Service Worker（app shell 预缓存 + Web Push 监听），可安装到桌面/主屏
- **应用内更新（自建 OTA）**：`app_releases` 版本登记 / 灰度（0-100%，按设备稳定判定）/ 回滚，管理端 Releases 页管理；桌面和 Android 在「设置 → 关于」检查更新，服务器最多尝试两次，检查失败才使用一次 GitHub，明确无更新时停止。桌面按当前安装格式匹配并校验签名；Android 使用签名通用 APK，下载后校验 SHA-256，再由系统安装器升级。服务器安装包副本与发布步骤见 [发版指南](docs/RELEASE.md#自建-ota-更新源)
- **Web 端客户端下载入口**：侧栏（桌面 web）与设置页（手机 web）按系统和架构推荐安装包，走 `/updates/catalog`；「当前系统 / 其他平台」以紧凑行完整展示四个平台，缺包保留不可用行，列表内部滚动；无可用包时给 GitHub Releases 兜底链接
- **离线本地消息库**：IndexedDB 五 store（`messages`/`conversations`/`media`/`outbox`/`meta`），登录开库、登出清库；冷启动先渲染本地再后台按 `seq` 水位增量对账，撤回/编辑/清空同步回放本地副本；媒体内容寻址 + 配额 LRU 缓存；断网期间文本消息入 `outbox`，上线串行补发（依赖既有幂等索引）。断网整页重载后会话列表与历史消息仍可浏览
- **网络态反馈**：`useNetworkStatus` 三态（`online`/`connecting`/`offline`）+ 全局顶部横幅，仅在真实断网恢复后提示「已连接」并 2 秒自动收起；七个主列表支持下拉刷新，回前台 30 秒节流静默对账
- **可观测性**：Sentry 前端错误上报（仅 production + 配了 DSN 时启用）+ Prometheus 指标（独立 `:9090/metrics`，HTTP/WS/消息计数与耗时）+ zap 结构化日志
- **兼容性**：所有 `build.target` 保持 `es2019`，支持旧 Android WebView（Chrome 74+）——含 `Object.hasOwn` 运行时补丁、flex `gap` 的 margin 兜底、Tailwind preflight `:where()` 失效的复位补写

### 未做

- 语音转文字
- 聊天机器人 / 开放 API
- 视频消息的应用内录制（当前仅文件选择）与服务端转码

待处理的小改进与技术债见 [MASTER_PLAN 未做清单总览](docs/MASTER_PLAN.md#未做清单总览单一真源)。修复结果和验收依据见[已解决的技术债](docs/MASTER_PLAN.md#已解决的技术债)。

## 技术栈

- **前端**：React 19 + TypeScript + Vite + Tailwind CSS + Zustand v5 + lucide-react + react-i18next
- **桌面 + 移动**：Tauri 2（Rust 内核 + WebView，同一套 React UI 全平台复用）
- **后端**：Go 1.25 + Gin + GORM + gorilla/websocket + MinIO SDK（单进程双端口：REST :8085 + WS :8086，另有 Prometheus :9090）
- **存储**：PostgreSQL 16 + Redis 7 + MinIO（S3 兼容，用于图片/文件/语音/视频/头像）
- **通话**：WebRTC（mesh）+ coturn（STUN/TURN，HMAC 临时凭据）；Linux 桌面端为 GStreamer `webrtcbin` 原生后端
- **测试**：Vitest + Testing Library、Go 单元/集成与竞态测试、Playwright Chromium E2E；本批结果见[实施计划](docs/superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)
- **发版**：release-it + GitHub Actions（tag 触发 5 平台并行打包）

## 快速开始

```bash
pnpm install    # 安装依赖（含环境检查）
```

### 一键启动（推荐）

| 命令                    | 说明                                                                      |
| ----------------------- | ------------------------------------------------------------------------- |
| `pnpm dev:web`          | **真实后端** + Web：自动起 docker(pg/redis/minio) → seed → Go 服务 → Vite |
| `pnpm dev:web:mock`     | **Mock 数据** + Web：无需后端/数据库，MSW + demo 数据                     |
| `pnpm dev:desktop`      | 真实后端 + Tauri 桌面窗口                                                 |
| `pnpm dev:desktop:mock` | Mock 数据 + Tauri 桌面窗口                                                |
| `pnpm dev:android`      | 真实后端 + Tauri Android（自动 `adb reverse` 8085/8086）                  |
| `pnpm dev:android:mock` | Mock 数据 + Tauri Android                                                 |
| `pnpm dev:server`       | 仅后端（docker → seed → Go 服务）                                         |
| `pnpm dev:stop`         | 停止全部（应用/后端进程 + docker 容器）                                   |

真实模式测试账号（seed 自动创建，密码均为 `Test@1234`；seed 以邮箱为唯一键，手机号已随迁移 021 移除）：

| 昵称  | 登录账号                            |
| ----- | ----------------------------------- |
| Alice | `alice@example.com`                 |
| Bob   | `bob@example.com`                   |
| Carol | `carol@example.com`                 |
| Admin | `admin@example.com`（可登管理后台） |

Alice ↔ Bob、Bob ↔ Carol 互为好友。用两个浏览器分别登录即可体验实时收发/已读/正在输入/文件/语音/reactions/presence 全套。

> Ctrl+C 停止当前会话拉起的进程（docker 容器保留以加速下次启动）；
> 彻底清理用 `pnpm dev:stop`。分步启动与更多命令见
> [开发与打包指南](docs/DEVELOPMENT.md)。

## 发布安装包

tag push（`v*`）自动触发 GitHub Actions 打包并上传到 [Releases](https://github.com/liaojie1314/yuanchat/releases)；也可在 Actions 页手动 `workflow_dispatch` 指定已有 tag 补跑某个平台：

```bash
git checkout main
pnpm release            # 交互式，选 patch/minor/major
pnpm release:dry        # 模拟运行，看会做什么
```

产物清单（每次发版自动上传）：

| 平台            | 产物                                                    |
| --------------- | ------------------------------------------------------- |
| Web             | `yuanchat-web-vX.Y.Z.tar.gz`                            |
| Linux Desktop   | `.deb` + `.AppImage` + `.rpm`                           |
| Windows Desktop | `.msi` + `.exe`                                         |
| macOS Desktop   | `.dmg`（Intel + M 系列 universal binary）               |
| Android         | `.apk`（按 ABI 分包：arm64-v8a / armeabi-v7a / x86_64） |

完整发版流程 + Android keystore 配置 + 未来 macOS/Windows 代码签名 → **[发版指南](docs/RELEASE.md)**

## 文档

- **[总体计划书](docs/MASTER_PLAN.md)** — 技术选型、系统架构、路线图
- **[详细架构设计](docs/ARCHITECTURE.md)** — 前后端模块划分、数据流
- **[功能实现机制](docs/FEATURE_MECHANISMS.md)** — 图解扫码登录、消息顺序与恢复、音视频通话等非简单 CRUD 功能
- **[聊天 API 与 WebSocket 协议](docs/CHAT_API.md)** — REST 端点 + WS 帧 + 系统消息约定
- **[数据库设计](docs/DB_SCHEMA.md)** — 表结构 + 索引 + 迁移
- **[开发与打包指南](docs/DEVELOPMENT.md)** — 启动/构建/调试/测试命令，i18n 与旧 WebView 兼容约定
- **[常见问题排查](docs/TROUBLESHOOTING.md)** — 按平台分类的踩坑记录（白屏、软键盘、旧 WebView 静默失效、语言持久化…）
- **[发版指南](docs/RELEASE.md)** — release-it + GitHub Actions + 签名策略
- **[UI/UX 设计规范](docs/design/README.md)** — Material Design 3 Aurora 主题、组件、多端适配

## 开发规范

- **GitFlow 工作流**：main ← dev ← feature / bugfix / release / hotfix
- **Commit 规范**：Conventional Commits（`feat`/`fix`/`chore`/`docs`/`test`/`refactor`/`build`/`ci`）
- **分支策略**：详见 [`AGENTS.md`](AGENTS.md)
- **CI 门禁**：push 到 `dev` 分支、以及目标为 `dev` 的 PR 触发 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
  （i18n 完整性门禁 + 前端 test + web/desktop 双端 tsc、Playwright E2E（mock 模式）、后端 go vet/test + `internal/ws` 的 -race）
- **推远程前先本地跑通 CI**：同一批检查（含前后端覆盖率门禁）在本地全绿才推 `dev`，前端测试用 `LANG=C.UTF-8 pnpm test` 对齐 runner 语言环境（详见 [`AGENTS.md`](AGENTS.md) 第 13 条）

## License

Proprietary. All rights reserved.
