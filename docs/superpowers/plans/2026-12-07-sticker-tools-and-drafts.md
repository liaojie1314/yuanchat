# 贴纸导入、贴纸 DIY 与草稿云同步实施计划

> 执行使用 superpowers:subagent-driven-development 和 test-driven-development。分组独立验收，主 agent 审查并集成。

**目标**　从 ZIP 导入个人收藏与商城，交付贴纸 DIY 和草稿云同步，核销相关技术债。

**架构**　ZIP 和 DIY 走共享 React UI，复用贴纸对象和商城事务。草稿复用会话成员与保险库，REST 提供快照和条件写，WebSocket 向本人广播版本。

**技术栈**　React 19、TypeScript、Vite ES2019、Tauri 2、Go 1.25、PostgreSQL、MinIO、Redis。

**Spec**　[设计](../specs/2026-12-07-sticker-tools-and-drafts-design.md)

## Global Constraints

- 基线是本地 `dev@3fb61aa`，开发分支 `feature/sticker-tools-and-drafts`。功能全验后 `git merge --no-ff` 合回 `dev`。
- 完整功能或修复通过专项测试后提交，使用 `<type>(<scope>): <subject>`，中文 subject，无版本号或 `Co-Authored-By`。
- 代码发现先用 codebase-memory MCP，编辑前读文件，优先复用现有逻辑。导出项用中文 JSDoc/godoc，关键事务、并发和错误分支先写意图注释。
- 用户文案来自四语本地化。新增前端 API 的正常、空、错误、加载用 MSW 覆盖。图片、列表保留固定骨架，避免布局漂移。
- Web、桌面和 Android 共享入口，保持 `build.target=es2019`，旧 WebView 的文件读取使用兼容路径。新增依赖在使用包中声明。
- PostgreSQL 新迁移使用 024 和 Up/Down。新增服务端消息帧同步 Go、TS、golden 及 `payloadPrototypes`。只向有权读取的对象和账号发数据。
- 按功能依次完成测试，再进入下一个。子 agent 至多两个，按完整功能分工。
- 验收走本机真实后端，Web 用 `playwright-cli`，Linux 跑新编译的原生 Tauri 并隔离显示和输入。Android 用 adb，分别记录模拟器和 USB 结果。
- 最终 feature 提交及合并后的 `dev` 都跑 `.github/workflows/ci.yml` 的完整检查，前端测试与覆盖率 `LANG=C.UTF-8`。全绿后推送，核对精确提交的远端 CI。
- 只清理本次拥有的进程、专用测试账号数据和临时产物。样本、凭据、预签名 URL 及原始日志不入 Git。

## 文件与任务顺序

### 1. ZIP 到收藏与商城

- [x] 在 `packages/ui/src/stickers/` 写 ZIP 读取测试。用小型 STORE/DEFLATE 夹具断言 UTF-8、CRC、图像尺寸、重复、边界、坏档案、无 Blob.arrayBuffer 的路径。`EmojiPicker.test.tsx` 和 `StickerPublishView.test.tsx` 覆盖空、加载、错误和结果，商城断言发布前零网络上传、来源为 upload、收藏计数不动。
- [x] 使用 `@zip.js/zip.js` 2.25.1 的 JS 解压入口，懒加载并禁用原生压缩流和库内 Worker。以 Blob 切片 Reader 和具备按实际字节限额的 Writer 读取。预检结果保存条目元数据和按需读取函数，单条持有字节，保留原 MIME 与内容哈希。
- [x] 收藏侧接入 `EmojiPicker.tsx`，复用 `api/stickers.ts` 的本人列表和登记，沿用上传票据。通过已返回的 `content_hash` 提前跳过已收藏内容，服务端结果确认去重。遵守容量、限流、账号切换与可重试失败。刷新收藏展示。
- [x] 商城侧接入 `StickerPublishView.tsx`，将 ZIP 候选保留在表单，允许选择和取消，提交后才分批直传。`stickerUpload.ts` 提供不压缩的直传器；已上传对象用于失败重试。ZIP 封面从原文件读字节直传。只提交一个完整的公开包。
- [x] 补 `packages/shared/src/mocks/handlers.ts` 和四语文案。扩展 `apps/web/e2e/stickers.spec.ts` 与 `sticker-market.spec.ts`，检查两条入口、重复、结果文案及商城对第二账号可见。运行 `pnpm --filter @yuanchat/ui test StickerZip EmojiPicker StickerPublishView`、相关 shared 及 Chromium E2E，再提交。

- [x] 核对 ZIP 换档失败时撤销上一档候选，商城手选内容保留。上传票据绑定账号，测试有权收藏与发布、跨账号拒绝及历史素材读取。

### 2. 贴纸 DIY

- [x] 测试裁剪坐标、文字和透明 PNG 的导出、取消、上传失败留稿。从收藏与发布表单进入，验证成品通过同一上传和发布接口。
- [x] 在 `packages/ui/src/stickers/` 实现共享制作界面和画布渲染。复用设计系统浮层、现有贴纸上传、发布选择器和账号状态。源文件使用短生命周期对象 URL，缩放或移动只更新裁剪参数，导出后上传 PNG。
- [x] 在前端专项单测、Chromium E2E 和四语检查通过后提交。

### 3. 草稿云同步与超长文本

- [x] 在 PostgreSQL 测试中验证新成员代次、同版本并发更新、条件清空、退群重加、非成员和 E2EE 首次登记。迁移 `024_conversation_drafts.sql` 给 `conversation_members` 增文本和版本。带成员 UUID 和预期版本条件更新，清空为带版本的空文本。
- [x] 在会话草稿仓储、handler 和 router 接 `GET/PUT /api/v1/conversations/:id/draft`，向本人发 `conversation.draft_updated` 元数据帧。普通单聊校验双方已登记加密身份，按用户 ID 顺序加锁，并在身份登记的同一事务删除对应旧云草稿。群聊的草稿以成员身份隔离。
- [x] 共享层新增草稿 API、本地保护行和同步状态。复用保险库的 meta、加密封套和写租约，按会话串行读写。接重连、换号和草稿事件。避免迟到快照覆盖正在编辑内容；冲突时以界面选择决定。
- [x] Composer 分开普通稿和编辑稿。在途发送保留发送时的草稿代次与版本，待发持久化后收起本地稿，ACK 条件清除云稿；较新输入或另一端新版保持原样。
- [x] 补 4,000 和 4,001 码点测试。新消息与编辑提交共用 Unicode 码点前置检查，拒绝时不清空正文、引用或提及。REST 4004、WS 400 保持既有分类，使用 `TEXT_TOO_LONG` 区分超长并提供四语提示。
- [x] 覆盖 shared、UI 和三端共有的 Chromium 流程。执行 `go test -count=1 ./internal/repository ./internal/router ./internal/handler ./internal/ws -run 'Draft|GoldenServerFrames|Edit'`、`LANG=C.UTF-8 pnpm --filter @yuanchat/shared test draft`、`LANG=C.UTF-8 pnpm --filter @yuanchat/ui test ComposerDraft ChatWindowEditSave`、受影响 E2E 以及 i18n。草稿和超长修复按完整事项提交。

### 4. 真实验收

- [x] 复验同签名用途的同对象 key 合并八次调用只产生一次签名，并检查失败后的重试。真实贴纸读取计数归档。只凭结果核销台账。
- [x] 用独立 Vite 端口连接本机真实后端，Playwright CLI 使用独立配置。测试两份真 ZIP 的收藏导入、重导、商城包提交与另一账号使用。每端结果记录识别、导入、跳过、公开包数量、动画与失败夹具。
- [x] 用 `pnpm build:pkg` 生成 Linux Tauri 和 Android 调试产物。Linux 在独立 Xvfb 与 dbus 会话中运行此次编译的程序，隔离应用数据后用 AT-SPI、键鼠与截图驱动真实窗口。Android 通过 adb 安装此次构建，记录设备、ABI、WebView 和包来源；若进入真机先请用户接线授权，`adb devices -l` 复核，单独记录。
- [x] 同一真实账号的 Web、Linux、Android 互验云草稿、冲突与发送后的清除。不同账号验隐私，使用独立记录核对加密会话留本地。
- [x] 同步 `docs/FEATURE_MECHANISMS.md`、`docs/CHAT_API.md`、`docs/DB_SCHEMA.md`、`docs/MASTER_PLAN.md` 和实际验收记录。将已修债移入已解决，按等级登记仍存在的真实问题。
      三端数据、缺陷复验和平台边界见[真实验收](../research/2026-12-07-sticker-tools-and-drafts-acceptance.md)。

### 5. 合并门禁

在 feature 最终提交及合并后 dev 各重跑 `node scripts/check-i18n.mjs`、`LANG=C.UTF-8 pnpm test`、`LANG=C.UTF-8 pnpm test:coverage`、Web 和 desktop 的 `npx tsc --noEmit`、`pnpm --filter @yuanchat/web test:e2e`、后端 `go vet ./...`、`go test ./... -coverprofile=coverage.out -covermode=atomic`、40% 覆盖率门禁和 `go test -race ./internal/ws/`。监视对应推送 SHA 的三个远端作业结果。
