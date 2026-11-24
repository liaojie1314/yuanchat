# 头像资料同步修复交付记录

日期：2026-11-14。接续既有头像同步实现与独立审查，完成两项 Important 修订；本轮没有重写服务端广播或消息协议，没有新增请求、轮询、依赖或用户文案。

## 结论

- Important 1 已解决：实际 Radix Avatar 成功加载图片后，清空为 `null` 或空串均恢复昵称占位；换图继续显示固定尺寸 Skeleton。
- Important 2 已解决：旧推送之后发起的成功 HTTP 读取可以更新当前资料；请求途中收到的新资料不能被该请求的迟到响应覆盖。
- 本组组件、Store 与协议相关测试通过；shared 全包 952 项、UI 全包 534 项通过。没有将这些自动化结果当作真实 Web/Linux/Android 跨端验收。
- 全工作区六包类型检查已由主线程在并行修改收口后重新通过；此前两次遇到的迁移文件类型错误作为历史检查结果保留在下表，不再是当前阻断。

## 根因和最小修订

### 清空已加载头像

旧实现仅卸载 Image，Radix Root 仍保留 `loaded`，因此 Fallback 返回空。现在 Root 随头像 URL 重建，清空也重置内部状态；原来的四档固定宽高、按 URL 归属的加载状态、昵称与在线角标保持。

实际组件回归先触发图片 `load` 并断言 img 已显示，再分别清空为 `null` 和空串，断言昵称、固定尺寸和下一张图片的 Skeleton。保留原有加载失败回归。

### HTTP 与推送新鲜度

旧实现把推送存入 `profiles` 后永远优先使用，后来 `loadFriends` 或资料页取得的新 HTTP 数据无法纠正缓存。

现在联系人 Store 保存每个用户的当前公开投影，每次更新产生新的对象。HTTP 发起时保存该映射快照；响应时仅替换对象仍与快照相同的用户，期间已更新的用户保留当前投影。比较按用户进行，其他人的推送不会阻止本用户响应生效，也不需要时钟或额外服务端字段。

入口协调如下：

| 入口                                       | 行为                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------- |
| `loadFriends`                              | 合并公开资料后填充好友列表，更新已有申请与单聊投影                           |
| `loadRequests`                             | 合并申请对端的当前资料，再填充申请列表                                       |
| `loadConversations`                        | 仅从单聊对端提取资料；保留请求途中更新的昵称和头像，群名及群内昵称不参与合并 |
| `loadProfile`                              | 复用现有公开资料 API，同步投影并返回合并后的资料                             |
| UserProfileView、ContactDetail、ChatWindow | 三处原有公开资料读取改为调用同一个 Store 入口，请求次数不增加                |

所有新增 HTTP 写入点均保留发起时的登录身份，迟到响应不能写入新账号或关闭新账号正在显示的加载态。同会话令牌刷新不被误判为换号。本人资料只同步昵称和头像，保留原有签名、性别、邮箱和凭据；请求途中已保存或收到的本人资料优先。

## 自审

- 沿用先前的三字段公开事件与收件人查询，没有扩大广播内容或人群；历史单聊成员仍可能属于共同会话受众，不宣称删好友后必然停止接收。
- 原有历史消息映射、实时消息快照、发送/转发/好友招呼三条后端接线及 golden 保留。
- `null` 和空串均明确清头像，缓存中只保留 ID、昵称、头像三字段；不会把好友关系、会话 ID 或资料页附加字段复制进其他投影。
- 本人气泡继续使用 auth 的真实昵称；群内消息保留已有群署名，头像按发送者 ID 更新；资料未知才使用消息快照。
- 当前连接身份校验和登出清空缓存保持；新增四个 HTTP 入口的旧 session 回归均通过。
- 没有修改 vault、文件 API、更新 UI、键盘视口、MASTER_PLAN 或 FEATURE_MECHANISMS；后两份文档由主线程统一维护。
- 没有操作 Git index、分支、提交、合并或推送；没有启停真实服务、模拟器或用户窗口。

## 红绿与检查记录

测试语言统一为 `LANG=C.UTF-8`。除 Go 行外均在仓库根执行；Go 使用 `/home/liaojie1314/env/go/go/bin/go`，工作目录为 `server/`。

| 命令                                                                                                                                                                                                 | 结果                                                                                                         | 退出码 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------ |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/Avatar.test.tsx src/__tests__/MessageProfileSync.test.tsx src/__tests__/ContactDetail.test.tsx`（修复前）                                | 5 失败、20 通过：已加载图片两种清空、旧缓存阻挡两种资料页与消息气泡                                          | 1      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/profileSync.test.ts`（修复前）                                                                                                       | 4 失败、3 通过：好友与单聊 HTTP/推送两种相反顺序                                                             | 1      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/ui test src/__tests__/Avatar.test.tsx src/__tests__/MessageProfileSync.test.tsx src/__tests__/ContactDetail.test.tsx src/__tests__/ProfileSocketSync.test.tsx` | 4 文件、26 项通过                                                                                            | 0      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/profileSync.test.ts src/__tests__/contactStore.test.ts src/__tests__/chatSocket.test.ts src/__tests__/resetStores.test.ts`           | 4 文件、36 项通过，随后补充的边界纳入下方整包                                                                | 0      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared test`                                                                                                                                                   | 81 文件、952 项通过                                                                                          | 0      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/ui test`                                                                                                                                                       | 67 文件、534 项通过                                                                                          | 0      |
| `LANG=C.UTF-8 pnpm --filter @yuanchat/shared test src/__tests__/profileSync.test.ts`（最终定向）                                                                                                     | 16 项通过；自审后确认本人 HTTP 只写三个公开投影字段，并补充保留签名、性别断言                                | 0      |
| `pnpm --filter @yuanchat/ui typecheck`                                                                                                                                                               | 通过                                                                                                         | 0      |
| `pnpm -r typecheck`（第一次）                                                                                                                                                                        | shared 被并行 `vault/migration.ts` 的 11 条 TS6133 阻断                                                      | 2      |
| `pnpm -r typecheck`（第二次）                                                                                                                                                                        | shared/UI/admin 通过；web 被并行 `vault/legacySources.ts:43:105` 的 TS18046 阻断，desktop 未得到最终完成结果 | 2      |
| `node scripts/check-i18n.mjs`                                                                                                                                                                        | 891 keys、3 个对照 locale、709 个静态引用、无死键                                                            | 0      |
| `pnpm exec eslint`（本轮 10 个 TS/TSX 修改文件，`--max-warnings 0`）                                                                                                                                 | 通过                                                                                                         | 0      |
| `pnpm exec prettier --write`（本轮修改文件与 CHAT_API）                                                                                                                                              | 完成格式化                                                                                                   | 0      |
| `LANG=C.UTF-8 go test ./internal/service ./internal/repository ./internal/handler ./internal/ws ./internal/router -count=1`                                                                          | 五包命令通过；耗时分别 145.865s、32.996s、38.363s、0.838s、22.154s                                           | 0      |

Go 输出为包级结果，没有逐用例 skip 明细；本轮未修改后端代码。先前头像广播的真实临时 PostgreSQL 断言、vet 与 WS race 结果见交接报告，不能替代主线程最后冻结源码的完整门禁。

本机测试日志保留在 `/tmp/profile-{ui,shared}-red.log`、`/tmp/profile-{ui,shared}-green.log`、`/tmp/profile-{ui,shared}-full.log`、`/tmp/profile-final-targeted.log`、`/tmp/profile-go-regression.log`、`/tmp/profile-typecheck-final.log`。shared 的既有持久化警告、UI 刻意失败的 HTTP 分支日志不属于测试失败。

## 完整冻结文件清单

共 35 个文件：交接的 32 个文件，加上会话列表入口、聊天窗口入口和本报告。没有新增 API 导出或配置变更。

```text
contracts/server-frames.golden.json
docs/CHAT_API.md
docs/superpowers/research/2026-11-14-profile-sync-report.md
packages/shared/src/__tests__/chatSocket.test.ts
packages/shared/src/__tests__/resetStores.test.ts
packages/shared/src/__tests__/serverFramesGolden.test.ts
packages/shared/src/__tests__/profileSync.test.ts
packages/shared/src/api/chat.ts
packages/shared/src/hooks/useChatBootstrap.ts
packages/shared/src/store/authStore.ts
packages/shared/src/store/contactStore.ts
packages/shared/src/store/conversationStore.ts
packages/shared/src/store/messageStore.ts
packages/shared/src/store/resetStores.ts
packages/shared/src/ws/chatSocket.ts
packages/ui/src/__tests__/Avatar.test.tsx
packages/ui/src/__tests__/ContactDetail.test.tsx
packages/ui/src/__tests__/MessageProfileSync.test.tsx
packages/ui/src/__tests__/ProfileSocketSync.test.tsx
packages/ui/src/chat/ChatWindow.tsx
packages/ui/src/chat/MessageBubble.tsx
packages/ui/src/contacts/ContactDetail.tsx
packages/ui/src/contacts/UserProfileView.tsx
packages/ui/src/primitives/Avatar.tsx
server/internal/handler/contact.go
server/internal/handler/forward.go
server/internal/repository/user_repo.go
server/internal/router/router.go
server/internal/service/message_send_test.go
server/internal/service/message_service.go
server/internal/service/user_service.go
server/internal/service/user_service_profile_test.go
server/internal/ws/golden_server_frames_test.go
server/internal/ws/handler.go
server/internal/ws/protocol.go
```

## 真实验收边界

主线程仍需用加载新后端代码的真实 Web/Linux/Android 客户端验收：本人改头像与清空、另一在线设备、对方旧/新气泡、资料页，以及短暂掉线后通过既有读取恢复资料。不以本地 fixture 改写或组件测试替代真实同步。

实施子任务未重跑 coverage、E2E、打包或远端 CI；主线程随后完成的检查见下文。Hub 仍为尽力投递，离线或丢帧后的资料恢复依赖既有 HTTP 读取；没有新增离线事件重放或群九宫格即时更新。两种请求/推送顺序已覆盖，但没有宣称服务端具备资料版本号或全局事件排序协议。

## 主线程复核

主线程对两项审查修订及新增读取入口进行了范围复核：头像根随 URL 重置，成功加载后清空不再继承旧状态；HTTP 按用户快照合并，且资料、好友、申请与会话入口均校验原登录身份。保留原审查对公开字段、广播范围、群昵称、消息快照与 golden 的结论。两项 Important 已处理，未发现修订引入的阻断问题；此结论不替代下方实际客户端记录。

2026-11-14 冻结实现后，主线程重新执行全六包 `LANG=C.UTF-8 pnpm -r typecheck`，退出 0；相关五包 `go vet` 与 `go test -race ./internal/ws/ -count=1` 均退出 0。此前并行迁移文件的类型错误已消除。新 Android x86_64 调试 APK 完整构建退出 0，真实客户端验证由单独验收记录承载。功能机制文档同步说明保存后广播、HTTP/推送新鲜度、清图与登录归属边界。
