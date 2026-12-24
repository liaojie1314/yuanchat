# 01 — 详细架构设计

> **前置阅读**：[MASTER_PLAN.md](./MASTER_PLAN.md)
>
> 前六章描述目标微服务架构，第七章记录客户端与服务端的实际协作。当前实现为
> **单体 Go 服务**（`server/`，REST :8085、WebSocket :8086、指标 :9090），
> 分层为 handler → service → repository，尚未拆分 gRPC 微服务。
> 消息分发为进程内内存 Hub（`ws.Dispatcher` 接口），多实例部署时以
> Redis Pub/Sub 实现同一接口替换。已实现的聊天协议见
> [CHAT_API.md](./CHAT_API.md)。

---

## 一、整体架构分层

```
┌─────────────────────────────────────────────────────────────────┐
│                         接入层 (Access Layer)                     │
│  ┌──────────┐  ┌───────────┐  ┌──────────────┐  ┌────────────┐ │
│  │ Nginx LB │  │ API G/W   │  │ WS G/W       │  │ CDN (MinIO)│ │
│  │ :443     │  │ :8080     │  │ :8081        │  │ :9000      │ │
│  └──────────┘  └───────────┘  └──────────────┘  └────────────┘ │
└─────────────────────────────────────────────────────────────────┘
                              │  gRPC (内部)
┌─────────────────────────────────────────────────────────────────┐
│                       服务层 (Service Layer)                      │
│                                                                  │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐           │
│  │  user    │ │ message  │ │  group   │ │  file    │           │
│  │  service │ │ service  │ │ service  │ │  service │           │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘           │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐           │
│  │ session  │ │notify    │ │  search  │ │  bot     │           │
│  │  service │ │ service  │ │  service │ │  service │           │
│  └──────────┘ └──────────┘ └──────────┘ └──────────┘           │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
                              │
┌─────────────────────────────────────────────────────────────────┐
│                       数据层 (Data Layer)                         │
│                                                                  │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐           │
│  │PostgreSQL│ │  Redis   │ │  MinIO   │ │  Elastic │           │
│  │   :5432  │ │  :6379   │ │  :9000   │ │ search   │           │
│  └──────────┘ └──────────┘ └──────────┘ │  :9200   │           │
│                                          └──────────┘           │
└─────────────────────────────────────────────────────────────────┘
```

---

## 二、微服务详解

### 2.1 API 网关 (api-gateway)

**职责**：HTTP 流量入口，认证、路由、限流、日志

```
功能：
- 用户认证（JWT 校验）
- 请求路由（→ gRPC 后端服务）
- 速率限制（Token Bucket）
- 请求/响应日志
- CORS 处理
- Request ID 注入（链路追踪）

端口：8080
协议：HTTP/1.1, HTTP/2
依赖：所有后端微服务
```

**路由映射示例**：
| HTTP Path | Method | gRPC 服务 | RPC 方法 |
|-----------|--------|-----------|----------|
| `/api/v1/auth/register` | POST | user.UserService | Register |
| `/api/v1/auth/login` | POST | user.UserService | Login |
| `/api/v1/messages/send` | POST | message.MessageService | SendMessage |
| `/api/v1/messages/history` | GET | message.MessageService | GetHistory |
| `/api/v1/groups/create` | POST | group.GroupService | CreateGroup |
| `/api/v1/files/upload` | POST | file.FileService | Upload |

### 2.2 WebSocket 长连接网关 (ws-gateway)

**职责**：管理客户端 WebSocket 连接，实时消息转发

```
功能：
- WebSocket 连接管理（心跳、重连）
- 用户上线/下线通知
- 消息实时推送
- 连接数限制
- 消息队列消费（离线消息推送）

端口：8081
协议：WebSocket (wss://)
依赖：message-service, session-service
```

**WebSocket 协议设计**：

```json
// 客户端 → 服务端
{
  "type": "message.send",
  "payload": {
    "conversation_id": "uuid",
    "content": { "type": "text", "text": "Hello" },
    "client_msg_id": "client-uuid"
  }
}

// 服务端 → 客户端
{
  "type": "message.receive",
  "payload": {
    "message_id": "uuid",
    "from_user_id": "uuid",
    "conversation_id": "uuid",
    "content": { "type": "text", "text": "Hello" },
    "timestamp": 1718123456789,
    "seq": 1234
  }
}
```

### 2.3 用户服务 (user-service)

**职责**：用户生命周期管理、认证鉴权

```
功能：
- 注册（邮箱 + 验证码）
- 登录（密码 / 验证码 / 扫码）
- JWT Token 签发与刷新
- 用户资料 CRUD
- 联系人关系管理
- 黑名单管理
- 在线状态管理（与 session-service 协作）

端口：50051 (gRPC)
数据库：PostgreSQL (users, contacts, blacklists 表)
缓存：Redis (用户信息缓存、在线状态)
```

### 2.4 消息服务 (message-service)

**职责**：消息的存储、转发、状态管理（核心服务）

```
功能：
- 发送消息（文本/图片/文件/语音/视频）
- 消息持久化存储
- 消息状态（已发送/已送达/已读）
- 消息撤回（2分钟窗口）
- 消息编辑
- 消息转发/引用/回复
- 离线消息队列
- 消息序列号管理

端口：50052 (gRPC)
数据库：PostgreSQL (messages, message_status 表)
缓存：Redis (最近消息缓存、离线消息队列)
```

### 2.5 群组服务 (group-service)

**职责**：群组生命周期、成员管理、权限控制

```
功能：
- 创建群组 & 解散群组
- 成员邀请/移除
- 群角色（群主/管理员/成员）
- 群设置（名称/头像/公告/禁言）
- 群二维码/邀请链接
- @ 提及功能

端口：50053 (gRPC)
数据库：PostgreSQL (groups, group_members, group_settings 表)
```

### 2.6 文件服务 (file-service)

**职责**：文件上传、存储、缩略图、访问控制

```
功能：
- 文件上传（图片/文件/语音/视频）
- 图片缩略图生成
- 文件访问权限控制
- 预签名 URL 生成
- 文件过期管理

端口：50054 (gRPC)
存储：MinIO (S3 兼容)
数据库：PostgreSQL (files 元数据表)
```

### 2.7 会话服务 (session-service)

**职责**：多设备会话管理、设备列表

```
功能：
- 会话创建/销毁（登录/登出）
- 设备列表管理
- 多端同时在线
- 设备踢下线
- 会话安全检测

端口：50055 (gRPC)
数据库：Redis (会话存储)
```

### 2.8 通知服务 (notification-service)

**职责**：推送通知、系统消息

```
功能：
- APNs (iOS) 推送
- FCM (Android) 推送
- Web Push (Web 端)
- 桌面通知
- 系统消息模板

端口：50056 (gRPC)
依赖：FCM SDK, APNs API
```

### 2.9 搜索服务 (search-service)

**职责**：全文搜索、消息搜索、联系人搜索

```
功能：
- 消息内容搜索
- 联系人搜索
- 群组搜索
- 文件搜索（按文件名）

端口：50057 (gRPC)
依赖：Elasticsearch
```

---

## 三、通信流程详解

### 3.1 用户登录流程

```
Client                  API Gateway           User Service           Redis
  │                         │                      │                   │
  │ POST /api/v1/auth/login │                      │                   │
  │ ────────────────────────►                      │                   │
  │                         │ gRPC: Login          │                   │
  │                         │ ─────────────────────►                   │
  │                         │                      │ Verify password   │
  │                         │                      │ ─────────────────►│
  │                         │                      │ ◄─────────────── │
  │                         │                      │ Create JWT        │
  │                         │ ◄─────────────────────│                   │
  │ ◄────────────────────────│                      │                   │
  │ { access_token,         │                      │                   │
  │   refresh_token }       │                      │                   │
  │                         │                      │                   │
  │ WebSocket Connect       │                      │                   │
  │ ────────────────────────► WS Gateway           │                   │
  │                         │ Verify JWT           │                   │
  │                         │ ◄─────────────────────│                   │
  │ ◄── Connected ──────────│                      │                   │
```

### 3.2 消息发送与接收流程

```
Sender App          WS Gateway        Message Service       Receiver App
    │                    │                    │                    │
    │ message.send       │                    │                    │
    │ ──────────────────►│                    │                    │
    │                    │ gRPC: SendMessage  │                    │
    │                    │ ──────────────────►│                    │
    │                    │                    │ Persist to DB      │
    │                    │                    │ Assign seq no      │
    │                    │ ◄──────────────────│                    │
    │                    │                    │                    │
    │ ◄── message.ack ───│                    │                    │
    │ (with seq + msg_id)│                    │                    │
    │                    │                    │                    │
    │                    │ message.receive    │                    │
    │                    │ ──────────────────────────────────────►│
    │                    │                    │                    │
    │                    │                    │ message.receive    │
    │                    │                    │ (if sender         │
    │                    │                    │  multi-device)     │
    │                    │ ◄──────────────────│                    │
```

### 3.3 心跳与断线重连

```
Client                    WS Gateway
  │                           │
  │ ping (every 30s)          │
  │ ─────────────────────────►│
  │ ◄─ pong ──────────────────│
  │                           │
  │  若 90s 无 ping：         │
  │  ◄─ 连接关闭 ─────────────│  (服务端超时断开)
  │                           │
  │  Client 自动重连：        │
  │  - 指数退避 (1s→2s→4s→8s)│
  │  - 最大重试 10 次         │
  │  - 重连后拉取离线消息     │
  │ ────── reconnect ────────►│
```

### 3.4 通话信令流程（WebRTC）

服务端**只转发不透明信令、永不接触媒体字节**，媒体走端到端（必要时经 coturn 中继）。
房间是唯一模型，1v1 只是 2 人房间的特例；拓扑为 mesh 全连接，房间上限 4 人。

```
Caller              WS Gateway            Callee            coturn
  │ call.invite ────────►│                    │                │
  │                      │ ── call.incoming ─►│（被叫全设备振铃）
  │ ◄─ call.state ───────│ ── call.state ────►│  state=ringing │
  │                      │                    │                │
  │                      │ ◄─ call.answer ────│  accept=true   │
  │ ◄─ call.state ───────│ ── call.state ────►│  state=active  │
  │                                                            │
  │ ◄════ SDP / ICE（call.signal 定址到 conn，原样透传）══════►│
  │                                                            │
  │ ◄══════════ 媒体：SRTP 直连，打不通则经 TURN 中继 ════════►│
  │                      │                    │                │
  │ call.leave ─────────►│ ── call.ended ────►│ reason 由服务端推导
```

- **房间态存 Redis**（Lua 保证原子），TTL 2h 仅作崩溃兜底，正常终结主动删除
- **定址到连接**而非用户：同一账号多端在线时，后接的顶替先接的，旧端仅本地复位
- **通话记录**复用 `MessageTypeSystem=6` 落进会话流，不建新表（本批无迁移）
- **TURN 凭据**由 `GET /calls/ice-servers` 现签 HMAC 临时凭据，服务端不存长期账号

> 帧定义见 [CHAT_API.md 三点五](./CHAT_API.md)，客户端实现（含 Linux 桌面端的原生
> GStreamer 后端）见
> [通话设计文档](./superpowers/specs/2026-09-06-voice-video-call-design.md)。

---

## 四、数据流设计

### 4.1 消息序列号 (message sequence)

每个会话独立维护单调递增的消息序列号：

- `last_seq`: 该会话最后一条消息的序列号
- 客户端本地记录 `local_seq`，重连时与服务端 `last_seq` 对比
- 差异消息通过 `/api/v1/messages/sync` 同步

### 4.2 多设备同步

```
User A 有 3 台设备：Phone / Desktop / Web
消息发送到 User A ↔ User B 的会话中：

1. Phone 发送消息 → 服务端分配 seq=100
2. 服务端推送 seq=100 到 User A 的所有在线设备 (Desktop, Web)
3. 服务端推送 seq=100 到 User B 的所有在线设备
4. User A 的所有设备得到相同的消息视图
```

---

## 五、安全架构

### 5.1 认证流程

```
短期 Token (Access Token)：15 分钟有效期
长期 Token (Refresh Token)：7 天有效期

Access Token 过期 → 用 Refresh Token 换新的 Access Token
Refresh Token 过期 → 需重新登录
```

### 5.2 数据加密

| 层级                | 方案                                    |
| ------------------- | --------------------------------------- |
| 传输加密            | TLS 1.3                                 |
| 密码存储            | bcrypt (cost=12)                        |
| 敏感字段            | AES-256-GCM (数据库加密)                |
| 端到端加密 (阶段三) | Signal Protocol (X3DH + Double Ratchet) |

---

## 六、容器化架构

```
docker-compose.yml 服务列表：

nginx              — 反向代理 :443
api-gateway        — API 网关 :8080
ws-gateway         — WebSocket 网关 :8081
user-service       — gRPC :50051
message-service    — gRPC :50052
group-service      — gRPC :50053
file-service       — gRPC :50054
session-service    — gRPC :50055
notification-svc   — gRPC :50056
search-service     — gRPC :50057
postgres           — :5432
redis              — :6379
minio              — :9000, :9001 (console)
elasticsearch      — :9200
web                — 前端静态资源 :3000
```

---

## 七、客户端架构与更新分发（实际实现）

> 上面各节是立项时的目标微服务架构；本节记录**已落地**的客户端侧机制，
> 与 `packages/shared`、`apps/desktop` 的当前实现对应。

### 7.1 应用内文件下载（downloadStore + fileSink 注入层）

- **downloadStore** 是下载状态的唯一真源：按 `message_id` 记录阶段（downloading /
  saving / done / failed / canceled）与进度；有总字节数时显示确定性进度，无总量时用不确定态。
  保存完成才进入 done，下载/保存期间可取消，失败可重试。
  进度区须在 idle、传输、保存、失败、取消与完成全程预留固定空间；2026-11-05 实测发现
  旧实现显隐会推移后续消息，不能把空态 `return null` 当作零 CLS。
- **fileSink** 是「字节落到哪里」的注入抽象，三端各给一个实现，UI 层零平台分支：
  - Web：优先写用户授权的目录，句柄由 `browserDirectory.ts` 存入独立的
    `yuanchat-download-preferences` IDB；File System Access 与 Web Locks 仅在支持的安全
    上下文启用。Web Locks 串行占名，写入并 close 成功后完成；失败/取消清理本次产物。
    失权明确提示重新授权，不静默换保存位置；未设置目录时用 `<a download>`，这一回落
    无法确认浏览器的最终落盘。两条路径均检查取消，包括等待 IDB 期间的取消；
    完成后用保存的文件句柄提供「查看保存位置」，显示目录名与实际文件名，弹窗仅有关闭
    按钮；浏览器无系统文件夹打开能力。文件句柄存在账号本地库的 meta 中，按服务器隔离；
  - 桌面 / 安卓：Tauri plugin-fs 落盘，原生实现先于 React 挂载完成注入。桌面允许选择、
    持久化及恢复默认下载目录，完成后打开所在文件夹；安卓落在 **app 私有 external
    Download 目录**并打开文件——零存储权限、文件管理器不可见、卸载即删（隐私取舍）。
    Android 仅在调用者 MIME 为 `*/*` 时经 `contentResolver.getType(uri)` 识别普通附件，
    显式 MIME（包括 APK 安装类型）保持优先，FileProvider URI 只临时授予读取权限。
    下载与 outbox 副本的原生文件读写每次 IPC 最多传 1 MiB，处理短写、提前 EOF 与读取时
    文件增长，句柄最终关闭。这限制了原生桥接的单次复制放大；JS 仍持有完整下载/读回
    缓冲，不能据此宣称总内存恒定。
- **完成记录**：`downloadStore` 在账号本地库的 meta 中按服务器和消息保存历史候选，
  每项包含实际落盘路径（或 Web 文件引用）与原始字节的 SHA-256。登录恢复和目录切换时
  校验当前目录身份、文件存在及内容，点击完成操作时再次核验。切回旧目录可复用有效的
  旧副本，包括同名避让后的文件；原路径改名/丢失或内容修改时回到下载入口，重新保存
  继续同名避让，不扫描磁盘追踪重命名、不覆盖或删除用户改过的文件。登出只中止在途
  下载并清内存；默认浏览器下载没有可核验路径，不写完成记录。
- **原生目录边界**：`download-directory.json` 存在 Tauri app config 目录，记录当前
  目录及原生选择器授权过的目录；恢复默认保留历史授权与文件。`open_local_file` 将目标
  canonicalize 后只放行应用目录、默认下载目录及历史授权目录，不能由前端提交任意根路径。
- **outbox 持久草稿**：原生持久化可用时，图片/文件/语音在上传前先落 appdata 字节副本，
  再把去掉 `localUrl` 的消息快照及原 `uploadMimeType` 写入账号 IDB outbox。未上传记录
  的 `payload=null`，自动补发必须跳过，不能发出缺少对象 key 的 WS 帧。冷启动恢复为
  `failed` 气泡，用户重试时从磁盘重建带原 MIME 的 File/Blob；上传成功后才保存可补发
  payload，并继续保留草稿供 ACK 清理。真实 ACK 后删除该 outbox 行及磁盘副本。
  Web appdata 仍为 no-op；旧无草稿的媒体行沿用原 payload 补发路径，不伪装成空文本。

### 7.2 OTA 更新分发链路（自建）

```
管理端 Releases 页（五端点：list/create/patch/publish/rollback，写操作留审计）
        │ 登记 draft → publish（rollout 0-100 灰度）
        ▼
app_releases 表（UNIQUE(platform, arch, version, channel)，status: draft→published→rolled_back）
        │ 灰度判定：device 哈希桶 → 匿名 cohort 桶 → ClientIP 哈希桶，bucket < rollout
        ▼
GET /updates/:platform/:arch —— 200 扁平 dynamic 格式（预签名 URL，TTL 6h）/ 204 无更新
        │
        ├── 桌面 Tauri updater：endpoints 自有域名（api.yuanyuan.blog）在前，
        │   GitHub latest.json 兜底在后；5xx 才落兜底（204 会被当作「确定没有」而停试）
        └── Android 自建链路：查端点 → 应用内自绘更新说明卡 → 下载进度条复用 7.1 的
            downloadStore → sha256 校验不过即删文件拒装 → install_apk 走
            FileProvider content:// 拉系统安装器（清单声明 REQUEST_INSTALL_PACKAGES）
```

回滚 = 状态翻 `rolled_back`，对外端点即刻止发（204）；已下载到本地的包不受影响。
客户端只传 `X-YuanChat-Update-Cohort: 0..99`，服务端仍兼容显式 `device`；桶只作灰度，
不作鉴权。版本按 SemVer 比较，拒绝非法登记；macOS 精确架构缺包时才回落 universal。
GC 保留全部已登记的 `app_releases.object_key`，包括草稿和回滚包。

### 7.3 桌面端系统集成与命令面板

- **托盘**：托盘图标 + 右键菜单（未读数 / 打开 / 退出）+ 左键直达第一个未读会话。
- **未读角标**：macOS / Linux 走 `setBadgeCount`；Windows `setOverlayIcon` 静态红点
  （Windows 没有数字角标 API，overlay 是唯一手段）。整轮同步按代次拒绝图标/菜单异步
  查询后的旧值写回，避免未读已清零但 tooltip、菜单或 overlay 又被旧轮覆盖。
- **关窗二选一**：点关闭按钮弹「最小化到托盘 / 退出」选择框，可记住选择；
  之后在设置页可改（三选：每次询问 / 最小化 / 退出）。
- **命令面板**（`CommandPalette`，默认 Ctrl/Cmd+K，替代已删除的 SearchModal）：
  空输入 = 动作注册表 + 最近会话；有输入 = 联系人 / 群聊 / 消息 / 文件与媒体四分组
  搜索 + 类型筛选，媒体结果带 40×40 缩略图（骨架占位防 CLS）。
  Tauri 桌面全局面板在主窗口内弹出，仅会话内搜索使用独立 `search` 窗口（880×620）；
  手机使用 `/search` 路由页，Web 大屏使用居中面板（720×560）。会话内只查询带
  `conversation_id` 的消息/文件，
  不显示全局动作与联系人；返回复原来源页，选择结果导航并定位消息。
- **跨窗边界**：搜索窗自行拉取会话/联系人，不另建 WS；`search:ready` / `search:scope`
  同步最新会话范围与 `skinId`，已有子窗跟随主窗主题；`search:navigate` 交主窗执行导航。
  子窗宿主使用 `app-screen` 铺满背景。开窗串行去重，登出或换号
  作废排队请求并关闭旧窗，导航载荷的账号须与主窗当前账号一致。
- **通用设置**：主题、语言、`DownloadDirectorySection`、`ShortcutSection` 与桌面关窗
  行为集中一页；`ShortcutSection` 仅在 `!isMobile` 的桌面/平板布局渲染，手机布局隐藏。
  目录卡显示名称和授权状态；搜索组合存 `shortcutStore`，校验保留键，
  忽略 IME 组合输入与长按重复事件，结果列表 Enter 选字不触发导航。

### 7.4 本地保护、迁移与业务门禁

当前开发分支的 `packages/shared/src/vault/` 按规范化服务器作用域和账号隔离提供
认证存储、单一 IDB lease/fence 写入、Web 独立本地口令包装、原生系统钥匙及认证分块。
传输身份、棘轮和本地主密钥互相独立；原生主密钥入口只允许主窗口。Web 与原生入口在
React 挂载前安装来源与生命周期适配，主布局通过 VaultGate 控制正文页面和聊天 bootstrap。
实测范围和正式交付边界见 [本地保险库验收记录](superpowers/research/2026-12-04-local-vault-acceptance.md)。

迁移控制库唯一认领旧物理来源；先固定目标标识并认领，再初始化首个 master。
目标写入和 journal 原子提交，认证读回后，在当前租约及生命周期仍有效时比较旧源并删除。
只有 userId 的旧来源需要明确绑定服务器，未知 API 响应只封存；原生未知 outbox 文件使用
独立应用钥匙隔离，不进入账号聊天，也不扫描 downloads。旧元数据中的路径、文件名及
URL 全部密封，必要目录句柄单独保存为 capability。

普通退休只保留已认证档案和未完成恢复材料引用的 chunks，清理事务复查行数与密文摘要。
认证的内容清理水位和 journal epoch 区分合法清内容与迁移中断；已经派发的系统原子删除
依靠保留材料恢复一致性，不能撤销。保留材料不得被普通聊天或媒体查询当成活跃数据。

Web Service Worker 已移除 GET API 的 NetworkFirst 路由，保留 app shell 和公开头像；
activate 不直接删除旧 API CacheStorage。页面版本握手及逐响应认证封存由解锁入口
调用。认证 fetch 和私有媒体 GET 使用 no-store，MinIO 两类预签名下载均签入
`response-cache-control=private, no-store`，保留附件文件名头。

业务 localdb 只接受捕获的 VaultContext；棘轮、可恢复草稿、精确发送帧、正文和预览在同库
提交后才产生网络与界面副作用。网络等待释放写租约，返回后重读状态。WS 消费者逐帧等待
异步持久化，重发从唯一 outbox 领取已存帧；历史采用身份匹配与可用性投影，撤销优先。
原生附件的 writing、ready 和 cleanup 意图使用认证随机文件代次，Web 附件仍仅保留内存。

生命周期在 Gate 外安装；手动锁定保留密文，主动登出选择性清内容，窗口退休仅释放内存。
广播或持久提示不含正文，接收方及回前台先认证磁盘代次；REST、媒体 URL、下载、搜索和
通话窗口拒绝旧上下文。迁移层已有范围复审，当前业务接线、真实系统服务和三端
保数据升级的条件与平台范围见 [本地保险库计划](superpowers/plans/2026-11-08-local-vault.md)
与 [迁移层复审](superpowers/research/2026-11-14-vault-migration-rereview.md)。

### 7.5 会话草稿与贴纸

普通文本草稿按服务器、账号和会话保存在本地保险库。迁移 024 在会话成员行上保存云端正文和版本。
客户端用成员代次和版本条件写入，其他设备收到本人专属通知后通过 REST 取回正文。
任一方登记加密身份时，对应单聊撤销云端资格并清空云稿。发送队列只在收到确认后尝试清除
对应版本。详见[草稿时序与冲突处理](FEATURE_MECHANISMS.md#45-个人草稿与多端续写)。

Web、桌面和 Android 在本地逐项读取 ZIP，按原始格式上传选中的图片，服务端校验上传归属。
收藏按账号与内容摘要去重，商城独立提交整包。DIY 导出的 PNG 可先收藏再加入发布表单。
详见[贴纸导入与制作](FEATURE_MECHANISMS.md#131-zip-导入与贴纸制作)。

---

> **下一步**：[CHAT_API.md](./CHAT_API.md) — 聊天 REST API 与 WebSocket 协议
