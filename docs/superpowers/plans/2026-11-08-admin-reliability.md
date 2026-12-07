# 管理端媒体、列表与审核可靠性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 这是一个完整管理端交付组；如主agent授权分工，只按连贯文件边界使用gpt-6-astra，不逐步骤派agent。本次仅编写计划，不进入实现。

**Goal:** 完成管理端媒体、灰度、列表失败恢复、状态UGC与验证码审计入口，并用真实管理Web和共享组件三端回归证明行为。

**Architecture:** 保留现有AdminService/Repository与专用鉴权接口，前端复用Table、usePagedQuery、共享媒体浮层和voicePlayer。只扩展必要响应字段与只读查询，不引入新管理框架或存储系统。

**Tech Stack:** React 19、TypeScript、Vite es2019、react-i18next、已有Radix Dialog/MSW/Vitest/Playwright、Go/Gin/GORM、PostgreSQL、MinIO。

**Spec:** [管理端设计](../specs/2026-11-08-admin-reliability-design.md)。同时读[总计划](2026-11-07-data-and-media-hardening.md)、[审计依据](../research/2026-11-07-admin-accessibility-audit.md)及MASTER_PLAN对应债务。

## Global Constraints

- 工作分支为 `feature/data-and-media-hardening`，认证依赖已由 `516ba4e` 完成，实施直接复用该提交的接口。保险库组可能修改共享媒体和no-store行为，实施前按最终代码核对。
- 当前仅写本计划与指定设计，不修改代码、已有vault文档、MASTER_PLAN、FEATURE_MECHANISMS、记忆、服务、依赖或Git。
- 未来实现留在现有feature分支；完整功能验证后Conventional Commits，不逐点提交。dev集成/推送交总计划；main/tag/release/生产部署不包含。
- 代码先codebase-memory搜索→片段→调用链；本次首轮搜索后工具Transport closed，已据定位路径定向读源码。后续能恢复则照常用，不因旧索引替代当前文件。
- 中文JSDoc/godoc，先写意图注释；四语zh-CN/en-US/ja-JP/ko-KR同步，用户错误文案不用原始异常字符串。
- `build.target=es2019`；共享浮层保持旧WebView与Android返回行为。图片/列表固定Skeleton占位，真实浏览器测零CLS和溢出。
- API有MSW正常/空/错误/加载四态；新后台接口必须真实路由验证401/403/管理员成功。Mock不代表真实PG/MinIO或设备通过。
- 管理GET复用 `516ba4e` 的envelope/request接口：请求开始时捕获 `sessionId ?? accessToken`，沿用 `isCurrentSession`、AbortError取消和最终401按原身份清理。保留已提交的 `apps/admin/src/__tests__/apiSession.test.ts` 与api401测试，不在分页/媒体hook添加重复刷新、guard或retired状态。
- 每个完整功能测试通过才推进下一项；前端测试/coverage用 `LANG=C.UTF-8`，不降低覆盖率或包并发。
- 管理后台保持桌面Web定位；共享组件和状态更新验证Web/Linux Tauri/Android。无真机先已授权模拟器，明确ABI/ROM/WebView与未验平台。
- 无新增服务端WS帧；媒体URL600秒TTL、基础/变体双灰度、状态到期读时判定保持。验证码审计不能展示Code或新增重发/消费入口。

## 文件边界与顺序

| 完整功能          | 修改范围                                                                                       | 通过出口                                            |
| ----------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 列表和灰度        | admin hooks/Table、10个分页调用、Releases、四语、测试                                          | 空/错/加载/刷新分开，迟到响应不覆盖，显式保存/取消  |
| 媒体全链          | admin MessageMedia/API、Go媒体解析/签名、共享Lightbox/Video/voicePlayer、Mock/E2E              | 图片load真实结束、五类媒体可读/播放、专用鉴权与撤销 |
| 审核和只读审计    | UserService/UserRepository/FlaggedUGC/AdminService、admin Moderation/AuditLogs、新增验证码读链 | 状态条件处置不误清新资料，验证码响应不含秘密        |
| 真实验收/集成门禁 | admin E2E配置与必要依赖声明、CI步骤、机制/开发/API文档、证据                                   | 当前SHA全量本地门禁和三端真实边界，交总计划集成     |

新增文件按现有领域归类：分页/发布的小逻辑留admin hooks或pages；验证码后端分别用 `repository/admin_verification_codes.go`、`service/admin_verification_codes.go`、`handler/admin_verification_codes.go`，不往已很长的admin.go堆新只读端点。状态处置可放 `service/admin_ugc.go`，只抽出本次状态分支，不移动无关逻辑。

## Task 1：全部管理分页状态与显式灰度保存

**Files:** 修改 `apps/admin/src/hooks/usePagedQuery.ts`、`components/Table.tsx`、`pages/{Users,Conversations,MessageAudit,StickerPacks,Releases,AuditLogs,ModerationQueue}.tsx`；新 `hooks/__tests__/usePagedQuery.test.tsx`、`pages/releaseRollout.ts`、`pages/__tests__/releaseRollout.test.ts`；更新 `src/__tests__/Releases.test.tsx`；四语locale。保留 `516ba4e` 已完成的request归属实现及 `src/__tests__/apiSession.test.ts` 回归。

**Interfaces:** 保留usePagedQuery前四个参数，返回值新增以下字段；完整调用方仍使用list/total/page/loading/search/setPage。

```ts
type RefreshResult = "loaded" | "failed" | "superseded";
interface QueryFailure {
  kind: "network" | "forbidden";
}
// usePagedQuery 新增/修改返回字段。
interface QueryChanges<T> {
  error: QueryFailure | null;
  hasResult: boolean;
  refresh(): Promise<RefreshResult>;
  updateList(update: (rows: T[]) => T[]): void;
}
function parseRollout(raw: string): number | null;
```

updateList仅更新当前查询已成功的快照，给已成功PATCH的rollout反映服务器确认值；不新增后台缓存。Table新增 `ErrorRow({colSpan,onRetry,forbidden?})` 和 `QueryNotice({loading,error,onRetry})`，Pager新增可选 `disabled?:boolean` 默认false；翻译在组件内完成，状态区预留一行高度。

- [ ] **Step 1：先写分页失败/乱序断言。** 测first load500不出现EmptyRow，同查询刷新500保留list/total，查询变更不展示旧结果，旧请求的success/error/finally均不能盖新请求；300ms防抖只针对q，翻页/version/retry立即发。卸载后无setState；403清旧敏感数据，401/AbortError沿用认证组退出/取消纪律。用当前admin createRoot/act测试模式，不引进通用render框架。

```ts
// usePagedQuery.test.tsx 的同查询刷新场景；mountQuery在该文件用createRoot/act建立hook探针。
it("刷新失败保留已成功的数据并返回failed", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce({ list: [{ id: "r1" }], total: 1 });
  const query = await mountQuery(fetcher);
  fetcher.mockRejectedValueOnce(new Error("offline"));
  let result: RefreshResult | undefined;
  await act(async () => {
    result = await query.current.refresh();
  });
  expect(result).toBe("failed");
  expect(query.current.list).toEqual([{ id: "r1" }]);
  expect(query.current.total).toBe(1);
  expect(query.current.error).toEqual({ kind: "network" });
});
```

`mountQuery<T>(fetcher):Promise<{current:ReturnType<typeof usePagedQuery<T>>,unmount():void}>` 是本测试文件的小夹具，wait初次effect完成并在afterEach卸载；不是生产导出。Run：`LANG=C.UTF-8 pnpm --filter @yuanchat/admin exec vitest run src/hooks/__tests__/usePagedQuery.test.tsx`，先观察断言失败。

- [ ] **Step 2：实现单查询快照与序号。** 成功数据、error和loading绑定 `(q,page,version)`；新请求递增序号，effect清理/卸载同时失效。保存上一成功快照，返回list/total只使用与当前查询匹配的快照；切条件立即进入骨架、同条件刷新保留原行。catch只设置本次error，不能setList([])/setTotal(0)冒充空。refresh取消待触发防抖并立即加载；成功loaded、可见错误failed、被新查询或卸载取代superseded。updateList使用函数式更新，只改当前快照。
- [ ] **Step 3：接齐10个调用点。** Users、Conversations、MessageAudit、StickerPacks、Releases、AuditLogs各1处，ModerationQueue的Flagged/FlaggedPacks/Reports/FlaggedUGC各1处。统一显示：首次loading→SkeletonRows；error无数据→ErrorRow；同查询刷新带旧数据→QueryNotice；只有已成功且非error的空结果→EmptyRow。Pager在pending首次请求时禁用翻页；既有q深链与tab切页归1保留。此处只修查询状态，不重写全部CRUD业务。
- [ ] **Step 4：先写灰度行为测试，再替换表单。** 纯函数测试与行内/新建共同使用：

```ts
it.each(["", " ", "0.5", "-1", "+1", "1e2", "101", "1000"])("拒绝 %s", (raw) => {
  expect(parseRollout(raw)).toBeNull();
});
it.each([
  ["0", 0],
  ["25", 25],
  ["100", 100],
] as const)("接受 %s", (raw, value) => {
  expect(parseRollout(raw)).toBe(value);
});
```

实现为先 `/^[0-9]{1,3}$/` 再Number并检查<=100；不trim、不增加复杂输入控件。Releases用单个 `{id,raw}` 编辑状态和新建 `rolloutRaw="100"`，删除每次list刷新清全部草稿的effect；展示固定百分比+编辑，编辑显示Input/百分号/Button。Enter非组合输入时save，Esc/cancel复原，blur无请求，校验错误留草稿。

- [ ] **Step 5：保存与刷新分别处理。** 复用现有runWrite/ref闩锁：PATCH失败保留草稿；PATCH成功先 `updateList(rows => rows.map(r => r.id === id ? {...r,rollout:value} : r))`，结束编辑，再await refresh；只有failed显示“已保存，列表刷新失败”，superseded不污染新筛选。发布/回滚/登记使用相同“写成功后刷新”的结果区分，保留现有确认框、409提示和字段限制。全程不在onBlur发PATCH。
- [ ] **Step 6：验绿并提交完整列表/灰度功能。** Releases.test补成功、取消/Esc、blur零请求、IME、防双击、新建空串、PATCH失败保草稿、PATCH成功+GET失败已确认值保留。跑上述测试、admin全量test/typecheck、`node scripts/check-i18n.mjs`，通过后提交 `fix(admin): preserve query errors and explicitly save rollout`。布局与真实审计在Task4验收，不能仅因单测通过标产品已交付。

## Task 2：媒体解析、鉴权与紧凑可恢复预览

**Files:** 修改 `server/internal/service/admin_service.go` 的MessageMedia/ExtractMessageMedia、`handler/admin.go`的MessageMedia；扩展 `service/flagged_ugc_test.go`；新 `handler/admin_media_test.go`、`router/admin_media_auth_test.go`。前端修改 `apps/admin/src/components/MessageMedia.tsx`、`pages/ModerationQueue.tsx`、`api.ts`仅媒体类型/响应字段；新 `src/__tests__/MessageMedia.test.tsx`。共享修改 `packages/ui/src/chat/{ImageLightbox,VideoPlaybackOverlay,voicePlayer}.ts*`、`src/index.ts`、对应 `src/__tests__/`。四语locale、admin Mock文件和配置见Task4。

**Interfaces:**

```ts
// apps/admin/src/api.ts：原MessageMedia字段保留。
interface MessageMediaAddition {
  thumb_url?: string;
}
// packages/ui：既有props都继续可用，只有以下可选项新增。
interface ImageRetryProps {
  onRetry?: (index: number) => Promise<string>;
}
interface VideoRetryProps {
  onRetry?: () => Promise<string>;
}
function playVoice(messageId: string, url: string, onError?: () => void): Promise<void>;
```

Go MessageMedia增加 `ThumbKey string`（内部字段，不向请求者接收任意key）；video读取主key和可选thumb_key。HTTP响应增加thumb_url且仍保留url/expires_in/message_type/object_key/file_name/width/height/duration。API使用认证组最终envelope接口，本组不实现第二套guard。

handler沿用现有ReleasePresigner的窄接口测试方式，增加私有 `adminMediaPresigner`，仅含PresignGet/PresignGetAttachment两个现有方法；NewAdminHandler仍接收原来的 `*storage.Storage`，只在参数非nil时赋给接口字段，避免typed-nil绕过503分支。handler包测试可注入签名桩验证参数与响应，主Setup接线不变；真实对象字节由Task4的MinIO验收证明。

- [ ] **Step 1：先写服务端视频与权限失败测试。** table cases覆盖2/3/4/5/8、视频有/无/坏thumb、空主key、坏JSON、text/system/E2EE；类型字段错误不panic。真实Setup及实际DB账号/token验证匿名401、普通用户/即时降权403、撤销token401、软删/撤回404；管理员合法媒体在st=nil时明确503，证明经过鉴权与消息定位且不panic。handler包再用真实AuthRequired+RequireAdmin及签名桩验证管理员200、主key/thumbKey仅来自记录、伪造query key无效。不能用c.Set假鉴权或签名桩结果冒充真实MinIO读取。
- [ ] **Step 2：最小扩展后端读链。** ExtractMessageMedia增加video白名单，主key严格string且非空；thumb_key先用json.RawMessage独立解析，仅合法非空string使用，不能因为封面字段类型错误让整个主视频JSON解析失败。handler保持主URL签名错误路径，封面失败只省略thumb_url并记录不含URL的错误类别；文件调用PresignGetAttachment，其他PresignGet，TTL仍600秒。对象读取失败不能变成空成功；三端普通成员ObjectACL不改。复用保险库组no-store设置，不重复做签名框架。
- [ ] **Step 3：先写能抓住死锁的组件断言。** MessageMedia.test.tsx在签名Promise resolve后必须能找到img，随后再dispatch load，断言Skeleton移除；不能预先dispatch不存在img或只检查骨架。补签名失败、图片404、消息变化/卸载晚到响应、点击大图重新签名、无封面视频仍可播、文件错误和弹窗拦截。

```ts
it("签名成功后先挂img，再由load结束Skeleton", async () => {
  api.getMessageMedia.mockResolvedValue({ url: "/fixtures/image.png", message_type: 2 });
  await mountCell(imageMessage);
  const img = host.querySelector("img");
  expect(img).not.toBeNull();
  expect(host.querySelector('[data-testid="media-skeleton"]')).not.toBeNull();
  await act(async () => {
    img!.dispatchEvent(new Event("load"));
  });
  expect(host.querySelector('[data-testid="media-skeleton"]')).toBeNull();
});
```

本文件的mountCell/host/api fixture沿用admin createRoot/act与vi.hoisted模式，imageMessage是包含id、type2、JSON key的AdminMessage；不依赖真实网络测试onLoad机制。

- [ ] **Step 4：接紧凑单元格。** 图片/贴纸固定48×48容器，url存在即render img，Skeleton绝对覆盖；error同尺寸Button重新签名。视频同尺寸封面/图标和播放标记，点开请求新url再开共享overlay。文本/文件名单独限宽、min-w-0和两行/中间省略，消息审核表与命中消息tab同组件。SkeletonRows补媒体行占位尺寸，使加载前后列宽/行高一致；实际零CLS由Task4量，不靠注释推断。
- [ ] **Step 5：共享浮层保留兼容并补真实状态。** 两个浮层使用UI已安装的Radix Dialog，保留Android返回、图片箭头/计数和关闭语义；初焦在关闭钮，关闭后恢复触发元素，背景不能Tab进入。固定视口内容区内先挂媒体、Skeleton覆盖，load/loadeddata后去骨架，error显示重新加载；onRetry可返回重新鉴权URL，Promise失败留错误态，关闭/换图后晚到结果丢弃。无onRetry的原调用方仍可重载原URL。Video关闭时pause、清src和load释放资源；共享测试覆盖多图边界、嵌套相册返回、安全区、虚拟列表portal位置、播放错误与焦点。
- [ ] **Step 6：语音复用与文件反馈。** UI公共index导出已有playVoice/stopVoice/subscribeVoicePlayer/voicePlayerState/currentPlayingId；playVoice仅新增可选onError，初次play reject与晚到error只对仍活动的audio报告一次。停止时先解除事件处理再pause/清src，旧Promise拒绝不能干扰新audio。admin按 `admin-media:<messageId>` 标识归属，播放按钮前取新签名，同ID再次点击停止，卸载只停自己的ID；打开视频先stopVoice。文件点击同步reserve `window.open("about:blank","_blank")` 并置opener=null，再await签名；失败或失去有效会话关闭尚未导航的窗口，成功才location.replace且放弃句柄。拦截失败可见，无保存成功假提示。
- [ ] **Step 7：验绿后提交完整媒体功能。** 运行 `LANG=C.UTF-8 pnpm --filter @yuanchat/admin exec vitest run src/__tests__/MessageMedia.test.tsx`；UI的ImageLightbox/VideoPlaybackOverlay/voicePlayer/MessageBubble/ConversationMediaView回归；server下 `go test ./internal/service/ ./internal/handler/ ./internal/router/ -count=1`。admin/UI/shared typecheck与i18n全绿后提交 `fix(admin): restore compact authorized media previews`。真实MinIO字节、Range、解码、TTL到期和三端返回仍须Task4验证。

## Task 3：状态UGC的安全处置与验证码只读审计

**Files:** 修改 `server/internal/model/flagged_ugc.go`、`service/user_service.go`、`repository/user_repo.go`、`service/admin_service.go`、`service/flagged_ugc_test.go`、`repository/user_repo_test.go`；新增 `service/admin_ugc.go`及相关状态并发测试；修改admin `ModerationQueue.tsx`、`AuditLogs.tsx`、`api.ts`（只加审核类型及新查询封装）。新建 `repository/admin_verification_codes.go`、`service/admin_verification_codes.go`、`handler/admin_verification_codes.go`、相应`*_test.go`及 `router/admin_verification_codes_test.go`；router.go新增GET注册。四语locale补齐，认证组OTP热路径不改。

**Interfaces:** 保持 `ResetFlaggedUGC(ctx,actorID,recordID) error` 与现有reset/dismiss HTTP形状，新增私有status事务分支；不为展示增加第二个reset端点。

```go
// UserRepository：实际提交字段的资料白名单；空map不更新，不提供Save兜底。
func (r *UserRepository) UpdateProfileFields(ctx context.Context, id uuid.UUID, fields map[string]any) error
// AdminRepository：投影不含Code，不能返回model.VerificationCode。
type AdminVerificationCode struct {
    ID uuid.UUID `json:"id"`
    Target string `json:"target"`
    Type int16 `json:"type"`
    CreatedAt time.Time `json:"created_at"`
    ExpiresAt time.Time `json:"expires_at"`
    Used bool `json:"used"`
}
func (r *AdminRepository) SearchVerificationCodes(ctx context.Context, target string, purpose *int16, offset, limit int) ([]AdminVerificationCode, int64, error)
func (s *AdminService) SearchVerificationCodes(ctx context.Context, target string, purpose *int16, page, size int) ([]repository.AdminVerificationCode, int64, error)
func (h *AdminHandler) ListVerificationCodes(c *gin.Context)
```

前端 `listVerificationCodes(target:string,type:1|2|undefined,page:number,size=20):Promise<Page<AdminVerificationCode>>` 复用最终pagedGet；DTO仅对应上述六字段。AuditLogs在同页用两个子组件分别持有查询状态，新页签通过 `?tab=verification` 可直达，默认管理操作。target精确查询（最大255字节），type缺省/1/2，非法type400；page/size沿用pageParams的默认/钳制行为。

- [ ] **Step 1：先写状态打标与竞态断言。** flagged_ugc_test使用newUGCFlaggedSvc/testDB现有夹具，覆盖干净/空/nil状态、命中仍保存且新增status类型、emoji/duration单改不新增。新增两条关键回归：资料仅改昵称不得重写状态；管理员处理旧状态后新的干净状态保留。并发测试用已存在的testutil.NewPooledDB，建立两个独立事务/连接并用屏障控制交错；testutil.NewDB返回单事务，不用于证明真并发。

```go
// 单线程顺序的最小保护断言，另用两个连接验证更新/处置并发。
bad := testBadWord + "状态"
_, err := userSvc.UpdateProfile(ctx, user.ID, ProfilePatch{StatusText: &bad})
require.NoError(t, err)
var rec model.FlaggedUGC
require.NoError(t, db.Where("ugc_type = ? AND user_id = ?", "status", user.ID).First(&rec).Error)
clean := "已修正"
_, err = userSvc.UpdateProfile(ctx, user.ID, ProfilePatch{StatusText: &clean})
require.NoError(t, err)
require.NoError(t, adminSvc.ResetFlaggedUGC(ctx, actor.ID, rec.ID))
require.NoError(t, db.First(&user, "id = ?", user.ID).Error)
require.Equal(t, clean, user.StatusText)
```

复用仓库已安装的testify/require或现有testing断言，不新增Go测试依赖。测试需同时断言handled_at落库、reset_status审计applied=false，不能只看HTTP200。

- [ ] **Step 2：稀疏资料更新和状态打标一起实现。** 新UpdateProfileFields只接受nickname/avatar_url/bio/gender/status_emoji/status_text/status_expires_at，其他键返回错误；只UPDATE现存未软删行。UserService从ProfilePatch构建字段，保留当前状态过期计算，再读最新user返回；审核只使用本次提交文本。管理员默认昵称重置改调同方法仅写nickname。迁移当前两个生产Update调用方及对应仓储回归，保留认证组“资料更新不能覆盖token_version/密码/role/status、不复活软删账号”的断言；旧Update无生产调用后删除，不留全资料快照写回后门。
- [ ] **Step 3：status处置原子提交。** ResetFlaggedUGC遇status委托私有 `resetFlaggedStatus(ctx,actorID,recordID) error` 并直接返回。该函数在同一PG事务内重新 `SELECT flagged_ugc FOR UPDATE`，确认type/userId；handled则幂等返回；用参数化条件 `id=userID AND status_text=record.Content` 清status_text（只此一列），记录RowsAffected>0为applied。随后handled_at与AdminActionLog(action=reset_status,record_id,applied)同事务写入。任何一步失败全部回滚，不调用先提交再best-effort的audit helper。用户不存在/文本已修正时仍关闭旧记录，记录applied=false。与dismiss竞争靠同一记录行锁/handled CAS，至多一个审计。
- [ ] **Step 4：接UGC类型、反馈与三端边界。** ModerationQueue的类型映射增加status，按钮/ConfirmDialog明确“清除命中的状态文本”，结果用“已处理”。当前请求busy防双击，失败显示翻译错误且保留记录，处理成功后await查询刷新并区分刷新失败。保持旧nickname/bio/group/moments分支原语义，不新增全站审核工作流。用户三端验证通过GET/me或重新进入资料读取当前状态，不承诺未增加的即时WS同步。
- [ ] **Step 5：先写验证码字段白名单与权限测试。** 预置两种type、不同target/时间、used与相同created_at不同id，断言过滤、count、created_at/id倒序和分页。在仓储测试的GORM Session注入仅测试用logger.Trace捕获实际执行SQL，调用真实SearchVerificationCodes后单独识别列表SELECT，归一化标识符引号/表名前缀，断言列集恰为 `id,target,type,created_at,expires_at,used`，不含code、`*`或`table.*`；Count查询单独处理，不拿count(*)误判列表投影。把列表改成SELECT *必须使此断言失败，即使随后映射安全DTO也不例外。继续把识别性测试Code写入DB，断言repository DTO和HTTP响应均不含该字段/值；空结果data=[]。用真实Setup验证匿名401、普通用户403、管理员200、降权/撤销后拒绝、非法type400/过长target400。不读取用户真实验证码，不为捕获SQL新增生产查询框架。
- [ ] **Step 6：增加最小只读链路。** AdminRepository显式Select `id,target,type,created_at,expires_at,used`，参数化Where target/type，Count后分页Scan到AdminVerificationCode；不选择Code，不改VerificationCodeRepository.Create/MarkUsed。AdminService仅负责page→offset，复用已有AdminRepository不增加constructor依赖。handler复用Paginated与RequireAdmin路由组，响应no-store。当前已有target/expires索引足够支持精确target筛选，先不加未经测量的新索引/迁移。
- [ ] **Step 7：审计页签与文案。** AuditLogs保留既有管理操作页签，验证码页签用usePagedQuery、Table/SearchBox/类型筛选/分页，显示六字段中的业务列。used=false写“未标记”，展示“记录写入不代表送达，使用标记可能不完整”的解释；不要推导“发送成功/失败”“已验证/未验证”。新增type翻译，不输出内部枚举标签；不加原码列、详情抽屉、CSV导出或重发按钮。Mock四态及权限错误保持与其余列表一致。
- [ ] **Step 8：测试全绿后提交审核功能。** server下运行 `go test ./internal/repository/ ./internal/service/ ./internal/handler/ ./internal/router/ -count=1`，状态并发针对用例另跑race；admin ModerationQueue/AuditLogs/api测试、typecheck、四语检查。通过后提交 `feat(admin): audit status text and verification records`，实际三端/后台验收随后执行。

## Task 4：四态Mock、真实管理Web与共享能力三端验收

**Files:** 新 `apps/admin/src/mocks/{browser,handlers}.ts`、`apps/admin/public/mockServiceWorker.js`（由MSW生成）、`apps/admin/public/fixtures/{admin-image.png,admin-voice.webm,admin-video.webm,admin-file.txt}`、`apps/admin/src/__tests__/setup.ts`、`apps/admin/e2e/playwright.config.ts`、`apps/admin/e2e/{media,releases,audit}.spec.ts`；修改 `apps/admin/src/main.tsx`、`apps/admin/vitest.config.ts`、`apps/admin/package.json`、pnpm-lock.yaml、`.github/workflows/ci.yml`仅本组门禁。文档后续更新 `docs/CHAT_API.md`、`DEVELOPMENT.md`、`FEATURE_MECHANISMS.md`，本次不编辑；证据用 `docs/superpowers/research/2026-11-08-admin-reliability-acceptance.md`（实际跨日用执行日期）。

**Interfaces:** admin新增脚本 `dev:mock`（`VITE_ENABLE_MOCK=true vite --port 5176`）、`test:e2e`（`playwright test --config e2e/playwright.config.ts`）；普通dev默认仍真实后端。不改dev.mjs的三端启动模型。Mock worker仅 `import.meta.env.DEV && VITE_ENABLE_MOCK==="true"` 动态加载，生产无入口；不复用会吞启动失败的共享worker初始化，admin mock启动失败直接阻断测试，不能穿透真后端。

- [ ] **Step 1：补本组必要测试声明与初始化。** admin直接声明已在workspace使用的 `msw ^2.14.6`、`@playwright/test ^1.61.0` 为devDependencies并更新锁文件，不装新技术栈。MSW worker用 `pnpm --filter @yuanchat/admin exec msw init public --save` 生成。Vitest setup固定i18n为en-US、配置React act环境，afterEach卸载/还原fake timers和本测试产生的auth状态；不删除用户文件。Releases/api401及已提交的apiSession.test.ts沿用 `516ba4e` 的稳定sessionId夹具，保留迟到响应、AbortError取消、最终401只清原身份的核心断言。
- [ ] **Step 2：admin API四态齐备。** handlers覆盖当前api.ts实际端点：10处列表、媒体签名、验证码记录、status/reset/dismiss、release创建/修改/发布/回滚，以及启动概览需要的stats、storage-stats、stats/timeseries、push-subscriptions；既有ban/unban/reset-avatar、解散、删消息/清flag、贴纸上下架/官方标记、举报处置按已有响应shape补齐，不能让Mock穿透真实写接口。复用shared的登录/刷新handlers。读取端点有正常/空/500/延迟，写端点的空态用目标不存在404；媒体正常URL指向本地可解码PNG/音频/视频夹具，空媒体404而非空url。新增mock模块内 `setAdminMockScenario("normal"|"empty"|"error"|"slow")` 只供dev/测试导入，生产tree-shake，不增页面调试控件；任何未处理/api/v1请求使测试失败。MSW Node测试通过setupServer复用相同handlers验证信封和四态；E2E确认worker激活后操作。

媒体夹具在本机已安装的 `/usr/bin/ffmpeg` 生成1秒纯色画面/440Hz声音：PNG为64×64，音频用WebM/Opus，视频用WebM/VP8+Opus；文件为纯文本测试说明。小夹具随测试提交，CI只读取，不新增ffmpeg运行依赖。真实验收另用用户端实际上传格式确认编解码能力，不以合成WebM通过外推所有格式。

- [ ] **Step 3：新admin E2E与现有CI连接。** playwright.config.ts只启动5176的admin dev:mock并用Chromium；locale固定zh-CN，复用已安装浏览器目录，不改已有web项目。media.spec量48×48缩略、慢加载到load时行高/列宽/PerformanceObserver layout-shift总和=0，验证真实资源解码、点击重签、播新停旧/离页停、文件错误和弹窗拦截。releases.spec覆盖保存/Esc/blur/200%缩放；audit.spec覆盖四态、status处理和验证码无Code。CI现有E2E作业追加admin命令和失败报告路径，frontend补admin typecheck；不能用现有5173用户端E2E声称admin通过。
- [ ] **Step 4：真实管理Web。** 读browser-harness技能，使用已授权专用测试账号，`pnpm dev:server` 和 `pnpm --filter @yuanchat/admin dev` 连接真实Go/PG/MinIO；禁用Mock并核实Network请求。由测试用户真实发送图片/贴纸/语音/视频/文件，在MessageAudit与命中消息页签读真实字节/播放；错误重试重新鉴权，主视频缺封面仍可播。测实际Content-Type/Range、已有签名过期后重试、新请求在普通账号/降权/撤销后被拒；不要把签名URL字符串存在当对象读取成功。
- [ ] **Step 5：真实灰度与审计。** 仅登记隔离测试版本，100→部分→0，保存后重新加载仍为已提交值；失焦/取消/Esc无PATCH。使用网络故障制造“PATCH成功、GET刷新失败”，确认值保留且消息区分。基础与格式变体分别核验：不是把变体比例当基础继承。检查实际admin_action_logs，发布/回滚仍需确认；不修改生产正式版本，不触发release。
- [ ] **Step 6：真实状态与验证码只读入口。** 用户端设置测试敏感状态，admin队列出现status记录；匹配时只清text，emoji/expiry不改；用户先改成干净文本再处理旧记录，新文保留。并行reset/dismiss只一条处置审计，普通用户不能调用。验证码通过本轮专用收件地址的正常注册/找回请求产生记录；admin仅见target/type/time/used，Network响应不含code，发送失败记录不被标“已送达”。不向真实第三方地址发测试邮件，不读取用户真实验证码。
- [ ] **Step 7：共享能力三端回归。** Web、真实Linux Tauri、Android新构建分别验证ImageLightbox图集/重载错误、VideoOverlay播放关闭、语音停止、焦点与安全区、Android返回只关闭最顶浮层，以及状态更新后重新读取资料。原生使用 `pnpm dev:desktop` / `pnpm dev:android` 或 `pnpm build:pkg` 的新测试包；记录源码/包/设备ABI/WebView。无真机先模拟器，不把移动viewport当Android验证，不外推Windows/macOS或编解码器支持。
- [ ] **Step 8：机制/API/命令同步及当前CI。** CHAT_API补thumb_url、status UGC条件处置与verification-codes投影；DEVELOPMENT补admin mock/E2E及真实启动命令；FEATURE_MECHANISMS以图表+文字记录媒体加载/失败重签、灰度“写成功→刷新失败”、状态修改/旧记录处置并发，不贴源码路径或代码。MASTER_PLAN/README由主agent统一写，只按新证据收口，README仅变化的核心管理页面实图。

本组真实验收和自动回归通过后，在最终feature SHA执行总计划完整门禁（包括admin的新门禁），不引用旧测试数字：

```bash
pnpm check
LANG=C.UTF-8 pnpm test --force
LANG=C.UTF-8 pnpm test:coverage --force
pnpm exec turbo run typecheck --force
pnpm --filter @yuanchat/web exec tsc --noEmit
pnpm --filter @yuanchat/desktop exec tsc --noEmit
pnpm --filter @yuanchat/admin typecheck
pnpm --filter @yuanchat/web test:e2e
pnpm --filter @yuanchat/admin test:e2e
```

server/：

```bash
go vet ./...
go test ./... -count=1 -coverprofile=coverage.out -covermode=atomic
node ../scripts/check-coverage.mjs 40 coverage.out
go test -race ./internal/ws/ -count=1
```

状态处置并发用例另跑相应service/repository race；保留 `516ba4e` 的认证回归（明确包含apiSession.test.ts/api401.test.ts）、普通ObjectACL、群聊/私聊、用户端共享浮层回归。仅停止本组自己启动的环境，不影响其他工作。最后提交本组验收文档，集成dev/二次CI/推送/精确SHA远端CI核对交总计划，不独立推远程。

## 覆盖核对与真正待决项

| 要求                                      | 实现和证明位置                                  |
| ----------------------------------------- | ----------------------------------------------- |
| 骨架死锁、紧凑图片/贴纸、音视频与文件失败 | Task2解析/组件/共享播放器；Task4真实字节与布局  |
| 专用鉴权、软删/撤回、封面可选、TTL        | Task2真实路由；Task4权限/过期重新签名           |
| 10个分页调用、保留同查询数据、乱序防护    | Task1统一hook/Table接线；Task4四态              |
| 显式灰度与新建校验、写成功后刷新失败      | Task1字符串解析和确认值更新；Task4真实版本/审计 |
| status打标、不误清新资料、资料并发不复活  | Task3稀疏更新与status事务；Task4三端读取        |
| 验证码入口、代码秘密不出网、审计语义      | Task3投影/鉴权；Task4后台Network与专用发送记录  |
| 四语、es2019、Mock、真实三端、机制文档    | 各Task局部测试；Task4完整门禁和记录             |

没有阻挡实施的产品选择。使用停止而非暂停语义、精确target查询、验证码不展示Code、状态只清匹配文本、管理端维持桌面Web定位，均为复用既有能力的最小方案。邮件送达跟踪、原始验证码查看、任意对象签名、在线文档阅读器、全站无障碍重构不在本组，不能借此增加审批或延误已授权主体。

## 执行记录

- 2026-11-08：完成现状核实与设计/计划编写；codebase-memory首轮搜索成功，后续连接关闭后定向读源码。认证依赖已更新为完成提交 `516ba4e`，明确复用isCurrentSession并保留apiSession.test.ts；验证码仓储验证追加实际SELECT六列白名单，DTO/HTTP泄漏断言保留。未写业务代码、未安装依赖、未运行功能测试/构建或服务、未查询生产数据、未提交。所有管理组实施步骤保持未勾选。
