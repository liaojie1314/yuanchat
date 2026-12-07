# 元聊 (YuanChat) — 即时通讯软件 总体计划书

## 一、项目概述

| 项目        | 说明                                                              |
| ----------- | ----------------------------------------------------------------- |
| 项目名称    | 元聊 (YuanChat)                                                   |
| 项目类型    | 即时通讯 (IM) 软件                                                |
| 开发模式    | GitFlow 工作流                                                    |
| 目标平台    | Web / Windows / macOS / Linux / Android / iOS / 平板              |
| 前端语言    | TypeScript                                                        |
| 前端框架    | React                                                             |
| 后端语言    | Go (Golang)                                                       |
| 容器化      | Docker Compose（开发与生产编排都在 `deploy/`，未使用 Kubernetes） |
| 文档位置    | `docs/` 目录（本文档所在目录）                                    |
| AI 辅助文档 | `AGENTS.md`（根目录约束）、`docs/TROUBLESHOOTING.md`              |

---

## 二、技术架构（按推荐度排序）

### 2.1 前端技术方案

| 方案                         | 适用范围                | 推荐度     | 说明                                                                                                             |
| ---------------------------- | ----------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- |
| **React (Vite) + Tauri 2**   | Desktop + Mobile + Web  | ⭐⭐⭐⭐⭐ | Rust 内核，同一套 React UI 全平台复用（Win/Mac/Linux/Android/iOS）；体积小、性能高                               |
| **React (Vite) + Capacitor** | Web / iOS / Android     | ⭐⭐⭐     | 曾评估但未采用：Tauri 2 已具备移动端能力，无需两套原生打包工具                                                   |
| **React Native**             | Mobile (Android/iOS)    | ⭐⭐       | 原生体验更好，但 `<View>`/`<Text>` 与 Web `<div>`/`<span>` 是两套渲染体系，Tailwind CSS 无法复用，团队维护成本高 |
| **Electron**                 | Desktop (Win/Mac/Linux) | ⭐⭐       | 成熟但体积大，Tauri 是更好的替代品                                                                               |

**最终采用方案（当前实现）：**

- **Web 端**：React 19 + TypeScript + Vite（`build.target=es2019` 兼容旧 WebView）
- **桌面端**：Tauri 2（Rust 内核 + WebView，Win/Mac/Linux 全覆盖）
- **移动端**：Tauri 2 Android（同一套 React UI，与桌面共享代码）
- **iOS**：Tauri 2 iOS（需 Apple Developer 账户，规划中）

> **为什么弃用 Capacitor？** Tauri 2 已原生支持移动端，同一套 React 代码 + Tailwind CSS 在
> 桌面/移动/Web 100% 复用；Capacitor 会引入独立的移动打包链路，团队维护成本翻倍。

> **macOS/iOS 构建说明**：无 macOS 本地设备时，通过 GitHub Actions 的 `macos-latest` runner
> 自动打包（已实现，见 `.github/workflows/release.yml`）；产物为 universal `.dmg`（Intel + M 系列）。
> iOS 需 Apple Developer 账户（$99/年）+ 证书 secrets，后续接入。

### 2.2 后端技术方案

**最终采用方案（当前实现）：Go 单体，单进程多监听**

| 组成             | 实现                                                                        |
| ---------------- | --------------------------------------------------------------------------- |
| HTTP/REST        | Gin，监听 `:8085`，路由前缀 `/api/v1`（装配在 `internal/router/router.go`） |
| WebSocket 长连接 | gorilla/websocket，独立监听 `:8086`，进程内 Hub 管理连接与帧分发            |
| 指标暴露         | Prometheus client，独立监听 `:9090/metrics`                                 |
| 数据访问         | GORM + goose 嵌入式 SQL 迁移（`internal/database/migrations/`）             |
| 分层             | handler → service → repository，构造与依赖注入集中在 `router.Setup`         |

同一个进程里起 REST、WebSocket、metrics 三个 `http.Server`（见 `server/cmd/server/main.go`），
共享同一套 service / repository 实例，**没有服务间 RPC**。

曾评估但**未采用**：拆分微服务 + gRPC 内部通信、独立 API 网关（Kong / 自研）。
当前规模下拆分只会增加部署、调试与本地开发成本，收益为负。

横向扩容的现状：presence 已支持 Redis Pub/Sub 跨实例广播（配置 `presence.backend=redis`），
但消息分发的 `Dispatcher` 仍是进程内 Hub 实现，多实例部署前需先补一层分布式分发。

### 2.3 通信协议

```
客户端 ──── HTTP/REST  :8085 ────┐
                                 ├──→ yuanchat-server（单进程 Go）
客户端 ──── WebSocket  :8086 ────┘      Gin 路由 + Hub 分发，共享 service/repository
                                              │
                                              ▼
                                PostgreSQL / Redis / MinIO
```

REST 承载增删改查与文件预签名；WebSocket 承载实时帧（消息投递、已读回执、正在输入、
presence、会话创建/变更/移除、reaction、角色变更等）。帧类型与载荷定义见
[`CHAT_API.md`](./CHAT_API.md)，服务端在 `server/internal/ws/protocol.go`。

---

## 三、系统架构图

```
┌──────────────────────────────────────────────────────────────┐
│                          客户端层                             │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐     │
│  │  Web 端  │  │  桌面端  │  │ Android  │  │ 管理后台 │     │
│  │React+Vite│  │ Tauri 2  │  │ Tauri 2  │  │React+Vite│     │
│  │   PWA    │  │Win/Mac/Lx│  │  签名APK │  │apps/admin│     │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └────┬─────┘     │
└───────┼─────────────┼─────────────┼─────────────┼───────────┘
        └─────────────┴──────┬──────┴─────────────┘
                             │ HTTPS / WSS
                   ┌─────────▼──────────┐
                   │   Nginx（生产）    │ ← TLS 终止 + 反向代理 + 静态资源
                   │   certbot 续期     │
                   └─────────┬──────────┘
                             │
        ┌────────────────────▼─────────────────────┐
        │      yuanchat-server（单进程 Go 单体）    │
        │  :8085 REST (Gin)  :8086 WebSocket Hub   │
        │  :9090 /metrics                          │
        │  handler → service → repository          │
        └───┬───────────────┬───────────────┬──────┘
            │               │               │
   ┌────────▼─────┐  ┌──────▼──────┐  ┌─────▼──────┐
   │  PostgreSQL  │  │    Redis    │  │   MinIO    │
   │ 业务数据 +   │  │ 验证码/限流 │  │ 图片/文件/ │
   │ pg_trgm 检索 │  │ presence    │  │ 语音/头像  │
   └──────────────┘  └─────────────┘  └────────────┘

可观测性：Prometheus 抓 `:9090` → Grafana 看板；loki + promtail 收 zap 结构化日志；
前端异常走 Sentry。
```

> 单进程内 REST 与 WebSocket 共享 service/repository 实例，消息经进程内 Hub 直接投递给
> 目标连接，不经消息队列。多实例部署需先把 `Dispatcher` 换成分布式实现（presence 已可切
> Redis Pub/Sub）。

---

## 四、项目目录结构

```
yuanchat/
├── docs/                          # 📖 项目文档
│   ├── MASTER_PLAN.md            # 总体计划书（本文件）
│   ├── ARCHITECTURE.md           # 详细架构设计
│   ├── CHAT_API.md               # 聊天 REST 端点 + WebSocket 协议
│   ├── DB_SCHEMA.md              # 数据库设计 + 迁移
│   ├── DEVELOPMENT.md            # 开发与打包指南（启动/构建/调试/测试）
│   ├── ROADMAP.md                # 迭代路线图
│   ├── RELEASE.md                # 发版指南
│   ├── TROUBLESHOOTING.md        # 按平台分类的踩坑记录（含发版 / CI 打包）
│   ├── design/                   # UI/UX 设计规范（7 份专题 + README）
│   ├── deploy/                   # 部署文档（self-hosted.md / env.md / server-and-domain.md）
│   ├── observability/            # 可观测性（logging.md）
│   └── superpowers/              # SDD 产物：specs/ 设计文档 + plans/ TDD 实施计划
│
├── AGENTS.md                     # AI Agent 指南（根目录，核心约束清单）
├── CHANGELOG.md                  # 变更日志（release-it + conventional-changelog 生成）
├── contracts/                    # 前后端黄金契约（message-send.golden.json）
├── .claude/                      # 🤖 Claude Code 项目配置（.gitignore 忽略，本机私有）
│   └── settings.local.json       # 本地权限设置
│
├── server/                       # 🔧 后端 Go 服务（单进程双端口：REST :8085 + WS :8086）
│   ├── go.mod
│   ├── Makefile                  # 后端本地任务（构建 / 测试 / vet）
│   ├── Dockerfile
│   ├── cmd/
│   │   ├── server/               # 主服务入口（REST + WS 网关 + Hub 分发 + metrics）
│   │   ├── migrate/              # goose 迁移单独执行（生产部署用）
│   │   ├── seed/                 # 开发种子数据（Alice/Bob/Carol 测试账号）
│   │   ├── gc/                   # 离线对象 GC（清理未被引用的 MinIO 对象）
│   │   └── genvapid/             # 生成 Web Push VAPID 密钥对
│   ├── internal/
│   │   ├── config/               # Viper 配置加载
│   │   ├── database/             # goose 迁移执行器 + migrations/（001…013，embed 进二进制）
│   │   ├── handler/              # HTTP handlers（user/conversation/message/contact/file/presence/
│   │   │                         #   favorite/sticker/report/admin/e2ee/push/auth）
│   │   ├── middleware/           # 认证 / 限流 / CORS / 日志
│   │   ├── model/                # GORM 模型
│   │   ├── pkg/                  # jwt / password / shortid
│   │   ├── redis/                # Redis 客户端（邮箱 OTP / 限流 / 分布式 presence）
│   │   ├── repository/           # 数据访问层
│   │   ├── router/               # 路由装配
│   │   ├── service/              # 业务服务
│   │   ├── storage/              # MinIO 对象存储封装（预签名 URL / 桶策略）
│   │   └── ws/                   # WebSocket Hub + protocol 帧定义
│   └── config/config.yaml
│
├── apps/                         # 🎨 前端应用（pnpm workspace）
│   ├── web/                      # 🌐 Web (Vite + React 19)
│   │   ├── src/                  # 页面路由 + 应用壳
│   │   └── e2e/                  # Playwright E2E（含 pages/ POM + fixtures/）
│   ├── desktop/                  # 🖥️📱 Desktop + Mobile (Tauri 2)
│   │   ├── src/                  # React UI（复用 packages/ui）
│   │   └── src-tauri/            # Rust 内核 + 平台配置
│   │       ├── Cargo.toml
│   │       ├── tauri.conf.json
│   │       ├── capabilities/     # Tauri 2 权限声明（按平台分文件，桌面专属进 desktop.json）
│   │       └── gen/android/      # Tauri Android 生成的 Gradle 工程
│   └── admin/                    # 🛡️ 管理后台 (React + Vite)：用户封禁 / 审核队列 / 审计日志
│
├── packages/                     # 📦 前端共享包（workspace）
│   ├── shared/                   # 跨端共享：api/store/hooks/ws/utils
│   ├── ui/                       # React UI 组件库（跨端复用）
│   └── design-system/            # 设计令牌 + i18n 资源 + Tailwind preset
│
├── deploy/                       # 🚀 部署配置
│   ├── docker-compose.yml        # 开发环境（PostgreSQL/Redis/MinIO，镜像均钉版本号）
│   ├── docker-compose.prod.yml   # 生产编排（+ nginx / prometheus / grafana）
│   ├── logging.yml               # 日志栈（loki + promtail）
│   ├── install.sh / backup.sh    # 一键部署 / 备份脚本
│   ├── nginx/ grafana/ prometheus*.yml
│   └── init-scripts/             # DB 初始化 SQL
│
├── scripts/                      # 📜 脚本工具
│   ├── dev.mjs                   # 一键启动（web/desktop/android/server + 停止）
│   ├── build.mjs                 # 打包脚本
│   ├── check-env.mjs             # 环境检查（preinstall 钩子）
│   ├── check-i18n.mjs            # i18n 门禁（四语齐全 + 查代码实际使用的 key + 死键）
│   ├── check-theme-classes.mjs   # 主题门禁（颜色工具类必须在色板内）
│   └── sync-version.mjs          # release-it 用：同步版本到子包与 tauri.conf.json
│
├── .github/workflows/            # ⚙️ CI/CD
│   ├── ci.yml                    # push 到 dev / 目标 dev 的 PR：i18n 门禁 + 前端 test + 双端 tsc + Playwright E2E + 后端 vet/test/-race
│   └── release.yml               # tag v* 触发：Web + Desktop 三平台 + Android 打包
│
├── turbo.json                    # Turborepo 任务编排
├── pnpm-workspace.yaml           # workspace 定义（apps/* + packages/*）
├── .release-it.json              # release-it 配置（requireBranch: main）
├── LICENSE
└── README.md                     # 项目说明
```

---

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
- [x] 消息就地编辑与编辑历史
- [ ] 定时发送与稍后提醒
- [ ] 消息翻译
- [x] 视频文件消息
- [x] 会话媒体相册与类型筛选
- [x] 语音消息倍速播放
- [ ] 贴纸 DIY
- [ ] 群投票与接龙
- [x] 个人状态
- [x] 朋友圈
- [ ] 阅后即焚
- [ ] 草稿云同步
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

> **本小节是「还有什么没做」的唯一真源。**`docs/ROADMAP.md` 只排批次顺序，
> `docs/superpowers/plans/*.md` 只在某功能即将实现时才写、写完即用于执行，**都不是真源**。
> 新发现的待实现项、主动留下的技术债，**当次登记到这里**——别的会话不知道你发现了什么，
> 漏登记等于永久丢失（已发生过：A6/A7 的 plan 被删后范围只剩会话记忆）。

**图例**：🔴 数据丢失/安全风险，必须优先 · 🟡 影响体验或可维护性 · ⚪ 增强项

#### 1. A8 — auth 补全与安全加固（**已完成，已合回 dev**）

设计：[`specs/2026-08-23-auth-completion-design.md`](superpowers/specs/2026-08-23-auth-completion-design.md)
执行：[`plans/2026-08-23-auth-completion.md`](superpowers/plans/2026-08-23-auth-completion.md)（18 Task）
分支：`feature/auth-completion`（自 dev @ `03baf6a` 切出，31 个 commit，`--no-ff` 合回 dev）
过程记录：`.superpowers/sdd/2026-08-23-auth-completion/`（ledger `progress.md`、裁决 `rulings.md`、批次报告 `batch-1-report.md` / `batch-2-report.md`、批 1 评审 `batch-1-review.md`）

> ⚠️ **plan 的代码块不可照抄**：pre-flight 证实它引用了不存在的包与符号（`response` 包、`internal/dto`、`jwt.Manager`、`model.UserStatusBanned`）、用了 slog（本仓 zap-only）、含编译不过的笔误，多处确切数值与 spec 相反。已正式降级为「意图草图」。
> **权威顺序：spec > `rulings.md` > 仓库真实代码 > plan（最低）。**

**已完成（Task 1-8，纯后端）**：`go build` + `go vet` + `go test -race ./...` 全绿，12 包通过、0 SKIP。

| 状态 | 条目                                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | 会话吊销：`users.token_version`（迁移 **014**）+ JWT `tv` 声明，`Refresh` 与 WS 建连校验（fail-closed）                                              |
| ✅   | 后端密码复杂度：`ValidatePasswordStrength`（8-64 **字节** / 大小写 / 数字 / 不含空白），注册路径已接                                                 |
| ✅   | `POST /auth/logout` 补齐，返 204 空体，**不递增 `token_version`**（无 device 表时会误踢该用户全部设备）                                              |
| ✅   | `Refresh` 补封禁 + 令牌版本校验，封禁返 403/40301；登录写 `last_login_at`；说谎注释已改                                                              |
| ✅   | `CodeSender` 抽象 + `LogSender`，未知 provider **启动即 FATAL**（已实测）；Sender 经 `router.Setup` 末位参数注入                                     |
| ✅   | 忘记密码**后端**三段式链路（`AuthService` + `AuthHandler`）：发码 → 校码换一次性 `reset_ticket`（`GetDel` 单次消费）→ 改密并原子自增 `token_version` |

**Task 9-18 全部完成**（含真机实测）：

| 状态 | 条目                                                                                                                                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ✅   | **Task 9** 账号级登录失败锁定（`auth:login:fail:{标识}`，5 次锁 15 分钟）。未注册号同样计数 —— 否则「已注册 429 / 未注册 401」就是一个用户枚举探针                                                                                               |
| ✅   | **Task 10** 扫码登录状态机 `pending → scanned → confirmed`，令牌在 confirm 签发、poll 用 Lua 原子取走即销毁                                                                                                                                      |
| ✅   | **加固（超出 plan）** 轮询绑定发起方：`poll_secret` 只随建会话响应下发、不进二维码，轮询须带 `X-Qr-Poll-Secret` 并做常量时间比较。否则拍到屏幕的人可抢先取走令牌                                                                                 |
| ✅   | **Task 11** 8 条新路由的真断言冒烟（按 D3 未引 swaggo）                                                                                                                                                                                          |
| ✅   | **Task 12** `doFetch` 在 `res.json()` 前短路 204；顺带修好 `deleteFriend` / `unblockUser` 两个既有 bug（打 204 端点却总抛 `SyntaxError`）                                                                                                        |
| ✅   | **Task 13** 忘记密码页接真接口并下沉共享组件：`ForgotPasswordPage` web 273 → 6 行、desktop 279 → 44 行                                                                                                                                           |
| ✅   | **Task 14** 前端密码规则统一到 spec 五条，长度按字节（`TextEncoder`）；删 `validation.passwordSpecial`                                                                                                                                           |
| ✅   | **Task 15** 扫码页接真接口并下沉：`QrLoginPage` 172/175 → 6/38 行，删掉写死的 60 秒过期，倒计时用服务端 `expires_in` 校准                                                                                                                        |
| ✅   | **Task 16** Android 原生扫码（`tauri-plugin-barcode-scanner` 2.4.5，权限名取自 crate 自带 `permissions/autogenerated/reference.md`，写进新建的 `capabilities/mobile.json`）。`parseLoginQr` 只接受 `yuanchat://login?t=`，其余判为非本应用二维码 |
| ✅   | **Task 17** MSW 补齐 8 个端点 + 忘记密码/扫码两个 E2E spec                                                                                                                                                                                       |
| ✅   | **Task 18** 桌面 CSP 由 `null` 改为白名单（`script-src 'self'`，另加 `object-src 'none'` / `base-uri 'self'` / `frame-ancestors 'none'`）；nginx HSTS 启用 `max-age=31536000; includeSubDomains`（按 brief 不加 `preload`）                      |
| ✅   | **超出 plan 的补齐**：登录态改密 `POST /auth/password/change`（凭当前密码，先验旧密码再验新密码强度）+ 设置页改密弹窗；CORS 放行 `X-Qr-Poll-Secret`；安卓返回键与沉浸式状态栏（见下）                                                            |

**真机与真后端实测结论**（不只是单测）：

| 项                  | 结论                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| curl 打真后端 27 项 | 登录/登出/改密三段式/登录锁定/扫码状态机全部符合契约；验证码日志已打码（`code=7****0`），要从 Redis 读真码才能续跑      |
| Playwright 打真后端 | dev 与生产构建各 14/15（唯一「失败」是测试脚本自己 `localStorage.clear()` 造成的 WS 400，正常登录与登出路径零 4xx/5xx） |
| 生产构建产物        | 21 个 JS 文件**零** `?.` / `??`，es2019 底线守住                                                                        |
| Android 真机        | 扫码登录全链路走通（用户确认）；相机权限弹框正常；返回键与沉浸式状态栏见下                                              |
| 桌面端 Tauri        | 新 CSP 下正常启动，真实会话数据加载，CSP 拦截日志 0 行                                                                  |

**过程中发现并修掉的既有缺陷**（非 A8 引入）：

| 缺陷                                          | 说明                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CORS 缺 `X-Qr-Poll-Secret`                    | 浏览器预检直接拦死扫码轮询。Go 单测走 httptest 不做预检、MSW 在网络层之前拦截，两者都发现不了 —— 只有真浏览器打真后端才暴露。已补 `middleware` 首个测试文件钉住四个自定义头                                        |
| WebView 抢吃返回键                            | `android.webkit.WebView` 自己处理 KEYCODE_BACK（有历史就 `goBack()` 并吞掉），因此系统返回键在应用内一路失效、只在无历史时漏给 Activity 表现为「直接退出」。已在 `dispatchKeyEvent` 层截断并委托前端拦截栈         |
| 状态栏不沉浸                                  | 原本把状态栏高度作为 padding 加在内容视图上，留下一条与应用背景断开的空白。改为 WebView 铺到状态栏之下 + 原生下发 `--safe-area-top`；下发必须重试到真实文档就位（inset 回调早于页面加载，写在 about:blank 上会丢） |
| 测试夹具连接池只开不关                        | 全量跑撞 `53300 too many clients`，11 个用例静默变 SKIP。已限量 4/2 + `t.Cleanup` 关闭                                                                                                                             |
| `APP_VERSION` 手抄常量                        | 停在 `0.1.0` 与实际发版脱节，改读构建期注入的 `__APP_VERSION__`                                                                                                                                                    |
| `apps/web` 依赖缺失                           | `@sentry/vite-plugin`、`vite-plugin-pwa` 声明了但没装，dev server 起不来（`pnpm install --frozen-lockfile` 恢复，lockfile 零改动）                                                                                 |
| `packages/shared` / `packages/ui` 无 tsconfig | 两个包的 `typecheck` 脚本一直跑不了，即从未被单独类型检查（两端 app 的 tsc 会传递覆盖）。**已于消息编辑批次修掉，见下方留债表**                                                                                    |

**A8 期间沉淀的注意事项（后续批次仍适用）**：

| 事项                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **本地跑 E2E 前先确认没有残留 dev server**：Playwright 的 `reuseExistingServer` 会接管已在 5173 的进程，若那个进程是用 `VITE_ENABLE_MOCK=false` 起的，63 条用例会齐刷刷 30s 超时，看起来像代码全坏                                                                     |
| **`--safe-area-top` 由原生下发**：`.app-screen` 用它留出状态栏高度，`ToastHost` 的顶部偏移也叠了它。新增全屏浮层若贴顶，必须一并叠加，否则会压在系统时间/信号图标上                                                                                                    |
| **安卓返回键走前端拦截栈**：`registerBackInterceptor` 注册的拦截器倒序执行（后注册在更上层）。新增手机端「组件内部栈」（子页、抽屉、全屏弹层）必须注册拦截器，否则按返回会被当成「已在标签根页面」而触发退出应用                                                       |
| **不要照抄 `handler/captcha.go`**：它有先删再比、`rand.IntN`、key 无命名空间三个缺陷。`internal/service/auth_service.go` 是正确范式（比对成功才删、`crypto/rand`、key 带 `auth:` 命名空间、发送失败回滚已发的码）                                                      |
| **测试禁止依赖宿主语言环境**：Node 21 起 `navigator.language` 取自宿主 ICU locale（中文机器 `zh-CN`、GitHub runner `en-US`），依赖它的用例会「本地全绿、远程报错」。要固定语言就在 `vi.hoisted()` 里打 `navigator` 桩；本地自测用 `LANG=C.UTF-8 pnpm test` 对齐 runner |
| **新增自定义请求头必须同步 CORS**：`middleware/cors.go` 的 `Allow-Headers` 要逐个列出，浏览器预检不接受通配。`internal/middleware/cors_test.go` 已钉住现有四个头                                                                                                       |
| **i18n 占位符是 `%{var}`**（Rails 风格，见 `i18n/index.ts` 的 `interpolation.prefix`），写成 i18next 默认的 `{{var}}` 不会插值、直接把字面量上屏                                                                                                                       |

**已定裁决（沿用，不要重开讨论）**：

| 编号 | 裁决                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1   | 前后端密码规则**统一到 spec 的 5 条**：前端 `validatePassword` **删掉「特殊字符」**（连同 `validation.ts:47` 与 `__tests__/validation.test.ts:41`），**加**「≤64 字节」+「不含空白」；长度按**字节**算（`new TextEncoder().encode(pw).length`，Chrome 38+ 可用），**不能用 `.length`**；四份 locale **删** `validation.passwordSpecial`（不删会被 check:i18n 判死键）、**加** `passwordMaxLength` + `passwordNoWhitespace`。理由：后端从来没强制过特殊字符，非 web 客户端一直能注册 `Abcdef12`，那条前端规则是装饰性的、不是安全控制 |
| D1   | cursor-glow 用 `pointer: fine` 统一启用（`AuthShell` 内部 `matchMedia`，**不接 `isDesktop` prop**——`packages/ui` 组件断点一律内部 `useBreakpoint()` 推导）                                                                                                                                                                                                                                                                                                                                                                           |
| D3   | Task 11 降为「真断言冒烟」，不引 swaggo、不建 `server/docs/`。注：`@Summary` / `@Router` 注解注释是本仓既有约定（16 个 handler 共 50 处），**允许写注解，禁止引依赖**                                                                                                                                                                                                                                                                                                                                                                |
| —    | 2026-11-07 认证可靠性设计已取代原“REST 每请求不查版本”的取舍：REST 点查权威版本，改密/封禁按版本撤销当前 Hub 中的旧 WS；新登录不受旧吊销回调影响。实现与验收状态见“技术债集中复核”。                                                                                                                                                                                                                                                                                                                                                 |

**A8 主动留债**（本批次明确不做，做完后仍留在本清单）：

| 级别 | 条目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | `/auth/*` 与 `/users/login`、`/users/register` 前缀不统一——已于 auth 路由收敛批次解决：注册/登录统一为 `/auth/register`、`/auth/login`（破坏性变更，前后端同版发布，旧路径不做兼容）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ✅   | REST 的旧 access 残余权限已修：AuthRequired 点查权威 token_version/账号状态，改密或封禁后旧请求立即拒绝；2026-11-08 真实 HTTP/WS、三端客户端及管理端验收通过，见认证可靠性计划。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ⚪   | 多设备会话管理与「单设备登出」：无 device/session 表，`logout` 只能全量踢或不踢，本批次选不踢                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ✅   | 邮箱验证使用 SMTP 或 Resend，开发可继续使用 LogSender。手机号、短信发码路径与旧图形码入口已随邮箱认证方案移除。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ⚪   | `verification_codes` 表只写审计不读，无审计查询入口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ⚪   | Swagger 文档：Task 11 按 D3 不引 swaggo，**记债给 B7** 统一补                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ✅   | **生产环境对象存储不可达**：已修（2026-10-08/09 真机实测收口）。`YUANCHAT_MINIO_ENDPOINT` 仍是内网 `minio:9000`（服务端自己读写用），另加 `MinIO.PublicEndpoint` / `PublicUseSSL` 两个**对外端点**配置项（`config_test.go` 钉住环境变量注入）；`DOMAIN_STORAGE` 子域 + `nginx.conf.template` 独立 server 块（`client_max_body_size 100m`，与后端 `max_file_size` 对齐）；桌面端 CSP 的 `img-src` / `media-src` / `connect-src` 均已登记 `https://storage.yuanyuan.blog`。**额外踩到一个坑**：最初的做法是用内网 client 签完 URL 再替换 host 字符串，而 SigV4 把 host 纳入签名 → 替换即失效，生产表现为**所有媒体上传一律 403 SignatureDoesNotMatch**；正解是另建一个绑定对外端点的 `presignClient` 专职签名（`storage/minio.go` 的 `Storage` 注释记录了为什么两个 client 不可合并），并显式钉 `presignRegion`，否则 minio-go 会先发一次 `GetBucketLocation` 去问对外域名（容器内常无 hairpin NAT，拖慢甚至失败） |
| ✅   | 旧手机号找回方案的图形码债已由[邮箱找回与认证可靠性设计](superpowers/specs/2026-11-07-auth-reliability-design.md)取代。现有接口按 IP 限流并在查账号前原子预留邮箱冷却，未注册邮箱与发送失败使用统一响应。原有请求体继续兼容。认证定向回归通过，原设计记录了 Web 与 Android 的真实找回验收。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ✅   | 扫码会话缺 `canceled` 终态（spec §7 提及）——已于消息编辑批次收口：`POST /auth/qr/:token/cancel`（需 Bearer，仅扫码者本人、仅 `scanned` 可取消），会话进入 `canceled` 终态但**不销毁**（否则被扫端只能看到与过期一致的 404）；扫码端确认页的「取消」与安卓返回键都回报服务端，被扫端轮询到即停轮询并提示「已在手机上取消」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ⚪   | `scan` / `confirm` 两端点未加 `LimitByIP`（spec 未给额度，未自造数值）。两者都要 Bearer 令牌，滥用面已受限，待有真实流量数据再定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ✅   | `packages/shared` 与 `packages/ui` 没有 `tsconfig.json` —— 已于消息编辑批次补上：两包 `target` 钉 `ES2019`（对齐 vite 的 `build.target`，app 侧是 ES2021）、开 `noUnusedLocals` / `noUnusedParameters`（app 侧刻意关掉），`.husky/pre-commit` 也随之改跑 `pnpm turbo typecheck`（原先只跑 web + desktop 两端，会用 app 的宽松设置盖掉两包的门禁）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ⚪   | 改密后当前设备也会被登出（`token_version` 全量递增）。若要保留当前会话，需在改密响应里下发新令牌对                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

#### 2. H1b — 贴纸商城与投稿发布（✅ 已完成，2026-08-30）

按 [`plans/2026-08-09-h1b-sticker-market.md`](superpowers/plans/2026-08-09-h1b-sticker-market.md) 执行完毕（迁移号 **015**），`feature/sticker-market` 分支。已交付：

- **商城**：`GET /sticker-packs/market`（`created_at DESC` 游标分页）、包详情、幂等添加/移除（`user_sticker_packs` 关系表非快照，发布者编辑实时生效）；`GET /sticker-packs` 语义扩展为「官方包 + 已添加的包」，EmojiPicker 零改动接入
- **投稿发布**：发布（collection 复制 / upload 直传两来源，包+贴纸同事务）、改名/换封面、增删贴纸、删包（级联）、我发布的；每用户发布上限 20（超限 400 + 业务码 4003）
- **治理**：包名敏感词打标 `flagged`（不阻塞发布）；`POST /reports` 支持 `target_type=sticker_pack`；admin 三端点（flagged 包检索 / 直接下架 / 清标记）+ admin 审核队列第三个 tab；下架 = `taken_down` 软下架（已添加者保留），举报处置「删除」对包执行下架
- **存储**：上传类别 `sticker-covers/` 公共读（独立桶策略 Statement）；发布封面自动以首张贴纸复制上传；商城/详情投影带 `first_sticker_key`，无封面包回退展示首图
- **前置缺陷修复**：`ReferencedKeys` 补 `sticker_packs.cover_url`（GC 误删封面）
- **三端实测中追加修复**：贴纸消息（kind=sticker）右键菜单缺「添加到表情」入口；发布封面因路由漏注入 PublicURL 转换静默丢库；封面缓存命中 onLoad 丢失占位不消失；认证四页磨砂卡片暗色适配；安卓返回键在商城子页落入「回聊天页」兜底（useStickerBack 拦截器 + 入口带 from）；设置页商城入口移到 About 上面；移除收藏页头商城按钮（入口收敛为设置页 + 表情选择器）
- 实测覆盖：Web（Playwright 暗亮双主题 + 移动视口 + admin 审核闭环）、Android（模拟器，底栏 4 项、返回键语义）、桌面（渲染走查）

| 级别 | 条目                                                                                                                                                                                                                                                                         |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | `GET /sticker-packs` 已支持 `limit`、`cursor` 和 `next_cursor`（`dd6f9dc`）。稳定游标和选择器续页见第 15 节。                                                                                                                                                                |
| ✅   | 贴纸 handler 集成测试使用独立 PostgreSQL 测试库及用例级事务回滚（`16e5cfd`）。                                                                                                                                                                                               |
| ✅   | WS 贴纸发送校验已收紧（`dd6f9dc`）。发送者须拥有该收藏，或贴纸来自未下架、未打标的官方包或已添加包。                                                                                                                                                                         |
| ⚪   | 发布上限 20 / 单包贴纸上限 500 的校验是「先 COUNT 后 INSERT」两步，同一用户并发连发可少量越过上限（TOCTOU）。上限是防滥用软护栏、越界量以并发度为界、且全是用户自伤面，收紧需事务内 advisory lock（`pg_advisory_xact_lock(owner_id)`）或 serializable 重试，待有真实滥用再上 |
| ⚪   | 商城分类 / 搜索 / 热度排序未做（H1b-i 有意不做，需要时再加）                                                                                                                                                                                                                 |
| ⚪   | H1c 付费贴纸为候选，未立项（数据模型未预留 price 字段）                                                                                                                                                                                                                      |
| ⚪   | H1d 贴纸 DIY（裁剪 + 加字直通商城）为候选，见 K 泳道 K9；商城入口已收敛为设置页 + 表情选择器两处                                                                                                                                                                             |

#### 2.5 管理端治理（admin-hardening，2026-09-02）

分支 `feature/admin-hardening`，范围 = admin-gap-audit 全部缺口（P0/P1/P2 全清，「明确不做」除外）：

| 批次   | 内容                                                                                                                                                  | 状态 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| A      | 审核补漏：非文本消息媒体预览（admin 专用授权签发通道）、昵称/群名/公告/bio 敏感词打标进 `flagged_ugc`（016 迁移）+ 强制重置、user 举报一键封禁 + 深链 | ✅   |
| B      | 运营仪表盘：`GET /admin/stats` 聚合指标 + 概览页（设为默认首页）、好友申请/OTP 量（verification_codes 台账）、Web Push 订阅视图、WS 在线连接数        | ✅   |
| C      | 贴纸包治理：admin 全量管理页、untakedown + is_official 端点（写审计）、flagged 包商城暂隐（发布者/已添加者保留，清标记恢复）                          | ✅   |
| D      | 补漏小项：admin 重置头像（P0-3）、存储统计视图（P1-3，DB 聚合口径）、admin 删消息级联清收藏（P2-1）                                                   | ✅   |
| 搭车   | captcha 两缺陷修复、DB_SCHEMA 按 001-015 重建（compose 镜像核实已钉版本）                                                                             | ✅   |
| 债收口 | `/auth/*` 前缀统一（/users/register、/users/login 迁移，破坏性变更前后端同版处理）、WS 贴纸发送口径收紧、`GET /sticker-packs` 游标分页、B7 覆盖率门禁 | ✅   |
| 债收口 | 限流改 Redis 原子令牌桶 + Dispatcher Redis Pub/Sub 跨实例分发（默认 inproc，单实例行为不变；env.md/DEVELOPMENT.md 已补多实例配置说明）                | ✅   |

#### 2.6 K7/K6/K8 — 会话媒体相册 + 视频消息 + 语音倍速（✅ 已完成，2026-09-04）

设计：[`specs/2026-09-02-media-album-video-design.md`](superpowers/specs/2026-09-02-media-album-video-design.md)
执行：[`plans/2026-09-02-media-album-video.md`](superpowers/plans/2026-09-02-media-album-video.md)（10 Task，Stage A-E）
分支：`feature/media-album-and-video`（自 dev @ `69f0558` 切出，`--no-ff` 合回 dev）
**迁移号：无**（不新表不改表——相册是纯读查询，视频复用既有 `message_type=5` 与 jsonb content）

已交付：

- **K7 媒体相册**：`GET /conversations/:id/media?type=all|image|file|voice|video|sticker&before_seq=&limit=`，
  `all` 展开 `[2,3,4,5,8]`（不含文本/系统/E2EE）；可见性口径与 `GetHistory` **完全一致**（成员校验 +
  `status=1` + `seq > cleared_before_seq`），故相册里可见的对象必然签得出下载 URL；
  前端 `ConversationMediaView`（三端共用，ChatWindow 头部入口）六 Tab + 三列方格/行列表 + seq 游标续页 +
  骨架/空/错误/正常四态，图片复用 `ImageLightbox`、视频走 `VideoPlaybackOverlay`、语音复用 `voicePlayer` 单例
- **K6 视频消息**：`message.send` 新增 video 分支（`key`/`thumb_key`/`name`/`size`/`duration(1-120s)`/`width`/`height`
  全必填，golden 契约双端覆盖）；采集**仅文件选择**（裁决 M1：Android WebView 的 MediaRecorder 编码兼容不可控）；
  封面由**客户端** canvas 抽帧生成 JPEG 落 `images/` 前缀，服务端不转码不抽帧
- **K8 语音倍速**：全局速率 1x/1.5x/2x（显式循环表非取模），跨播放保持、`stopVoice` 不重置，按钮仅当前播放行显示
- **对象授权与 GC 适配（必做，否则两处真实缺陷）**：`CanRead` 与 `ReferencedKeys` 双双纳入 `content->>'thumb_key'`——
  前者不改则视频封面永远签不出 URL，后者不改则封面在 GC 宽限期后被当孤儿删掉（与 H1b「封面被 GC 误删」同一缺陷族）
- **husky tsc 门禁**（见下方债表收口）

真机实测结论（不只是单测）：

| 项                       | 结论                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地 CI 全量             | i18n(669×3) / format / lint / stylelint / theme / 两端 tsc / 单测 611 / `go vet` / `go test ./...` / `go test -race ./internal/ws/` / E2E 81 全绿 |
| Web 真后端（playwright） | 相册六 Tab + 真实分页、视频发送落库 `message_type=5`、封面与视频双 presign 200、倍速 1x→1.5x→2x→1x、移动视口与暗色主题走查通过                    |
| 视频封面纯黑（本批引入） | 真机发现并修复：抽帧把 `seeked` 与 `loadeddata` 放进竞速，后者在 `readyState=1` 先到 → 画出全黑帧（实测 avg=0 vs 修后 127.2、var=6932）           |

本批新登记的债：

| 级别 | 条目                                                                                                                                                              |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ⚪   | 视频消息**不支持录制**（裁决 M1 仅文件选择）；也不做服务端转码/多码率，等真实出现「大视频发不动」再上                                                             |
| ⚪   | 相册无搜索 / 时间范围过滤 / 按大小排序（seq 游标够用；spec §7 明确不做）                                                                                          |
| ⚪   | 相册 `has_more = len(items)==limit`，当页若有脏 content 被跳过会偏保守报 `false`，可能提前截断分页。脏 content 属病态数据，且「单条坏数据不使整页失败」是有意取舍 |
| ⚪   | 转发视频消息不重建实时帧（`contentPayloadFromMessage` 对 video 返回 false，沿用既有语义）：目标会话要刷新后经 REST 历史才看到                                     |
| ✅   | Mock 演示语音由预签名地址返回静音 WAV 占位（`0196f1b`）；真实语音仍走对象存储。                                                                                   |
| ⚪   | 相册组件测试用 `vi.mock("@yuanchat/shared")` 而非 MSW（`packages/ui` 未引 msw 依赖）；MSW 四态由 shared 包单测与 E2E 覆盖                                         |
| ⚪   | 视频消息不进全文检索、不进内容审核（与 image/file/voice/sticker 现状一致，审核仅对文本生效）                                                                      |
| ⚪   | `content->>'thumb_key'` 无表达式索引：`CanRead` 的 `key OR thumb_key` 与 GC 的 `IN` 都走不到 `idx_messages_content_key`。两处均为低频路径，等实测慢查询再补索引   |

#### 2.7 K1 — 消息编辑与编辑历史（✅ 已完成，2026-09-05）

设计：[`specs/2026-09-05-message-edit-design.md`](superpowers/specs/2026-09-05-message-edit-design.md)
执行：[`plans/2026-09-05-message-edit.md`](superpowers/plans/2026-09-05-message-edit.md)（17 Task）
分支：`feature/message-edit`（自 dev 切出，`--no-ff` 合回 dev）
**迁移号：017**（`messages` 加 `edited_at` / `edit_count`，新表 `message_edits`）

已交付：

- **编辑闸门**（服务层，顺序即失败优先级）：文本非空且 ≤4000 字 → 消息存在 → 本人发送 →
  `message_type=text` → `status=normal` → 发送起 5 分钟内（`EditWindow`）→ 累计 ≤20 次
  （`MaxEditCount`）→ 与原文有差异。**编辑窗口 5 分钟刻意宽于撤回的 2 分钟**：编辑不改变
  「对方已看到过什么」的事实，危害面小于撤回
- **仅纯文本可编辑**：媒体 content 无 caption 可改且 `content->>'key'` 是对象授权与 GC 的凭据，
  E2EE 服务端无明文，system 非用户产出
- **单事务 CAS**：`WHERE ... AND edit_count = ?` 乐观并发，先 CAS 更新正文再写历史行
  （反序会先撞 `(message_id, version)` 唯一索引报 23505，把契约里的 `(false, nil)` 变成 error）
- **编辑重跑敏感词审核**：抽出 `textHitsModeration` 供发送与编辑共用。不重跑的话
  「先发干净文本 → 编辑成敏感词」可完全绕过内容审核，且 admin 检索实时读 `content->>'text'`，
  编辑掉敏感词即从审核队列消失。**反向不清标** —— 清 `flagged` 是 admin 的动作，
  用户不能靠再编辑自助洗白
- **REST**：`PATCH /messages/:id`（业务码 4032 窗口过期 / 4033 次数超限 / 4004 不可编辑）、
  `GET /messages/:id/edits`（可见性口径与 `GetHistory` 完全一致：成员校验 + `cleared_before_seq` 水位）、
  admin 取证入口 `GET /admin/messages/:id/edits`（跳过成员与水位校验）
- **WS**：新增 `message.edited` 帧（`message_id`/`conversation_id`/`seq`/`text`/`edited_at`/`edit_count`），
  全会话成员扇出；气泡正文**不做乐观翻转**，等服务端帧统一走 `applyEdited`，保证各端一致（同 `handleRecall` 姿态）
- **前端**：长按/右键菜单「编辑」项（`canEdit` 闸门与服务端同口径）、底部 Composer 复用为编辑器
  （刻意不在气泡内嵌 textarea——虚拟滚动行高突变会让列表跳动，移动端还要与软键盘搏斗）、
  「已编辑」角标点开编辑历史弹窗、安卓返回键两层拦截（编辑态 → 退出编辑；弹窗 → 关弹窗）
- **编辑历史时间口径**：`message_edits.edited_at` 语义是「该版本**被替换掉**的时刻」，
  故首版显示消息的**发送时间**（调用方从 store 传 `createdAtMs`），其余版本显示该行 `edited_at`。
  逐行照搬会让首版显示成第二版的生效时间
- **双向 golden 契约**：新建 `contracts/server-frames.golden.json`（服务端→客户端方向，
  既有 `message-send.golden.json` 是反方向且绑定 `SendPayload`）。除 `DisallowUnknownFields`
  拦「契约多字段」外，另加反射比对字段集**完全相等**的测试——只靠解码挡不住「struct 加了字段
  而契约漏登记」（JSON 缺字段只留零值，解码照样成功），而契约是双端唯一真源

搭车完成的债收口（详见上文各债表已改 ✅）：生产对象存储对外端点（🔴）、扫码会话 `canceled` 终态、
`packages/shared` + `packages/ui` 补 `tsconfig.json`、`.husky/pre-commit` 改跑 `pnpm turbo typecheck`。

真机与真后端实测结论（不只是单测）：

| 项                     | 结论                                                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地 CI 全量           | i18n(683×4) / format / lint / stylelint / theme / `turbo typecheck` 8 包 / 单测 659 / 前后端覆盖率门禁 / `go vet` / `go test ./...` 14 包 / `-race ./internal/ws/` / E2E 91 全绿 |
| Web 真后端（双上下文） | Alice 编辑 → Bob 侧气泡**原地**更新、出现角标、可查两版历史、会话列表预览同步；抓到 Bob socket 上的真实 `message.edited` 帧，六个字段与 golden 契约逐一对上                      |
| 审核绕过闭环           | 干净文本落库 `flagged=f` → 编辑成含「赌博」→ 库里 `flagged=t`、`edit_count=1`、历史行存原文，服务端日志 `word=赌博`                                                              |
| 服务端闸门（curl）     | 超窗 4032 / 非本人 403 / 空文本 4004 / 超长 400 / 语音消息 4004，逐条实测                                                                                                        |
| UI 闸门                | 超窗后长按菜单里「编辑」与「撤回」同时消失（两个窗口各自到期）                                                                                                                   |
| 首版时间语义           | 故意让发送与编辑跨分钟：第 1 版显示 19:49（发送时刻）、第 2 版 19:50（编辑时刻）；桌面端 20:09/20:11、安卓 20:41/20:43 三端一致                                                  |
| 暗色主题               | 编辑提示条对比度 9.75:1（AA 通过），取色全走主题 token，圆角 `rounded-lg`                                                                                                        |
| 375×667 窄屏           | 菜单/编辑条/弹窗均在视口内，无横向溢出；历史列表 `max-h-[50vh] overflow-y-auto`                                                                                                  |
| 桌面端 Tauri           | 真窗口内长按菜单 → 编辑 → 保存 → 角标 → 弹窗 → Esc 关闭全链路走通，CSP 违规 0 行、console 错误 0 行                                                                              |
| Android 模拟器         | 长按菜单出「Edit」、软键盘顶起后编辑条与输入框都不被遮挡、返回键两层语义正确（收键盘 → 退编辑态；弹窗打开时先关弹窗且不退应用）                                                  |
| 生产构建产物           | 41 个 JS 文件，应用 bundle **零** `?.` / `??` / `\|\|=` / `replaceAll` / `.at()`，`globalThis` 两处均有 `typeof` 守卫（且 Chrome 71+ 即有），es2019 底线守住                     |

真机实测发现并修掉的缺陷（本批引入 + 既有）：

| 缺陷                               | 说明                                                                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 编辑态光标停在 0（既有路径）       | 程序化 `setValue` + `focus` 后光标在 0，接着打字变成往原文**前面**插（安卓实测：输入 `-EDITED` 得到 `-EDITEDandroid-edit-orig`）。显式 `setSelectionRange` 到末尾；撤回后「重新编辑」复用同一条 `composerInsert` 路径，一并受益 |
| 「已编辑」角标触控目标 21px        | 低于 WCAG 2.5.8 的 24px 下限。修法必须写死 `min-h-[24px]`：`global.css` 把 html 根字号设成 **14px**，rem 刻度整体缩水 14/16，`min-h-6`(1.5rem) 只有 21px                                                                        |
| mock 模式下编辑/撤回菜单项永不出现 | `DEMO_MESSAGES` 全部条目没有 `createdAtMs`，而 `canEdit`/`canRecall` 都有 `if (!created) return false`。撤回项其实一直是坏的，只是没人发现                                                                                      |
| REST 历史丢引用（既有）            | 刷新后引用回复的被引内容消失（WS 路径有、REST 路径无）。补 `backfillQuotes` 页内回填，跳过已撤回的源消息                                                                                                                        |
| viper 静默丢环境变量（既有）       | `AutomaticEnv` 不把未知 key 注册进 `AllKeys()`，而 `Unmarshal` 只遍历 `AllKeys()` → `minio.public_endpoint`（从不在 config.yaml 里）被直接丢掉，`rewriteHost` 成永久空操作、整个生产存储修复等于没做。必须配 `SetDefault`       |

本批新登记的债：

| 级别 | 条目                                                                                                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | 消息编辑 CAS 已验证真实多连接竞争：同版本只产生一次有效写入，正文与一条历史均匹配获胜请求；服务层八个同文请求只成功一次。定向竞态用例 40 次通过。                                                                                                       |
| ✅   | `edited_at` 的 WebSocket 和 REST 历史均用 UTC 微秒，与数据库精度一致（`ab2f949`）。                                                                                                                                                                     |
| ✅   | Web、Desktop 和 Admin 的 TypeScript 目标及标准库已对齐 ES2019（`e07e00e`）。                                                                                                                                                                            |
| ✅   | Design System 已有独立 ES2019 配置和类型检查脚本（`ab2f949`）；CI 覆盖全工作区见 B7。                                                                                                                                                                   |
| ⚪   | **超长文本无专用提示**：编辑走 REST 被 `binding:"max=4000"` 拦成通用 `400 invalid text`（服务层的 `ErrEditTextTooLong` 因此在 REST 路径上不可达，仅作纵深防御），前端落到通用错误 toast；发送路径同样只有通用提示。Composer 也没有 `maxLength` 前置约束 |
| ✅   | `beforeunload` / `pagehide` 期间抑制 WS 握手中止的 Sentry 上报，正常连接期间仍可报告故障。                                                                                                                                                              |
| ⚪   | **同一对象 key 的 `download-url` 不去重**：单页实测同一 key 连发 8 次请求。属既有行为，加一层 key→URL 的短期缓存即可                                                                                                                                    |
| ⚪   | **`mockServiceWorker.js` 进了生产 dist**：它是 `public/` 静态资源原样复制，未经 vite 转译（内含 `?.`），但 MSW 启动被 `import.meta.env.DEV` 静态门禁掉、生产从不注册它，故只是 ~8KB 死重量，不构成 es2019 违规                                          |
| ⚪   | **编辑不改 `seq`、不重排消息位置**（有意：编辑不是新消息），故编辑一条旧消息不会把它顶到会话底部；会话列表预览仅当被编辑的是最后一条时才变                                                                                                              |
| ⚪   | **编辑历史无分页**：`MaxEditCount=20` 已是天然上限，一次全量返回                                                                                                                                                                                        |
| ⚪   | **E2EE 消息不可编辑**（服务端无明文，无法重跑审核也无法比对差异），与撤回一致                                                                                                                                                                           |

#### 2.8 语音/视频通话（✅ 已完成，2026-09-12）

设计：[`specs/2026-09-06-voice-video-call-design.md`](superpowers/specs/2026-09-06-voice-video-call-design.md)（Linux 原生后端见 §3.11a）
执行：[`plans/2026-09-06-voice-video-call.md`](superpowers/plans/2026-09-06-voice-video-call.md)
分支：`feature/voice-video-call`（自 dev 切出，`--no-ff` 合回 dev）

已交付：1v1 与群通话（mesh，房间上限 4）、语音与视频、TURN 临时凭据、安卓前台服务保活、
桌面独立通话窗口、**Linux 桌面端原生 GStreamer 后端**（WebKitGTK 无 `RTCPeerConnection`）。

Linux 原生后端要点（详见设计文档 §3.11a）：媒体面下沉到独立助手进程
`yuanchat-call-helper`（与主进程同进程会因 libsoup2/libsoup3 冲突而 abort），
前端用 `nativeRtc.ts` 垫片顶替 `RTCPeerConnection` 故 `PeerMesh` 无需分支；
远端与本端画面经本地 MJPEG 服务（仅 127.0.0.1 + 随机 token）以 `<img>` 送进 WebView；
摄像头因 V4L2 独占限制改为**单路共享采集 + 编码一次分发多端**。
依赖清单见 `docs/DEVELOPMENT.md`。

实测：桌面端 ↔ 网页端语音与视频双向通（视频包稳定增长、WebView 6s 内从 MJPEG 服务
收 1.35MB 帧）、安卓真机（vivo V2312A / Android 13）↔ 网页端视频通话双向通。

本批新登记的债：

| 级别 | 条目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | **生产 TURN 完全没接线**：已修：`install.sh` 新增 coturn 配置渲染（`turnserver.prod.conf.template` → `turnserver.prod.conf`，产物不入库），三个占位符改 envsubst 变量并真实注入；`server_env` 锚点补齐 `YUANCHAT_TURN_ENABLED/HOST/PORT/REALM/STATIC_AUTH_SECRET`。密钥与 realm 两边同源 —— 密钥统一取 `.env` 的 `TURN_SECRET`（留空自动生成），realm 与 `YUANCHAT_TURN_HOST` 统一取 `DOMAIN_CHAT`，杜绝两边不一致；`PUBLIC_IP` 列为 `.env` 必填项并由 `install.sh` 校验（NAT 后无法自动探测）。dev 链路不受影响（`turnserver.dev.conf` 未动） |
| ✅   | Linux 关闭摄像头立即输出黑帧并释放采集设备，重新打开等首个新帧后恢复。两台实际 GStreamer 助手协商 VP8/Opus，本地与远端连续解码开关过程，物理设备描述符实测 2 → 0 → 2，挂断释放。快速开关、第二对端及摄像头错误的回归通过。                                                                                                                                                                                                                                                                                                                     |
| ✅   | Linux 共享 VP8 编码器按视频接收端 RTCP 丢包反馈调节码率，采集规格保持 640×480@15。本机物理摄像头与两个真实 GStreamer 助手，在隔离网络只对 VP8 RTP 注入 35% 丢包后降码率，恢复后回升并连续解码。                                                                                                                                                                                                                                                                                                                                                |
| ✅   | Linux 通话内使用元聊选项控件选择可采集摄像头，并保留本机偏好。改选复用停采与首帧切换，关闭时改选不打开设备。物理设备枚举、有效选择与缺失时黑帧回退通过，本机仅有一个可采集设备。                                                                                                                                                                                                                                                                                                                                                               |
| ⚪   | **群通话中途加入最多等 2s 才出画面**：靠 `keyframe-max-dist=30`（15fps）周期性关键帧，未在新对端加入时主动 force-keyframe。加入 `GstForceKeyUnit` 上行事件即可缩短                                                                                                                                                                                                                                                                                                                                                                             |
| ⚪   | **MJPEG 帧走 JPEG 而非零拷贝**：每帧在助手进程编码 JPEG、再由 WebView 解码，1v1 640×480 实测约 225KB/s 本机环回。够用，但比共享内存/`gtksink` 方案多一轮编解码                                                                                                                                                                                                                                                                                                                                                                                 |
| ⚪   | **助手进程崩溃不自动重启**：`ensure_helper` 只在下次命令时重建，当前通话不会自愈（表现为这一通电话没有声音/画面，挂断重拨即恢复）                                                                                                                                                                                                                                                                                                                                                                                                              |
| ⚪   | **`native_rtc_available` 每次都真的 make 一次元件**：四个元件各实例化一遍，仅在装载与探测时调用，未做缓存                                                                                                                                                                                                                                                                                                                                                                                                                                      |

#### 2.9 G1/G2 — 朋友圈与个人状态（✅ 已完成，2026-09-21）

设计：[`specs/2026-09-13-moments-design.md`](superpowers/specs/2026-09-13-moments-design.md)
执行：[`plans/2026-09-13-moments.md`](superpowers/plans/2026-09-13-moments.md)（16 个 task）
分支：`feature/moments`（自 dev 切出，`--no-ff` 合回 dev）

已交付：

- **数据与可见性**：四表迁移（`moments_posts` / `_likes` / `_comments` / `_activities`）+ 用户个人状态三列；
  **全部读写路径收敛到唯一的 `VisiblePostsScope`**（好友关系 + 黑名单 + 可见范围），
  读一套、写一套会直接变成越权，故不允许第二处独立判断；帖子分页用 `(created_at, id)` 复合游标
- **互动**：点赞幂等、评论与回复、互动消息聚合；WS `moment.activity` 帧（前后端共用 golden 契约）
- **媒体授权**：`CanRead` 的 moments 分支复用 `baseVisible`（与列表同一份作用域，杜绝漂移）；
  GC 的 `ReferencedKeys` 纳入朋友圈媒体。删帖 = 访问撤销，对象随之不可读
- **治理**：admin 删动态 / 删评论并写审计
- **前端**：信息流、发布页、互动消息页、他人主页；媒体网格与动态卡片；
  导航改版（底栏与侧栏加入朋友圈，收藏入口移到设置页）；个人状态编辑与头像状态角标；
  四语言文案补齐（750 keys × 4）
- **搭车修复**：群头像改按微信规则拼合成员头像（`GroupAvatar`，3-9 人分行 + 超 9 取前 9），
  会话 DTO 新增 `member_avatars` / `member_names`（一条窗口函数查询批量取回，不引入 N+1；
  建群响应同样带上）；`ImageLightbox` 支持图集左右翻页；
  presence 跨实例集成用例从「连不上 dev Redis 就 skip」改为进程内 miniredis，**三例首次真正执行**

实测：Web E2E 99 条全绿（新增 `e2e/moments.spec.ts` 4 条，走 MSW 不依赖真实后端）；
本地 CI 全量绿（`pnpm check` / `pnpm test` 793 条 / `turbo typecheck` 9 包 /
`go vet ./...` / `go test ./...` / `go test -race ./internal/ws/`）。

本批新登记的债：

| 级别 | 条目                                                                                                                                                                                                                                                                                      |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | 朋友圈已覆盖 Web、Linux Tauri 和 Android 原生关键路径。Linux 两账号真实发布图文、看图、点赞评论、实时通知及删帖权限；Android 15 x86_64 实测四项底栏、九图布局、灯箱与收藏的系统返回、键盘避让及真实发布后好友回读。                                                                       |
| ✅   | 朋友圈铃铛角标的数字和边缘曾被圆形按钮裁切。已修复完整显示，并使互动列表快照先于已读操作应用，防止迟到的未读数重新点亮。角标锚定铃铛上缘偏右，按钮间为角标预留空间。Chromium 验证 1280px 与 320px（20px、24px 大字号）的 5、42 与 99+，角标未遮挡图标或发布按钮，辅助技术可读出完整数字。 |
| ⚪   | `GroupAvatar` 三列布局（5 人及以上）的空头像格只出色块不写字：格子仅外框 1/3 宽，写字必糊。两列及以内才取昵称首字                                                                                                                                                                         |
| ✅   | README 的 Web、桌面、管理端、Android 四端截图已于 2026-09-23 补齐。                                                                                                                                                                                                                       |

#### 2.10 朋友圈实测收口批（✅ 已完成，2026-09-22）

走查 Web 端真实链路时发现并修掉的缺陷，均非新功能：

- **朋友圈命中敏感词后管理端无法处置**：`moments_service` 写的 `ugc_type` 是
  `moment_post` / `moment_comment`，而管理端标签映射与 `AdminService.ResetFlaggedUGC`
  的 switch 都只认早先四类 —— 类型列渲染成原始 key，「强制重置」直接 404。
  根因是台账没记命中内容所在那一行：前四类改的是 users / conversations 上的一个字段，
  靠 `user_id` / `conversation_id` 就能定位，朋友圈两类各自成行则定位不到。
  修法：迁移 019 给 `flagged_ugc` 补 `target_id`；朋友圈两类的处置语义是**删除那一条**
  （没有默认值可退回），复用已有的 `SoftDeleteMomentPost/Comment` 与其审计动作；
  管理端按类型切换按钮与确认文案（「强制重置」→「删除」）。作者已自删时记录照常收尾，
  不留永远处置不掉的待办
- **元聊号登不进去**：登录框标的就是「元聊号」，设置页与名片页也把它做成可复制的身份，
  但 `UserService.Login` 只按 `@` 分邮箱、否则查手机号，短号这条路从来没接上
  （`FindByShortID` 早就存在，只是登录路径没调）。改为手机号查不到再按短号查一次
- **收藏嵌进设置页后样式不搭**：摘掉自带页头后标题与卡片外框一起没了。外框改由
  `SettingsSections.FavoritesSection` 统一给（与账号/外观同一套 `SectionHeader` + 卡片），
  `FavoritesView` 只在 `embedded` 时让出高度与滚动，避免设置右栏套两层滚动条
- **动态卡片头像垂直居中**：`article` 是 flex 容器，默认 `align-items:stretch` 把头像那个
  `button` 拉成整卡高度，原生 button 又居中内容，头像就飘到配图中间。补 `self-start`，
  加回归用例
- **搭车修复**：`ringtone` 单测直接写 `navigator`，而该包 vitest 环境是 node、本仓
  engines 允许 Node 20（`navigator` 是 21 才有的全局）—— 跑起来 ReferenceError。
  改用本仓惯例 `vi.stubGlobal`。此前该用例一直是红的
- **文档补账**：`DB_SCHEMA.md` 此前停在 017，朋友圈四表（018）从未落文档，
  本批连同 019 一并补上；`CHAT_API.md` 的 UGC 队列段补齐新类型与处置语义

#### 2.11 v0.4.0 发版与发版流水线修复（✅ 已完成，2026-09-24）

分支：直接在 `main` 上修（用户当次授权），修完 `--no-ff` 回合 dev。

- **发版本身**：`release-it` 打 `v0.4.0` → CHANGELOG → GitHub Release；
  发版后在本地 `registry:2.8.3`（`:5000`）构建并推入
  `yuanchat/{server,web,admin}:0.4.0`
- **`.dockerignore`**：镜像构建上下文从 6.46GB 降到 91MB。此前 `apps/web` /
  `apps/admin` 两个 Dockerfile 的 context 是仓库根目录，`src-tauri/target`
  一个目录就 30G，光传上下文要几分钟且随打包次数无限增长
- **流水线三处修复**（五个平台红了三个，全是**本机有、干净 runner 没有**的环境差异）：
  - Linux：补 gstreamer 三个 `-dev` 包（通话助手编译期依赖，与 `DEVELOPMENT.md`
    里那组运行期插件包不是一回事）；并在装之前 purge 掉 runner 镜像预装的
    LLVM `libunwind-*-dev` —— 它与 `libgstreamer1.0-dev` 依赖的 `libunwind-dev`
    冲突，apt 只报 held broken packages 且不指名冲突方
  - macOS：tauri 打 universal 包时只把**主程序** lipo 进通用目录，第二个 bin
    （通话助手）留在两个单架构目录里，bundler 取不到即整体失败。加一步
    `Pre-lipo call helper (macos)` 在构建前自己补齐
  - Android：`android-actions/setup-android` 的 `packages` 默认值含已被 Google
    下架的旧版 `tools` 包，显式覆盖为 `platform-tools`
- **一条昂贵的教训**：中途试过用 `required-features` 按平台裁剪通话助手 bin，
  结果**三端一起挂**且 Windows 报的是 WiX `light.exe` 失败，面目全非。根因是
  tauri-cli 的 `get_binaries` 判定 bin 启用**只看 CLI 的 `-f` 参数，不看 cargo 的
  default features**；一旦判成禁用，它转而按 `src/bin/` 的文件名要 `call_helper`，
  与 `[[bin]] name` 产出的 `yuanchat-call-helper` 对不上。最终 `Cargo.toml`
  逐字节还原，改动收敛为 `release.yml` 一个文件、纯增量、不碰任何源码
- **文档回写**：`RELEASE.md`（产物表、`ref` 必填的补跑姿势、故障排查条目）、
  `TROUBLESHOOTING.md` 新增「发版 / CI 打包」节、`DEVELOPMENT.md` 区分
  编译期/运行期两类 gstreamer 包、README 补上从未记录过的朋友圈与个人状态
- **踩坑记录从 `.claude/` 迁到 `docs/`**：`.gitignore` 忽略整个 `.claude/`，
  这份 29KB 的踩坑记录**从未进过仓库** —— README、AGENTS.md、MASTER_PLAN、
  DEVELOPMENT 共 12 处引用它，对任何 clone 仓库的人都是死链，积累的排查经验
  也只存在于一台机器上。按 AGENTS.md 第 6 条（文档统一放 `docs/`）移入仓库并改全引用

最终 5 个 job 全绿，Release 19 个资产：web `.tar.gz`；Linux `.deb`/`.AppImage`/`.rpm`；
Windows `.msi`/`.exe`；macOS universal `.dmg` + `.app.tar.gz`；Android 四个 ABI 的 APK；
`latest.json` 合并了 11 个平台键。

#### 2.12 生产上线与真机实测收口批（✅ 已完成，2026-10-11，发版 v0.6.0）

部署到 `yuanyuan.blog`（`chat.` / `api.` / `ws.` / `admin.` / `storage.` 五子域 + coturn），
镜像按 `APP_VERSION` 打 tag。本批修的都是**真机才暴露**的缺陷 ——
全部在 mock、单测、E2E 下均为绿，Linux 桌面与 Chrome 上也复现不出来：

- **手机端点文件下载毫无反应 / 报「下载失败」**：`tauri-plugin-shell` 的 **JS**
  `open` 命令（`commands::open`）在**所有平台**都走 `OpenScope::open` →
  `open` crate（`xdg-open`/`gio`/`start`），**完全不经过**安卓侧的
  `ShellPlugin.kt`。安卓沙箱里没有那些可执行文件，调用直接报 IO 错误 ——
  logcat 里连一条 Intent 都没有。插件只有 **Rust** API 才有 `#[cfg(mobile)]`
  分支去 `run_mobile_plugin("open", …)` 落到 `Intent.ACTION_VIEW`。
  改为自建 `open_external` 命令由 Rust 转一手，桌面与安卓同一条路径
- **桌面端「下载」只打开浏览器预览**：预签名 GET 没带 `Content-Disposition`，
  浏览器按 `Content-Type` 内联渲染 PDF；就算手动另存，名字也是对象键里的 uuid。
  新增 `PresignGetAttachment` + `download-url` 的**可选** `name` 参数
  （图片/语音仍走内联，不传 name，否则 `<img src>` 会变成下载）
- **断网恢复后发失败的消息凭空消失、重试点了没反应**：`onReconnect` 原本清空
  整个消息表并 revoke 全部 blob。断网恰恰是最需要重试的场景，而 blob 是重发
  唯一的字节来源 —— 等于把重试功能废掉。改为保留未确认消息（sending/failed）及其 blob
- **刷新一次自己的消息全变双勾**：历史里自己发的消息写死 `status: "read"`，
  和对方看没看完全无关。服务端新增 `others_min_read_seq`（除本人外最落后的
  已读水位）如实判定；`message.read` 帧同步推进该水位，避免重进会话退回单勾
- **自己发的消息计入自己的未读**：`last_seq - last_read_seq` 里 seq 是全会话共享的，
  本人消息同样占号。补 `own_unread` 子查询扣掉
- **手机端发消息不滚到底**：软键盘改视口会触发一次 `onScroll`，`distFromBottom`
  被算成一大截 → `isAtBottomRef` 翻 false。改为「末尾是自己的消息」时无条件滚底，
  一处覆盖文本/图片/文件/语音/贴纸/转发六条发送路径
- **文件气泡顶穿屏幕（修了三次才找对根因）**：前两次都按「flex item 的 `min-width`
  默认 `auto`，而文件名那行 `white-space: nowrap`，最小宽度就是整条文件名长度，
  赢过 `max-width`」来修，三层都补了 `min-w-0` —— **仍然没修好**。
  412px 真机实测：气泡列 247.2px 确实守住了 60%，气泡本体却是 **330px，反过来
  顶穿了自己的父列**。真因是 `min-width: 0` 只解除**本元素**的最小尺寸，
  并不改变子孙向上贡献的 min-content；而气泡行不写宽度时是 `auto`，
  flex 的 `fit-content` 定义本身就是 `max(min-content, …)` —— min-content 是**地板**，
  外层 `max-w` 和同层 `min-w-0` 都压不下去。改为气泡行加 `w-full`，
  宽度由父列**正推**为定值，气泡与文件名才会在上限内截断。
  只在窄视口显形：桌面 1920px 下上限远大于内容 min-content，Web 端完全不复现
- **图片/视频戳出气泡**（气泡收窄后暴露）：媒体盒用的是内联定宽（图 280 / 视频 240），
  不随气泡缩。改为宽度 `maxWidth: 100%` 跟随收缩、高度用 `padding-top` 百分比
  按原始比例撑开 —— 百分比 padding 永远相对**宽度**解析，故等比且零 CLS，
  也不依赖 CSS `aspect-ratio`（Chrome 88+），旧 WebView 一样生效
- **气泡宽度上限与文件气泡元信息**：上限由 70% → 60% → 最终定 **75%**；
  文件气泡元信息行原为「大小 · 类型」，类型与文件名后缀重复，改为只留大小，
  字号降到新增的 `label-xs`（0.625rem，进 design-system 刻度而非写死
  `text-[10px]` —— 字面值不吃 `--font-scale`，用户调大字体时那一行不会跟随）
- **REST 的 CORS 由无条件通配改为 Origin 白名单回显**：`*` 配上「鉴权走
  Authorization 头」确实挡住了经典的跨站读取已登录数据，但**免鉴权端点**仍然敞着 ——
  任意网站都能借访客的浏览器与 IP 去打 `/auth/login` **并读到响应**，
  于是撞库可行且按 IP 的限流被摊薄到成千上万个访客 IP 上。改为三档，
  与 WS 的 `CheckOrigin` 同一套语义；回显时必带 `Vary: Origin`
- 其余：建群下限改 2 人（服务端 `binding:"min=2"` 为信任边界）、图片预览关闭
  图标避开状态栏且自持返回拦截、不支持/超大的永久失败不再给重试按钮、
  文件名中段省略以保住后缀、`chat.group.minMembers` 的插值从 `{{min}}` 改回
  本仓的 `%{min}`

**本批的测试教训（已固化成门禁）**：气泡宽度那个 bug 三次都是「单测全绿、真机照穿」，
因为 JSDOM 不做布局，`offsetWidth` 恒为 0，断言只能退化成「某个类名在不在」——
而全程类名齐全。真实排版的回归门禁因此新建在 E2E：
[`apps/web/e2e/bubble-width.spec.ts`](../apps/web/e2e/bubble-width.spec.ts) 在 412px / 320px
手机视口下量真实 `getBoundingClientRect()`，三条用例各自对应一个修复点，逐个做过变异验证
（撤掉任一修复，对应用例必红）。**凡是「宽度/溢出/换行」类缺陷，今后一律在 E2E 量真实尺寸，
不要只断言类名。**

本批新登记的债：

| 级别 | 条目                                                                                                                                                                                                                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | **文件下载应在应用内完成并显示进度**：已实现传输/保存进度、取消和失败重试；原生落盘，Web 授权目录直写，无授权时回落浏览器保存；固定进度区保持消息布局稳定。历史缘由：旧实现只交出预签名 URL，原生端跳到系统浏览器、Web 端可能直接预览，用户看不到应用内进度 |
| ⚪   | `downloadCache` 的 key 改成了 `key + "\n" + name`，附件与内联各占一条缓存。同一对象既内联渲染又点下载时会签两次 URL —— 两条签名的查询串不同，本就不能复用，属必要代价                                                                                       |
| ✅   | 群聊和单聊的气泡已读均实时推进。群回执按每位接收者计算其他当前成员的最低已读水位，与 REST 快照口径一致。                                                                                                                                                    |
| ✅   | 安卓 blob 重启失效：2026-11-07 在原生字节副本之外补齐上传前 IDB 草稿与 MIME。真实上传失败后 force-stop 重启仍恢复失败气泡，重试收到 ACK `seq=19`，该出站行与副本清空（`e0181c7`）；2026-10-25 的字节副本实现不能单独证明完整冷启动恢复                      |
| ⚪   | `tauri-plugin-shell` 的 JS `open` 已被上游标记废弃、推荐 `tauri-plugin-opener`。换过去后 `open_external` 命令与 `openExternal` 的注入点可一起删掉，前端无需改动                                                                                             |

#### 3. 既有代码的真实缺陷（无 plan，可随手批次收口）

> 2026-09-02 admin-hardening 会话收口：captcha 两缺陷已修、compose 镜像经核实已全部钉版本、
> B8 测试夹具已建（见下节）。剩余条目为限流/分发多实例化与 husky tsc。

| 级别 | 位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 问题                                                                                                                                                                                                                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | `handler/captcha.go:83-90`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 已修：`Validate` 改为比对成功才删，输错不再作废验证码                                                                                                                                                                                                                                                                                              |
| ✅   | `handler/captcha.go:52`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 已修：captcha id 改 `crypto/rand` 128bit hex，Redis key 加 `captcha:` 命名空间                                                                                                                                                                                                                                                                     |
| ✅   | `deploy/docker-compose.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 核实 minio/certbot/prometheus 均已钉版本号（此前登记有误）                                                                                                                                                                                                                                                                                         |
| ✅   | `middleware/ratelimit.go:92-107`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 已修：改 Redis Lua 原子令牌桶（scope 隔离各端点档位），Redis 故障 fail-open 放行并计指标                                                                                                                                                                                                                                                           |
| ✅   | `.husky/` 钩子不跑 `tsc`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 已修（2026-09-04）：staged 含 ts/tsx 时跑 typecheck。**2026-09-05 扩到 `pnpm turbo typecheck` 全量 8 包** —— 原先只跑 web + desktop，会用 app 的宽松设置盖掉 shared/ui 两包新加的门禁                                                                                                                                                              |
| ✅   | Redis 集成用例曾 `t.Skipf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 已修：`ws` 包 presence 跨实例三例（`presence_integration_test.go`）改用 `internal/testutil.NewRedis(t)` 的进程内 miniredis，不再连 dev 的 `:6380`。此前连不上即跳过，等于这三例在 CI 从未真正执行。全仓 Redis 用例已无 skip；剩余 `t.Skipf` 只有 MinIO 两处（`storage/minio_test.go`、`handler/file_test.go`），对象存储无进程内替身，仍需真实依赖 |
| ✅   | 个人状态文本加入独立审核分类，命中词库仍可发布。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 真实 PostgreSQL 路由验证命中、放行、清除和好友资料回读。清除仅匹配当前文本，保留表情与有效期，关闭记录和审计原子提交。管理页面 MSW 定向回归通过。                                                                                                                                                                                                  |
| ✅   | 消息分发 `Dispatcher`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 已修：新增 RedisDispatcher（`dispatcher.backend=redis`），发布前只投本机 + host_id 去重；默认 inproc 单实例行为不变                                                                                                                                                                                                                                |
| ✅   | **手机号要完全移除，不再兼容** —— 已完成 2026-10-25（`feature/tray-palette-ota`，见第 14 节）：迁移 021 删列与索引，登录只认邮箱/元聊号（无邮箱老账号回落元聊号+原密码登录，2026-10-11 实查生产库全员有邮箱），`ExistsByPhoneOrEmail` 收窄为 `ExistsByEmail`，好友搜索/忘记密码/管理端搜索的手机号分支全删，`bootstrap-admin` 改 `ADMIN_EMAIL`（引导出的管理员从此走得了忘记密码）。**既有部署升级时必须把 `.env` 的 `ADMIN_PHONE` 换成 `ADMIN_EMAIL` 且填同一邮箱**，否则下次 install.sh 会再建一个管理员。立项原文（2026-10-11）：注册与找回密码已改邮箱但手机号仍活在四处——登录三形态、`ADMIN_PHONE` 建号、`users.phone` 列与 `FindByPhone`、reset 请求的 `Phone` 兼容字段 |

#### 4. J 泳道 — 用户体验与无障碍（✅ 已立项 2026-10-11，目标 v0.8.0）

6.1 已承诺 WCAG 2.1 AA，但从未系统验证过。**这条泳道不是"新奇功能"，是把已承诺的质量补上。**

**立项结论**：批次 `J1–J10`，目标版本 **v0.8.0**，分支 `feature/a11y-ux`，
plan 待写于 `docs/superpowers/plans/`（命名 `<日期>-a11y-ux.md`）。排在 v0.7.0 之后、
性能批次之前：无障碍改的是组件语义与交互骨架，先做能避免性能批次照着不可达的实现去优化。

**拆两个子批次执行**（10 项一次做完会是个巨批，评审都评不动）：

- **J-a「可达性硬门禁」**（J1 / J2 / J7 / J8）—— 键盘、读屏、动效降级、字号缩放。
  这四项有客观判据，可以上自动化门禁：引入 `axe-core` 跑 Playwright 全页扫描，
  违规数作为 CI 阈值（与覆盖率门禁同样的「现状基线 → 分步上调」策略）
- **J-b「体验一致性」**（J3 / J4 / J5 / J6 / J9）—— 快捷键一览、骨架屏补全、
  空/错态收敛成共享组件、onboarding、离线反馈。J9 已由 v0.5.0 的 `useNetworkStatus`
  三态横幅部分完成，本批只补「用户主动查看连接状态」的入口

**J10（i18n 母语校对）单独摘出不排进本批**：它不是工程任务，是要找 ja/ko 母语者校对，
受外部人力约束。key 集合已由 `check:i18n` 守住，文案质量作为长期项挂着。

| 编号 | 条目                  | 说明                                                                     |
| ---- | --------------------- | ------------------------------------------------------------------------ |
| J1   | 键盘可达性与焦点管理  | 全部弹窗/抽屉做焦点陷阱与 Esc 关闭；Tab 序与可见焦点环；跳转到主内容链接 |
| J2   | 屏幕阅读器语义        | `aria-label` / `role` 系统化；新消息与在线状态用 live region 播报        |
| J3   | 快捷键一览表 + 自定义 | 本批仅落地搜索组合自定义（非手机布局的通用设置），其余快捷键体系仍属 J3  |
| J4   | 骨架屏与 CLS 收敛     | MSW mock 已有，骨架屏未全覆盖；目标 CLS < 0.1                            |
| J5   | 空状态 / 错误态统一   | 各页空状态文案与插图各写一套，收敛成共享组件                             |
| J6   | 首次使用引导          | 新用户进来没有任何 onboarding                                            |
| J7   | 动效降级              | 尊重 `prefers-reduced-motion`；aurora orb / cursor-glow 应可关           |
| J8   | 字号缩放与大字体模式  | 系统字号放大时布局不应溢出                                               |
| J9   | 离线态与重连反馈      | WS 断线目前静默重连，用户不知道自己处于离线                              |
| J10  | i18n 文案质量         | ja-JP / ko-KR 为机翻，未经母语校对；key 集合已由 `check:i18n` 守住       |

#### 5. C5–C9 — 性能与容量（✅ 已立项 2026-10-11，目标 v0.9.0）

已做的是点状优化（虚拟滚动、`pg_trgm` 索引、限流）；**从未做过一次量化测量**。

**立项结论**：批次 `C5–C9` + `B9`，目标版本 **v0.9.0**，分支 `feature/perf-capacity`，
plan 待写于 `docs/superpowers/plans/<日期>-perf-capacity.md`。

**执行顺序硬约束：先测量，后优化。** 本批的第一个 Task 必须是「建立基线并落档」，
而不是任何一处代码改动 —— 否则做完无法判断是否真的变快了，这正是阶段四「压测」
挂了四个版本都没动的原因（没有数字，谁都不知道该从哪儿下手）。
`B9`（压测与容量文档）不单列批次，并入本批作为最后一个 Task：
C8 产出的数字当次落成文档，否则下次还得重测。

这也是 §12「暂不拆微服务」那条决策的**解锁条件**：该决策的第一条理由就是
「瓶颈还没出现，且没有数据」。本批跑完才有资格重新讨论拆不拆。

| 编号 | 条目              | 目标与手段                                                                    |
| ---- | ----------------- | ----------------------------------------------------------------------------- |
| C5   | 首屏与包体        | 路由级 code split；依赖体积审计；es2019 产物大小基线与预算（超预算 CI 报警）  |
| C6   | 长列表与图片内存  | 虚拟滚动已有；缺图片解码节流与滚出视口后的内存回收，长会话滑久了会卡          |
| C7   | DB 慢查询         | 开 `pg_stat_statements`；排 N+1（会话列表 + 未读数 + 最后一条消息是重点嫌疑） |
| C8   | WS 吞吐与消息压测 | k6/vegeta 打并发连接与消息扇出，定 QPS 与 P99 目标（阶段四「压测」的具体化）  |
| C9   | 移动端启动与内存  | 旧机型 Chrome 74 WebView 冷启动时间、内存峰值；对照 `08b4e88` 的白屏教训      |

#### 6. B6–B9 — 文档与质量门禁（新增）

| 编号 | 条目               | 状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B6   | 四份主文档口径对齐 | ✅ 已完成（README / AGENTS / MASTER_PLAN / ROADMAP 端口与完成度）                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| B7   | CI 门禁补齐        | 部分完成（2026-09-02）：覆盖率门禁已入 CI——后端钉 40%、shared 60%、ui 53%、design-system 46%（现状基线-2pt；基线后端 43%、ui 55.8%、design-system 48.9%），覆盖率产物传 artifact；re-raise 待办：后端 handler(18.7%)/repository(17.6%)/middleware(6.8%) 补测后分步上调至 80%、ui 组件 functions 覆盖 43.3% 需补、design-system 补 skins.ts / legacyWebViewCompat.ts 测试、`@vitest/coverage-v8` 正式进 devDependencies（当前 CI 内临时 `pnpm add -w`）；`tsc --noEmit`、`go vet` 已在 CI；`docs/DB_SCHEMA.md` 已按 001-015 重建 |
| B8   | 测试基建           | ✅ 后端已完成（2026-09-02）：`server/internal/testutil/` 提供 `NewRedis`（miniredis）与 `NewDB`（每测试进程独立库 + 全量 goose 迁移 + 用例级事务回滚），全部直连 dev 库的 handler/service/repository/router 集成测试已迁移，测试不再污染 dev 库；顺带补上 002 迁移缺失的 `users.short_id`（此前只存在于 dev 库 AutoMigrate 漂移）。前端统一 render helper 未做                                                                                                                                                                  |
| B9   | 压测与容量文档     | 待做：C8 产出的数字要落成文档，否则下次还得重测                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

#### 7. R1 — 远程操控电脑（✅ 已立项 2026-10-11，目标 v1.1.0，**定为 1.0 后的首个大功能**）

QQ「远程协助」式的**用户级**远程桌面能力（不是管理员运维工具）：IM 会话内发起请求 →
对方确认 → 由桌面端（Tauri）作为受控/控制端，通过 WebRTC 或专用中继通道传输屏幕画面与
输入事件。

**立项结论**：批次 `R1`，目标版本 **v1.1.0**，分支 `feature/remote-control`，
plan 待写于 `docs/superpowers/plans/<日期>-remote-control.md`。
**刻意排在 v1.0.0 之后**：这是本项目第一个会「拿到对方机器的输入控制权」的功能，
风险面比此前任何一个都大，必须等 1.0 的安全口径（E2EE、设备管理 K15、审计）稳定后再动。

立项前四问的结论（plan 展开时按此执行，有异议先改这里）：

| 问题           | 结论                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 通道选型       | **复用现有 WebRTC 栈**，不自建中继：信令走已有的 WS 8 帧机制扩展，媒体走 `RTCPeerConnection` + 既有 coturn（HMAC 临时凭据已就绪）。屏幕走 video track、输入事件走 DataChannel。自建中继等于再养一套服务，而 F0/F1/F2 的通话基建已经把打洞与 TURN 兜底都解决了 |
| 受控端权限模型 | **分三档且不可事后提权**：仅观看 / 观看+输入 / 观看+输入+剪贴板。档位在发起时由**受控方**选定，中途提档需重新确认。文件互传本期**不做**（与聊天的文件消息职责重叠，白增攻击面）                                                                               |
| 安全           | 二次确认用**倒计时确认框 + 不可记住选择**（防误点与防「下次不再询问」被社工）；连接中全程显示不可遮挡的常驻标识与一键断开；**不纳入 E2EE 口径**（媒体面服务端本就不碰字节，但控制事件要留审计），会话起止与档位落 `admin_action_logs`，管理端可见可强制中断   |
| 平台边界       | **仅桌面 ↔ 桌面起步**。Linux 桌面端是硬约束：它连 `RTCPeerConnection` 都没有（见设计文档 §3.11a），屏幕采集得在 `yuanchat-call-helper` 里用 GStreamer 的 `ximagesrc`/`pipewiresrc` 另做一路，这本身就是本批的主要工作量。移动端本期完全不参与（连观看也不做） |

**仍待回答（plan 前必须定）**：Wayland 下的屏幕采集要走 `xdg-desktop-portal`，
而按项目约定「权限申请一律应用内自绘、不用原生弹窗」—— portal 的授权对话框是系统弹的，
这条约定在此处无法满足，需要明确例外还是另寻路径。

#### 8. K 泳道 — 体验增强候选池（2026-08-30 发散）

发散讨论产出的功能候选（阶段三 / 阶段四清单里的对应 checkbox 是同一批东西的勾选视图，
细节与依赖以本表为准）；立项时从本表挑项展开 plan，做完把状态改为 ✅ 并同步勾选。
规模：S ≤ 2 天 / M 3-5 天。

**2026-10-11 立项结论**：本池不再整体挂「未立项」，改为按版本把项**排完**，
池子只留真正的候选（K2/K5/K9/K10 四项）。排法如下：

| 目标版本   | 批次                                               | 分支                       | 说明                                                                                                             |
| ---------- | -------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **v0.7.0** | K19 + K18 + K3 + K12 + O1（✅ 已完成，见第 14 节） | `feature/tray-palette-ota` | 实际范围为六条工作流：另含 K12 托盘角标、O1 OTA、手机号移除与 Web 下载入口（K12/O1 从 v0.8.0 / v1.0.0 移入本批） |
| **v0.8.0** | J 泳道（见上）                                     | `feature/a11y-ux`          | K12 已移入 v0.7.0 批次                                                                                           |
| **v0.9.0** | C5–C9 + B9（见上）                                 | `feature/perf-capacity`    | 纯性能批次，不夹功能                                                                                             |
| **v1.0.0** | K13 + K15 + K17                                    | `feature/multi-device-ota` | O1 已移入 v0.7.0 批次，本批剩「设备/会话」基建三项（见 A8 多设备债）                                             |
| **v1.1.0** | R1（见上）+ K16                                    | `feature/remote-control`   | K16 阅后即焚与 E2EE 联动，同属「安全口径」批次                                                                   |
| 候选池     | K2 / K5 / K9 / K10                                 | —                          | 价值明确但不卡任何人，按需挑选                                                                                   |
| 长期       | K4                                                 | —                          | 导出见 §核心功能清单，与 O1 的产物分发共用对象打包策略，等 O1 后做                                               |

| 编号 | 条目                                         | 价值                           | 规模 | 依赖 / 备注                                                      |
| ---- | -------------------------------------------- | ------------------------------ | ---- | ---------------------------------------------------------------- |
| K1   | 消息编辑（就地编辑 + 「已编辑」角标）        | 高频刚需，撤回体验补完         | M    | ✅ 2026-09-05：5 分钟窗口 + 全量编辑历史 + 编辑重跑审核          |
| K2   | 定时发送 / 稍后提醒                          | 跨时区异步协作                 | M    | 服务端定时器 + 延迟投递语义；离线场景投递保证                    |
| K3   | 命令面板（默认 Ctrl/Cmd+K）                  | 桌面效率标签，SearchModal 升维 | S-M  | ✅ 2026-11-07：核心功能与测试完成；合并状态见第 14 节            |
| K4   | 聊天记录导出（JSON/HTML）                    | 数据自主权                     | M    | 按会话全量拉取 + 媒体对象打包策略（内链 or 引用）                |
| K5   | 消息翻译                                     | 国际化延伸                     | M    | 自托管机翻服务选型（LibreTranslate/Argos），密钥不出域           |
| K6   | 视频消息（≤120s）                            | 补齐基础消息类型               | M    | ✅ 2026-09-04：文件选择（不录制）+ 客户端 canvas 抽帧封面        |
| K7   | 会话媒体相册                                 | 翻历史截图高频痛点             | M    | ✅ 2026-09-04：type 过滤 + seq 游标分页，复用图片 Lightbox       |
| K8   | 语音倍速播放                                 | 语音重度用户                   | S    | ✅ 2026-09-04：1x/1.5x/2x 全局速率，跨播放保持                   |
| K9   | 贴纸 DIY（H1d）                              | 与商城闭环，差异化             | M    | 依赖 H1b ✅；canvas 裁剪/加字 → content_hash 复用收藏通道        |
| K10  | 群投票 / 接龙                                | 群活跃基础设施                 | M    | 新消息类型 or 结构化卡片；结果实时聚合帧                         |
| K11  | 个人状态                                     | 轻社交不打扰信号               | S-M  | ✅ 2026-09-21：emoji + 文本 + 时长，到期读时判定；头像状态角标   |
| K12  | 桌面托盘 + 未读角标                          | 桌面 IM 入场券                 | S-M  | ✅ 核心能力完成；Linux 实测通过，Win/macOS 无硬件验证            |
| K13  | 多账号切换                                   | 分身需求                       | M    | **已排 v1.0.0**；依赖 A8 多设备会话债收口（账号隔离的存储分层）  |
| K14  | 草稿云同步                                   | 小而美                         | S    | `conversation_settings` 或独立 draft 表 + WS 增量                |
| K15  | 设备管理页                                   | 账号安全自主权                 | M    | **已排 v1.0.0**；与 A8 多设备会话债同批设计（device/session 表） |
| K16  | 阅后即焚                                     | 隐私差异化卖点                 | M    | **已排 v1.1.0**；与 E2EE 联动；销毁语义要过 GC/审计口径          |
| K17  | 新设备登录通知                               | 低成本高安全感                 | S    | **已排 v1.0.0**；登录成功钩子 → 既有 notifyIncoming / Web Push   |
| K18  | 搜索体验重做（UI + 类型过滤 + 桌面独立窗口） | 现状能搜但难用，且搜不到文件   | M    | ✅ 2026-11-07：三端搜索承载及分组/筛选/跳转验证通过              |
| K19  | 应用内文件下载 + 进度条                      | 用户真机实测的首要诉求         | M    | ✅ 下载核心完成                                                  |

#### 9. L1 — 离线本地消息库 + 运营仪表盘（**已完成，已合入 dev 并推送**）

执行：[`plans/2026-09-26-offline-store-and-ops-console.md`](superpowers/plans/2026-09-26-offline-store-and-ops-console.md)
分支：`feature/offline-store-and-ops-console`（自 dev 切出，`--no-ff` 合回）
过程记录：`.superpowers/sdd/2026-09-26-offline-store-and-ops-console/progress.md`（含逐项裁决）

**原问题**：断网启动任何一端，会话列表与历史消息全是空的 —— 数据只在进程内内存，
本地不落盘。D3「PWA 离线可用」只 precache 了 app shell，J9 只管提示文案。

**交付面**：

| 能力               | 落点                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地库             | `packages/shared/src/localdb/`：IndexedDB 五 store（`messages` / `conversations` / `media` / `outbox` / `meta`），登录开库、登出清库                                       |
| 冷启动             | 先渲染本地（`hydrateMessages` / `hydrateConversationList`），再后台对账；库不可用即降级纯内存，与引入前行为一致                                                            |
| 增量对账           | `seq` 水位语义是「**连续**确认到哪」而非「见过的最大值」，收到跳号即按 `after_seq` 分页回填（`reconcileConversation`，单轮 50 条、上限 20 轮）                             |
| 撤回/编辑/清空回放 | `replayRecall` / `replayEdit` / `replayClear` 同步删改本地副本 —— 本仓语义是「撤回 = 访问撤销」，不回放等于留了个绕过撤回的后门                                            |
| 媒体缓存           | 内容寻址 + 配额账本 LRU（`localdb/media.ts`），图片/文件/语音/视频缩略图落 `ArrayBuffer`；贴纸刻意不计入（共享资源，按会话清理会误删别处仍在用的对象）                     |
| 离线发送           | `outbox` 队列 + 上线串行补发（`flushOutbox`），依赖既有幂等索引 `idx_messages_sender_client_msg`；**仅文本**                                                               |
| 网络态             | `useNetworkStatus` 三态（`online` / `connecting` / `offline`）+ 全局顶部横幅，恢复后 2 秒自动收起                                                                          |
| 主动刷新           | 七个主列表接入下拉刷新（`usePullToRefresh` + `PullToRefresh`），回前台 30 秒节流静默对账，三处非 WS 驱动列表加局部刷新按钮                                                 |
| 按钮无障碍         | Button 四变体补齐 hover/focus-visible 态；ConfirmDialog 补 role/aria-modal/aria-labelledby/Esc/Tab 焦点陷阱                                                                |
| WS 卸载抑制        | `unloading` 标志（`beforeunload`/`pagehide`）在页面卸载期间抑制 Sentry 上报 WS abort 噪声                                                                                  |
| 管理端时间序列     | `GET /api/v1/admin/stats/timeseries?days=N`（7–90，越界返 400），后端 Go 时区对齐（本地时区零点参数化，不依赖 PostgreSQL CURRENT_DATE），概览页折线图 + Sparkline + 环形图 |
| SVG 图表           | `packages/ui/src/charts/`：Sparkline / LineChart / DonutChart，零依赖、纯 SVG、`role=img` + `aria-label`，空/单点安全                                                      |
| tsconfig 对齐      | 三端 app tsconfig `target`/`lib` 从 ES2021 降至 ES2019，与 vite `build.target` 一致                                                                                        |

**真机实测（真实后端 `:8085`/`:8086`，非 Mock）**：

| 链路       | 验证方式与结论                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 离线本地库 | 生产构建 + `vite preview`：登录落盘（`conversations:6 / messages:30 / media:2`）→ Service Worker 激活 → 断网 → **整页重载** → 列表与 14 条历史消息（含视频缩略图）仍渲染 |
| 离线横幅   | 断网后「当前无网络」出现；恢复网络后「已连接」出现并 2 秒收起                                                                                                            |
| 运营概览   | 管理端真实登录 → 概览页折线图/环形图/指标卡全部有数                                                                                                                      |
| 三端截图   | Web（1920×1080）、桌面（Tauri 窗口）、安卓（1080×2400，模拟器真机链路）、管理端登录与概览，落 `docs/screenshots/`                                                        |
| 默认语言   | 首启默认简体中文（仅 ja/ko 系统语言自动跟随）；此前 en 设备默认英文，安卓模拟器一上来就是英文界面                                                                        |

离线验证**必须打生产构建**：dev server 下 JS 模块按需从服务端拉取，断网后应用代码本身都加载不到，
页面白屏是 dev 的特性而非本地库失效；且须显式 `VITE_ENABLE_MOCK=false`，否则 `.env.development`
会把 MSW mock 带进构建，渲染出的是 mock 数据，离线通过是**假阳性**。

实测挡下两个只有真链路才暴露的问题：

- `GET /admin/stats/timeseries` **handler 写了但路由没注册**（404）—— 单测覆盖不到路由表
- 「已连接」横幅在首次登录与每次整页重载都弹 —— 原逻辑只看 phase 跃迁，无法区分
  「断过网后恢复」与「首次连接」。改为 `sessionStorage` 标记真实 `offline` 事件、读取即清除
- 安卓端所有 `adb reverse` 静默失败（`scripts/dev.mjs` 用裸 `adb`，非交互 shell 的 PATH
  里没有 platform-tools）—— 表现为登录 "Failed to fetch"、群头像破图（头像直链指向
  `localhost:9002` 的 MinIO），看着像应用 bug。改为从 `ANDROID_HOME` 解析 adb 路径，
  并把「找不到 adb」与「设备没连接」分开报

**当初立项前的三个问题，实际裁决**：

- **存储选型**：三端统一 IndexedDB，**不用 SQLite**。Tauri 桌面/安卓虽可用
  `tauri-plugin-sql`，但那样 Web 端要单独写一套读写，等于同一份同步逻辑维护两遍；
  本地库是**投影而非真源**（服务端才是），不需要事务强度，IDB 够用。
- **与 E2EE 的冲突**：本版**明文落盘**，未做本地加密 —— 已登记为债（见下）。
- **搜索**：仍只走服务端，未接本地库（K18 再定）。

**L1 主动留债**：

| 级别 | 条目                                                                                                                                                                                                                                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | E2EE 本地保险库保护密钥、可读历史与待发记录。Web 验证旧 Worker 接管与冷启动重试，Linux 验证保数据迁移、系统密钥故障及搜索和通话窗口隔离，Android 验证同签名升级、冷启动与密钥缺失保留密文。功能分支本地门禁已通过，具体范围见[保险库验收记录](superpowers/research/2026-12-04-local-vault-acceptance.md)。 |
| ✅   | 受保护的同源 IDB 以数据库租约及写代次隔离新旧写者。真实 Chromium 分别在有、无 Web Locks 时冻结首标签，第二标签在租约到期后接管并发送消息。真实 ACK 与持久化记录一致，恢复首标签后旧续租、旧提交和过时代次写入均被拒绝。见[保险库验收记录](superpowers/research/2026-12-04-local-vault-acceptance.md)。     |
| ⚪   | **离线发送仅限文本**：图片/文件/语音依赖预签名 URL（需联网），outbox 暂不入队非文本消息                                                                                                                                                                                                                    |

**E2EE 本地存储复核补充（2026-11-02，尚未修复、未排期）**：

- **既有问题，不是当前分支新增回归**：`packages/shared/src/hooks/useChatBootstrap.ts` 解密后转普通文本，`store/messageLocalSync.ts` 直接持久化；`crypto/keyStore.ts` 将私钥与会话状态按 JSON/Base64 写 `localStorage`（后两处路径均相对 `packages/shared/src/`）。只加密正文而留下预览/待发副本或私钥明文，不能解决问题。
- **历史边界**：`api/chat.ts` 对 type 7 历史显示 `e2ee.historyNotStored`，与实时明文缓存不一致。已消费的旧密文不能靠当前棘轮状态重解，已解密历史需要受本地加密保护的副本，丢缓存不保证可从服务端重建；`crypto/keyBackup.ts` 的 PIN 备份只保护上传的密钥/当前会话状态，不加密本地存储、也不备份聊天记录。
- **推荐方向，待独立设计确认**：保留现有传输协议与三端共用 IDB，公共存取层采用账号隔离的独立随机本地主密钥 + AES-GCM 认证加密，同时保护敏感消息/预览/待发副本及私钥/会话状态。原生端用系统安全存储保护主密钥；Web 持久化由独立本地密码派生密钥保护，未启用受保护的存储时不落敏感明文，也不宣称与原生同等安全。不得把主密钥与数据一起明文保存，不复用棘轮密钥、不保留所有旧消息密钥；解锁/校验失败不得明文落盘。此方案防离线数据泄露，不承诺防已解锁客户端的 XSS/恶意代码。
- **验收门禁**：迁移须可中断重入，密文写入并读回验证后才清旧明文；加解密在 IDB 事务外完成。覆盖收发双方、重启后本机历史、错误密码/损坏密文、账号切换、登出、撤回/清空与敏感明文残留。缺少本机副本或只恢复密钥备份时明确提示恢复范围，不用占位覆盖可读本地历史；测试和三端真实验收通过前不得标记完成。

#### 10. K18 + K3 — 搜索体验重做与命令面板（✅ 已完成，2026-11-07，分支 `feature/tray-palette-ota`）

> **实现摘要**：`SearchModal` 升维为 `CommandPalette`，空输入显示动作/最近会话，输入后分组检索并按类型筛选；后端搜索含文件名（迁移 022）、按字面量匹配 LIKE 通配符，并遵守清空水位与软删作用域。桌面全局面板在主窗口内弹出，仅会话内搜索使用独立原生窗口；手机使用 `/search` 路由页，Web 大屏使用弹窗，旧内嵌条已删除。搜索子窗自行拉本地源、不另建 WS，范围/导航桥负责切换会话与定位，登出/换号关闭旧窗并拒绝旧账号迟到导航。通用设置仅在非手机布局提供搜索组合自定义，IME Enter 选字不执行结果。实现与验证记录见第 14 节及 spec §1.2 / §4。

以下保留 2026-10-11 的立项背景与取舍；早期分支/端点草案不代表当前实现，当前范围以本节摘要和第 14 节为准。

用户反馈现状搜索「太丑」且搜不到文件。经核对代码，问题分三块：

| 问题                     | 现状                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **搜不到文件/图片/视频** | `GET /messages/search`（`handler/message.go`）只接 `q` / `conversation_id` / `before` / `limit`，**没有类型过滤参数**，后端也没有按消息类型检索的路径。相册（K7）只能按会话看，不能全局搜 |
| **UI 简陋**              | 结果是单一扁平列表，没有分组（联系人/群/消息/文件）、没有预览、没有筛选器                                                                                                                 |
| **桌面端形态不对**       | 桌面也复用移动端的模态框，屏幕再大也只有一个窄弹窗                                                                                                                                        |

**方向**：

- 后端：`/messages/search` 加类型过滤（文件/图片/视频/语音/链接），
  按 `msg_type` 走既有 `pg_trgm` 索引；文件名需要可检索（确认当前是否只索引了正文）
- 前端：结果按类别分组 + 筛选器 + 媒体缩略图预览
- 桌面端：独立搜索窗口。**本仓已有现成先例可抄** —— 通话就是用
  `MainLayout` 的 `callMode: "window"` 开 Tauri 独立原生窗口承载的（见 `CallHost`），
  搜索窗口复用同一套 `WebviewWindow` 模式即可，不用另起炉灶

**立项结论**：K18 与 K3 **合并为一个批次**，目标版本 **v0.7.0**，
分支 `feature/download-search`（与 K19 同批，见第 13 节），
plan 待写于 `docs/superpowers/plans/<日期>-download-search.md`。

立项前两问的结论：

- **与 K3 的重叠**：确认合并。K3 本身就写着「SearchModal 升维」，
  两者都要改同一个组件 —— 分两次做等于把它前后改两遍，第二次还得先拆掉第一次的结构。
  合并后的形态是**一个面板两种模式**：输入为空时是命令面板（动作注册表），
  一旦输入就进搜索（分组结果 + 类型筛选）。桌面独立窗口承载同一个组件
- **是否走本地库（离线可搜）**：**先只走服务端，但接口分层留好口子**。
  L1 的 IndexedDB 只存已同步过的消息，本地搜必然搜不全，
  而「搜不到」比「搜得慢」对用户更难解释。做法是前端抽一层
  `searchSource`，服务端实现先落地，本地实现作为后续增强挂在 K14/L1 延伸里，
  届时策略是「本地先出结果、服务端结果到了再合并」而不是二选一

#### 11. O1 — 自建 OTA 更新服务（✅ 已完成，2026-11-07）

> **交付摘要**：`app_releases` 表（迁移 023，渠道/灰度/最低版本/回滚状态）+ 管理端 Releases 页（登记/发布/改灰度/回滚，全留审计日志，重复登记 409）+ 对外免鉴权两端点（无更新/未中灰度/未知平台一律 204 空体，`pub_date` RFC3339）。桌面和 Android 均先尝试服务器两次，检查失败后才尝试一次 GitHub；自建返 204 即停止。桌面返回 `platforms` 精确安装格式键，基础记录控制版本/总灰度，变体独立登记 Deb/RPM/AppImage、MSI/NSIS、macOS app，避免给现有客户端发送不匹配的安装包。Android 返回平面动态格式，使用同一发布密钥签名的通用 APK，链路为查端点 → 应用内自绘说明卡 → 下载进度 → SHA-256 与大小校验 → FileProvider 调系统安装器；校验不通过即删文件拒装。签名私钥不入库不进管理端进程，`releases/` 分发副本由运维管理并排除聊天 GC。部署与产物验收见 [RELEASE](RELEASE.md#自建-ota-更新源)。

本轮补齐匿名灰度桶、macOS 精确架构缺包回落 universal、SemVer 比较与非法登记 400；Android 模拟器已验证坏 SHA 拒装删除、取消未知来源提示后重试，以及系统安装器完成 0.6.0 → 0.6.1 升级；设备与夹具范围见第 14 节。以下保留原始 v1.0.0 立项背景，当前实现与版本归属以上文和第 14 节为准。

原始立项时：桌面端自动更新走 Tauri 内置 updater，端点钉死在
`https://github.com/liaojie1314/yuanchat/releases/latest/download/latest.json`
（`apps/desktop/src-tauri/tauri.conf.json`），产物签名由 release 流水线的
`TAURI_SIGNING_PRIVATE_KEY`（minisign 自签）完成。

**只靠 GitHub 不够，缺的是这三件**：

| 缺口                          | 后果                                                           |
| ----------------------------- | -------------------------------------------------------------- |
| 国内直连 GitHub Releases 不稳 | 更新检查超时、下载断流，用户永远停在旧版                       |
| 没有渠道 / 灰度 / 回滚        | 一发就是全量；坏版本只能靠再发一版压过去                       |
| **Android 完全没有自动更新**  | Tauri updater 不支持 Android，APK 更新目前无路径，只能手动发包 |

**方向**：管理端加一套版本分发，复用现成基建而不是另起服务 ——
`/api/v1/admin/*` 的 JWT + `role=admin` 校验、MinIO 预签名下载、
`admin_action_logs` 审计都直接可用。

- 数据：`app_releases`（平台 / 架构 / 版本 / 渠道 / 产物 key / minisign 签名 / 最低支持版本 / 强制更新标记 / 灰度百分比）
- 对外：`GET /api/v1/updates/:platform/:arch?version=&channel=` 返回 Tauri updater 期望的
  `latest.json` 结构（`version` / `notes` / `pub_date` / `platforms[].signature` / `.url`），
  把 `tauri.conf.json` 的 endpoint 指到自己域名，GitHub 作为备用端点保留（updater 支持多端点按序回退）
- Android：APK 走同一张表，但更新动作是「下载 + 调系统安装器」，需要
  `REQUEST_INSTALL_PACKAGES` 权限；按 AGENTS 规则，授权提示要应用内自绘，不弹原生对话框
- 灰度：按 `user_id` 或设备 id 哈希取模，保证同一设备的判定稳定，否则用户会在新旧版之间来回跳
- 管理端：上传产物 → 自动算 minisign 签名（**签名私钥不能进数据库，也不能进管理端进程**，
  仍由 release 流水线产出 `.sig`，管理端只做登记）→ 选渠道与灰度比例 → 发布 / 回滚

**立项结论**：批次 `O1`，目标版本 **v1.0.0**，分支 `feature/multi-device-ota`
（与 K13 / K15 / K17 同批 —— 那三项都挂在「设备/会话」基建上，而 O1 的灰度要按
设备 id 稳定哈希，用的是同一张表）。plan 待写于
`docs/superpowers/plans/<日期>-multi-device-ota.md`。

排进 v1.0.0 而非更早的理由：**Android 完全没有自动更新**这一条，在正式 1.0
对外之前必须补上 —— 1.0 之后用户基数变大，靠「手动发包 + 用户自己去 GitHub 下」
意味着任何线上故障都没有收敛手段。

立项前一问的结论：**签名私钥不上服务器**。管理端只做「登记已由 release 流水线
产出的 `.sig`」，上传产物时校验签名与产物匹配后入库；自建签名服务这条否掉 ——
私钥一旦上服务器，服务器被拿下就等于可以给全部客户端推任意「合法签名」的更新包，
这是整个分发链路里唯一不可恢复的失陷点，省下的手工步骤远不值这个风险。

#### 12. 架构决策 — 是否拆微服务（**决策：暂不拆，不另起一套实现**）

> 这是一条**决策记录**，不是待办。写在这里是为了让后续会话不再重复发散。

被问到的是两件事：是否扩展为微服务；以及要把单体改成微服务，还是**另外实现一份**
微服务版以提供更多部署选择。

**结论：两者都暂不做。另起一套实现这条尤其应当否掉。**

理由：

1. **瓶颈还没出现，且没有数据。** 阶段四的「压测」至今未做（见上）。当前是单实例，
   消息分发走进程内 Hub，presence 已能切 Redis Pub/Sub。在没有任何压测数字之前拆服务，
   拆的位置只能靠猜。
2. **IM 最难的部分恰好最不适合先拆。** 有状态长连接、消息顺序、已读游标、
   撤回即对象访问撤销（见 `recall-is-access-revocation` 一类约束）—— 拆进程后全部变成
   跨服务一致性问题，换来的收益却只是「部署形态更多」。
3. **两套实现 = 契约漂移必然发生。** 本仓已经要靠 `contracts/*.golden.json`
   加 `payloadPrototypes` 字段集比对来防 WS 帧漂移；再多一套服务端，这套成本直接乘二，
   而且漂移只会在跑真机时才暴露。
4. **已有的抽象指向更便宜的路线。** `Dispatcher` 接口 + presence 的 redis 后端已经把
   「跨实例」这件事的接缝留好了。把单体做成**可水平扩展的单体**（REST 无状态多副本 +
   分发走 Redis/NATS + WS 连接粘性 + 对象存储外置）就已经能给出「单机 / 多副本」两种部署形态，
   不需要拆服务，也不需要第二套代码。

**真正该先做的（按此顺序）**：

- [ ] 系统性压测，拿到单实例的连接数 / 消息吞吐 / p99 天花板（阶段四已登记）
- [ ] 把「多副本单体」跑通：`dispatcher.backend=redis` 的实际多实例验证
      （接口在，但从未跑过两个实例对打）+ WS 粘性会话的 nginx 配置
- [ ] 产出容量模型文档，明确「到什么量级才值得拆、先拆哪一块」

**重新评估的触发条件**（任一满足再回来讨论拆分）：单实例压测触到天花板且垂直扩容已无性价比；
或出现必须独立伸缩 / 独立发布的子域（例如媒体转码、通话 SFU —— 注意 SFU 本来就该是独立进程，
那不叫「拆微服务」）；或团队规模到了多人并行改同一个 Go 模块会持续打架的程度。

#### 13. K19 — 应用内文件下载 + 进度条（✅ 已完成，2026-11-07，分支 `feature/tray-palette-ota`）

> **实现摘要**：`downloadStore` 统一传输/保存进度、取消与重试。`fileSink` 原生端经 plugin-fs 落盘，处理短写、并发同名避让和失败/取消清理；桌面可选择、持久化及恢复默认下载目录，完成后打开所在文件夹，Android 仍落私有 external Download 目录并打开文件，零权限、卸载即删。Web 授权目录直接写盘并以 close 成功为完成，可用单关闭按钮弹窗查看保存位置；失权提示重新授权，无目录/不支持时交浏览器保存且无法确认最终保存状态。完成记录和 Web 文件句柄按账号/服务器隔离持久化，以当前目录、实际路径及 SHA-256 验证历史副本；切回旧目录可复用，原路径失效或内容修改可重下且不覆盖用户文件。主题、语言、目录卡已合入通用设置，快捷键设置仅非手机布局展示；文件气泡/相册复用下载器。原生图片/文件/语音上传前保存 `appdata` 字节副本和带原 MIME 的 IDB 草稿，重启恢复失败气泡，用户重试读回字节，ACK 清理记录及副本（视频除外）；用户已确认下载实测没有问题，本轮指定 Android 链路已有实测记录，最终 Chromium E2E 119 / 119 通过。

以下保留 2026-10-11 立项记录；目录与权限取舍已按本节摘要及 spec §3 落地。

**来源**：2026-10-11 用户真机实测的首要诉求（见 §2.12 债表）。
现状是签出预签名 URL 后交给系统浏览器 / 下载管理器：桌面与安卓都会跳出应用，
Web 端则在新标签页里预览。用户期望「点下载 → 气泡下方出现进度条 →
落到应用自己的下载目录」。

**立项结论**：批次 `K19`，目标版本 **v0.7.0**，分支 `feature/download-search`
（与 K18 + K3 同批 —— 都是「文件/媒体的可达性」这一条主线，且都要动
`MessageBubble` 的文件气泡），plan 待写于
`docs/superpowers/plans/<日期>-download-search.md`。**本批排在所有后续批次之前**：
这是唯一一条由真实用户在真机上提出的功能缺口。

实现方向：

- 传输层：`fetch` 预签名 URL 读 `Response.body` 流累计进度
  （`content-length` 已由 MinIO 给出），`AbortController` 支持取消
- 落盘：桌面 / 安卓经 `tauri-plugin-fs` 写盘；Web 端退回 `<a download>` + Blob
- UI：`MessageBubble` 文件气泡下加确定性进度条，处理取消 / 失败 / 重复点击
- 一并收掉 §2.12 的那条 ⚪ 债：安卓经文件选择器发出的消息，blob 在应用重启后
  必然失效、重试只能报「本地文件已失效」。正解是发送前把字节落到应用私有目录、
  重试从那里读 —— 与本批的「写盘 + 配额/清理策略」完全同一套基建，故并入本批

立项前需回答（plan 展开时定）：

- **安卓 scoped storage**：写应用私有目录（`getExternalFilesDir`，无需权限）
  还是让用户选「另存到」公共 Downloads（需 `MANAGE_EXTERNAL_STORAGE` 或
  `ACTION_CREATE_DOCUMENT`）。按项目约定权限申请须应用内自绘，
  而 `ACTION_CREATE_DOCUMENT` 是系统文件选择器 —— 它不是权限弹窗，
  应当可用，但需确认是否触犯该约定的本意
- **本地缓存配额与清理**：复用 L1 已有的媒体 LRU 配额机制，还是下载目录另立一套
  （下载是用户显式要求保留的文件，被 LRU 清掉会很意外）

#### 14. 托盘 / 命令面板 / OTA 分发 / 手机号移除：功能与验收记录

六条工作流一个分支交付：W1 手机号完全移除、W2 应用内下载 + 进度条、
W3 命令面板 + 搜索重做（K3+K18 合并）、W4 桌面托盘 + 系统未读角标（K12）、
W5 自建 OTA 分发（O1，含 Android 自动更新）、W6 Web 端下载入口。
K12 从 v0.8.0、O1 从 v1.0.0 移入本批提前交付（第 10/11/13 节各有交付摘要）。

**2026-11-07 功能核对**：核心清单按功能完成度勾选，平台验证边界记录在本节。
v0.7.1 已通过 release-it 正式发布，GitHub 全平台打包及 `dev` CI 均通过；生产部署、
服务器更新源和原生安装的具体范围见[实施计划的执行记录](superpowers/plans/2026-10-11-tray-palette-ota.md#执行进度)。

| 工作流                       | 状态            | 源码与验证依据                                                                                        |
| ---------------------------- | --------------- | ----------------------------------------------------------------------------------------------------- |
| W1 手机号移除                | ✅ 已完成       | 迁移 021 删除手机号列/索引；邮箱/元聊号登录与搜索保留，拒绝手机号回归及注册表单 E2E 通过              |
| W2 / K19 应用内下载          | ✅ 已完成       | 既有下载/目录验证通过；追加大 APK 写读无新增 OOM、坏 SHA 拒装删除及 outbox 重启恢复/真实 ACK 清理验证 |
| W3 / K3 + K18 命令面板与搜索 | ✅ 已完成       | 分组/筛选/跳转 E2E、Linux 独立会话搜索和 Android 路由/返回实测通过                                    |
| W4 / K12 托盘与角标          | ✅ 核心能力完成 | 托盘/角标回归与 Linux 实测通过；Windows/macOS 无硬件实测                                              |
| W5 / O1 OTA 分发             | ✅ 已完成       | 坏 SHA 拒装删除、首处未知来源提示取消后重试、系统安装器完成升级与安装后检查更新均有真实证据           |
| W6 Web 客户端下载入口        | ✅ 已完成       | 平台推荐、空态回落、布局稳定 E2E 与真实 Web 展示通过                                                  |

核心功能清单只列产品能力；小改进与技术债统一放在“未做清单总览”的债务表，按等级
登记，不混入核心清单。Windows/macOS 实机验证边界继续保留。

2026-11-07 追加真实验证：`97ab133` 将原生文件读写 IPC 限为单次 1 MiB，43,866,277
字节坏 SHA APK 完成保存/读回后拒装、删文件，应用无新增 OOM；JS 仍有完整文件缓冲，
不代表总内存恒定。`e0181c7` 保存上传前草稿与 MIME，Android force-stop 重启恢复失败
文件气泡，重试得到真实 ACK `seq=19`，该 IDB 出站行和原生副本清空。证据位于本地
`final-acceptance-20261107/ota-bad-sha-green.json`、`ota-exit-info-{before,after}.txt`、
`outbox-green-{before,after-restart,ack}.json`。两项已提交。`95f0b95` 另验证重启后的 PNG 下载由 Google Photos 打开，Intent 为
`image/png` + FileProvider URI + 临时读授权；证据见同目录 `android-file-open-green.xml`、
`android-file-open-green-activities.txt` 与已通过的 `android-file-open-check.py`。合法 OTA
安装已在本机模拟器完成，O1 按真实证据勾选。0.6.1 是本机 OTA 测试版本，不是已发布版本。

**Android OTA 安装验证（2026-11-07）**：在首处系统未知来源提示点 Cancel 后回到应用，
仍显示 0.6.0 和“若取消安装，可再次点击更新”；再次立即更新并允许本应用来源后，系统
安装器完成升级。`package-after-upgrade.txt` 记录 versionCode 6001 / versionName 0.6.1，
安装器为 `com.google.android.packageinstaller`，来源为 `com.yuanchat.desktop.debug`，
更新时间为 2026-11-07 01:31:15。重开运行打包资源 `assets/index-Cd-MyGbC.js`，关于页显示
0.6.1，检查更新返回“已是最新版本”；退出记录为 `PACKAGE UPDATED`，无新增 OOM。
取消证据仅覆盖首处未知来源提示，不包含第二处安装确认的取消。

**实测范围**：设备为 Android 35/x86_64 模拟器，更新目录使用 `android/aarch64` 测试槽，
不证明 ARM 实机通过；Windows/macOS 仍无硬件验证。测试 APK 43,866,277 字节、同一 debug
签名，SHA-256 为 `a83eed0f10d19147f7d957930bf20b47b8547c2d9176f107dc0b1979d14ebb56`。
测试版本、目录槽与设备恢复属于验收记录，不是正式发布或产品技术债。统一索引为本地
`final-acceptance-20261107/native-acceptance.json`。五条 QA release 已全部 rolled_back，
含旧 0.99.0 Android 和 0.8.1-test.1 Linux，0.6.0 查询返回 204；两个本轮 MinIO APK
对象已删除，模拟器恢复 0.6.0 / 6000、关闭来源安装权限后停机。本轮 APK/生成 icon 已清理，
编译缓存保留，用户 `/home/liaojie1314/test` 未修改。旧测试版本不再作为遗留债务登记。

**Linux 托盘与关窗复验（2026-11-07，`03cd4cb`）**：托盘唤回曾绕过会话列表的
清未读逻辑，进入会话后角标仍保留；`tray.activate` 现复用共享 `clearUnread`。
菜单/左键新增 2 项回归连同原 9 项共 11 项通过，全包类型门禁通过。最新源码完整重启后
未再改源文件，验证记住最小化选择跨重启保持；隐藏时收到真实消息 `seq=22`，托盘未读为 1、
Unity `count=1`。通过实际托盘“打开”菜单唤回目标会话后，托盘无未读，Unity `count=0`、
`count-visible=false`，REST 回读 `my_last_read_seq=22`、`unread_count=0`；托盘退出成功，
原生进程与 SNI 项移除。证据为本地 `final-acceptance-20261107/linux-acceptance.json`
及其关联记录。本机 GNOME/libayatana 无 Activate 方法，原生实测覆盖菜单唤回，左键路径
由回归验证；不外推 Windows/macOS 实机，也不作为 dev 或远端 CI 的结果。

**2026-11-06 已验证记录**：六条工作流及用户追加的三端搜索承载、通用设置/目录授权已有实现；
桌面自选目录、下载完成记录恢复与按内容核验已落地，用户确认下载实测没有问题。本轮
核心页面截图、已知问题修复与本地检查已收口。手机快捷键隐藏修订后前端 148 文件、1368 测试全绿，
原生目录 3 项 Rust 测试通过。Go vet、全量 atomic 覆盖率测试、40% 门禁（49.58%，
3440/6938）与 WS race 均通过；coverage 模式 146 文件、1358 测试通过。随后手机入口
副文案修订的 `pnpm check`、i18n 888 keys、相关 UI 11 项及全 6 包类型检查通过。
最终 Chromium E2E 119 / 119 全绿（3.7 分钟、无重试），运行环境与模拟器均已关闭、
开发端口已清。README 已补桌面三张及 Android 搜索/通用设置两张真图；源码已提交至
`a21c63d`，另含 `7afdb27`、`b555894`、`dba9be6`、`7d8e72c`。本轮完成不等于正式发版
全平台验收：最新 APK 完整 OTA 安装本轮未重跑、Windows/macOS 无实机、SAF 另存为未实现。
截至该记录尚未合并、推送、合 `main`、打 tag 或发版；当前授权与执行状态以上方 2026-11-07 核对为准。

Android 切页/键盘闪动追加修复已在本机 Android 35 模拟器验证：共享视口 Hook 在 resize
同步写高度，设置首屏按断点与 `section=about` 初始化，避免先挂 profile 再切页；两项
15 个回归通过，JS 初轮 4 次开合的 8 个滞后帧降为 0，3600 帧高度同步，Profiler 错误
profile 首挂由 1 次降为 0。原生 `WindowInsetsAnimationCompat` 跟随 IME 动画，阻止静态
inset 提前套用终态 padding；重新构建安装后的 4 轮正常开合与 2 轮 150ms 中断中，
144 次 resize、3595 个 rAF 帧高度差为 0，325 个实际解码帧中底部纯白帧为 0（此前
4 轮、186 帧中有 8 帧）。该结果不外推其他设备。手机隐藏快捷键设置、桌面保留的回归
10 / 10 通过；手机入口副文案四语为「外观与下载」，桌面沿用原描述。

本轮 Android 35 模拟器还验证了全局搜索结果返回目标聊天、文件消息可见、会话内搜索
携带正确 `conversation_id` 进入独立路由、返回链路及通用设置展示。命令「检查更新」
自动触发检查并消费 `checkUpdate=1`，本机测试版本 `0.99.0` 出现；仅证明检查入口，
未重跑最新 APK 的 OTA 安装流程。下载沿用用户已确认结果，未重复破坏性用例；
Android 仍保存到应用私有目录，本批不新增 SAF / 公共目录另存功能。

2026-11-06 fresh Linux Tauri 复核通过：暗色首次开会话搜索、已有窗 light/dark 同步、
全窗背景与会话范围切换；19 项相关回归通过。上轮主题异常未复现，HMR 未重跑既有
effect 只是候选原因，不能认定历史根因。证据见本地工作目录 `theme-fix-20261106/REPORT.md`。

本轮下载追加范围已落地：桌面可选择、持久化及恢复默认下载目录，完成后打开所在文件夹；
Web 授权目录以单关闭按钮弹窗查看保存位置，默认浏览器下载仍可重复下载。完成记录保留
实际路径（含后缀）和 SHA-256 历史候选，按当前目录身份与内容复用；A→B→A 切回可用旧副本，
原路径改名/丢失或内容修改可重下但不覆盖现有文件，不扫描任意重命名。原生路径边界仅含
应用目录、默认目录及原生选择器授权过的目录，恢复默认保留历史文件与授权。

Web 已验证用户在真实 Chrome 中手动完成首次目录授权，附件写入所选 `test` 目录且刷新后
目录恢复；进度区保持固定占位，避免旧实现显隐推动后续消息。

- 文档：spec [`2026-10-11-tray-palette-ota-design.md`](./superpowers/specs/2026-10-11-tray-palette-ota-design.md)、
  plan [`2026-10-11-tray-palette-ota.md`](./superpowers/plans/2026-10-11-tray-palette-ota.md)（21 Task）、
  pre-flight [`2026-10-11-android-fileprovider-preflight.md`](./superpowers/research/2026-10-11-android-fileprovider-preflight.md)
- 迁移：**021** 删 `users.phone`、**022** `content->>'name'` trgm 索引、**023** `app_releases`
- 决策表摘要：桌面全局面板在主窗内弹出，仅会话内搜索用原生窗口；手机用路由页、
  Web 大屏用弹窗；
  设置统一为通用设置（主题/语言/文件下载，搜索快捷键仅非手机布局展示）；不做数字角标图标生成，
  Windows 用静态红点 overlay、数字走 tooltip 与菜单；APK 用 sha256 而非 minisign
  （APK 有自己的 v2 签名体系）；灰度按设备键 FNV-1a 哈希取模（同设备恒定 + 随比例单调）
- 历史实测快照（2026-10-25，不能替代当前修订的验收）：本地 CI 全量绿（check-i18n 851 key×4 语、
  全仓测试、web/desktop tsc、Web E2E 110 条、go vet/test/-race）；Web 全链路
  （登录邮箱/元聊号/手机号拒止、面板分组筛选跳转、下载进度、下载入口）与
  管理端 Releases 登记→发布→改灰度→回滚实测通过；桌面托盘/右键菜单/关窗弹窗
  （含记住选择与设置页改回）/1920px 大面板实测通过，**Ubuntu Dock 角标数字实测出现**；
  Linux 托盘 tooltip 不可见（libayatana-appindicator 不导出 ToolTip 属性，未读数由
  菜单项承载）；dev 构建托盘左键失灵（StrictMode 双跑把 DBus 注册顶掉）已定位修复
  （`fe98600`，托盘创建/移除串行化 + 卸载只关自己的实例）；
  Android 模拟器实测：见本节末尾「Android 实测补记」
- 实测截图存于本地工作目录、不入库 —— `docs/screenshots/` 仅放 README 展示图；
  README 已纳入 Web 命令面板/通用设置/文件下载/客户端下载、管理端版本分发及 Linux
  主窗命令面板/会话内搜索/文件下载/通用设置真图；既有图片保留且同端统一展示宽度，
  Android 搜索与通用设置图均为 1080×2400、按 240px 展示，手机通用设置不含快捷键

2026-11-03 历史补记：下载浮层改 56px 紧凑下载行，保留「当前系统 / 其他平台」分组，同系统的其他架构归当前系统，无包平台保留禁用行。取消折叠，298px 内部列表视口和同结构骨架固定加载前后位置，超出时内部滚动；当时 12 项组件回归与真实浏览器布局回归通过。后续 Web 授权目录修订见第 13 节，不能沿用此快照作为新功能的真实验收。

OTA版本优先级已按标准SemVer修复：预发布可升级到同号稳定版，最低版本要求区分rc与stable，数字预发布标识按数值排序，构建元数据不影响优先级。复用原依赖图的 `golang.org/x/mod/semver`，保留短版本与v前缀兼容；相关排序与真实PG回归已RED→GREEN，不再登记为延期项。

本批留债（新登记）：

| 级别 | 条目                                                                                                                                                                                                                                                                                                                                          |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | Android 冷启动读取下载目录，失败可重试。聊天附件与通用设置的「已下载文件」均可定位到应用内记录，支持打开和系统另存为。Android 15 x86_64 模拟器通过真实附件、重启恢复、系统选择器取消与重试、同名避让和字节一致性验收。                                                                                                                        |
| ✅   | Android 自建源及 GitHub 按实际 ABI 顺序选包，无兼容分包时使用通用 APK。Android 15 x86_64 模拟器从真实自建源完成同签名 0.7.1 → 0.7.2 升级、冷启动与 204 检查。GitHub 核对正式资产及摘要并跑选包回归。                                                                                                                                          |
| ✅   | 更新说明 Markdown 与窄屏排版已修复（2026-11-24）：两端共用安全解析，禁原始 HTML、自动图片及非 HTTP(S) 链接，长词与代码可换行，正文独立滚动，空说明本地化。 验收：Android 35 模拟器四语 320px 与中文 360px、主字号 20px、正文滚动/按钮/空错态与重试通过；Linux 原生沿用未变修订的实际验收；外链只确认正确系统 Intent，未外推 Chrome 页面加载。 |
| ⚪   | **下载目录迁移开关（低优先级改进，2026-11-07）**：在目录设置处选择是否将已有下载移动到新位置；尚未实现，当前只改变后续下载目标、旧文件保留原位                                                                                                                                                                                                |
| ✅   | Android「另存为」已通过系统文档选择器导出副本，保留应用私有原件。取消、重试、同名避让与副本字节一致性均已通过模拟器验收。                                                                                                                                                                                                                     |
| ⚪   | Android 下载默认保存在应用私有目录，原件随应用卸载移除。用户已可手动另存公共副本，自动保存公共下载目录仍待实现。                                                                                                                                                                                                                              |
| ⚪   | **本地库离线搜索**：只抽了 `searchSource` 接口层，实现仍只有服务端                                                                                                                                                                                                                                                                            |
| ⚪   | **命令面板无拼音首字母匹配**（中文模糊匹配是独立课题，刻意不自造）                                                                                                                                                                                                                                                                            |
| ⚪   | **Linux 托盘 tooltip 不可见**：libayatana 不导出该属性，`setTooltip` 在 Linux 实际为空操作，未读数由托盘菜单项承载                                                                                                                                                                                                                            |
| ⚪   | **Web 默认保存回落**：未授权目录或浏览器不支持时由浏览器接管，应用不能确认其最终保存或取消系统保存提示；授权目录直写不受此限制                                                                                                                                                                                                                |
| ⚪   | **GNOME 上托盘左键行为依 shell 扩展而定**：libayatana 的 SNI 项在部分 GNOME 版本上左键弹菜单而非直接 Activate，「打开元聊」菜单项走同一条 activate 路径兜底                                                                                                                                                                                   |

2026-11-07 收尾时，以上三项 Android 反馈按用户要求仅登记文档。当前续作已按全债务治理目标继续处理，各行按实际验收更新，不新增核心功能条目。
截图来自用户手机，当前安装版本与机型未提供；更新页显示的 `v0.7.1` 是待更新版本，
不能据此断言当前已安装版本。本地证据保留在
`.superpowers/sdd/2026-10-11-tray-palette-ota/release-20261107/` 的
`android-user-download-directory-loading.jpg` 与 `android-user-update-notes-overflow.jpg`，
不作为 README 展示截图。

**Android 模拟器历史实测补记**（2026-10-25，AVD Medium_Phone + 真实后端；本轮须复验）：

- **已验成**：构建安装 debug APK 上模拟器；登录；命令面板移动全屏形态（快捷操作 +
  最近会话 + 「检查更新」动作在列）；文件发送与消息收发；outbox 磁盘副本链路
  （发文件 → 杀进程重启 → 重试成功，会话 `task21-outbox-restart-test` 即实测现场）；
  OTA **后端链路全验成** —— APK sha256 上传 MinIO `releases/android/yuanchat-0.99.0.apk`、
  admin API 登记 + publish 0.99.0（rollout=100）、
  `GET /updates/android/aarch64?version=0.6.0` 返预签名 URL + sha256 正确。
- **实测揪出并当场修复**：面板开着按系统返回键直接退出应用（路由 replace 使 WebView
  历史恒为 1，原生兜底 finish Activity）→ 面板 show 时注册返回键拦截器。
- **未验完**（实测进程配额耗尽中止，待用户补测）：文件下载进度条 → 「打开」拉系统应用、
  OTA 应用内全流程（说明卡 → 下载进度 → sha256 → 系统安装器弹出）。
  sha256 拒装分支已有单测覆盖（otaUpdater 4 条）。

---

#### 15. 技术债集中复核（2026-11-07，执行中）

本轮以本地 `dev@1196df9` 为基线，在 `feature/data-and-media-hardening` 尽量处理全部
既有真实技术债，并加入用户补充的下载列表和管理端媒体/灰度问题。认证组已通过自动回归、
三端及管理端真实验收，其他组按各自条件继续推进；先前“本轮仅记债、不推送”的限制属于上轮收尾，本轮按用户新授权
执行 feature 与合并后 dev 的完整本地门禁，再推送 dev 并核对远端 CI。正式发版与生产部署不在范围内。

设计见 [数据安全、媒体与可靠性债务治理](superpowers/specs/2026-11-07-data-and-media-hardening-design.md)。
既有债表中的历史已修项逐项依据代码、原验收和本轮回归更正，不重复实现。

| 级别 | 现象与证据                                                                                                                                                                                      | 验收条件                                                                                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✅   | 已修复改密/重置/封禁后旧 WS 保活：提交版本后发送 4401，仅撤销旧版本；注册连接后再次检查，解封后的新登录不被迟到吊销误踢                                                                         | 真实 PG/HTTP/WS、竞争与 race 通过；Web/Linux/Android 认证及 Linux 子窗资源清理通过                                                                                                                                     |
| ✅   | 已修找回发码的账号枚举：已注册/未注册账号共用冷却预留，发送失败保持统一接受语义                                                                                                                 | 首发、重复、并发与发送失败的真实服务/HTTP 回归通过；Web/Android 完整找回通过                                                                                                                                           |
| ✅   | 已修 OTP 并发与旧回调破坏新码：原子预留、归属清理、错误计数及一次性票据消费                                                                                                                     | 并发仅发送一次、旧失败不删新码、同码最多一票；真实 PG 和 service/handler/router race 通过                                                                                                                              |
| ✅   | 客户端目录使用同一套版本、文件名、大小与操作布局，长文件名中间省略。                                                                                                                            | Chromium 320px 验证后缀、大小和下载入口均留在行内，面板骨架切换位置不变。                                                                                                                                              |
| ✅   | 管理端消息和审核列表共用紧凑媒体行，图片与贴纸有固定缩略和重签重试，音频、视频与附件走对应预览或下载入口。                                                                                      | 管理端组件回归与真实 PostgreSQL/MinIO 路由通过，覆盖授权、视频与封面、附件响应和撤回后的不可用。                                                                                                                       |
| ✅   | 管理端灰度显式保存或取消，区分写失败与写成功后的刷新失败；分页区分空态、失败重试与权限不足。                                                                                                    | 49 项管理端测试通过，真实 PostgreSQL HTTP 写入验证灰度值与审计详情均持久化。                                                                                                                                           |
| ✅   | 群聊仅在其他当前成员均读到对应消息时显示双勾。                                                                                                                                                  | 真实 PostgreSQL 与三账号四连接验证实时、REST 重载、并发阅读、离群、重复与乱序回执、未来水位拒绝和旧单聊兼容，相关前端回归及 WS 竞态检查通过。                                                                          |
| ✅   | 贴纸列表、商城和收藏均使用稳定复合游标，旧时间游标兼容；表情选择器支持继续加载与重试。                                                                                                          | PostgreSQL 同时间戳跨页、官方顺序和续页回归通过。                                                                                                                                                                      |
| ✅   | 按用户 2026-11-25 的选择移除应用内字号调整，恢复固定默认排版；旧字号偏好清理并保留主题、明暗和语言，侧栏标签使用完整字形行框                                                                    | 相关 82 项单测、六包类型、四语 930 key 与默认排版 Chromium 14 项通过；新 Native 包未重建，不外推系统大字号或浏览器缩放                                                                                                 |
| ✅   | 未确认附件不显示不可用下载操作及进度占位，发送失败提示紧邻气泡。                                                                                                                                | 消息组件回归和 Chromium 窄屏、桌面下载全生命周期高度通过。                                                                                                                                                             |
| ✅   | 会话列表批量读取单聊对端和最后一条可见消息，保留清空水位、软删和未读语义。                                                                                                                      | 本地 PostgreSQL 固定 250 会话、64,000 条消息，SQL 452 → 4，15 次热运行中位数 132.09 → 15.24 ms；联合索引执行计划及定向竞态通过。                                                                                       |
| ✅   | Linux 首次 Opus SDP 缺少声道参数导致 Chrome 拒绝音频通道；已在首帧前声明 OPUS/48000/2，保留单声道采集                                                                                           | 新构建 Tauri 与 Chrome 双向 RTP 增长、有效解码样本及挂断资源释放已验；未外推人工听感与其他平台                                                                                                                         |
| ✅   | Linux AppImage 的通话助手使用宿主 GStreamer，并保留包外自定义插件路径。                                                                                                                         | 旧包环境复现语音与视频探测均失败，新 Tauri 在同一 AppRun 环境中通过音视频能力检测。                                                                                                                                    |
| ✅   | 已修复桌面更新检查缺少说明与手机 Markdown 溢出（2026-11-12、2026-11-24 反馈）：共用安全说明组件，保留更新、下载和安装状态机。                                                                   | UI 13、Desktop 61 项及两包类型检查通过；现有 Object.hasOwn 兼容补丁的真实 Markdown 渲染回归通过；Android 窄屏、四语大字、空/加载/错误/重试及 Linux 实际说明已验，详见本轮更新说明记录。                                |
| ✅   | 桌面 WebView 默认右键菜单已取消，保留消息应用菜单及键盘复制粘贴                                                                                                                                 | 共同入口 9 项回归通过；Linux 主窗、搜索窗、实际呼叫窗及系统剪贴板实测通过，未外推其他原生平台                                                                                                                          |
| ✅   | 会话内搜索再次点击时复用原搜索窗口并请求前台聚焦，保留窗口位置。                                                                                                                                | Linux GNOME X11 实际 Tauri 窗口在可见但被盖住时通过真实点击获得焦点，窗口未开启常驻置顶；会话范围切换通过自动回归。                                                                                                    |
| ✅   | 修改密码弹窗缺少遮罩：Tailwind 遮罩色和运行时 CSS 变量已补齐；正式版桌面漏挂弹窗在本分支 `516ba4e` 已修                                                                                         | 新 Linux Tauri 真实登录后，明暗主题打开/关闭改密弹窗及可见遮罩通过；13 项主题回归、7 项设计系统测试和全工作区类型检查通过                                                                                              |
| ✅   | 已修复公开头像与昵称同步：同账号其他设备、联系人资料与新旧消息气泡采用当前资料，清图恢复占位；补丁字段更新及单实例通知排序防止并发回退（2026-11-24）                                            | Web、Linux 原生及 Android 35 x86_64 真实在线同步通过；头像 UI 26 项、共享 71 项、Go 18 个目标无 skip、race/vet 通过；管理端重置通知和跨实例顺序仍由对应组处理                                                          |
| ✅   | 已修复 Android 输入区键盘提前抬高、回弹与绘制闪动：稳定原生表面，普通键盘由原生动画统一驱动，WebView 提前终态不抢跑；菜单按可用高度定位（2026-11-12、2026-11-24 反馈）                          | vivo Android 13 搜狗真实聊天开合 135 条 rAF 采样与朋友圈输入、安全区几何通过；桥失效、缩放、动画取消及菜单边界自动回归通过；旧 Android 系统缩窗路径保留，未外推全部输入法                                              |
| ✅   | 已修复桌面表情商城滚动卡顿：网格静态首帧、视口预取与离屏卸载，桌面当前卡片悬停或键盘聚焦才播放，详情保留动画（用户反馈，2026-11-24）                                                            | Linux 原生 WebKitGTK 真实 42 卡热点对照由 11fps 恢复到静态机制 62fps；最终画布显示、悬停退出、键盘导航和详情已验，30 个新增测试包与对象已清理；不外推 Windows/macOS                                                    |
| ✅   | 已修复手机聊天、好友资料与朋友圈页面的非沉浸式状态栏：页面背景延伸到系统栏，标题及操作保留安全坐标，资料滚动仍从安全区下沿裁剪（用户反馈，2026-11-24）                                          | 双主题、窄高 20px 特大字号及宽屏共 9 项几何回归通过；vivo Android 13 实际背景、标题和滚动区域位置已验，返回列表不重复安全区                                                                                            |
| ✅   | 已修复离线/500/解析失败被登录刷新误判为凭据失效并注销（2026-11-24 多端验收发现）：仅明确刷新code401或封禁40301清捕获原会话；成功信封的token/寿命/有限到期值校验通过才替换，其余保留原凭据重试。 | 25项Store/tokenManager/REST刷新链真实红绿，最终认证相关共享8文件137项、桌面退役8项及共享类型/lint通过；浏览器实际刷新POST离线失败后保留全部认证状态，恢复刷新200与并发GET成功，同session未重登；到期值为本地故障注入。 |

2026-11-24 续作：本轮新增的商城滚动、手机沉浸式状态栏、键盘回弹与标准字号四类反馈已完成修复与对应验收。最终前端单测 1902 项、覆盖率用例 1872 项、六包类型检查与 Chromium 139 项通过；后续加强的 20px 安全区回归 9 项另行通过。这些测试数对应追加反馈修复，公开资料、更新说明的后续验收见范围复核；保险库产品接线仍未完成。下面的 2026-11-14 文字为历史快照；本轮没有合并、推送或发版。完整平台范围、性能采样与旧债边界见[本轮验收记录](superpowers/research/2026-11-24-mobile-layout-and-sticker-scroll.md)。

2026-11-24 范围复核（公开资料记录见[本轮验收](superpowers/research/2026-11-24-profile-debt-closure.md)）：本轮主目标继续为本节“未做清单总览”中的既有债务治理；前述四类追加反馈的验收不代表整轮完成。更新说明与公开资料同步已完成对应验收；保险库产品接线与真实迁移尚待完成，其余管理审核、下载、消息贴纸、可达性、通话、容量及质量组按总执行计划继续，只有实际外部障碍才能保留未验边界。

2026-12-04 续作：旧数据确认移入「设置 → 账号与安全」，聊天入口保留就绪门禁。Web
生产构建附件和旧缓存中断恢复、Android 保数据升级与附件 ACK 已取得真后端证据，
同源双标签在有、无 Web Locks 时均通过冻结接管验收。Linux 完成原生续迁、冷启动回读、
系统钥匙故障与子窗口隔离验收，Web 补验生产 Worker 接管和待发恢复。各端边界见[本轮保险库验收](superpowers/research/2026-12-04-local-vault-acceptance.md)。
同期已核销过时记录及客户端目录、附件失败布局、贴纸稳定分页、编辑 CAS、管理媒体债。
「账号与安全」的本地保险库与端到端加密使用同样的卡片样式和独立间距，见本轮保险库验收。锁定确认框的遮罩从应用视口顶边覆盖到底边。

同日完成 Android 启动画面。Android 35 x86_64 调试 APK 的明暗两种冷启动均从系统启动屏进入 WebView，再进入登录页。旧 Android 启动资源通过编译，iOS 仅有共享页面回归。见[移动端冷启动机制](FEATURE_MECHANISMS.md#163-移动端冷启动画面)。

2026-12-07 正式发布 v0.7.2。合入 `main` 的 `dev` 提交 `2347819` 已通过全量本地和远端 CI，
发版前已在本地构建 Linux Deb、AppImage、RPM 和 Android ARM64 包。`release-it` 发布的标签和
远端 `main` 指向 `217cb72`。GitHub 五项打包均通过，20 个发布附件及七项桌面更新条目的地址
和签名已核对。生产服务待迁移。[开发分支 CI](https://github.com/liaojie1314/yuanchat/actions/runs/47331512234) · [发布作业](https://github.com/liaojie1314/yuanchat/actions/runs/47776383860) · [安装包](https://github.com/liaojie1314/yuanchat/releases/tag/v0.7.2)

2026-11-25 收尾：按用户最新决定，字号调整已整体移除，侧栏字形裁剪已修复源码及 Web 回归；字体与本轮停止边界见[默认排版及验收暂停记录](superpowers/research/2026-11-25-typography-and-vault-pause.md)。保险库接线已在 `923e749` 完整提交，真实普通/E2EE收发与浏览器冷开、200MiB分块和本地保留窗口资源测量已验；冻结接管、新 Native 迁移/系统钥匙及生产 SW 等 Task5 出口仍未完成，保险库与多标签债不核销。用户要求在当前子 agent 收口后汇报并停止，未继续管理、下载等后续组，未合并、推送、发版或部署。

2026-11-14 续作：本节已核销 6 项（认证 3 项、Linux Opus 1 项、改密弹窗与遮罩 1 项、桌面默认右键菜单 1 项）。
本地保险库基础层与原生层分别在 `5122f0d`、`795adc5` 提交；旧数据迁移、来源认领、
缓存保护与原生隔离层已通过独立审查及修复波复审：共享 191 项、桌面 IPC 29 项、
Chromium 7 项与原四项独立复现均通过；未变更的 Rust 25 项及真实 MinIO 回归沿用本层
原记录。产品接线与真实升级迁移仍待完成，本地明文存储
和多标签债保持未完成，见[迁移层记录](superpowers/research/2026-11-14-vault-migration-report.md)。
头像修复已补齐审查发现的清图占位和 HTTP/推送新鲜度问题，共享与 UI 整包及后端五包
回归通过。更新说明、桌面默认右键菜单和认证页键盘已有针对性回归；新 Android x86_64
调试 APK 已构建并安装，正在进行真实客户端验收。字号变量已修正，200% 缩放和
Android 大字体边界仍待验证。以上事项只有通过对应测试和实际平台验收才核销，
当前没有新增合并或推送；旧测试数不替代本轮最终完整 CI。

认证组还补齐桌面/平板改密弹窗，并保护 shared 与管理端分页请求的登录归属：旧响应
不能为新账号刷新、重试或注销，旧原生通话窗先释放媒体再关闭。具体平台、并发边界与证据见
[认证可靠性执行记录](superpowers/plans/2026-11-07-auth-reliability.md#执行记录)。

用户已确认原生系统安全存储与 Web 独立本地密码；Android 按推荐同时提供“另存为”及
应用内已下载入口，默认私有目录不变，导出保留源文件。E2EE 本地安全、原有三项 Android
反馈、下载总内存、消息/贴纸、无障碍、通话、容量与质量门禁继续按上文对应债逐组验收。
独立新产品能力仍遵循原立项语义，平台不可兑现的能力不以虚假按钮或模拟证据收口。

## 六、设计原则

### 6.1 视觉设计

- **不过度参考 QQ/微信**：采用现代、简约的北欧风格（干净线条、留白、柔和阴影）
- **色彩方案**：以蓝灰为主色调，传达专业与可靠
- **暗黑模式**：从 Day 1 就支持
- **响应式**：移动端优先，再适配大屏
- **无障碍**：满足 WCAG 2.1 AA 级标准

### 6.2 工程规范

- **GitFlow 工作流**：`main` / `develop` / `feature/*` / `bugfix/*` / `release/*` / `hotfix/*`
- **Commit 规范**：Conventional Commits（`feat:` / `fix:` / `docs:` / `refactor:` 等）
- **Code Review**：每个 PR 至少一人 Review 通过后方可合并
- **测试覆盖率**：后端 ≥ 80%，前端 ≥ 60%（核心组件 100%）
- **CI/CD**：GitHub Actions 自动化构建、测试、部署

---

## 七、GitFlow 分支规范

| 分支        | 用途         | 命名示例                                       |
| ----------- | ------------ | ---------------------------------------------- |
| `main`      | 生产环境代码 | `main`                                         |
| `develop`   | 开发主线     | `develop`                                      |
| `feature/*` | 新功能开发   | `feature/user-login`、`feature/message-search` |
| `bugfix/*`  | Bug 修复     | `bugfix/login-error-handling`                  |
| `release/*` | 发布准备     | `release/v1.0.0`                               |
| `hotfix/*`  | 紧急生产修复 | `hotfix/v1.0.1-security-patch`                 |

---

## 八、Commit 信息规范

采用 [Conventional Commits](https://www.conventionalcommits.org/) 规范：

```
<type>(<scope>): <subject>

[optional body]

[optional footer]
```

**类型 (type)** ：

- `feat`: 新功能
- `fix`: Bug 修复
- `docs`: 文档更新
- `style`: 代码格式（不影响功能）
- `refactor`: 重构
- `perf`: 性能优化
- `test`: 测试相关
- `chore`: 构建/工具/依赖
- `ci`: CI/CD 配置变更

**示例：**

```
feat(chat): add real-time message delivery via WebSocket
fix(auth): resolve token refresh expiration bug
docs(api): update WebSocket protocol documentation
```

---

## 九、开发环境配置

### 9.1 所需工具

| 工具           | 版本要求                                 | 用途                 |
| -------------- | ---------------------------------------- | -------------------- |
| Go             | ≥ 1.25（`server/go.mod` 声明 1.25.7）    | 后端服务             |
| Node.js        | ≥ 20.19（仓库固定 22.23.0，见 `.nvmrc`） | 前端构建             |
| pnpm           | ≥ 10（`packageManager` 钉 10.22.0）      | 包管理               |
| Docker         | ≥ 26.x                                   | 容器运行时           |
| Docker Compose | ≥ v2.27                                  | 服务编排             |
| Rust           | latest stable                            | Tauri 桌面端与移动端 |
| Android Studio | latest                                   | Android 构建         |
| Xcode          | latest                                   | iOS 构建（仅 macOS） |

### 9.2 快速启动

依赖服务（PostgreSQL / Redis / MinIO）、种子数据、后端、前端全部由 `pnpm dev:*` 一键编排。
**不要手敲底层命令** —— docker / goose / go run / vite 的启动参数与就绪等待都封装在
`scripts/dev.mjs` 里，绕过它会漏掉迁移与健康检查。

```bash
git clone <repository-url> yuanchat
cd yuanchat
pnpm install          # 安装依赖（preinstall 跑 check-env.mjs 校验 Node/Go/Rust 版本）

pnpm dev:web          # 真实后端 + Web：docker(pg/redis/minio) → seed → Go 服务 → Vite
pnpm dev:web:mock     # 免后端：MSW Mock + demo 数据
pnpm dev:desktop      # 真实后端 + Tauri 桌面窗口
pnpm dev:android      # 真实后端 + Tauri Android（自动 adb reverse 8085/8086）
pnpm dev:server       # 仅后端
pnpm dev:stop         # 停止全部（应用进程 + docker 容器）
```

后端监听 **REST :8085 + WS :8086**（见 `server/config/config.yaml`）。分步启动、打包、测试与门禁
命令的完整表格见 [`DEVELOPMENT.md`](./DEVELOPMENT.md)。

---

## 十、数据库选型

| 数据库            | 用途                                | 推荐度     |
| ----------------- | ----------------------------------- | ---------- |
| **PostgreSQL**    | 用户、群组、关系等结构化数据        | ⭐⭐⭐⭐⭐ |
| **Redis**         | 会话缓存、在线状态、消息队列        | ⭐⭐⭐⭐⭐ |
| **MinIO**         | 文件/图片/语音存储（兼容 S3）       | ⭐⭐⭐⭐⭐ |
| **Elasticsearch** | 消息全文搜索                        | ⭐⭐⭐⭐   |
| **MongoDB**       | 消息历史归档（可选替代 PostgreSQL） | ⭐⭐⭐     |

**实际采用**：PostgreSQL + Redis + MinIO 三件套。消息全文搜索用 PostgreSQL 的 `pg_trgm`
GIN 索引实现（`migrations/003_message_search_index.sql`），**未引入 Elasticsearch**；
MongoDB 亦未引入，消息历史留在 PostgreSQL。Redis 用于邮箱 OTP、限流与分布式 presence，
未用作消息队列。

---

## 十一、安全设计

- [x] HTTPS/TLS 全链路加密（生产 nginx TLS 1.2/1.3 + certbot 自动续期，
      `X-Content-Type-Options` / `X-Frame-Options` / `Referrer-Policy` 已下发；
      HSTS 默认注释关闭，待证书稳定后开启）
- [x] JWT + Refresh Token 鉴权（access 15m / refresh 168h，滑动轮换）
- [x] 密码 bcrypt 哈希（cost 12）
- [x] SQL 注入防护（GORM 参数化查询）
- [ ] XSS 防护：输入校验已做（Gin binding 校验 + 服务端约束，React 默认转义），
      但 **Content-Security-Policy 未下发**（nginx 无 CSP 头，Tauri `csp` 为 `null`）
- [ ] CSRF Token（**未做**；当前鉴权走 Authorization 头而非 Cookie，风险有限）
- [x] 速率限制（`middleware.LimitByIP`，注册/登录/刷新/上传/举报等端点按档位限流）
- [x] WebSocket 连接认证（`?token=` 传 access token，`jwt.Validate` 校验后才升级）
- [x] 文件上传类型/大小校验（`upload.allowed_types` 白名单 + `max_file_size` 100MB）
- [x] 端到端加密（X3DH + Double Ratchet，仅单聊，用户自行开启）

---

## 十二、交付节奏

按批次迭代交付，版本与批次的映射见 [`ROADMAP.md`](./ROADMAP.md)，逐版本变更见
[`CHANGELOG.md`](../CHANGELOG.md)。tag 名与计划阶段并非严格对应，实际交付内容以 CHANGELOG 为准。

| 版本   | 交付内容                                                                                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.1.0 | MVP：认证、单聊（文本/图片/文件/语音/reactions）、联系人、在线状态、群聊、Web + 桌面 + Android 骨架、CI/CD                                                                                                                                                                                                                            |
| v0.2.0 | 删好友与黑名单、群角色管理、@提及 / 引用回复 / 转发、Sentry 错误监控、goose 迁移 + Prometheus 指标 + Grafana 看板、E2E 接 CI                                                                                                                                                                                                          |
| v0.3.0 | 端到端加密（单聊）、管理后台 + 内容审核、ja-JP / ko-KR 翻译 + i18n CI 门禁、分布式 Presence、PWA、生产部署编排、后端端口改 8085/8086                                                                                                                                                                                                  |
| v0.4.0 | 扫码登录 / 忘记密码 / 账号安全（token_version + 登录锁定）、收藏与贴纸商城、消息编辑与编辑历史、会话置顶与免打扰、清空记录 / 群公告 / 群内昵称、会话媒体相册 + 视频消息 + 语音倍速、朋友圈与个人状态、语音 / 视频通话（含 Linux 桌面端原生 GStreamer 后端）、管理端运营概览与审核体系、对象级读授权 + 离线 GC、限流与消息分发改 Redis |
| v0.5.0 | 离线本地消息库（IndexedDB 五 store + seq 水位增量对账 + 待发队列补发）、运营仪表盘（时间序列端点 + 零依赖 SVG 图表）、网络态三态横幅 + 七个主列表下拉刷新、按钮与弹窗无障碍补齐、首次启动默认简体中文、三端 tsconfig target 对齐 es2019                                                                                               |

发版由 tag `v*` 触发 GitHub Actions 打包 Web + 桌面三平台 + Android，流程见
[`RELEASE.md`](./RELEASE.md)。release-it 负责版本号推进、CHANGELOG 生成与打 tag
（release 正文由流水线从 CHANGELOG 对应小节提取），故**不要手工打 tag**——
手工打 tag 会跳过 CHANGELOG 生成，release 正文随之只剩一条 compare 链接。

---

## 十三、文档索引

| 文档                                                         | 内容                                             | 状态        |
| ------------------------------------------------------------ | ------------------------------------------------ | ----------- |
| [MASTER_PLAN.md](./MASTER_PLAN.md)                           | 总体计划书                                       | ✅ 已完成   |
| [ARCHITECTURE.md](./ARCHITECTURE.md)                         | 详细架构设计                                     | ✅ 已完成   |
| [CHAT_API.md](./CHAT_API.md)                                 | 聊天 REST API + WebSocket 协议                   | ✅ 已完成   |
| [DB_SCHEMA.md](./DB_SCHEMA.md)                               | 数据库设计 + goose 迁移工作流                    | ✅ 已完成   |
| [DEVELOPMENT.md](./DEVELOPMENT.md)                           | 开发与打包指南（启动/测试）                      | ✅ 持续更新 |
| [ROADMAP.md](./ROADMAP.md)                                   | 迭代路线图（批次 → 版本映射）                    | ✅ 持续更新 |
| [RELEASE.md](./RELEASE.md)                                   | 发版指南（release-it + CI 签名）                 | ✅ 已完成   |
| [design/](./design/)                                         | UI/UX 设计规范（7 份专题）                       | ✅ 已完成   |
| [deploy/self-hosted.md](./deploy/self-hosted.md)             | 自托管部署（域名/证书/备份）                     | ✅ 已完成   |
| [deploy/env.md](./deploy/env.md)                             | 环境变量清单                                     | ✅ 已完成   |
| [deploy/server-and-domain.md](./deploy/server-and-domain.md) | 服务器与域名选购（配置推导 + 国内外价位 + 备案） | ✅ 已完成   |
| [observability/logging.md](./observability/logging.md)       | 结构化日志 + loki 查询                           | ✅ 已完成   |
| [superpowers/](./superpowers/)                               | SDD 产物：specs/ + plans/                        | ✅ 持续更新 |
| [../CHANGELOG.md](../CHANGELOG.md)                           | 变更日志（release-it 自动生成）                  | ✅ 持续更新 |
