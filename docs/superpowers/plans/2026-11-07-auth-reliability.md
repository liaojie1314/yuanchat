# 认证吊销与验证码并发 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 改密及封禁后立即撤销旧认证能力，验证码生命周期在并发和失败下保持归属与防枚举语义。

**Architecture:** 复用 PostgreSQL token_version、现有 Hub 与 Redis。REST 读取权威版本，WS 注册后复核，按版本关闭旧连接；OTP 用小型 Lua 原子操作控制预留、归属、失败计数和消费。

**Tech Stack:** Go 1.25、Gin、GORM/PostgreSQL、go-redis/miniredis、gorilla/websocket、现有 JWT 包。

**Spec:** [认证可靠性设计](../specs/2026-11-07-auth-reliability-design.md)。

## Global Constraints

- 基线是本地 dev；所有本轮代码和文档都在 `feature/data-and-media-hardening` 完成。
- 完整功能点或修复验证后本地提交，使用 `<type>(<scope>): <subject>`；不逐点提交、不压缩已有历史。
- 代码探索先使用 codebase-memory MCP，编辑前读取文件；复用现有服务、组件与平台能力。
- 注释使用中文；所有导出函数、组件、Store、Hook 与 Go 导出项有 JSDoc/godoc，先写意图注释。
- 用户可见文案走 react-i18next，并维护 zh-CN、en-US、ja-JP、ko-KR 四语。
- 保持现有单体服务、进程内 Hub、三端共享 IDB、媒体独立助手与对象授权判定的架构边界。
- 前端 API 有 MSW 正常、空、错误、加载四态；图片和列表固定骨架占位，目标零 CLS。
- 前端测试和覆盖率统一 `LANG=C.UTF-8`；保留断言、覆盖率门槛、默认包并发和真实数据库测试。
- Web 使用 browser-harness 与 Playwright CLI 连接真实后端；MSW 验证单独记录。
- 桌面运行真实 Tauri；原生改动重新构建安装。Android 通过 adb 核实设备、系统、ABI、WebView 和应用版本。

## 分工和工具链

实现 agent 拥有下述 server 生产代码与原有测试；主 agent 拥有新增
`server/internal/router/auth_revocation_test.go`、文档与真实验收。实现 agent 不提交主 agent
的文件，不修改 frontend、MASTER_PLAN 或其他子系统。完整组审查后由主 agent 统一提交。

Go 使用本机完整工具链 `/home/liaojie1314/env/go-ci-1.25.7.JZqu3p/bin/go`，GOPATH 为
`/home/liaojie1314/env/go/GOPATH`。测试前由主 agent 通过现有 dev 入口启动本地基础设施，
确认独立测试 PG 可用；缺数据库导致 SKIP 不能算本组通过。所有命令在 `server/` 执行。

### Task 1: 权威版本校验与旧连接吊销

**Files:**

- Modify: `server/internal/middleware/auth.go`
- Modify: `server/internal/repository/user_repo.go`, `admin_repo.go`
- Modify: `server/internal/service/auth_service.go`, `admin_service.go`
- Modify: `server/internal/handler/admin.go`
- Modify: `server/internal/ws/client.go`, `handler.go`, `hub.go`
- Modify: `server/internal/router/router.go`
- Modify: 构造调用方 `service/auth_service_test.go`, `service/qr_login_service_test.go`, `handler/auth_test.go`, `handler/qr_login_test.go`
- Test: `server/internal/middleware/auth_test.go`, `ws/handler_test.go`, `ws/hub_test.go`，现有 auth/repository 测试

**Interfaces:**

- Consumes: `UserRepository.TokenVersion(context.Context, uuid.UUID) (int, error)`。
- Produces: `middleware.AuthRequired(config.JWTConfig, TokenVersionReader) gin.HandlerFunc`，依赖必需。
- Produces: `UpdatePasswordAndBumpTokenVersion(context.Context, string, string) (int, error)`，返回实际新版本。
- Produces: `Hub.DisconnectUserBeforeVersion(uuid.UUID, int) int`，仅关闭旧版本连接。
- Produces: `NewAuthService` 末位增加 `func(uuid.UUID, int) int` 必需依赖，返回类型不变。
- Produces: `NewAdminService` 末位增加同样的必需吊销依赖；`AdminService.BanUser(ctx, actorID, targetID) (int, error)` 返回实际关闭连接数。
- Produces: `AdminRepository.SetUserStatus(ctx, userID, status) (bool, int, error)` 返回命中状态及实际版本；封禁递增，解封保留。

- [x] **Step 1: 添加拒绝旧版本的失败测试。** 在 middleware 包定义只读测试 reader 并测试业务 handler 没有执行：

```go
type fixedVersionReader int

func (v fixedVersionReader) TokenVersion(context.Context, uuid.UUID) (int, error) {
    return int(v), nil
}

func TestAuthRequiredRejectsRevokedVersion(t *testing.T) {
    cfg := config.JWTConfig{Secret: "revocation-test-secret"}
    gen := jwt.NewGenerator(cfg.Secret, time.Hour, time.Hour)
    pair, err := gen.GeneratePair(uuid.New(), "web", 1)
    if err != nil { t.Fatal(err) }
    ran := false
    r := gin.New()
    r.GET("/private", AuthRequired(cfg, fixedVersionReader(2)), func(c *gin.Context) {
        ran = true
        c.Status(http.StatusNoContent)
    })
    req := httptest.NewRequest(http.MethodGet, "/private", nil)
    req.Header.Set("Authorization", "Bearer "+pair.AccessToken)
    w := httptest.NewRecorder()
    r.ServeHTTP(w, req)
    if w.Code != http.StatusUnauthorized || ran {
        t.Fatalf("status=%d, business handler ran=%v", w.Code, ran)
    }
}
```

同文件增加当前版本成功、reader 错误、refresh 错误类型、未知/封禁用户用例；WS reader
返回首次 1、注册后 2，断言 upgrade 后关闭且 Hub 无该 client。Hub 用旧版和当前版两条
真实连接证明按版本关闭不会误关新登录。

- [x] **Step 2: 运行定向测试，记录红灯。**

```bash
go test ./internal/middleware/ ./internal/ws/ -run 'AuthRequired|Revok|Version' -count=1
```

- [x] **Step 3: 实现最小版本链并更新全部调用方。** `TokenVersion` 主键查询只返回正常账号；
      密码更新用 PostgreSQL RETURNING 返回新版本，零行报未命中；封禁写状态同时递增版本，
      解封不恢复旧版本。REST 在原有验签后添加检查：

```go
current, err := versions.TokenVersion(c.Request.Context(), claims.UserID)
if err != nil || current != claims.TokenVersion {
    c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
        "code": 401, "message": "invalid or expired token",
    })
    return
}
```

Client 保存 `tokenVersion`；Hub 快照只选低于目标版本的连接，在 mutex 外 Close。
AuthService 在密码提交后调用必需回调；router 先创建 Hub 再装配 auth。WS 注册后复核，
拒绝时调用 Unregister 和 Close，未启动的 pump 不能遗留注册项。

封禁由共享 AdminService.BanUser 在写库成功后执行按版本吊销，直接入口返回关闭数，
举报入口忽略关闭数但同样执行吊销。更新 NewAdminService、BanUser、SetUserStatus 的
全部构造/调用方和测试；handler 删除再次全量踢线，避免误关解封后新连接。

- [x] **Step 4: 用实际数据库和 race 验证。**

```bash
go test ./internal/middleware/ ./internal/repository/ ./internal/service/ ./internal/handler/ ./internal/router/ ./internal/ws/ -count=1
go test -race ./internal/ws/ -count=1
```

补齐所有新签名调用方后再执行下一 Task。暂不分点提交，待本组真实集成与最终审查完成。

### Task 2: 预留、失败清理与 OTP 消费原子化

**Files:**

- Create: `server/internal/service/auth_otp.go`（只放复用的 OTP 原子操作）
- Modify: `server/internal/service/auth_service.go`
- Modify: `server/internal/handler/user.go`
- Test: `server/internal/service/auth_service_test.go`, `register_code_test.go`, `auth_otp_test.go`
- Test: `server/internal/handler/auth_test.go`, `server/internal/router/router_auth_test.go`

**Interfaces:**

- Consumes: 现有 `AuthService.rdb`, `sender`, `repo`, `codes` 和 TTL 常量。
- Produces: SendResetCode/SendRegisterCode 的 Go 参数与 HTTP 请求体保持不变。
- Produces: `ConsumeRegisterCode(ctx, email, code) (string, error)` 返回已验证 OTP 的归属标识。
- Produces: `ClearRegisterCode(ctx, email, owner string)` 只清理匹配归属的码；handler 在建号成功后调用。
- Produces: VerifyResetCode 参数和返回保持不变，同一 OTP 最多产出一张 reset ticket。

- [x] **Step 1: 添加真并发与匿名响应失败测试。** 复用现有 `newAuthFixture`：

```go
func TestResetCodeConcurrentReservation(t *testing.T) {
    f := newAuthFixture(t)
    _, email := f.seedResetUser(t, "otp-concurrent")
    start := make(chan struct{})
    results := make(chan error, 16)
    for i := 0; i < cap(results); i++ {
        go func() { <-start; results <- f.svc.SendResetCode(context.Background(), email) }()
    }
    close(start)
    successes := 0
    for i := 0; i < cap(results); i++ {
        err := <-results
        if err == nil { successes++; continue }
        if !errors.Is(err, ErrCodeCooldown) { t.Fatalf("unexpected error: %v", err) }
    }
    if successes != 1 || f.sender.count() != 1 {
        t.Fatalf("successful reservations=%d sends=%d", successes, f.sender.count())
    }
}
```

分别覆盖注册与找回；未知账号连续两次也应成功/冷却。可阻塞 Sender 用 channel 精确控制
旧请求失败，`miniredis.FastForward(61*time.Second)` 后发送新码，再释放旧失败，断言新码
和归属未被删。找回 Sender 失败仍返回接受且保留冷却；注册失败按原语义反馈并释放自己的
冷却。同码 16 个 verify 同时执行，只有一张有效票据。

- [x] **Step 2: 跑定向测试并记录原实现失败。**

```bash
go test ./internal/service/ ./internal/handler/ ./internal/router/ -run 'ResetCode|RegisterCode|OTP|PasswordReset' -count=1
```

- [x] **Step 3: 用 Redis Lua 维护最小原子状态。** 预留的必要结构为：

```lua
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[4])
redis.call('SET', KEYS[3], ARGV[1], 'PX', ARGV[4])
redis.call('DEL', KEYS[4])
return 1
```

KEYS 依次为冷却、OTP、OTP 归属、失败计数；ARGV 为随机归属、验证码、60 秒毫秒值、
5 分钟毫秒值。清理脚本先比较归属，只清自己的状态；注册可清冷却，找回保持冷却。
找回未知账号仍预留冷却，不调用 Sender。OTP 读取比较继续使用固定长度/常量时间校验，
原子消费脚本再次检查当前归属、验证码和失败锁，在同一执行中写 ticket 并删除 OTP。
错误计数首次设置 TTL 与递增同一原子操作。handler 持有验证返回的 owner，建号成功
才条件清理，旧成功回调不删新一轮码。

- [x] **Step 4: 更新旧测试里不再成立的语义，并保持错误分支覆盖。**
      未知账号不会发送，但现在拥有冷却；找回通道错误统一接受；不允许删除这些断言来绕开
      改动。覆盖 Redis 不可用、审计失败、码过期、5 次锁定、弱密码票据不消费与单次 ticket。

```bash
go test -race ./internal/service/ ./internal/handler/ ./internal/router/ -count=1
```

### Task 3: 真实装配、三端认证与提交

**Files:**

- Create: `server/internal/router/auth_revocation_test.go`（主 agent）
- Modify: `packages/shared/src/ws/chatSocket.ts`, `hooks/useChatBootstrap.ts`, `hooks/useCallSocket.ts`（主 agent）
- Modify: `packages/shared/src/api/client.ts`, `store/authStore.ts`，桌面会话退役处理与通话页；管理端 `apps/admin/src/api.ts` 的独立分页 GET 出口。
- Test: `packages/shared/src/__tests__/chatSocket.test.ts`, `wsUnloadAbort.test.ts`（主 agent）
- Test: REST/认证会话归属、旧上下文退役、真实 bootstrap、桌面通话清理与管理端分页/401 回归。
- Modify: `docs/CHAT_API.md`, `docs/MASTER_PLAN.md`，本计划执行记录（主 agent）
- Evidence: `.superpowers/sdd/2026-11-07-auth-reliability/`（本组临时证据，不含凭据）

**Interfaces:**

- Consumes: 实际 router.Setup、HTTP auth 路由与返回的 ws.Handler。
- Produces: 改密/重置/封禁真实集成测试；平台记录注明源码、安装身份与结果。

- [x] **Step 1: 主 agent 编写真实 HTTP/WS 集成。** 复用 `authTestConfig`、`newResetUser`、
      `testutil.NewPooledDB` 与 `NewRedis`；用 `httptest.NewServer` 提供 REST/WS，WebSocket
      订阅先用 ping/pong 确认可收发，再请求改密/重置。断言旧 REST/refresh 拒绝、socket 真正
      关闭、新密码登录及新 socket 成功。HTTP 请求通过 JSON Encoder 写对象，响应不打印 token。
      测试包含封禁→解封，旧 token 仍拒绝，未知账号重复请求与注册账号状态序列相同。
      覆盖举报处理导致的封禁，以及通过阻塞吊销回调制造的解封后新登录窗口；当前版本连接
      必须保留，旧连接必须关闭。

真实客户端需识别明确吊销：控制关闭码4401触发clearSession并禁用自动重连，普通网络
关闭照旧重连。主agent新增“4401停止＋online事件不唤醒”及“旧socket迟到关闭不影响新
会话”回归，先取得失败再实现；Go端在按版本关闭与注册后拒绝时发送相同控制码。
资料保存白名单和所有OTP入口的标准邮箱校验一并纳入本组信任边界回归。

- [x] **Step 2: 启动真实后端并用客户端验证。**

```bash
pnpm dev:web
pnpm dev:stop
pnpm dev:desktop
pnpm dev:stop
pnpm dev:android
pnpm dev:stop
```

这些是顺序运行的实际客户端入口，每端验证完即停前一套链路。使用专用测试账号、真实
PG/Redis，Playwright CLI 与 browser-harness 做 Web，Linux Tauri 用原生窗口与日志，
Android 用 adb。记录 UI 登录、改密后停止收发/重新认证、找回流程及验证码冷却。
桌面/Android 可以专门验证旧协议客户端兼容，但必须注明安装包版本；不以浏览器代替。

- [x] **Step 3: 运行本组所有自动检查并审查完整差异。**

```bash
go vet ./...
go test ./... -count=1
go test -race ./internal/ws/ -count=1
```

同时跑受影响前端 token/401 回归；记录预期外部集成 SKIP 原因，目标数据库与本组用例
不得缺失。审查全部构造依赖、所有 AuthRequired 调用、post-register 清理、OTP 归属与
封禁版本递增，发现问题先修。主 agent 回写真实状态，不把尚未完成的平台标成通过。

- [x] **Step 4: 完整组通过后提交。**

```bash
git commit -m "fix(auth): revoke stale sessions and serialize verification codes"
```

仅暂存本组清单内文件。全仓 feature/dev 双轮 CI 和远端推送由总计划统一执行。

## 执行记录

- 2026-11-07：设计已审阅；明确找回发送失败保留冷却、按版本踢旧连接、封禁后解封不复活旧 token。
- 2026-11-08：完成后端权威版本检查、按旧版本发送 4401、注册后复核、OTP 原子预留/归属清理/消费及资料保存白名单。补齐直接封禁、举报封禁和延迟吊销与解封后新登录竞争的真实 PostgreSQL/HTTP/WS 回归。
- 2026-11-08：客户端以稳定 sessionId 约束刷新、REST 重试及迟到回调；发现共享凭据已被其他登录替换时，旧上下文退役，停止 REST/WS，不清除新凭据或新账号数据。主窗重载，原生子窗关闭，通话子窗先释放原生媒体。真实验收发现桌面/平板改密弹窗漏挂载，已补齐并通过三个断点的回归。
- 2026-11-08：后端六个受影响包的默认并发测试、service/handler/router race、WS race、go vet 和最终 `go test ./... -count=1` 均通过；延迟封禁回归普通/race 通过，全量踢线突变准确失败且已恢复。前端相关 shared 104 项、desktop 48 项、UI 14 项及对应类型/lint/格式检查通过；全仓 `pnpm check` 也已通过（889 个翻译 key）。静态检查曾误扫旧 Frida 证据，已将 ESLint 与 Prettier 的本地证据目录排除范围对齐，并断言产品和回归源码仍在检查范围。上述未替代总计划的 feature/dev 两轮全量测试、coverage 与 E2E。
- 2026-11-08：真实 Web 改密、完整找回、双标签旧上下文退役通过；Linux Tauri 改密及原生通话窗口退役通过，确认麦克风采集和 UDP 资源释放、新登录保留。该次通话未协商成功，另立 Opus SDP 修复，后已在 `3b3a3bd` 通过新构建 Tauri/Chrome 双向 RTP、有效解码样本和挂断释放验收；不以界面计时证明媒体互通。
- 2026-11-08：Android 新源码 0.7.1 / 7001 debug APK 登录、改密、完整找回和最终新密码登录通过；两轮旧 access/refresh/密码均为 401，新 access 为 200。范围为 Android 15/API 35、x86_64、WebView 124.0.6367.219。软件渲染发生模拟器宿主段错误，改用有 DISPLAY/Xauthority 的 host GPU 后稳定完成；不外推 ARM 实机、官方发布包或 Android 通话。
- 2026-11-08：追加修复管理端自带分页 GET 的会话归属遗漏，保留分页 total；写操作的后台 401 处置也绑定发起身份。20 项新增回归中 17 项先失败，修复后完整 admin 30 项及类型/lint/格式通过。真实后台以两个专用账号 UI 登录，延迟交付从真实后端取得、未改写的 401；旧标签重载，新账号保留，误刷新为 0。仅控制交付时序，未伪造服务端响应。测试后已恢复两账号原角色。
- 2026-11-08：认证组自动回归与适用真实客户端验收齐备，按完整修复提交；总计划的 feature/dev 两轮全量 CI、集成与远端确认仍未执行。

本轮证据集中在 `.superpowers/sdd/2026-11-07-auth-reliability/`，续验记录位于其
`resume-20261108/` 子目录；仅保存无凭据的结果、日志和截图。完整独立审查见其中
`auth-integration-review.md`，平台结果分别为 `web-password-change.json`、
`web-password-reset.json`、`web-session-retirement.json`、`desktop-password-change.json`
与 `desktop-session-retirement.json`；Android 为 `android-auth-report.md`、
`android-auth-platform.json`、`android-auth-evidence.json`，管理端为
`admin-session-report.md` 与 `admin-session-retirement.json`。Windows/macOS 无实机证据；
未合 main、发版或部署。
