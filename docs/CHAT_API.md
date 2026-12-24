# 元聊 YuanChat — 聊天 API 与 WebSocket 协议

> 对应实现：`server/internal/ws/`（协议与网关）、`server/internal/handler/conversation.go` / `message.go` / `contact.go`（REST）。
> 前端消费方：`packages/shared/src/api/chat.ts` / `contacts.ts`（REST 映射）、`packages/shared/src/ws/chatSocket.ts`（WS 客户端）。

## 一、认证方式

- **REST**：`Authorization: Bearer <access_token>`（15 分钟有效期）。验签后读取账号的权威
  `token_version`；账号不可登录、版本不匹配或读取失败均拒绝进入业务处理。
- **WebSocket**：浏览器 WS API 无法携带 Header，改用 query 参数：
  `ws://<host>:8086/ws?token=<access_token>`。token 无效返回 HTTP 401，不升级连接。
  注册连接后再复核账号版本，防止首次鉴权与注册之间发生吊销。

改密、找回重置及封禁同时递增令牌版本；封禁后解封不恢复旧令牌。提交成功后，进程内
Hub 只关闭低于新版本的连接，并发送控制关闭码 `4401`。客户端收到后停止重连、清理
仍属于该次登录的状态；普通网络断线继续退避重连。主动断开目前只覆盖本实例连接，
没有跨实例会话吊销广播。提交前已经通过鉴权的在途业务请求不被追溯撤销。

### POST /api/v1/auth/register/otp

注册前先向邮箱下发 6 位验证码。成功返回 **204 无响应体**。

```json
{ "email": "someone@example.com" }
```

**邮箱是否已注册，响应完全一致**（都是 204）。按存在性区别对待的话这个端点就是
账号枚举器：收到码说明未注册、没收到说明已注册。真正的拦截在 `/auth/register` 查重回 409。

> 这一点与 `/auth/password/otp` **相反** —— 后者对未注册账号静默不发码。
> 两条链路的枚举面方向不同，不能照搬。

限流：邮箱维度 60 秒冷却（429 `auth.otpCooldown`）+ IP 维度 3/5。
冷却预留、验证码与本轮归属在同一 Redis 原子操作中写入；并发请求只有一个取得发送权。
发送失败与建号成功后的清理只作用于匹配归属的验证码，旧请求不会删除下一轮新码。

### POST /api/v1/auth/register / POST /api/v1/auth/login

注册与登录统一收敛在 `/auth` 前缀下（与 `/auth/refresh`、`/auth/password`、
`/auth/qr` 对齐；旧的 `/users/register`、`/users/login` 已移除，不做兼容）。

```json
// POST /auth/register 请求。四项全必填，没有手机号字段（验证码走 SMTP，手机号收不到码）
{
  "email": "someone@example.com",
  "code": "123456",
  "password": "pass1234",
  "nickname": "小元"
}

// POST /auth/login 请求。account 可以是邮箱 / 元聊号两种形态
// （手机号已随迁移 021 整列移除，不再作为登录账号）
{ "account": "someone@example.com", "password": "pass1234" }
```

注册错误：400 `auth.otpWrong`（码错或过期）、429 `auth.accountLocked`（错 5 次锁 15 分钟）、
409 `auth.accountTaken`（邮箱已注册）。

> **注册必须验证邮箱归属。** 此前这里是一道 SVG 算术验证码，它证明的是「对面是人」，
> 不是「这个邮箱属于他」—— 任何人都能拿别人的邮箱注册。图形验证码连
> `GET /api/v1/captcha` 端点一起删除了，不做兼容。
>
> 验证码**校验通过不立即作废**，只有建号成功才清：否则昵称或密码不合规时，
> 用户每修一次表单就得重新收一封邮件。代价由 5 分钟 TTL 与错码 5 次锁定兜住。

响应与 `POST /auth/refresh` 一致（登录与注册响应额外含 `user` 字段）。

### POST /api/v1/auth/password/otp · /verify · /reset（忘记密码三段式）

```json
// 1. 发码 → 204。account 只认邮箱（手机号已随迁移 021 移除）
{ "account": "someone@example.com" }

// 2. 校验 → 200，换一张一次性改密票据（5 分钟）
{ "account": "someone@example.com", "code": "123456" }
// 响应 data: { "reset_ticket": "...", "expires_in": 300 }

// 3. 改密 → 204。票据存的是 user_id，期间改号也不会改错账号
{ "reset_ticket": "...", "new_password": "NewPass1234" }
```

**账号未注册时第 1 步同样返回 204 且不下发**，响应与已注册完全一致 ——
否则这个端点退化成「这个号注册过没有」的枚举器。
未知账号也占用相同冷却；找回邮件发送失败仍对外返回 204 并保留冷却。正确验证码在
同一原子操作中换出一次性票据并消费，同码并发校验至多成功一次。弱密码不消费票据；
票据消费后若数据库改密失败，需重新走找回流程。

> 入参原先叫 `phone`，只认手机号，邮箱注册的用户彻底锁死在门外（登录早就认邮箱），
> 后改为 `account` 并短暂兼容过 `phone` 字段回落。迁移 021 删掉 `users.phone` 后
> 手机号链路（含 `phone` 字段兼容）整体移除，不做兼容。

校验步骤是唯一的爆破入口：IP 限流 10/20 之外，还有账号维度的失败计数
（错 5 次锁 15 分钟，429 `auth.accountLocked`）。锁定判断排在比对之前 ——
达到上限后即使输对也不放行。

### POST /api/v1/auth/password/change（已登录改密）

需要有效 access token 与当前密码，成功返回 **204 无响应体**。

```json
{ "old_password": "CurrentPass123", "new_password": "NewPass456" }
```

新密码按注册同等强度校验；错误当前密码、弱密码或数据库更新失败均不吊销连接。
成功后包括发起端在内的旧版本令牌失效，旧连接按上文 `4401` 规则关闭。

### POST /api/v1/auth/refresh（无需 Authorization）

滑动会话（轮换）：用有效的 refresh token 换**全新的 token 对**，
access/refresh 各自重置 TTL（15min / 7 天），持续活跃的用户永不掉线。
旧 refresh 在剩余有效期内仍可用（无服务端存储；Claims 含 `jti`，后续可加黑名单失效）。

```json
// 请求
{ "refresh_token": "eyJ..." }

// 响应（与登录一致，无 user 字段）
{
  "code": 0,
  "message": "ok",
  "data": { "access_token": "eyJ...", "refresh_token": "eyJ...", "expires_in": 900 }
}
```

- refresh 无效/过期/用 access 冒充 → HTTP 401，前端清登录态回登录页。
- 前端策略（`packages/shared/src/api/tokenManager.ts`）：
  - **主动**：REST 请求发出前与 WS 拨号前，access 距过期 < 60s 即先刷新（单飞行去重并发）；
  - **被动**：REST 收到 401 时兜底刷新并重试原请求一次。
  - 每次登录生成独立的本机会话身份，刷新保持不变；请求的成功、失败、刷新与重试完成时
    都校验原身份，换号后的迟到结果按取消处理，不使用新账号令牌重试旧请求。
  - 旧窗口发现共享登录已被另一登录替换时，立即停用自身 REST/WS，并保留新共享凭据和
    本地库。主页面完整重载，原生通话/搜索等子窗关闭；通话先释放原生媒体，关闭期间的
    迟到媒体准备或房间查询不能重放旧拨号参数。

## 二、REST 端点

### GET /api/v1/conversations

返回当前用户参与的所有会话，按 `updated_at` 降序。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "conversations": [
      {
        "id": "uuid",
        "type": 2,
        "name": "产品研发群",
        "avatar_url": null,
        "member_count": 3,
        "member_avatars": ["https://cdn/a.png", "", "https://cdn/c.png"],
        "member_names": ["Alice", "Bob", "Carol"],
        "unread_count": 2,
        "is_muted": false,
        "is_pinned": false,
        "pinned_at": null,
        "mention_unread": false,
        "last_seq": 10,
        "my_last_read_seq": 8,
        "announcement": "本周五发布评审",
        "announcement_updated_at": "2026-08-04T10:00:00+08:00",
        "last_message": {
          "preview": "发布评审改到明早 9 点",
          "preview_kind": "text",
          "sender_nickname": "陈曦",
          "created_at": "2026-07-16T09:00:00+08:00"
        },
        "peer": { "id": "uuid", "nickname": "Bob", "avatar_url": null },
        "updated_at": "2026-07-16T09:00:00+08:00"
      }
    ]
  }
}
```

- `type`：1=单聊 2=群聊 3=系统。
- `unread_count` = `last_seq - my_last_read_seq`（服务端计算）。
- `others_min_read_seq` 为排除当前请求者后其他当前成员的最低已读水位，无其他成员为 0。发送者用它判定消息是否显示双勾。
- `peer` 仅单聊返回；单聊 `name`/`avatar_url` 为空时前端用 `peer` 填充。
- `mention_unread`（v0.2）：群消息 @ 我未读标记；进入会话调用 `message.read` 时后端顺带清零（配合 `last_read_seq` 推进）。前端据此在会话列表条目显示 `[@我]` 高亮前缀。
- `is_pinned` / `pinned_at`（v0.4 A6）：本人置顶态；列表排序置顶优先、组内按 pinned_at 倒序（前端实现）。
- `member_avatars` / `member_names`：仅群聊返回，供客户端按微信规则拼合群头像。
  两个数组**同序等长**，最多 9 项（九宫格上限，超出的成员不返回），顺序与成员列表一致
  （群主在前，其余按昵称升序）。**没设头像的成员返回空串占位而不是跳过**——跳过会让格子
  与成员次序错位，且客户端拿不到该位置去用 `member_names` 的首字兜底。群自身设了
  `avatar_url` 时这两个字段照常返回，用群头像还是拼合由客户端决定。
  建群接口 `POST /conversations` 的响应同样带这两个字段，新建的群不必等下一次拉列表才显示头像。
- `announcement` / `announcement_updated_at`（v0.4 A7）：群公告正文与最近变更时间；仅群聊有意义，无公告时两字段均不出现（`omitempty`）。
- `last_message`（v0.4 A7）：受本人「清空聊天记录」水位影响——清空后水位内的旧消息不再作为预览返回（对方列表不受影响）。
- `last_message.preview_kind`（v0.4 H1）：消息类型标记，取值 `text` / `system` / `image` / `file` / `voice` / `video` / `sticker` / `encrypted` / `unknown`。
  **非文本类型的 `preview` 为空串，占位文案由前端按当前语言产出**（`previewBodyOf`）：服务端不再返回
  `[图片]`/`[表情]` 等中文硬编码，否则英/日/韩界面下「实时收到」与「刷新后」文案会不一致。
  `text` / `system` 两类的正文仍在 `preview` 里。
  客户端须容忍字段缺失（旧服务端）：无 `preview_kind` 时直接用 `preview` 原文。

### POST /api/v1/conversations

创建群聊。校验发起者与全部成员均为好友后建群：写 `conversations`（type=2）、
`conversation_members`（发起者 role=2 群主、其余 role=0），插入系统消息「X 创建了群聊」（seq=1），
并向全部成员（含发起者）推送 `conversation.created` 帧。

```json
// 请求（name 选填，为空时服务端用「发起者、成员1、成员2」拼接默认群名，rune 数超 100 截断）
{ "name": "产品研发群", "member_ids": ["uuid", "uuid"] }

// 响应（201 Created；发起者视角：unread=0、已读到系统消息）
{
  "code": 0,
  "message": "created",
  "data": {
    "id": "uuid",
    "type": 2,
    "name": "产品研发群",
    "avatar_url": null,
    "member_count": 3,
    "member_avatars": ["https://cdn/a.png", "", "https://cdn/c.png"],
    "member_names": ["Alice", "Bob", "Carol"],
    "unread_count": 0,
    "is_muted": false,
    "last_seq": 1,
    "my_last_read_seq": 1,
    "last_message": {
      "preview": "Alice 创建了群聊",
      "sender_nickname": "Alice",
      "created_at": "2026-07-16T09:00:00+08:00"
    },
    "updated_at": "2026-07-16T09:00:00+08:00"
  }
}
```

- `member_ids`：1~100 个；去重并剔除发起者本人后须非空，否则 `400`。
- 存在非好友成员返回 `400`（`all members must be your friends`）。
- 响应 `data` 结构同 `GET /conversations` 列表条目；`type` 固定为 2（群聊）。
- 发起者由本响应把会话插入本地列表并激活，随后到达的 `conversation.created` 帧按会话 id 去重吞掉。

### 群管理五操作

权限模型（`role`：0 普通 / 1 管理员 / 2 群主）：改名 role ≥ 1；邀请任意成员（被邀请者须为邀请者好友）；踢人须操作者 role > 目标 role；退群仅非群主；解散仅群主。

| 方法   | 路径                                        | 请求体                       | 成功响应 data      |
| ------ | ------------------------------------------- | ---------------------------- | ------------------ |
| PATCH  | `/api/v1/conversations/:id`                 | `{"name": "新群名"}`（≤100） | `{name}`           |
| POST   | `/api/v1/conversations/:id/members`         | `{"member_ids": ["uuid"]}`   | `{member_count}`   |
| DELETE | `/api/v1/conversations/:id/members/:userId` | —                            | `{member_count}`   |
| POST   | `/api/v1/conversations/:id/leave`           | —                            | `{}`               |
| DELETE | `/api/v1/conversations/:id`                 | —                            | `{}`（解散，软删） |

### PUT /api/v1/conversations/:id/settings

更新本人在该会话的个人设置（member 维度，单聊/群聊通用）。body 至少携带一个字段：

```json
// 请求
{ "is_pinned": true, "is_muted": false }

// 响应（data 为变更后的完整设置值）
{ "code": 0, "message": "ok", "data": { "is_pinned": true, "pinned_at": "2026-07-31T12:00:00+08:00", "is_muted": false } }
```

- 置顶语义：首次置顶落 `pinned_at`；重复置顶不刷新（置顶顺序稳定）；取消置顶清空。
- 非成员 `403`；两字段均缺 `400`。
- 成功后向**本人全部设备**推 `conversation.updated`（含 `is_pinned/pinned_at/is_muted`），其他成员不感知。
- 免打扰生效面：在线设备前端不弹系统通知；服务端离线 Web Push 同样跳过。

### GET /api/v1/conversations/:id/draft

返回当前账号在该会话的草稿快照。响应的 `Cache-Control` 为 `private, no-store`。

```json
{
  "code": 0,
  "message": "ok",
  "data": { "member_id": "uuid", "revision": 3, "text": "下次发送", "cloud_allowed": true }
}
```

`member_id` 标记当前成员代次。群聊和双方均无已登记加密身份的单聊可保存云草稿。
仅本地的会话返回 `cloud_allowed: false` 和空正文。会话不存在或非成员返回 `404`。

### PUT /api/v1/conversations/:id/draft

按成员代次和预期版本保存草稿。保留普通输入的空格与换行，正文最多 4,000 个 Unicode 码点。

```json
{ "member_id": "uuid", "expected_revision": 3, "text": "下次发送", "mutation_id": "uuid" }
```

空文本清除草稿并推进版本。可选 `mutation_id` 随成功快照返回，以便设备识别自己的写入。
`409` 表示版本或成员代次已变更，客户端应重新读取快照。仅本地的会话拒绝云写入并返回 `403`。
保存或撤销云同步资格后，服务端向该账号的在线设备下发 `conversation.draft_updated`，
载荷为 `conversation_id`、`member_id`、`revision` 和 `cloud_allowed`，正文由本人重新读取。

### DELETE /api/v1/conversations/:id/messages

清空本人的聊天记录（v0.4 A7，member 维度，单聊/群聊通用）。无请求体，成功 `data` 为 `{}`。

- **软清空**：不删消息行，只把本人成员行的 `cleared_before_seq` 推进到会话当前 `last_seq`；
  拉历史（`GET /conversations/:id/messages`）与会话列表预览均过滤 `seq <= cleared_before_seq` 的消息。
- **对方无感**：其他成员的历史与预览完全不受影响；清空后新收发的消息本人正常可见。
- 同时把本人 `last_read_seq` 推进到同一水位：否则未读数仍会计入已被过滤、再也拉不回的旧消息
  （列表显示未读却点进去是空消息流）。清空后该会话 `unread_count` 归零、`last_message` 为空。
- 水位只前进：重复清空幂等，不会因并发回退。
- 非成员 `403`；会话不存在 `404`。
- 不发系统消息、不推 WS 帧（纯本地视图操作）。**多端注意**：本端清空后，该用户的其他在线设备
  不会收到任何通知，且前端 `loadHistory` 在本地缓存非空时直接 early-return，
  因此另一设备需**重连或重启**后才看到清空效果。

### PATCH /api/v1/conversations/:id/announcement

编辑群公告（v0.4 A7，`role ≥ 1` 管理员/群主）。

```json
// 请求（空串 = 清除公告）
{ "announcement": "本周五 10:00 发布评审" }

// 响应
{
  "code": 0,
  "message": "ok",
  "data": { "announcement": "本周五 10:00 发布评审", "announcement_updated_at": "2026-08-04T10:00:00+08:00" }
}
```

- 普通成员 `403`；非成员 `403`；非群聊 `400`；正文超 1000 字符 `400 announcement too long`。
- 空串（或纯空白）= 清除公告：库中 `announcement` 置 NULL，响应 `announcement` 为 `null`。
- 成功后在同一事务内落系统消息（`X 更新了群公告` / `X 清空了群公告`），全体在群成员收
  `message.receive`（`content.type="system"`）+ `conversation.updated`。
  该帧中 `announcement` **恒存在**：清除时为空串 `""`（不是省略），前端据此直接覆盖本地值即可。

### PUT /api/v1/conversations/:id/my-alias

设置本人在该群内的昵称（v0.4 A7，**任意成员**均可改自己的）。

```json
// 请求（空串 = 清除，署名回退用户本名）
{ "alias": "群里的我" }

// 响应（回显 trim 后的值，与库中一致）
{ "code": 0, "message": "ok", "data": { "alias": "群里的我" } }
```

- 上限 30 字符（按 rune 计），超限 `400 alias too long`；非成员 `403`。
- **仅群聊可设**：单聊调用返回 `400 not a group conversation`（历史署名的 COALESCE 投影
  不区分会话类型，单聊若能设 alias 会导致同一条消息历史显示 alias、实时显示本名）。
- 生效面：成员列表 `nickname`、历史消息 `sender_nickname`、实时 `message.receive` 的 `sender_nickname`
  统一按 `COALESCE(NULLIF(alias,''), nickname)` 取值。
- 空串清除时库中写 SQL NULL（与「从未设置」同一状态）。
- 不推 WS 帧：其他成员在下次拉成员列表/历史时看到新署名。

### 群角色管理（v0.2）

以下三操作**仅群主**可执行：

| 方法   | 路径                                       | 请求体                     | 成功响应 data                  |
| ------ | ------------------------------------------ | -------------------------- | ------------------------------ |
| POST   | `/api/v1/conversations/:id/admins`         | `{"user_id": "uuid"}`      | `{user_id, new_role: 1}`       |
| DELETE | `/api/v1/conversations/:id/admins/:userId` | —                          | `{user_id, new_role: 0}`       |
| POST   | `/api/v1/conversations/:id/owner-transfer` | `{"new_owner_id": "uuid"}` | `{old_owner_id, new_owner_id}` |

- 任命要求目标为普通成员（已是管理员 → `400 member is already an admin`；对群主 → `403`）。
- 免除要求目标为管理员（普通成员 → `400 member is not an admin`）。
- 转让在一个事务里：新群主 `role=2`、原群主降为 `role=1`（管理员，微信语义）；转给自己 → `400 cannot transfer ownership to yourself`。
- 成功后全员收系统消息（`Bob 被任命为管理员` / `Bob 被免除管理员` / `群主已由 A 转让至 B`）+ `conversation.role_changed` 帧（转让连发两帧：新群主 role=2、原群主 role=1）。

错误码：

- `400`：非群聊 / 群名空或超长 / 群主退群 / 邀请对象全部已在群 / 被邀请者非好友（`all members must be your friends`）
- `403`：非会话成员 / 角色权限不足（普通成员改名、踢平级或群主等）
- `404`：会话不存在（含已解散）/ 踢的目标不在群内

成功后的状态同步全部走 WS 帧（REST 响应仅回执，前端不做乐观更新）：

- 改名/邀请/踢人/退群：全体在群成员收 `message.receive`（`content.type="system"` 系统消息）+ `conversation.updated`
- 邀请：新成员额外收 `conversation.created`（新成员视角 DTO，`unread_count`=1）
- 被踢者收 `conversation.removed(reason="kicked")`；退群者本人多端收 `reason="left"`；解散时全员收 `reason="dissolved"`

### GET /api/v1/conversations/:id/messages

历史消息分页。两个游标**方向相反且互斥**：`before_seq` 向前翻历史（seq 降序返回，
前端反转为升序展示）、`after_seq` 向后补空洞（seq **升序**返回，断线重连后从本地水位往后补）。

| Query 参数   | 说明                                                            |
| ------------ | --------------------------------------------------------------- |
| `before_seq` | 取 `seq < before_seq` 的消息（降序）；`0`（默认）表示从最新开始 |
| `after_seq`  | 取 `seq > after_seq` 的消息（**升序**）；与 `before_seq` 互斥   |
| `limit`      | 页大小，默认 30，最大 100                                       |

两个游标同时给时按 `400` 拒绝（`before_seq and after_seq are mutually exclusive`），
**不静默取其一** —— 那会让调用方在错误的方向上翻页却毫无察觉。

`after_seq` 分支按「参数是否出现」判定而非「值是否大于 0」：客户端首次补齐时本地水位为 0，
会传 `after_seq=0`，此时必须走升序分支从头补。

可见性口径与 `before_seq` 路径**完全一致**（成员校验 + `deleted_at IS NULL` +
`seq > cleared_before_seq`，共用同一份查询构造）。注意两条路径都**不过滤 `status`**——
撤回消息要作为占位行返回给客户端（相册 `GET /media` 才过滤）。

游标等于最新 `seq` 时返回空数组 + `has_more=false`（不是错误），客户端据此停止补齐循环。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "messages": [
      {
        "id": "uuid",
        "conversation_id": "uuid",
        "sender_id": "uuid",
        "seq": 42,
        "message_type": 1,
        "content": "{\"text\":\"你好\"}",
        "status": 1,
        "reply_to_id": null,
        "client_msg_id": "c-xxx",
        "created_at": "2026-07-16T09:00:00+08:00",
        "sender_nickname": "Alice",
        "sender_avatar_url": null
      }
    ],
    "has_more": true
  }
}
```

- 非会话成员访问返回 `403`。
- `content` 是 JSONB 字符串；`message_type`：1=文本 2=图片 3=文件 4=语音 5=视频 6=系统 7=E2EE 密文 8=贴纸。

### GET /api/v1/conversations/:id/media

会话媒体相册：按消息类型聚合本会话的图片/文件/语音/视频/贴纸，seq 降序游标分页。
与历史消息**同一套可见性口径**（成员校验、撤回排除、本人清空水位），因此相册里
看得到的东西，`files/download-url` 一定签得出来。

| Query 参数   | 说明                                                                             |
| ------------ | -------------------------------------------------------------------------------- |
| `type`       | `all`（默认）\| `image` \| `file` \| `voice` \| `video` \| `sticker`；非法值 400 |
| `before_seq` | 取 `seq < before_seq` 的媒体；`0`（默认）表示从最新开始                          |
| `limit`      | 页大小，默认 30，最大 100                                                        |

`all` 展开为 `[2,3,4,5,8]`，**不含**文本(1)/系统(6)/E2EE(7)——前两者不是媒体，
E2EE 密文服务端无法解读其对象键。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "items": [
      {
        "message_id": "uuid",
        "seq": 42,
        "message_type": 5,
        "sender_nickname": "张伟",
        "created_at": "2026-09-02T10:00:00+08:00",
        "key": "files/2026/09/xxx.mp4",
        "thumb_key": "images/2026/09/yyy.jpg",
        "name": "demo.mp4",
        "size": 2048000,
        "duration": 15,
        "width": 1280,
        "height": 720
      }
    ],
    "has_more": true
  }
}
```

- 字段按类型填充，未用字段整个不下发（`omitempty`）：`thumb_key` 仅视频；
  `name` 见于文件/视频；`duration` 见于语音/视频；`width`/`height` 见于图片/视频/贴纸；
  `sticker_id` 仅贴纸。
- 非会话成员 `403`；`type` 非白名单 `400`。
- 不含表情回应聚合（相册是内容视图，不是消息列表）。

### POST /api/v1/messages/:id/recall

撤回消息：仅**发送者本人**、且在**发送后 2 分钟**（`RecallWindow`）内可撤回。
成功后消息 `status` 翻为已撤回、`content` 清空为 `{}`，并向会话全部成员推送 `message.recalled` 帧。

```json
// 请求：无 body，:id 为消息的服务端 UUID
// 响应
{ "code": 0, "message": "ok", "data": { "message": "recalled" } }
```

- 已撤回的消息重复调用视为**幂等成功**（返回 200，不重复推送 `message.recalled`）。
- `:id` 非合法 UUID 返回 `400`（`invalid message id`）。
- 消息不存在返回 `404`；非发送者本人返回 `403`（`only the sender can recall`）。
- 超出 2 分钟窗口返回 **`403`，body `code=4031`**（`recall window expired`）——前端据此行内提示「超过可撤回时间」。

### PATCH /api/v1/messages/:id

编辑消息正文：仅**发送者本人**、仅 **`message_type=text`**、仅 `status=normal`、
且在**发送后 5 分钟**（`EditWindow`）内、累计编辑**不超过 20 次**（`MaxEditCount`）。
成功后 `content.text` 替换为新文本、`edit_count+1`、`edited_at` 刷新，原文以新的一行落进
`message_edits`，并向会话全部成员推送 `message.edited` 帧。

编辑窗口刻意宽于撤回的 2 分钟：编辑不改变「对方已看到过什么」的事实，危害面小于撤回。

```json
// 请求
{ "text": "改后的正文" }

// 响应
{ "code": 0, "message": "ok", "data": { "edited_at": "2026-09-05T19:47:28.914103+08:00", "edit_count": 1 } }
```

- **仅纯文本可编辑**：媒体消息的 `content` 没有 caption 字段可改，且 `content->>'key'`
  是对象授权与 GC 的凭据；E2EE 服务端没有明文；system 不是用户产出。以上一律 `4004`。
- `text` 必填且去掉首尾空白后非空。正文上限为 4,000 个 Unicode 码点。
  超长编辑返回 HTTP 400、业务码 4004 和 `message: "TEXT_TOO_LONG"`；
  超长发送返回 WebSocket `error` 帧，包含 `code: 400`、相同错误标识及原 `client_msg_id`。
- 新文本与当前文本相同返回 `400`，body `code=4004`（`text unchanged`）。
  并发下 CAS 失败同样落到这里 —— 让调用方重试，而不是静默当成功。
- 消息不存在返回 `404`；非发送者本人返回 `403`（`only the sender can edit`）。
- 超出 5 分钟窗口返回 **`403`，body `code=4032`**（`edit window expired`，紧邻 recall 的 4031）。
- 累计编辑达 20 次返回 **`400`，body `code=4033`**（`edit limit exceeded`）。
- **编辑会重跑敏感词审核**：命中即置 `flagged=true` 进 admin 审核队列。不重跑的话
  「先发干净文本 → 编辑成敏感词」可完全绕过审核（admin 检索实时读 `content->>'text'`）。
  **反向不清标** —— 清 `flagged` 是 admin 的动作，用户不能靠再编辑自助洗白。
- 历史消息（`GET /conversations/:id/messages`）对编辑过的消息附 `edited_at` 与 `edit_count`
  （未编辑时 `edited_at` 省略、`edit_count` 为 0），前端据此显示「已编辑」角标。

### GET /api/v1/messages/:id/edits

取一条消息的全部版本（升序，末项为当前生效版本）。可见性口径与 `GET /conversations/:id/messages`
**完全一致**：会话成员校验 + `cleared_before_seq` 水位（本人清空记录后水位以下的消息历史同步失效，返回 `404`）。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "versions": [
      { "version": 1, "text": "原文", "edited_at": "2026-09-05T19:47:28.914103+08:00" },
      {
        "version": 2,
        "text": "改后",
        "edited_at": "2026-09-05T19:47:28.914103+08:00",
        "current": true
      }
    ]
  }
}
```

- **`edited_at` 的语义是「该版本**被替换掉**的时刻」**，不是它被写下的时刻。因此第 1 版的这个值
  等于第 2 版的生效时间；展示逐版本时间轴时**首版应改用消息的发送时间**（`messages.created_at`，
  本端点不下发，由前端从消息本身取）。逐行照搬会让首版显示成第二版的生效时间。
- 当前版本不在 `message_edits` 表里（历史表只存被替换掉的版本），由服务层按 `edit_count+1`
  在末尾追加并标 `current: true`。
- 单条历史行 `old_content` 解析失败时**跳过该行**而不使整个历史失败（同相册「跳过脏 content」的取舍）。
- 无分页：`MaxEditCount=20` 已是天然上限，一次全量返回。
- admin 取证入口：`GET /api/v1/admin/messages/:id/edits`，**跳过**成员与水位校验，其余投影一致。

### POST /api/v1/messages/:id/reactions

切换自己对消息的某个 emoji 回应（**toggle 语义**：有则删、无则加），推 `message.reaction` 帧给会话全员。

```json
// 请求
{ "emoji": "👍" }

// 响应（count 为该 emoji 操作后的总数，reacted 表示自己操作后的参与态）
{ "code": 0, "message": "ok", "data": { "emoji": "👍", "count": 2, "reacted": true } }
```

- `emoji`：trim 后非空且 ≤8 rune，否则 `400`（`invalid emoji`）。
- 消息不存在或**已撤回**返回 `404`；非会话成员返回 `403`。
- 表 `message_reactions`：`(message_id, user_id, emoji)` 联合唯一（一人一消息一 emoji 至多一条）。
- 历史消息（`GET /conversations/:id/messages`）每条附 `reactions: [{emoji, count, mine}]` 聚合
  （`mine` 相对请求者；无回应时字段省略）。前端不做乐观更新，统一由帧驱动。

### POST /api/v1/messages/:id/forward（v0.2）

一次转发一条消息到多个会话（最多 9 个）。操作者必须是**源会话**和**每个目标会话**的成员，否则拒绝。

```json
// 请求
{ "conversation_ids": ["uuid", "uuid"] }

// 响应（每个目标会话独立分配 seq；后端另行推 message.receive 帧给各会话全员）
{
  "code": 0,
  "message": "ok",
  "data": {
    "results": [
      { "conversation_id": "uuid", "message_id": "uuid", "seq": 42 },
      { "conversation_id": "uuid", "message_id": "uuid", "seq": 17 }
    ]
  }
}
```

- 源消息不存在或已撤回 → `404 message not found`；系统消息不可转发（同报 404）。
- 端到端加密消息不可转发 → `400 encrypted messages cannot be forwarded`（v0.4 H1）。密文是针对
  「本会话、本棘轮状态」加密的，复制到另一个会话后那边任何人（含转发者自己）都拿不到对应链密钥，
  只会渲染成一条永久「无法解密」；因此在服务层入口直接拒绝，不落任何行。
- `conversation_ids` 缺失/为空 → `400 no forward target`；超过 9 个 → `400 too many forward targets`。
- 操作者不在源会话 → `403 not a source conversation member`；不在某个目标会话 → `403 one or more target conversations are inaccessible`。
- 语义：新消息复制源 `message_type` + `content`（text/image/file/voice/sticker 都保留原字段），无 `client_msg_id`、无 `reply_to_id`、无 `mentions`。转发感由前端"从右键菜单进入"的交互隐式表达。
- 实时推送与落库解耦：服务端重建 WS `content` 载荷失败的类型（未来新增而忘补分支者）**跳过实时推送并告警**，
  不再退化成 `{"type":"text"}` 空气泡——落库仍是完整 content，对端刷新后可正常看到。
- 部分成功不做回滚：任一目标会话失败即立刻回错，已成功的目标已产生独立消息（转发本身是"广播"语义）。

### GET /api/v1/messages/search

消息全文搜索（全局 + 会话内）。基于 PostgreSQL `pg_trgm` GIN 索引：
`idx_messages_text_trgm`（`content->>'text'`，迁移 003）与 `idx_messages_name_trgm`
（`content->>'name'`，迁移 022），后者把检索范围扩展到图片/文件/视频的原始文件名。
只命中当前用户有权访问的会话，并遵循本人「清空聊天记录」水位：全局/会话内搜索及
`types` 筛选统一限制 `m.seq > cm.cleared_before_seq`，旧正文和旧文件名都不再命中，
其他成员的搜索不受影响；软删消息与已解散（软删）会话同样排除。IP 限流 20/40。

| Query 参数        | 说明                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `q`               | 搜索关键词，去除首尾空白后须非空，否则 `400 q is required`；无最低字数限制，支持单字、单个 emoji，`%` / `_` 按字面量匹配 |
| `conversation_id` | 选填，限定在该会话内搜索                                                                                                 |
| `types`           | 选填，逗号分隔的类型名：`text,image,file,voice,video,sticker`；空 = 不过滤                                               |
| `before`          | 选填，分页游标（RFC3339）                                                                                                |
| `limit`           | 每页条数，默认 20                                                                                                        |

单个汉字、英文字母或 emoji 均可检索；空白输入在客户端保留快捷动作，在接口返回 `400 q is required`。
短词不保证能由 trigram 索引缩小范围，可能沿时间/会话索引扫描候选记录；`limit` 限制返回条数，不限制扫描量。
2026-11-05 本机独立 PostgreSQL 测试库（5 万条消息、单个可见会话、每页 20 条）中，单字/双字中文、emoji 与字面量 `%` / `_` 的查询均值约 10–13ms，未命中查询约 24–27ms；这是当前样本的测量，不作为更大库或冷缓存的延迟保证。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "results": [
      {
        "message_id": "uuid",
        "conversation_id": "uuid",
        "conv_name": "产品研发群",
        "sender_nickname": "Alice",
        "excerpt": "…命中关键词的片段…",
        "created_at": "2026-10-20T10:00:00+08:00",
        "seq": 42,
        "message_type": 3,
        "file_name": "季度报表.xlsx",
        "object_key": "files/2026/10/<uuid>.xlsx"
      }
    ],
    "has_more": true
  }
}
```

- **`types` 未知类型名返回 `400`，不静默忽略**（`unknown message type: <name>`）——
  静默忽略会让前端以为筛选生效了，用户看到的是「筛了文件却还是混着文本」。
  `system` 与 `e2ee` 刻意不在白名单里：系统消息不是用户内容，E2EE 密文服务端读不了。
  对外用类型名而不是裸数字：数字是内部实现细节，写进 URL 就固化成了契约。
- `message_type`：1=文本 2=图片 3=文件 4=语音 5=视频 8=贴纸，前端据此分组与选图标。
- `file_name` / `object_key` 仅媒体消息返回（`omitempty`）：`file_name` 是原始文件名，
  `object_key` 供前端出缩略图（经 `files/download-url` 预签名）。
- LIKE 通配符（`%`/`_`）按字面量转义后参与匹配，`%` 不会被当成通配符扩大命中面。

### GET /api/v1/presence

返回**我的好友中当前在线的用户 ID**。登录/重连时拉一次做快照，之后靠 `presence` 帧增量维护。

```json
{ "code": 0, "message": "ok", "data": { "online_ids": ["uuid"] } }
```

- 在线 = 该用户在 Hub 中至少有 1 条 WebSocket 连接。多设备去重（首连触发 online、末连触发 offline）。
- 未来横向扩展换 Redis Pub/Sub 时接口不变，Hub 抽象已预留。

### GET /api/v1/users/:id

按用户 ID 查看**公开资料**（好友资料卡、群成员点击等入口）。仅返回对外可见字段，
不含邮箱等隐私信息。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "id": "uuid",
    "nickname": "Bob",
    "avatar_url": null,
    "short_id": 10002,
    "bio": null,
    "gender": 0
  }
}
```

- `gender`：0=未设置 1=男 2=女；`bio`（个性签名）可为 `null`。
- 用户不存在返回 `404`。

### GET /api/v1/conversations/:id/members

返回指定会话的成员列表，**群主排在首位**（服务端按 `role` 降序、加入时间升序排序）。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "members": [
      {
        "user_id": "uuid",
        "nickname": "Alice",
        "avatar_url": null,
        "role": 2,
        "alias": "群里的我"
      }
    ]
  }
}
```

- `role`：0=普通成员 1=管理员 2=群主。
- `nickname`（v0.4 A7）：**展示名**——群内设置了群昵称时为 alias 覆盖值，否则为用户本名。
- `alias`（v0.4 A7）：该成员的原始群昵称值，供「编辑我的群昵称」回填输入框。
  未设置或已清除时库中为 NULL，该字段**整个不出现**在 JSON 中（`omitempty`），而非 `null` 或 `""`。
- 非会话成员访问返回 `403`。

### PUT /api/v1/users/me

修改当前登录用户的资料（昵称 / 头像 / 个性签名 / 性别），落库持久化。
成功后返回**完整的用户对象**（含更新后的字段），前端据此刷新本地登录态。
昵称或头像保存成功后，另向本人所有在线设备、有效好友及未解散共同会话的现有成员
推送 `user.profile_updated`，只含公开的 `id/nickname/avatar_url`，不包含邮箱、令牌或权限。
客户端按用户 ID 更新本人、联系人、单聊投影和消息头像；群内消息署名仍保留群昵称。
既有好友、申请、单聊列表和公开资料请求共用当前头像投影：请求开始之后收到的资料更新
优先于该请求的迟到响应；先前的推送则可由后来发起并成功取得的 HTTP 资料替换。
换登录会话后，旧连接推送和旧请求响应均不能写入新会话；不新增轮询或额外请求。

```json
// 请求（字段均选填，仅更新传入项）
// nickname 1~50 字，bio ≤500 字，avatar_url 为合法 URL 或空串（清空），gender ∈ {0,1,2}
{ "nickname": "Alice", "avatar_url": "", "bio": "介绍一下自己…", "gender": 1 }

// 响应
{
  "code": 0,
  "message": "ok",
  "data": {
    "id": "uuid",
    "short_id": 10001,
    "nickname": "Alice",
    "bio": "介绍一下自己…",
    "gender": 1,
    "status": 1,
    "created_at": "2026-07-16T14:35:21+08:00",
    "updated_at": "2026-07-17T20:31:26+08:00"
  }
}
```

- `gender`：0=未设置 1=男 2=女。
- 参数校验失败（如昵称超长）返回 `400`。

### GET /api/v1/users/search?q=…

精确搜索用户（好友添加入口，不做模糊匹配防扫号）。`q` 按格式路由：
含 `@` → 邮箱；纯数字 → 元聊号（short_id）。
手机号路由已随迁移 021 移除。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "user": { "id": "uuid", "nickname": "Bob", "avatar_url": null, "short_id": 10002 },
    "relation": "friend"
  }
}
```

- `relation`：`none`（可发申请）/ `friend` / `pending_out`（我已申请）/ `pending_in`（对方申请了我）/ `self`。
- 未找到返回 `404`。

### POST /api/v1/contacts/requests

发好友申请。已是好友返回 `409`；对自己发返回 `400`；重复申请（pending/被拒后）UPSERT 重置为 pending 并更新验证消息。

```json
// 请求
{ "target_id": "uuid", "message": "我是 Alice，加个好友" } // message 选填，≤200 字
```

成功后向目标用户在线设备推 WS `contact.request` 帧。

### GET /api/v1/contacts/requests

我相关的申请列表（双向），按 `updated_at` 降序。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "requests": [
      {
        "id": "uuid",
        "direction": "in",
        "status": 0,
        "message": "我是 Carol",
        "requester": { "id": "uuid", "nickname": "Carol", "avatar_url": null, "short_id": 10003 },
        "target": { "id": "uuid", "nickname": "Alice", "avatar_url": null, "short_id": 10001 },
        "updated_at": "2026-07-16T10:00:00+08:00"
      }
    ]
  }
}
```

- `direction`：`in` 收到的 / `out` 我发出的；`status`：0=待处理 1=已同意 2=已拒绝。

### POST /api/v1/contacts/requests/:id/accept

同意申请（仅 target 可调，否则 `403`）。**原子事务**：翻转申请状态（`WHERE status=pending` 守卫并发）→ 双向写 `contacts`（UPSERT，复活软删）→ get-or-create 单聊会话 → 以同意方身份插入打招呼消息。幂等：已同意的申请重复 accept 返回既有会话、不再发消息。

```json
// 响应
{ "code": 0, "message": "ok", "data": { "conversation_id": "uuid" } }
```

成功后：向申请方推 `contact.accepted`；向双方推打招呼消息的 `message.receive`。

### POST /api/v1/contacts/requests/:id/reject

拒绝申请（仅 target 可调）。非 pending 状态返回 `409`。

### GET /api/v1/contacts

好友列表（含好友的单聊会话 ID，点好友直接进会话）。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "friends": [
      {
        "user_id": "uuid",
        "nickname": "Bob",
        "avatar_url": null,
        "short_id": 10002,
        "conversation_id": "uuid"
      }
    ]
  }
}
```

- `conversation_id` 为双方共同所在、恰好 2 人的 private 会话（accept 事务保证"好友必有会话"，`null` 仅容忍脏数据）。

### DELETE /api/v1/contacts/:id

删除好友（`:id` 为好友的用户 UUID）。**双向软删** `contacts` 两行，幂等（已非好友仍返回 `204`）。单聊会话与历史消息保留（重新加好友可继续对话）。

- 成功：`204 No Content`。
- 副作用：向**双方**所有在线设备推送 `friend.removed` 帧（见 WS 帧表），前端据此移除好友 + 隐藏关联单聊会话。
- `400`：`:id` 非法或试图删除自己。

### GET /api/v1/blocks

黑名单列表（含目标用户资料，按拉黑时间倒序；目标已注销的条目自动跳过）。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "items": [
      {
        "target_id": "uuid",
        "nickname": "Bob",
        "avatar_url": null,
        "short_id": 10002,
        "created_at": 1753150000000
      }
    ]
  }
}
```

### POST /api/v1/blocks

拉黑用户。body `{"target_id": "uuid"}`。幂等（重复拉黑返回 `200`）。

- 效果：**单聊消息双向拦截**——任一方拉黑另一方后，双方互发单聊消息都会被拒（`error` 帧 `code=403, message=BLOCKED`）；先解除拉黑才能恢复。群聊消息不受成员间拉黑影响。
- `400`：拉黑自己；`404`：目标用户不存在。
- 拉黑**不**解除好友关系、**不**推送任何 WS 帧（纯个人视角数据）。

### DELETE /api/v1/blocks/:targetId

解除拉黑（`:targetId` 为被拉黑用户 UUID）。幂等，成功 `204 No Content`。

### POST /api/v1/files/upload-url

签发**预签名上传 URL**，客户端凭此 PUT 直传对象存储（MinIO / S3 兼容），服务端不中转文件字节。
校验通过后返回 `upload_url`（15 分钟有效）与 `object_key`（后续 `message.send` / 下载凭此）。

```json
// 请求
// content_type 须在白名单内（image/jpeg|png|gif|webp、video/mp4|webm|quicktime、
// application/pdf|msword|docx、text/plain）；
// size 为字节数，超上限（默认 100MB）回 4002
{ "filename": "photo.png", "content_type": "image/png", "size": 20480 }

// 响应
{
  "code": 0,
  "message": "ok",
  "data": {
    "upload_url": "http://localhost:9000/yuanchat/images/2026/07/<uuid>-<uploader_uuid>.png?X-Amz-...",
    "object_key": "images/2026/07/<uuid>-<uploader_uuid>.png",
    "expires_in": 900
  }
}
```

- Query `category`：显式 `images` / `avatars` / `files`；缺省按 `content_type` 推断（`image/*` → images，其余含 `video/*` → files）。
- **头像专用**：`?category=avatars` 时对象落在 `avatars/` 前缀（匿名公共读），响应额外返回
  `public_url`（形如 `http://<endpoint>/<bucket>/avatars/…`），前端直接存库，**无需再签下载**。
- `object_key` 由类别、年月、随机标识和小写扩展名组成。新 `images/` 对象的随机 UUID 后附签发票据的账号 UUID。客户端将对象键视为不透明标识，历史键继续按既有权限读取。
- 录音上传支持 `audio/webm`、`audio/mp4`、`audio/ogg` 容器；客户端去除 MIME 的 codec 参数、去除首尾空白并转小写，申请票据和 PUT 的 `Content-Type` 使用同一值。原始 Blob 和待发草稿保留实际 MIME，MP4 录音使用 `.m4a` 扩展名。白名单仍精确匹配，其他音频类型及未规范化的参数值会被拒绝；此接口不做转码。
- 错误码：类型非白名单（含空串）→ **`400 code=4001`**（`unsupported file type`）；
  超大 → **`400 code=4002`**（`file too large`）；文件名扩展名脏（含空格/缺失/非小写字母数字，
  会生成下载正则拒收的键）→ **`400 code=4001`**（`invalid file extension`，提前拦截避免对象永久取不回）；
  MinIO 不可达 → **`503`**（`object storage unavailable`）。

### GET /api/v1/files/download-url

换取对象的**预签名下载 GET URL**（2 小时有效），用于私有对象（图片消息等）的受控读取。

```json
// GET /api/v1/files/download-url?key=images/2026/07/<uuid>.png
// 响应
{
  "code": 0,
  "message": "ok",
  "data": {
    "url": "http://localhost:9000/yuanchat/images/2026/07/<uuid>.png?X-Amz-...",
    "expires_in": 7200
  }
}
```

- `key` 必须匹配正则 `^(images|avatars|files)/[0-9]{4}/[0-9]{2}/[0-9a-f-]+\.[a-z0-9]+$`，
  拦截任意 key 探测（越权拉取未授权对象）；不匹配 → `400`（`invalid object key`）。
- MinIO 不可达 → `503`。前端对同一 key 的下载 URL 做进程内缓存（提前 5 分钟过期重取），
  避免同图在消息流反复渲染时重复签名。

#### 对象级读授权（v0.4 H1）

`avatars/` 前缀直接放行（桶策略本就是匿名公共读，签与不签都能取）；**其余前缀逐个校验归属**，
命中任一条即放行，否则 `403`（`object not accessible`）：

1. 该 key 出现在某条**未撤回且未软删**消息的 `content.key` **或 `content.thumb_key`** 里
   （后者是视频消息的缩略图，K6 起），会话未解散（软删），且请求者是该会话成员，
   且该消息未被请求者自己的「清空聊天记录」水位过滤；
2. 该 key 属于请求者的**收藏贴纸**，或属于一个**当前可用的表情包**：包未下架
   （`taken_down=false`）、未被敏感词打标（`flagged=false`），且为官方包
   （`is_official=true`，无需添加即可用）或发送者已添加的包。

由此得到的语义与副作用：

- **撤回即撤销**：撤回把 `content` 置 `{}`，key（含视频 `thumb_key`）随之从判定中消失，此后签不出新 URL。
- **清空即对本人撤销**：本人水位推进后本人失效，其他成员不受影响。
- **软删即停止重新签名**：删除消息或解散会话后，该引用不能再取得新 URL；其他有效引用仍独立判定。
- **退群/被踢即失效**：不再是会话成员 → 该会话的媒体一律签不出（本地已缓存的图不受影响）。
- 已签发的 URL **无法追回**，因此 TTL 从 24h 收到 **2h**——TTL 就是撤销的最坏延迟。
- 授权判定失败（查库出错）→ `500`；服务端漏接线（未注入 ACL）→ `500` 而非放行（fail closed）。
- 403 与"对象不存在"共用同一响应，不泄漏某个 key 是否存在。
- 客户端无需改动：所有 presign 都发生在消息已落库之后（发送中用本地 blob 预览）；
  取不到时 `MessageImage`/`StickerImage` 显示可点击重试的错误占位。

> **预签名读权限取舍**：图片消息为**私有**对象，每次浏览都要 `download-url` 换一次性预签名 GET
> （带 `X-Amz-*` 签名参数、有 TTL、且经上述归属校验），杜绝越权直取；头像落在 `avatars/` **公共读**前缀
> （桶策略开放匿名 `s3:GetObject`），用永久 `public_url` 直接展示、免签名——头像本就随处曝光，
> 换取零签名开销与可长期缓存。
>
> **对象字节的回收**独立于本授权模型：业务路径从不删对象（撤回只清 content、清空只推水位、
> 删贴纸只删表行），由离线作业 `go run ./cmd/gc` 回收「宽限期外且无人引用」的对象。
> `releases/` 是发布流程管理的分发命名空间，聊天 GC 始终跳过（包括显式 `-prefix releases/`）：
> 安装包、`latest.json`、签名、DMG 与 Web 归档无须逐一登记引用；历史版本由发布流程清理。
> 普通上传类别白名单不含此命名空间。其他前缀下的 `app_releases.object_key` 仍计入引用：
> 草稿、已发布、回滚版本只要仍登记都保留安装包，
> 避免回滚后再次发布时对象已被回收。见 `docs/DEVELOPMENT.md` 的「对象存储 GC」。

### GET /api/v1/sticker-packs（v0.4 H1）

返回**表情包列表**（商城上线后为**官方包 + 当前用户已添加的包**）及各包全部贴纸
（一次性下发，避免逐包再请求）。个人收藏不在本端点，走 `GET /api/v1/stickers/mine`。

不传 `limit` 时返回全量，`next_cursor` 为 `null`。新分页按
`sort ASC, created_at ASC, id ASC` 排序，`limit` 上限 50。调用方把上一页的
`next_cursor` 原样传入 `?cursor=...&limit=...`，无需解析；无下一页为 `null`。
已开始翻页的 RFC3339 时间游标继续沿用旧排序和游标格式。非法游标返回 `400`。

每个贴纸携带 `object_key`，前端用 `POST /api/v1/files/download-url` 换预签名 GET 渲染
（同 key 的下载 URL 在前端有进程内缓存，见上文）。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "packs": [
      {
        "pack": {
          "id": "uuid",
          "name": "YuanChat 官方表情",
          "is_official": true,
          "sort": 0,
          "created_at": "2026-08-09T10:00:00+08:00"
        },
        // 分页模式下响应额外含 "next_cursor"（全量模式为 null）
        "stickers": [
          {
            "id": "uuid",
            "pack_id": "uuid",
            "object_key": "images/2026/08/<uuid>.png",
            "width": 96,
            "height": 96,
            "content_hash": "<hex-sha256>",
            "created_at": "2026-08-09T10:00:00+08:00"
          }
        ]
      }
    ]
  }
}
```

> 注意响应形状是 `packs[].pack` + `packs[].stickers` 两层，**不是**把 stickers 平铺进 pack 对象。
> 官方包贴纸 `owner_id` 为 `null`、`pack_id` 非空；个人收藏反之（两者互斥）。

### GET /api/v1/stickers/mine（v0.4 H1）

返回当前用户的**个人收藏贴纸**（`owner_id = 自己`），最新在前（`created_at DESC`）。
无收藏时 `stickers` 为空数组 `[]`（**不是 `null`**，服务端显式保证）：客户端把
「该字段不是数组」视为响应损坏并抛错走错误态 + 重试，真实空列表不能撞进那条路径。
`GET /api/v1/sticker-packs` 的 `packs` 同此约定。

支持 `?before=<上一页 next_cursor>&limit=<n>`，按 `created_at DESC, id DESC` 翻页。
页大小默认与上限均为 500，保持现有全量读取习惯。主动使用较小页时，
`has_more=true` 表示应原样传回 `next_cursor`。没有后续页时游标为 `null`。
已开始翻页的 RFC3339 时间游标保持兼容。非法游标返回 `400`。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "stickers": [
      {
        "id": "uuid",
        "owner_id": "uuid",
        "object_key": "images/2026/08/<uuid>.png",
        "width": 96,
        "height": 96,
        "content_hash": "<hex-sha256>",
        "created_at": "2026-08-09T10:00:00+08:00"
      }
    ],
    "has_more": false,
    "next_cursor": null
  }
}
```

### POST /api/v1/stickers（v0.4 H1）

**收藏贴纸**：把一个**已上传的图片对象**登记为个人贴纸，不做二次上传。当前前端入口是
「图片消息 → 右键 → 添加到表情」，直接复用该图片消息已有的 `object_key`；若要收藏新图，
先走常规图片上传（`POST /api/v1/files/upload-url` → 直传 MinIO）拿到 `images/` 下的 key 再调本端点。

从 ZIP 批量收藏时，客户端本地逐项校验并使用同一上传与登记流程。商城批量导入使用
既有发布接口的上传来源，确认发布前仅在客户端处理 ZIP。贴纸 DIY 输出透明 PNG，也走此收藏入口。
收藏登记接受本人新上传的图片，或通过已有引用获准读取的图片。无权登记返回 `403`。

客户端需自算内容 SHA-256（浏览器 `crypto.subtle.digest`，Chrome 74+ 原生支持；Node 22+ 亦有）。
服务端按唯一约束 `(owner_id, content_hash)` 幂等去重：同一用户重复收藏同一内容返回**既有行**，
不新增；不同用户各自独立（Postgres 唯一约束视 NULL 互不相等，故官方包 `owner_id=NULL` 的多行不受影响）。

```json
// 请求（四个字段全部必填）
{
  "object_key": "images/2026/08/<uuid>.png",
  "width": 96,
  "height": 96,
  "content_hash": "<hex-sha256>"
}

// 响应（200 OK，首次创建与去重命中同为 200）
{
  "code": 0,
  "message": "ok",
  "data": {
    "id": "uuid",
    "object_key": "images/2026/08/<uuid>.png",
    "width": 96,
    "height": 96
  }
}
```

- 缺任一字段（`width`/`height` 传 `0` 亦视为缺失，gin `binding:"required"` 语义）→ `400`。
- `object_key` 必须匹配 `^images/[0-9]{4}/[0-9]{2}/[0-9a-f-]+\.[a-z0-9]+$` 且长度 ≤ 255，
  否则 `400`（`invalid object key`）。这是数据卫生 + 列宽约束；真正拦截路径穿越的是
  `POST /files/download-url` 的同类锚定正则（贴纸表不是预签名的信任来源）。
- `content_hash` 必须匹配 `^[0-9a-f]{64}$`（小写十六进制 SHA-256），
  否则 `400`（`invalid content hash`）。
- `width`/`height` 须为正且 ≤ 4096，否则 `400`（`invalid sticker dimensions`）。
- `object_key` 指向的对象必须真实存在于存储中，否则 `404`
  （`sticker object does not exist`）——重试无意义，前端据此提示"图片已失效"。
  MinIO 不可达时该校验降级跳过。
- 单用户收藏上限 500，超限 `409`（`too many favorited stickers`）。
  已达上限时**重复收藏已有内容**仍返回 `200`（幂等，不新增行）。
- 并发重复收藏（同 `owner_id` + `content_hash`）返回 `200` 与既有行，不再是 `500`。

### DELETE /api/v1/stickers/:id（v0.4 H1）

删除**自己的**收藏贴纸。官方包贴纸（`owner_id=NULL`）不可删。
删除后对应 MinIO 对象**不删除**（对象存储开销可忽略；且该 key 可能仍被历史图片消息引用）。

```json
// DELETE /api/v1/stickers/<uuid>
// 响应（200 OK）
{ "code": 0, "message": "ok", "data": { "message": "removed" } }
```

- `id` 非合法 UUID → `400`（`invalid sticker id`）。
- 贴纸不存在 → `404`；存在但非本人（含官方包贴纸）→ `403`（`not the sticker owner`）。

### 表情商城与投稿发布（v0.4 H1b）

`sticker_packs` 自 H1b 起新增 `owner_id`（发布者，注销置 NULL——**有意偏离** CASCADE 惯例：
已添加该包的用户不因发布者注销而丢失）、`is_public`、`flagged`（包名敏感词命中打标，
不阻塞发布，同 `messages.flagged` 范式）、`taken_down`（管理员下架标记，商城不再展示、
已添加者保留）四列；新表 `user_sticker_packs(user_id, pack_id, sort, created_at)` 是
**关系表非快照**（发布者编辑包内容对所有已添加者实时生效）。迁移号 015。

`GET /sticker-packs`（H1 端点）语义扩展为「**官方包 + 已添加的包**」，响应结构不变——
表情选择器按页加载官方与已添加的包，续页失败时保留已展示页，可重试同一游标。
官方包与发布包贴纸行 `owner_id` 均可为 `NULL`。分页与兼容行为见上文端点说明。

#### 商城浏览

| 方法   | 路径                                          | 说明                                                                                                                     |
| ------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/api/v1/sticker-packs/market?cursor=&limit=` | 商城列表，按 `created_at DESC, id DESC` 分页，原样传入上一页 `next_cursor`，旧 RFC3339 游标保持兼容，每页默认/上限 20/50 |
| GET    | `/api/v1/sticker-packs/:id`                   | 包详情（含 `owner_name`、`is_owner`、`first_sticker_key`、全部贴纸、`added`）；下架包仅对已添加者保留可见                |
| POST   | `/api/v1/sticker-packs/:id/add`               | 添加到我的列表（幂等，`UNIQUE(user_id, pack_id)`）；下架/未公开包按 404 拒绝                                             |
| DELETE | `/api/v1/sticker-packs/:id/add`               | 从我的列表移除（不影响包本身）                                                                                           |

商城列表项形状（`added` 为当前用户是否已添加，批量查询防 N+1）：

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "packs": [
      {
        "id": "uuid",
        "name": "包名",
        "cover_url": "http://<minio>/yuanchat/sticker-covers/… | null",
        "first_sticker_key": "images/2026/08/<uuid>.png | null",
        "owner_name": "Alice | null（官方或已注销）",
        "is_official": false,
        "sticker_count": 8,
        "added": false,
        "created_at": "2026-08-30T16:31:57+08:00"
      }
    ],
    "next_cursor": "2026-08-30T16:31:57.907293+08:00 | null"
  }
}
```

`first_sticker_key` 为包内最早一张贴纸的对象键，封面缺失时前端回退展示它
（`cover_url` 走 `sticker-covers/` 公共读直链，贴纸本体仍走预签名）。

#### 投稿发布与管理

| 方法   | 路径                                            | 说明                                                                 |
| ------ | ----------------------------------------------- | -------------------------------------------------------------------- |
| POST   | `/api/v1/sticker-packs`                         | 发布（`is_public=true` 一步公开，无草稿态）：包 + 全部贴纸同事务创建 |
| PATCH  | `/api/v1/sticker-packs/:id`                     | 改名 / 换封面（仅发布者；改名过敏感词）                              |
| POST   | `/api/v1/sticker-packs/:id/stickers`            | 追加一张贴纸（仅发布者；单包上限 500，超限 `409`）                   |
| DELETE | `/api/v1/sticker-packs/:id/stickers/:stickerId` | 从包移除一张贴纸（仅发布者；允许空包）                               |
| GET    | `/api/v1/sticker-packs/mine`                    | 我发布的包（`is_owner` 恒 true，带 `sticker_count`）                 |
| DELETE | `/api/v1/sticker-packs/:id`                     | 删除我发布的包（级联清理贴纸与添加关系，已添加者同步失去）           |

发布请求体（`collection` 从本人收藏**复制**新行、`object_key` 复用同一 MinIO 对象；
`upload` 为直传新图）：

```json
{
  "name": "包名（≤64 字）",
  "cover_object_key": "sticker-covers/2026/08/<uuid>.png",
  "sticker_sources": [
    { "source": "collection", "sticker_id": "uuid" },
    {
      "source": "upload",
      "object_key": "images/2026/08/<uuid>-<uploader_uuid>.png",
      "width": 96,
      "height": 96,
      "content_hash": "<hex>"
    }
  ]
}
```

- 贴纸来源为空 → `400`；封面 key 非 `sticker-covers/` 前缀 → `400`；
  贴纸 `object_key` 非 `images/` 前缀 → `400`。
- `upload` 来源须使用发布账号取得的图片上传票据，其他来源的对象键返回 `403`。旧收藏素材可通过 `collection` 发布。
- **每用户发布包上限 20**（硬编码常量），超限返回 `400` 且业务码 **`4003`**
  （`publish limit exceeded`；沿用 file.go 4001/4002 惯例，前端按 code 识别）。
- 包名非合法（空/超长）→ `400`；命中敏感词不拒绝，落 `flagged=true` 进 admin 审核队列。
- 非发布者操作他人包 → `403`；包不存在 → `404`；下架/未公开包按 `404` 返回（不区分状态）。
- 发布成功返回与详情一致的形状（`added=false`、`is_owner=true`）。

#### 举报与治理

- `POST /api/v1/reports` 的 `target_type` 白名单扩展 `sticker_pack`。
- 管理端（JWT + `role=admin`，写操作留审计日志）新增三端点：
  - `GET /api/v1/admin/sticker-packs?q=&flagged=true`——表情包检索（`flagged=true` 只看审核队列）；
  - `POST /api/v1/admin/sticker-packs/:id/takedown`——直接下架（`taken_down=true`，软下架非硬删）；
  - `DELETE /api/v1/admin/sticker-packs/:id/flag`——清除敏感词标记（审核通过）。
- 举报处置选「删除」时对 `sticker_pack` 目标执行下架（原 `admin_service` 只会删消息）；
  `target_type=user` 且选「删除」时复用 `POST /admin/users/:id/ban` 封禁（自封禁 → `400`，
  目标不存在 → `404`），账号封禁踢下线语义同既有 ban 端点。
- 目标为 user 的举报处置时，若目标是举报人上下文之外的管理员本人 → `400`（`cannot ban yourself`）。

#### 管理端治理端点（审核补漏 / 运营概览）

以下端点均挂在 `/api/v1/admin` 组（JWT + `role=admin` 双重校验）下；除标注外，
写操作写审计日志，读操作不写。响应统一信封 `{code, message, data}`；分页端点
data 为数组本体，分页字段平级在外：`{code, message, data, total, page, size}`
（`page` 从 1 起，`size` 上限 100）。

**用户 / 消息**

- `POST /api/v1/admin/users/:id/reset-avatar` — 重置用户头像：`avatar_url` 置空，
  前端回退默认头像；旧头像对象由 GC 通道回收，不立即删除。响应 `{"reset": true}`。
  用户不存在 → `404`。审计 action=`reset_avatar`。
- `GET /api/v1/admin/messages/:id/media` — 消息媒体预签名下载 URL（管理端专用读通道，
  授权完全由路由层的 JWT + RequireAdmin 承担，不依赖举报人上下文）。响应
  `{"url", "expires_in": 600, "message_type", "object_key", "file_name?", "width?", "height?", "duration?", "thumb_url?"}`。
  视频封面可选，封面不可用时仍返回视频地址。附件使用带下载文件名的地址。
  消息不存在 → `404`；该类型无可预览媒体（text / system / e2ee / 坏数据）→ `404`
  （`message has no media object`）；对象存储不可用 → `503`。只读，不写审计。

**UGC 审核队列（flagged_ugc：昵称 / bio / 个人状态文本 / 群名 / 群公告 / 朋友圈动态与评论命中敏感词，内容照常落库不阻塞）**

- `GET /api/v1/admin/flagged-ugc?type=&handled=&page=&size=` — 分页检索命中记录。
  `type` ∈ `nickname|bio|status|group_name|announcement|moment_post|moment_comment`（缺省全部）；
  `handled` 三态：缺省 / `false`=待处理、`true`=已处置、`all`=全部。只读。
  记录含 `target_id`：命中内容所在那一行的主键。资料与群属性类改的是 users / conversations
  上的一个字段，靠 `user_id` / `conversation_id` 即可定位；朋友圈动态与评论各自成行，
  同一个人可以有很多条，必须靠 `target_id` 才知道处置哪条。
- `POST /api/v1/admin/flagged-ugc/:id/reset` — 按类型处置并关闭记录：
  nickname → 重置为默认昵称「用户{短号}」；bio / 群名 → 清空；公告 → 清空。
  status → 仅清除仍与命中记录一致的 `status_text`，保留表情与有效期。用户已改文或已删除时
  只关闭记录。`reset_status` 审计的 detail 包含 `record_id` 与 `applied`，与记录关闭和文本清除同事务提交。
  个人状态的重复处置为成功且不新增审计，记录不存在返回 `404`。
  moment_post / moment_comment → **删除那一条**（朋友圈没有「默认值」可退回，整条就是
  命中内容；软删走与 `DELETE /admin/moments/:id` 同一条路径，审计 action 也同为
  `delete_moment_post` / `delete_moment_comment`）。作者已自删时记录照常收尾，
  不留一条永远处置不掉的待办。其余类型审计 detail 带原内容与命中词。
  其余类型的记录不存在或已处置时返回 `404`。
- `DELETE /api/v1/admin/flagged-ugc/:id` — 放行（审核通过，内容维持原样），
  记录置 `handled_at`，幂等（并发重复处置不重复记审计）。响应 `{"dismissed": true}`；
  不存在 → `404`。审计 action=`clear_ugc_flag`。

**表情包治理（补全）**

- `POST /api/v1/admin/sticker-packs/:id/untakedown` — 恢复上架（清 `taken_down`，
  商城重新展示）。响应 `{"taken_down": false}`；不存在 → `404`。审计 action=`untake_down_sticker_pack`。
- `POST /api/v1/admin/sticker-packs/:id/official` — 设置官方标识，请求体
  `{"is_official": bool}`（显式目标值，`binding:"required"`，缺省 → `400`）。
  响应 `{"is_official": <目标值>}`；不存在 → `404`。审计 action=`set_sticker_pack_official`。
  官方标识 / 下架 / 打标对用户侧的口径：未下架、未打标且（官方或已添加）的包内贴纸才可发送；
  下架或打标的包对未添加者按 `404` 隐藏，已添加者保留。

**运营概览（全部只读，不写审计）**

- `GET /api/v1/admin/stats` — 聚合指标快照：
  `{"users": {total, banned, new_today, new_week}, "conversations": {total},
"messages": {total, today, by_type}, "moderation": {pending_reports, flagged_messages,
pending_ugc, taken_down_packs, flagged_packs}, "growth": {friend_requests_today,
friend_requests_week, otp_today, otp_week}, "runtime": {online_connections}}`。
  计数口径：消息只统计未删除；「今日」按服务器本地时区零点；OTP 按
  `verification_codes` 审计表行数；`online_connections` 为本实例 WS 连接数
  （多实例部署下需自行聚合）。
- `GET /api/v1/admin/stats/timeseries?days=N` — 按天时间序列（`days` 取 7–90，
  越界返 `400`，缺省 30）：
  `{"days": 30, "points": [{"date": "2026-10-03", "messages", "new_users",
"new_conversations"}]}`，最旧在前、按天连续（无数据的天补 0）。
  **时区口径**：窗口上下界由服务端按**本地时区零点**算好后作为参数下传，
  分桶走 `floor(extract(epoch from (created_at - $start)) / 86400)`，
  不依赖 PostgreSQL 的 `CURRENT_DATE`/`DATE_TRUNC`（那两者按 UTC 算，
  在 UTC+8 会把当日记录错位进前一天的桶）。`date` 字段同样由服务端格式化。
- `GET /api/v1/admin/storage-stats` — 按对象类别的存储占用（DB 聚合口径，与 GC 视角一致）：
  `{"categories": [{"category", "object_count", "total_bytes"}]}`，类别 =
  `avatar` / `sticker` / `sticker_cover`（字节未知，`total_bytes=null`）与
  `message_image` / `message_file` / `message_voice`（未删除消息按类型计数，
  对 content.size 求和，非数字脏数据按 0 计入）。
- `GET /api/v1/admin/push-subscriptions?page=&size=` — 分页列出 Web Push 订阅
  （最新在前，附 `user_nickname`，LEFT JOIN 软删用户不剔除）。

**更新分发（Releases，自建 OTA 的管理面）**

登记 → publish → 对外端点即刻可查（见「三点六、更新分发」）；写操作写审计日志；
同一 `(platform, arch, version, channel)` 重复登记返回 `409`（库上唯一索引兜底）。

- `GET /api/v1/admin/releases?platform=&channel=&status=&page=&size=` — 分页检索
  版本记录。`status` ∈ `draft|published|rolled_back`。只读，不写审计。
- `POST /api/v1/admin/releases` — 登记新版本（`status=draft`）：body 含
  `platform/arch/version/channel?/notes/object_key/signature?/sha256?/size/min_version?/mandatory?/rollout?`。
  `version` 与非空 `min_version` 必须是合法 SemVer（兼容短版本与 `v` 前缀），非法返回
  `400` 且不落库；重复登记 → `409`。审计 action=`create_release`。
- `PATCH /api/v1/admin/releases/:id` — 调整 `rollout`（0-100 灰度，0 = 暂停下发）/
  `mandatory` / `notes`。平台/架构/版本号/对象键刻意不可改（改它们等于换一条记录，
  该走「新建 + 回滚旧的」）。审计 action=`update_release`。
- `POST /api/v1/admin/releases/:id/publish` — 发布：`status → published` 并写
  `published_at`，对外检查端点即刻按灰度百分比放行。审计 action=`publish_release`。
- `POST /api/v1/admin/releases/:id/rollback` — 回滚：`status → rolled_back`，
  对外更新端点即刻停止下发该记录；若还有此前已发布的基础版本，则重新按客户端版本和
  灰度判断，否则 `204`。已下载到本地的安装包不受影响。审计 action=`rollback_release`。

管理后台 `apps/admin` 有对应「Releases」页面。签名私钥不入库也不进管理端进程——
管理端只做登记与状态流转，`signature` 字段存 release 流水线产出的 minisign `.sig` 文本。
桌面更新需要基础记录及同版本的安装器变体，登记约定见「三点六」；先发布变体，最后发布
基础记录，可避免向旧客户端开放尚未齐备的格式清单。

#### 对象存储

上传类别新增 **`sticker-covers/`**（`POST /files/upload-url?category=sticker-covers`）：
匿名公共读（桶策略独立 Statement，同 `avatars/` 模式），upload-url 响应带 `public_url`
直链，无需预签名下载。贴纸本体仍走 `images/`（私有 + 预签名）。
对象级 ACL / GC（`ReferencedKeys`）已把 `sticker_packs.cover_url` 计入引用，
离线 `cmd/gc` 不会把封面判为孤儿。

## 三、WebSocket 协议

- 地址：`ws://<host>:8081/ws?token=<access_token>`（生产 `wss://`）。
- 信封：所有帧统一 `{"type": string, "payload": object}`。
- 心跳：WebSocket 协议层 ping/pong。服务端每 `ping_interval`（30s）发 ping，`pong_timeout`（90s）内无 pong 则断开。客户端无需实现业务心跳。
- 每用户最多 `max_connections_per_user`（5）条并发连接，超限拒绝（close code 1008）。

### 客户端 → 服务端

| type           | payload                                                                                                                        | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.send` | `{conversation_id, content: {type:"text", text}, client_msg_id, reply_to_id?, mentions?}`                                      | 发送文本（最多 4,000 个 Unicode 码点）。`client_msg_id` 客户端生成，幂等/回执匹配用。`mentions[]`（v0.2）=被 @ 的用户 UUID 列表：仅群聊有效，全部须为群成员且不含自己，命中的成员 `mention_unread` 置 true                                                                                                                                                                                                                                |
| `message.send` | `{conversation_id, content: {type:"image", key, width, height, size}, client_msg_id, reply_to_id?}`                            | 发送图片。`content` 走图片分支：`key`=`upload-url` 返回的 object_key，`width`/`height`=像素宽高（气泡等比占位防 CLS），`size`=字节；四者缺一或非正 → `400`（`image content requires key/width/height/size`）                                                                                                                                                                                                                              |
| `message.send` | `{conversation_id, content: {type:"file", key, name, size}, client_msg_id, reply_to_id?}`                                      | 发送文件。`name`=原始文件名（展示用，≤255 rune），三者缺一 → `400`；MIME 须在 `upload.allowed_types` 白名单内（upload-url 阶段拦截 `4001`）                                                                                                                                                                                                                                                                                               |
| `message.send` | `{conversation_id, content: {type:"voice", key, duration, size}, client_msg_id, reply_to_id?}`                                 | 发送语音（WebM、MP4 或 OGG，实际编码由录音平台决定）。`duration`=秒数，**1-60s** 之外 → `400`（`voice content requires key/duration(1-60s)/size`）                                                                                                                                                                                                                                                                                        |
| `message.send` | `{conversation_id, content: {type:"video", key, thumb_key, name, size, duration, width, height}, client_msg_id, reply_to_id?}` | 发送视频（K6）。`key`=视频对象键（`files/` 前缀），`thumb_key`=**客户端** canvas 抽帧生成的 JPEG 缩略图对象键（`images/` 前缀，作 poster）；`duration`=秒数，**1-120s** 之外 → `400`；`name` ≤255 rune；任一字段缺失/非正 → `400`（`video content requires key/thumb_key/name/size(1-120s)/width/height`）。服务端不转码、不生成缩略图，`thumb_key` 仅透传落库；对象授权与 GC 均已把 `thumb_key` 计入引用（撤回消息即同时收回两者可读性） |
| `message.send` | `{conversation_id, content: {type:"sticker", sticker_id, key, width, height}, client_msg_id, reply_to_id?}`                    | 发送贴纸（v0.4 H1）。`sticker_id` 须为合法 UUID 且**属于发送者收藏，或属于一个可用表情包**（未下架、未被打标，且为官方包或发送者已添加的包；未添加的非官方包贴纸拒绝），否则 `403`（`sticker not available to sender`）；非 UUID → `400`。服务端按 `sticker_id` 查库并用库中的 `object_key`/`width`/`height` **覆盖**客户端传值，客户端传来的 `key`/宽高一律不采信                                                                        |
| `message.read` | `{conversation_id, seq}`                                                                                                       | 上报有效会话序号，已读水位单调推进。负数或超过服务端最新序号返回 `error` 400。                                                                                                                                                                                                                                                                                                                                                            |
| `typing`       | `{conversation_id}`                                                                                                            | 正在输入（客户端节流 ~3s/次）                                                                                                                                                                                                                                                                                                                                                                                                             |
| `call.invite`  | `{conversation_id, media, invitee_ids?}`                                                                                       | 发起通话。`media` ∈ `audio`/`video`，其它值 → `400`。单聊可省略 `invitee_ids`（取会话另一方）；群聊必须显式勾选，且 **≤3 人**（mesh 房间上限 4），超出 → `400`；被邀请者须全是会话成员，否则 `403`。发起者本人忙线 → `409`。全部被邀请者忙线时房间立即终结并回 `call.ended{reason:"busy"}`                                                                                                                                                |
| `call.answer`  | `{call_id, accept}`                                                                                                            | 接听（`accept=true`）或拒绝（`false`）。**群通话的「主动加入」复用 `accept=true`** —— 会话成员即使未被邀请也可加入，但非成员 `403`、房间满员 `409`（`call is full`）、房间不存在 `404`                                                                                                                                                                                                                                                    |
| `call.leave`   | `{call_id}`                                                                                                                    | 挂断 / 取消 / 退出，同一语义（离开房间）。剩余已接听者 <2 时房间终结                                                                                                                                                                                                                                                                                                                                                                      |
| `call.signal`  | `{call_id, to_conn, data}`                                                                                                     | 转发 SDP / ICE。`data` 服务端不解析、原样透传。**发送方与 `to_conn` 都必须在房间内**，否则 `403`（不校验就等于把服务器变成任意连接之间的转发器）                                                                                                                                                                                                                                                                                          |

> **ContentPayload（消息体传输结构）**：`{type, text?, key?, width?, height?, size?, name?, duration?, sticker_id?}`。
> text 帧只用 `type`/`text`；image 帧用 `key`/`width`/`height`/`size`；file 帧用 `key`/`name`/`size`；
> voice 帧用 `key`/`duration`/`size`；sticker 帧用 `sticker_id`/`key`/`width`/`height`（均 `omitempty`，不污染文本消息）。
> 服务端落库时按 `content.type` 分流 `message_type`（text=1、image=2、file=3、voice=4、system=6、sticker=8），
> `message.receive` 原样回传 `content`，接收端据 `type` 渲染对应气泡
> （image/file/voice/sticker 均用 `key` 换 `download-url` 拉预签名 GET；voice 播放走单例 Audio；
> sticker 渲染为无气泡裸图、不进大图查看器，见 `StickerImage`）。

> **帧契约的唯一来源**：`contracts/message-send.golden.json`（v0.4 H1）为每种
> `content.type` 存一个完整 `message.send` 样本帧。前端
> `packages/shared/src/__tests__/messageSendGolden.test.ts` 驱动 `messageStore` 真的发帧、
> 与样本深比较；Go 侧 `server/internal/ws/golden_contract_test.go` 把**同一份 JSON**
> 以 `DisallowUnknownFields` 解进 `SendPayload` 再跑 `buildContent` 断言通过与落库类型。
> **改任何一侧的字段名/类型/嵌套都会两端同时变红**，新增 content type 若不补样本，
> Go 侧的覆盖度用例也会失败。改帧结构的正确顺序是：先改 golden，再让两侧变绿。
> 客户端类型侧另有 `ClientFrames`（`ws/chatSocket.ts`）把 `send()` 的 payload 钉死，
> `reply_to_id` 是 branded 类型 `ServerMessageId`，本地 clientMsgId 传进去编译不过。

### 服务端 → 客户端

| type                         | payload                                                                                                                                           | 推送对象                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `presence`                   | `{user_id, online}`                                                                                                                               | 好友上下线广播（推给上下线用户的**在线好友**）。前端 `applyPresence` 按 `peerId` 匹配单聊会话，`presence` 从 `online`→`offline` 切换                                                                                                                       |
| `message.ack`                | `{client_msg_id, message_id, conversation_id, seq, timestamp}`                                                                                    | 发送者的所有设备。乐观 UI 收到后：sending → sent，补服务端 seq                                                                                                                                                                                             |
| `message.receive`            | `{message_id, conversation_id, sender_id, sender_nickname, content, seq, timestamp, reply_to_id?, mentions?, client_msg_id?, sender_avatar_url?}` | 会话全部成员（含发送者其他设备；本设备按 `client_msg_id` 去重）。`mentions?`（v0.2）=被 @ 的用户 UUID 数组                                                                                                                                                 |
| `message.read`               | `{conversation_id, user_id, seq, others_min_read_seq?}`                                                                                           | 当前会话成员的全部连接。本人据 `seq` 推进多端已读进度。单聊以对端的 `seq` 更新双勾。群聊的可选字段发送给各接收者，值为排除该接收者后其他当前成员的最低水位，无其他成员为 0。缺字段的旧群帧仅可同步本人进度。                                               |
| `typing`                     | `{conversation_id, user_id, nickname}`                                                                                                            | 会话中除输入者外的成员（前端显示 4s 后自动消失）                                                                                                                                                                                                           |
| `contact.request`            | `{request_id, requester: {id, nickname, avatar_url, short_id}, message, created_at}`                                                              | 被申请方全部设备。前端置顶插入"新的朋友"列表 + 角标 +1                                                                                                                                                                                                     |
| `contact.accepted`           | `{request_id, friend: {id, nickname, avatar_url, short_id}, conversation_id}`                                                                     | 申请方全部设备。前端翻转申请状态 + 加好友 + 拉会话列表（随后收到打招呼 `message.receive`）                                                                                                                                                                 |
| `conversation.created`       | `{conversation: ConversationDTO}`                                                                                                                 | 新建群会话的全部成员（含发起者，前端按会话 id 去重）。帧内 DTO 取成员视角（`unread_count`=1、`my_last_read_seq`=0）；被邀请入群时也推给新成员                                                                                                              |
| `conversation.updated`       | `{conversation_id, name?, member_count?, is_pinned?, pinned_at?, is_muted?, announcement?, announcement_updated_at?}`                             | 群改名/成员数变更后推给全体在群成员，前端 patch 会话列表条目；置顶/免打扰变更仅推本人多端（其他成员不感知）；群公告变更推群内全员，**该帧 `announcement` 恒存在**（清除公告时为空串 `""`），前端直接覆盖本地值即可                                         |
| `conversation.draft_updated` | `{conversation_id, member_id, revision, cloud_allowed}`                                                                                           | 仅推送给草稿所属账号的在线设备，含发起设备。设备通过草稿端点读取对应版本和正文。                                                                                                                                                                           |
| `conversation.removed`       | `{conversation_id, reason}`                                                                                                                       | `reason`：`kicked`（被踢者）/ `left`（退群者本人多端同步）/ `dissolved`（解散全员）。前端把会话移出列表，kicked/dissolved 弹提示                                                                                                                           |
| `message.edited`             | `{message_id, conversation_id, seq, text, edited_at, edit_count}`                                                                                 | 会话全部成员（含编辑者多端）。前端 `applyEdited` 原地替换气泡正文并显示「已编辑」角标，**不做乐观翻转**（等帧到达才改，保证各端一致，同 `message.recalled` 姿态）；编辑最后一条时刷新会话列表预览。字段集由 `contracts/server-frames.golden.json` 双端钉住 |
| `message.recalled`           | `{message_id, conversation_id, seq, operator_id, operator_nickname}`                                                                              | 会话全部成员。前端把对应气泡翻成撤回占位（本人「你撤回了一条消息」/ 他人「X 撤回了一条消息」）；撤回最后一条时刷新列表预览                                                                                                                                 |
| `message.reaction`           | `{message_id, conversation_id, user_id, emoji, count, reacted}`                                                                                   | 会话全员（含操作者多端）。`count`=该 emoji 最新总数；`reacted`=操作者动作是加是删。前端 `user_id`=自己时按 reacted 更新 mine，他人操作保持原 mine                                                                                                          |
| `user.profile_updated`       | `{id, nickname, avatar_url}`                                                                                                                      | 昵称或头像落库后推给本人全部在线设备、有效好友及共同会话现有成员；`avatar_url` 为 null 或空串时立即清除旧图。客户端只接受当前登录会话连接的帧。旧客户端可忽略该新帧。                                                                                      |
| `friend.removed`             | `{friend_id}`                                                                                                                                     | 删好友后推给**双方**所有设备（各自视角的 `friend_id` 是对方）。前端移除好友 + 隐藏关联单聊会话（历史保留）                                                                                                                                                 |
| `conversation.role_changed`  | `{conversation_id, user_id, new_role, changed_by}`                                                                                                | 任命/免除/转让后推给全体在群成员（转让连发两帧）。前端递增会话 memberVersion 触发成员列表重拉；`user_id`=自己且 `changed_by`≠自己时 toast 提示                                                                                                             |
| `error`                      | `{code, message, client_msg_id?}`                                                                                                                 | 当前连接。`client_msg_id` 非空表示对应那次发送失败。`code=403, message=BLOCKED`：单聊被拉黑拒发，前端翻 failed + toast                                                                                                                                     |
| `call.incoming`              | `{call_id, conversation_id, media, caller, participants}`                                                                                         | 被邀请者的**全部设备**（全设备振铃）。`caller` 为 `UserBrief`；忙线者已在建房时被跳过，不在 `participants` 里                                                                                                                                              |
| `call.state`                 | `{call_id, conversation_id, media, state, self_conn, participants}`                                                                               | 房间内**每条已接听的连接各一帧**（`self_conn` 逐条不同，是收帧方自己的 conn_id），外加会话内其余成员一帧（`self_conn=""`，供渲染「通话中」横幅）。`state` ∈ `ringing`/`active`                                                                             |
| `call.signal`                | `{call_id, to_conn, from_conn, from_user, data}`                                                                                                  | 目标连接（`SendToConn`）。目标不在本实例时退回按用户扇出，客户端凭 `from_conn` 与自己的 participants 自行过滤                                                                                                                                              |
| `call.ended`                 | `{call_id, reason, duration}`                                                                                                                     | 终结前快照里的全部参与者。`reason` ∈ `completed`/`rejected`/`canceled`/`timeout`/`busy`/`failed`，由**服务端按房间状态推导**（客户端只说「我离开了」）；`duration` 单位秒，未接通为 0                                                                      |

> **系统消息**：群管理操作（改名/邀请/踢人/退群）产生的系统消息复用 `message.receive` 帧下发，
> `content.type = "system"`、`content.text` 为文案（如「Alice 修改群名为「X」」）。
> 前端渲染为居中胶囊，列表预览不加发送者昵称前缀。落库 `message_type=6`。

> **通话记录**：通话终结时由服务端落一条系统消息（`message_type=6`），content 形如
> `{"text":"通话时长 03:24","call":{"media":"audio","result":"answered","duration":204}}`。
> `result` ∈ `answered`/`missed`/`rejected`/`canceled`/`busy`。
> **两份并存是有意的**：`text` 是给老客户端的兜底（不会白屏），新客户端读 `call`
> 走自己的语言渲染。会话列表预览返回 `preview=""` + `preview_kind="call"`，
> 由客户端渲染本地化的「[通话]」—— 回传服务端中文会让英/日/韩界面的列表冒出一行中文。
> 未接来电靠 seq 递增自然计入未读，无额外未读逻辑。

## 三点五、通话（WebRTC）

信令全部走 WebSocket（见上表 8 帧），REST 只有两个读端点。
房间态存 Redis（TTL 2h 为崩溃兜底，正常终结主动删除），服务端**不碰媒体字节**。
媒体拓扑为 **mesh 全连接，房间上限 4 人**（每端 N-1 条上行；6 人起低端机发热掉帧）。

### GET /api/v1/calls/ice-servers

下发 STUN/TURN 配置与临时凭据。`LimitByIP(20, 40)`。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "ice_servers": [
      { "urls": ["stun:localhost:3478"] },
      {
        "urls": ["turn:localhost:3478?transport=udp", "turn:localhost:3478?transport=tcp"],
        "username": "1788676542:<user_id>",
        "credential": "<base64(HMAC-SHA1(secret, username))>"
      }
    ],
    "ttl": 3600
  }
}
```

- 凭据按 coturn 的 `use-auth-secret`（REST API）口径签发：`username = <过期unix时间戳>:<用户ID>`，
  coturn 用同一密钥复算校验。**两边都不建 TURN 用户表**，凭据自带过期时间。
- `turn.enabled=false` 或密钥为空时**只返回 STUN 项**，不下发空凭据（空 username/credential
  会让客户端以为有中继可用、实际连不上）。
- 未登录 `401` —— 凭据就是中继配额。

### GET /api/v1/calls/:call_id

返回通话房间快照。`LimitByIP(20, 40)`。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "call_id": "uuid",
    "conversation_id": "uuid",
    "media": "video",
    "state": "ringing",
    "caller_id": "uuid",
    "participants": [
      {
        "user_id": "uuid",
        "conn_id": "uuid",
        "nickname": "Alice",
        "avatar_url": null,
        "state": "joined"
      }
    ]
  }
}
```

- 唯一调用方是**桌面端的独立通话窗口**：它在 `call.incoming` 之后才被创建，自己的
  WebSocket 连上时那一帧早已发完，没有这个端点就没有房间信息可渲染。顺带让
  「通话窗口刷新 / 重开」天然可恢复。
- 非房间参与者 `403` —— 快照里含各方 `conn_id`，那是信令的定址凭据。
- 房间不存在（含已终结）`404`；`call_id` 非 UUID `400`。

## 三点六、更新分发（OTA，免鉴权）

自建 OTA（迁移 023 `app_releases` 表）。两个对外端点**免 JWT**：更新检查发生在登录之前
也要能用——一个因为 bug 登不进去的版本，恰恰最需要收到更新。只暴露版本号与安装包 URL，
不碰任何用户数据；路由侧配 IP 限流（检查 30/40、目录 10/20）。
安装包预签名 URL 的 TTL 为 **6 小时**（比普通媒体的 2h 长：安卓「稍后更新」可能隔几十分钟
才真正点下载）。版本登记、灰度与回滚走管理端五端点（见下文 admin 节）。

### GET /api/v1/updates/:platform/:arch

检查更新（桌面 Tauri updater 与安卓自建更新链路共用）。

| 参数                       | 位置   | 说明                                                                 |
| -------------------------- | ------ | -------------------------------------------------------------------- |
| `platform`                 | path   | `darwin` / `linux` / `windows` / `android`                           |
| `arch`                     | path   | `x86_64` / `aarch64` / `universal` / …                               |
| `abis`                     | query  | 可选 Android ABI 列表，按设备优先顺序以逗号分隔。详见 Android 规则。 |
| `bundle_type`              | query  | 可选桌面安装器：`deb` / `rpm` / `appimage` / `msi` / `nsis` / `app`  |
| `version`                  | query  | 客户端当前版本（必填）                                               |
| `channel`                  | query  | `stable`（默认）/ `beta`                                             |
| `device`                   | query  | 显式设备标识，优先于匿名桶头；按 FNV-1a 32 位哈希取模 100 判定灰度   |
| `X-YuanChat-Update-Cohort` | header | 可选匿名灰度桶，十进制整数 `0..99`；仅无显式 `device` 时使用         |

- 灰度优先级：非空 `device` 查询参数 → 有效匿名桶头 → ClientIP 的 FNV-1a 哈希桶。
  匿名桶以 `bucket < rollout` 放量，换网不改变结果；客户端同样使用 UTF-8 编码后的
  FNV-1a 32 位哈希 `% 100` 计算桶，只传桶而非设备唯一标识。非法桶（越界、负数、
  非整数等）沿用 IP 路径；`rollout=0` 全部暂停，`rollout=100` 全部放量。
  **匿名桶仅作放量，不作鉴权**：客户端可以自选桶，更新端点仍免 JWT，并保留 IP 限流。
- 基础记录使用不带安装器后缀的 `arch`，按最近的 `published_at` 选择在线版本。
  macOS（`darwin`）的 `x86_64` / `aarch64` 请求优先选精确架构已发布基础记录，仅不存在时
  回落同渠道 `universal`；其他平台及未知架构不回落。精确基础记录即使发布时间
  比通用记录早也优先，草稿与回滚记录都不下发。
- 当前版本与候选版本、最低版本均按 SemVer 优先级比较：预发布低于同号稳定版，
  数字预发布标识按数值比较，构建元数据不影响顺序。客户端非法版本按 `0.0.0` 处理；
  管理端登记仍严格拒绝非法版本。

- 无更新、客户端版本不低于在线版本、未中灰度、未知平台一律 `204` 空体。
  `204` 明确表示本次没有可用更新，不得因此切换备用源绕过灰度或回滚。
- 服务端自身故障（含对象存储不可达）必须 **5xx**（`503` / `500`），**刻意不降级成 204**：
  Tauri updater 收到 204 会直接认定没有更新、**不再**尝试 endpoints 列表里的下一个，
  网络或 5xx 故障才允许按客户端重试策略使用备用源。
- 所有 `200` 响应都不包 `{data}` 外层。桌面返回带 `platforms` 的 Tauri static 清单，
  Android 保留含 `url` / `sha256` / `size` 的 flat dynamic 响应。

桌面安装器登记使用现有 `app_releases`，不另建表。基础记录的 `object_key` 供 Web 手动下载，
可以指向 DMG、AppImage 等；自动更新只使用同版本、同渠道的独立变体：

| 平台    | 基础 `arch` 示例                   | 变体 `arch`                                                    | 安装器对象                                       |
| ------- | ---------------------------------- | -------------------------------------------------------------- | ------------------------------------------------ |
| Linux   | `x86_64`                           | `x86_64-deb` / `x86_64-rpm` / `x86_64-appimage`                | 对应 `.deb` / `.rpm` / `.AppImage` 及各自 `.sig` |
| Windows | `x86_64`                           | `x86_64-msi` / `x86_64-nsis`                                   | 对应 `.msi` / NSIS `.exe` 及各自 `.sig`          |
| macOS   | `x86_64` / `aarch64` / `universal` | 对应 `x86_64-app` / `aarch64-app` / `universal-app`            | `.app.tar.gz` 及对应 `.sig`，不能使用 DMG        |
| Android | `aarch64`（通用 APK）              | `apk-arm64-v8a` / `apk-armeabi-v7a` / `apk-x86` / `apk-x86_64` | APK 对象、字节数与 SHA-256                       |

- Android 仍请求 `/updates/android/aarch64`。省略 `abis` 时仍返回基础记录的通用 APK。
  新请求按 ABI 优先顺序选择同版本、同渠道的已发布分包。基础记录先决定版本、灰度和
  回滚，已发布的匹配分包有自己的灰度限制。缺少兼容分包时使用该版本的通用 APK。
  响应保留平面字段，客户端按返回值校验落盘字节数与 SHA-256。

- 变体的 `version` 必须与基础记录完全相同，`object_key` 与 `signature` 必须对应同一真实产物。
  不能从文件名拼出未登记 URL，也不能用旧版或新版变体填补缺项。
- 基础记录决定版本、说明、发布日期及强制更新条件；变体只有在基础记录和自身都已发布、
  且同一设备桶同时命中两者 `rollout` 时才下发。回滚基础记录会关闭其整组变体；
  回滚单个变体会将该记录排除，暂停则停止其下发；macOS 的通用回落仍按下一条规则处理。
- macOS 同版本精确 `*-app` 不存在时，可使用同版本 `universal-app`，对外键仍是请求架构，
  如 `darwin-aarch64-app`。精确变体已发布但未命中灰度时，不得绕到通用变体。
- 桌面响应只含 `{platform}-{arch}-{installer}` 精确键，不含 `linux-x86_64` 等通用键，
  也不含顶层 `url` / `signature`。Tauri 会按当前安装器选择 `.deb`、`.rpm`、AppImage、MSI、
  NSIS 或 app，避免把一种格式交给另一种安装器。
- 未登记、未发布、未命中灰度的变体不加入清单；没有任何可用变体时返回 `204`。
  新客户端可传 `bundle_type`，服务端只检查并返回该格式；该格式不可用或不属于当前平台时
  明确返回 `204`，其他格式的配置故障不影响它。Android 忽略此参数。
  旧客户端未传参数时，部分格式缺失不影响其余格式；Tauri 2.10.1 若找不到自身精确键，会报
  `TargetsNotFound`。该错误发生在成功解析清单后，不会继续尝试下一个 endpoint；不会改装其他格式。
- 检查范围内已发布且命中灰度的变体缺 `object_key` / `signature`、实际对象不存在、对象检查或预签名失败，
  整次检查返回 `500`，不能省略为 `204` 或返回部分成功结果。桌面签发 URL 前会检查对象存在。

桌面 `200` 示例：

```json
{
  "version": "0.8.0",
  "notes": "修复…",
  "pub_date": "2026-11-07T08:00:00Z",
  "mandatory": false,
  "platforms": {
    "linux-x86_64-deb": {
      "url": "https://storage.yuanyuan.blog/yuanchat/releases/<deb-object>?X-Amz-...",
      "signature": "<deb 对应的 minisign 签名文本>"
    },
    "linux-x86_64-appimage": {
      "url": "https://storage.yuanyuan.blog/yuanchat/releases/<appimage-object>?X-Amz-...",
      "signature": "<AppImage 对应的 minisign 签名文本>"
    }
  }
}
```

Android `200` 示例（保持原格式，不带 `platforms`）：

```json
{
  "version": "0.7.0",
  "notes": "修复…",
  "pub_date": "2026-10-25T08:00:00Z",
  "url": "https://storage.yuanyuan.blog/yuanchat/releases/<uuid>.apk?X-Amz-...",
  "signature": "",
  "sha256": "<hex>",
  "size": 94371840,
  "mandatory": false
}
```

- `pub_date` 必须是 RFC3339：格式不对会让 updater **整个响应**反序列化失败，而不是丢掉该字段。

### GET /api/v1/updates/catalog?channel=

列出某渠道下每个平台/架构的最新已发布基础版本，供 Web 端下载页用。
安装器后缀变体不出现在此目录中，避免同一架构重复列出多个内部记录。

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "items": [
      {
        "platform": "linux",
        "arch": "x86_64",
        "version": "0.7.0",
        "size": 94371840,
        "notes": "…",
        "url": "https://…?X-Amz-…"
      }
    ]
  }
}
```

- `items` 为空时是 `[]` 而非 `null`（服务端显式保证，前端空态靠它渲染）。
- 单条预签名失败只跳过该条，不让整页 500；一个对象缺失不应隐藏其他平台/架构的包。

## 四、seq 与已读机制

- 每个会话独立维护单调递增 `last_seq`（`conversations.last_seq`），消息落库时通过
  `UPDATE ... SET last_seq = last_seq + 1 ... RETURNING last_seq` 原子分配，保证会话内消息严格有序、无重复。
- 每个成员维护 `last_read_seq`（`conversation_members.last_read_seq`）。
  **未读数 = last_seq − last_read_seq**，不需要逐条已读表。
- 已读上报只前进不后退（`WHERE last_read_seq < ?`）。
- 断线重连后客户端应重新拉取会话列表 + 活跃会话历史（`chatSocket.onReconnect` 已实现），
  以 seq 对比补齐掉线期间的消息。

## 五、消息发送时序

```
发送端                    服务端                       接收端
  │ message.send            │                            │
  │ ────────────────────────►                            │
  │        （事务：分配 seq + 落库 + 更新 last_message）  │
  │ ◄── message.ack ────────│                            │
  │  (sending → sent)       │ ── message.receive ───────►│
  │                         │    (追加气泡 + 未读+1)      │
  │                         │ ◄── message.read ──────────│（接收端打开会话）
  │ ◄── message.read ───────│                            │
  │  (sent → read 双勾)     │                            │
```

失败路径：发送端 5s 内未收到 `message.ack` → 本地标记 `failed`，用户点击重试按钮以**相同 `client_msg_id`** 重发。

## 六、部署形态

单 Go 进程双监听（`server/cmd/server/main.go`）：

| 端口    | 用途                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------ |
| `:8080` | Gin REST API                                                                                           |
| `:8081` | WebSocket 网关（仅 `/ws` 路径，独立 `http.Server`，无 Read/WriteTimeout——长连接超时由 ping/pong 管理） |

消息分发当前为进程内内存 Hub（`ws.Hub`，实现 `ws.Dispatcher` 接口）。未来多实例部署时，以 Redis Pub/Sub 实现同一接口替换，业务代码不变。
