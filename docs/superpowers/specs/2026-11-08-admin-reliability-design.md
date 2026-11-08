# 管理端媒体、列表与审核可靠性设计

日期：2026-11-08。复核工作区为 `feature/data-and-media-hardening`；认证依赖已由 `516ba4e` 完成。本文只做管理组设计，实施复用该认证提交的接口，并核对本地保险库组最终接线，不是管理组实现或运行验收记录。

依据：[总设计](2026-11-07-data-and-media-hardening-design.md)、[总计划](../plans/2026-11-07-data-and-media-hardening.md)、[管理端审计](../research/2026-11-07-admin-accessibility-audit.md)、MASTER_PLAN 的管理媒体/灰度/列表、个人状态审核及 verification_codes 查询入口债。执行见[本组计划](../plans/2026-11-08-admin-reliability.md)。

首轮 codebase-memory 搜索定位了 MessageMediaCell、usePagedQuery、ExtractMessageMedia 和共享浮层；后续 search/snippet/trace 连续返回 `Transport closed`，因此按这些路径定向核实当前源码。未查询用户数据、未连接生产、未启动服务。

## 1. 范围与不变量

本组完成紧凑媒体预览、视频授权读链、显式灰度编辑、全部管理分页调用方的错误恢复，以及个人状态审核和验证码审计查询。复用已有 React/Go/MinIO、管理端路由、表格、确认框、播放器与审计表，不新增后台框架、媒体转码、在线文档阅读器或通用取证系统。

- 代码留在 feature 分支，完整功能验证后按 Conventional Commits 提交；集成/推送 dev 由总计划执行。main、tag、release、生产部署不在授权内。
- 中文 JSDoc/godoc，用户文案走 react-i18next 并补四语；构建保持 es2019。新增图片/列表使用固定占位，真实浏览器验证零 CLS，不能只查 CSS 类。
- 前端 API 提供 MSW 正常/空/错误/加载四态；Mock、真实 Web、真实 Tauri/Android 结果分别记录。
- 管理端是桌面 Web 应用，本组不新做完整手机管理后台；共享浮层/播放器与状态写入仍须回归 Web、Linux Tauri、Android，模拟器不外推 ARM/ROM或Windows/macOS。
- 所有新管理接口继续走 AuthRequired + RequireAdmin。降权/封禁/撤销后不得再签发新 URL；已签 URL 保留现有600秒有效期，不能宣称即时追回已交付字节。
- 管理端自带 GET 的会话归属修复已随 `516ba4e` 完成。本组复用请求开始时捕获身份的 `isCurrentSession(sessionId ?? accessToken)` 校验、AbortError取消语义及最终401按原身份清理；保留 `apps/admin/src/__tests__/apiSession.test.ts` 与api401回归，不在分页/媒体hook另建刷新、guard或retired状态。

## 2. 当前事实与最小改造

| 范围         | 已核实事实                                                        | 改造                                                               |
| ------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| 媒体缩略     | loading时不挂img，只有onLoad能结束loading；图片160×120、贴纸96×96 | 48×48盒内立即挂img、同尺寸Skeleton覆盖，成功/失败状态分别结束      |
| 视频         | type5前端无分支，服务端ExtractMessageMedia拒绝，响应无封面        | 原接口增加video解析与可选thumb_url，不接受任意对象key              |
| 语音/文件    | 原生audio黑条；晚到媒体error仅停播；文件签名失败静默              | 紧凑播放/停止控件、重新签名重试，文件明确失败及浏览器保存边界      |
| 审核消息页签 | ModerationQueue只取content.text，媒体空白                         | 与MessageAudit复用MessageMediaCell                                 |
| 分页         | usePagedQuery catch清list/total且无error；10个调用点              | 同查询刷新保留数据，显式错误与重试，请求序号拒绝迟到结果           |
| 灰度         | 失焦提交；Number空串变0；刷新list清全部草稿                       | 显式编辑/保存/取消，字符串草稿，写成功和刷新失败分开               |
| 状态审核     | UserService只检查nickname/bio；status_text未打标                  | 新UGCTypeStatus，复用队列；条件清当前匹配文本                      |
| 资料并发     | UserRepository.Update虽保护认证列，仍更新全部资料列               | 仅更新本次patch字段，防无关改昵称把刚清掉的旧状态写回              |
| 验证码审计   | verification_codes只写；Code与target同表，写行早于Sender.Send     | 新只读分页投影不选择Code；页面不称“已送达”，used=false不称“未使用” |

## 3. 列表与显式灰度

### 3.1 usePagedQuery

维持当前fetcher、size、version、initialQ参数及page/search接口；追加error，refresh返回可等待的loaded/failed/superseded结果，区分成功、失败和被新查询取代。成功快照归属于完整查询键 `(q,page,version)`。同一查询刷新时保留list/total并显示刷新中/刷新失败；切筛选、关键词或页码时，旧快照不能冒充新查询结果，显示对应骨架，失败显示错误行。清空只发生在新查询尚无成功快照或真实返回空数组，不由catch执行。

输入防抖保持300ms；翻页、筛选与手动重试直接加载。每次新查询、刷新与卸载都会失效旧请求序号，连同error/loading/total一起拒绝迟到更新。请求层负责认证会话归属；hook不缓存token，不以AbortError提示业务错误。401由认证组退出；403显示无权限并隐藏旧敏感行，不把权限错误当普通离线缓存继续展示。

所有10个调用点一起接线：Users、Conversations、MessageAudit、StickerPacks、Releases、AuditLogs，及ModerationQueue四个页签。Table增加小型ErrorRow/QueryNotice，复用Pager/SkeletonRows；有旧数据时重试提示在预留状态区，首屏失败用错误行。没有成功响应的空数组不显示“暂无数据”。不引入查询缓存库。

### 3.2 灰度编辑

常态为 `25%` 与编辑按钮；每次只编辑一行，草稿保留字符串，宽度至少容纳100和百分号。保存/Enter提交，取消/Esc丢弃草稿并还原该记录已确认的值，失焦无请求；IME组合期间Enter不提交。`^[0-9]{1,3}$` 后再检查0–100，拒绝空串、小数、符号、指数及空白。新建表单复用同一校验，不能边输入边Number转换。

写请求期间同步ref闩锁防双击，禁用本页其他发布/回滚/保存动作；失败保留草稿并显示保存失败。成功PATCH后立即将目标行rollout更新为服务器已接受值并结束编辑，再await refresh；刷新失败提示“已保存，列表刷新失败”，不得恢复旧rollout或声称保存失败。后续完整成功刷新才以新快照覆盖。其他字段与基础/变体双灰度语义不变，不加slider或乐观并发协议。

```mermaid
stateDiagram-v2
  [*] --> 展示已确认百分比
  展示已确认百分比 --> 编辑: 点击编辑
  编辑 --> 展示已确认百分比: 取消或Esc
  编辑 --> 编辑: 校验失败或失焦
  编辑 --> 保存中: 保存或Enter
  保存中 --> 编辑: PATCH失败并保留草稿
  保存中 --> 展示已确认百分比: PATCH成功
  展示已确认百分比 --> 刷新提示: 后续GET失败
  刷新提示 --> 展示已确认百分比: 重试GET成功
```

## 4. 媒体读链与共享展示

### 4.1 管理端API

继续使用 `GET /api/v1/admin/messages/:id/media`，输入只有消息ID。MessageMedia增加内部ThumbKey，JSON响应在原字段后增加可选 `thumb_url`；video读取content.key、thumb_key、name、duration、width、height。只允许既有媒体类型2/3/4/5/8，text/system/E2EE/坏JSON/空主key仍404。

权限先查当前管理员，再按ID取未软删消息。撤回已清空content时拒签。封面key必须来自同一消息，不能从query/body提供；封面解析/签名失败或实际404时回固定视频图标，主视频可继续播放。主对象签名失败明确报错，不把空url当成功。文件类型使用现有PresignGetAttachment及消息内原名；其他类型PresignGet。复用保险库组最终no-store签名行为，不重新建立缓存规则。

不把MessageVideo/MediaVoiceRow直接搬到admin：它们会调用普通用户getDownloadUrl并要求会话成员权限。共享展示组件只能接收已经通过admin通道获得的URL。

### 4.2 单元格

- 图片/贴纸：固定48×48；拿到URL就挂img，以Skeleton覆盖至load，error转固定错误重试区。点击重新鉴权签名后开大图；每次重试清旧请求/图片状态，忽略旧messageId/旧session/卸载的响应。
- 视频：同样48×48，封面叠播放标记；缺封面/坏封面使用图标。点击再签主URL后开VideoPlaybackOverlay；关闭、离页和登出停止播放并清src。
- 语音：设计系统Button、时长和播放/停止图标，最多一条语音播放。复用voicePlayer的URL输入及同ID再次点击停止语义；不画暂停图标。晚到error须反馈给当前请求，不让旧audio错误清新audio状态。打开视频先stopVoice；组件卸载只停止自己仍在播的ID。
- 文件：保留名称和下载按钮。点击同步打开空白窗口并清opener，随后请求附件URL；失败/失去会话归属/卸载时关闭尚未导航的窗口并显示错误；弹窗被拦截则不发请求并提示重试。只在响应仍属于本操作时导航到签名URL，不把URL持久化或把浏览器保存结果称为应用已下载完成。
- 非媒体/坏数据：文本继续安全文本节点展示，E2EE不尝试解密，媒体坏载荷显示对应类型和不可预览文案，不吞成空白或输出原始JSON。

请求中防重复；列表行更换、删除或离页清理播放器和浮层。不同媒体记录不共享一个没有messageId的loading布尔值。

### 4.3 共享浮层最小扩展

ImageLightbox、VideoPlaybackOverlay保留现有必需props，新增可选重新签名回调：前者 `onRetry(index):Promise<string>`，后者 `onRetry():Promise<string>`。浮层自己处理加载/媒体错误/重试中状态；无回调时允许重新加载原URL，不越层发成员或admin API。内容区域使用固定视口盒，不随图片解码或视频metadata出现而推动布局。

复用UI已安装的Radix Dialog实现焦点进入/循环/恢复与Esc，保留原来的Android返回拦截、图片方向键、图集不循环和遮罩关闭。关闭按钮保持安全区可达。只改这两个共享浮层，不借此展开全站J1。voicePlayer仅追加可选onError回调并从UI公共入口导出已有播放/停止/订阅函数，默认两参数调用仍兼容；不新增播放器框架或倍速产品功能。

## 5. 个人状态审核与并发保护

新增 `UGCTypeStatus="status"` 和审计动作 `reset_status`，沿用现有flagged_ugc表及status_text长度/时长校验，不需要迁移。只审核此次提交的非空StatusText，命中仍正常保存，记录原文/命中词/UserID；emoji或duration单独更新不重复打标。既有审核记录写失败告警、不阻断资料保存的规则保留，不承诺队列绝不丢审计。

UserService.UpdateProfile按patch构造资料字段白名单，仅持久化实际提交的列；状态变更时沿用当前过期时刻计算。UserRepository的资料写继续禁止password/token_version/status/role/id、禁止Save插入兜底。唯一另一个Update调用方——管理员重置昵称——也只写nickname，避免旧资料快照复活已清状态。

status处置复用现有 `POST /admin/flagged-ugc/:id/reset`：事务内锁该命中记录；已handled则幂等结束；按 `user_id AND status_text=record.content` 条件清空文本，仅清text，保留emoji/expiry和其他资料。若当前文本已修正/用户不存在，则不改当前资料，仍关闭这条旧记录。记录关闭与 `reset_status` 审计同事务，detail包含record_id、applied布尔值；失败回滚本次处置。与dismiss竞争时至多一个请求关闭记录并写审计。其他UGC类型沿用原分支，不重写治理系统。

UI增加“个人状态”类型、清除命中文本的确认文案，成功统一说“已处理”，不承诺当前资料一定被修改；失败保持可重试，审批请求防双击。用户三端下一次读取/重新进入资料时看到服务器当前值；本组不增加资料实时WS帧或强制刷新其他客户端。

## 6. 验证码审计入口

在现有AuditLogs页增加“管理操作 / 验证码记录”两个页签，无新增导航层级。新接口 `GET /api/v1/admin/verification-codes?target=&type=&page=&size=`，复用分页信封、默认20/上限100；target是精确匹配的目标地址（最大255字节），type缺省全部或1注册/2找回。排序 `created_at DESC,id DESC`，参数化查询，不支持任意SQL排序、导出或重发。

返回仅 `id,target,type,created_at,expires_at,used`。仓储显式SELECT这些列并Scan到不含Code的投影结构，不能先加载model.VerificationCode再靠前端隐藏。请求/响应no-store，不返回部分码/原码/Redis状态。历史target可能是旧号码，作为既有审计数据原样展示，不重新支持手机号登录。

仓储测试须捕获实际列表SELECT，断言投影列集恰为上述六列，拒绝code和任何星号投影；Count查询独立检查。DTO/HTTP不含Code的断言继续保留，但不能代替SQL白名单：即使SELECT \*之后再映射安全DTO，测试也必须失败。仅用测试侧GORM日志捕获，不增加生产查询框架。

表格列为目标、用途、记录时间、过期时间、使用标记；used=true写“已标记使用”，false写“未标记”，说明表在发送前写入且标记可能不完整，不证明实际送达或验证失败。接口只读、不更改认证组OTP预留/消费/Sender规则；当前管理员权限和认证组会话guard适用于查询及深链。

## 7. 验收与收尾

自动验证包括：10处分页四态/乱序与卸载、灰度键盘/边界/写后刷新失败、媒体挂载load/error和重新签名、共享浮层焦点/返回/停播、真实PG状态处置与profile并发、验证码字段不泄露、全部新增/扩展HTTP的401/403/管理员成功。媒体签名和播放验证必须读到真实MinIO字节；假签名或audio.play mock只能证明组件分支。

真实管理Web完成正常/慢网/失败恢复、48px缩略和零CLS、长文件名/200%缩放、键盘保存取消、隔离测试版本100→部分→0及审计、状态UGC处置、验证码只读查询。共享浮层及状态更新在Web/Linux Tauri/Android新构建回归；仅有模拟器时记录系统/ABI/WebView。无Windows/macOS/母语者证据不得扩写通过。

完成后主agent同步CHAT_API、DEVELOPMENT（新增admin mock/E2E命令）和FEATURE_MECHANISMS的媒体状态/灰度写后刷新/UGC并发图表，MASTER_PLAN只按新证据收口。当前只写本设计和计划，不动这些文件。

没有阻挡本组的产品未决项：验证码默认不显示秘密、状态只清匹配文本、签名TTL保持既有值都是最小正确选择。若未来要求邮件实际送达状态，需要provider回执和新的审计模型；本组不凭旧表推测，也不为此扩建发送系统。
