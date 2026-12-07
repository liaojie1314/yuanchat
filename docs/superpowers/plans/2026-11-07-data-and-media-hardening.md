# 数据安全、媒体与可靠性总执行计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 尽量完成既有真实技术债与新增下载/管理端问题，以本次真实验收和完整 CI 作为完成依据。

**Architecture:** 保留现有单体与三端共享层，按独立子系统制定具体设计及实施计划后逐组执行。
总计划负责范围、依赖、验收、集成和提交，MASTER_PLAN 仍是债务状态唯一真源。

**Tech Stack:** React 19、TypeScript、Vite es2019、Tauri 2/Rust/Kotlin、Go 1.25、PostgreSQL、Redis、MinIO。

**Spec:** [总设计](../specs/2026-11-07-data-and-media-hardening-design.md)。

## Global Constraints

- 基线是本地 dev；所有本轮代码和文档都在 `feature/data-and-media-hardening` 完成。
- 完整功能点或修复验证后本地提交，使用 `<type>(<scope>): <subject>`；不逐点提交、不压缩已有历史。
- 文档都在 `docs/`；技术债仅登记于 MASTER_PLAN「未做清单总览」，核心清单仅描述产品能力。
- 代码探索先使用 codebase-memory MCP，编辑前读取文件；复用现有服务、组件与平台能力。
- 注释使用中文；所有导出函数、组件、Store、Hook 与 Go 导出项有 JSDoc/godoc，先写意图注释。
- 用户可见文案走 react-i18next，并维护 zh-CN、en-US、ja-JP、ko-KR 四语。
- Vite `build.target=es2019`；新增 Web API 做能力检测，不能只依赖 TypeScript 编译通过。
- 前端 API 有 MSW 正常、空、错误、加载四态；图片和列表固定骨架占位，目标零 CLS。
- 保持现有单体服务、进程内 Hub、三端共享 IDB、媒体独立助手与对象授权判定的架构边界。
- 新服务端帧及字段同步 Go/TS 契约与 golden；兼容字段尾部追加、指针加 omitempty。
- 单组测试通过后推进下一组；主 agent 承担实现、集成或验证并作最终审查，子 agent 使用 gpt-6-astra。
- Web 使用 browser-harness 与 Playwright CLI 连接真实后端；MSW 验证单独记录。
- 桌面运行真实 Tauri；原生改动重新构建安装。Android 通过 adb 核实设备、系统、ABI、WebView 和应用版本。
- 模拟器不能替代对应 ROM、ARM 手机、多摄像头、Windows/macOS 或母语者验收；缺证据保持未验。
- 前端测试和覆盖率统一 `LANG=C.UTF-8`；保留断言、覆盖率门槛、默认包并发和真实数据库测试。
- feature 与合并后的 dev 分别跑完整本地 CI；dev 推送后核对精确提交的远端 CI。
- 仅停止本轮启动的进程、清理本轮拥有且已无用途的产物，保留用户数据及必要证据。

## 子系统顺序与范围控制

各行进入实现前都有独立具体计划，包含文件、接口和可执行测试；不向 agent 派发只有
目标没有设计的系统。后续子计划按届时代码展开，避免把当前估计的函数签名固化成错误
模板。已批准的产品行为不重复询问；新增实质产品选择通过异步问题确认，其他工作继续。

| 顺序 | 子系统           | 工作清单与验收出口                                                                                                |
| ---- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1    | 认证可靠性       | 执行 [认证计划](2026-11-07-auth-reliability.md)：REST/WS 吊销、封禁、OTP 归属与消费、真实装配和三端               |
| 2    | 本地安全与多标签 | `crypto/keyStore`、`localdb`、同步/待发层和原生注入；独立主密钥、迁移、解锁、棘轮串行、历史保留；三端存储残留检查 |
| 3    | 管理端与审核     | `MessageMedia`、灰度、usePagedQuery、admin media API、状态 UGC与验证码审计入口；实际素材、权限、审核和保存反馈    |
| 4    | 下载和更新       | 流式下载/校验、目录状态、SAF/已下载入口、兼容 ABI、Markdown、下载面板、目录迁移选择评估；新原生包与两源安装       |
| 5    | 消息与贴纸       | CAS、转发视频、相册坏行、贴纸稳定分页/数量事务、长文本、群已读；真实多连接和多账号即时消息                        |
| 6    | 可达性与状态     | 字号修复/设置、reduced motion、模态焦点、读屏增量、统一空错、快捷键/引导/连接状态；键盘/布局/读屏证据             |
| 7    | Linux 通话       | 停采/设备/关键帧、助手恢复、探测缓存；保留独立助手，弱网适应先取得统计和真实基线                                  |
| 8    | 性能与容量       | C5-C9/B9 先测量，批量查询、资源预算、WS负载、旧 WebView与移动内存；记录可复跑测量及平台边界                       |
| 9    | 质量与历史记录   | coverage 正式依赖、全 workspace tsc、DS与关键分支补测、按实测上调门禁；核实所有残留旧债                           |

本地离线搜索、拼音匹配、下载目录迁移、贴纸页能力、二维码限流及其他低等级条目
在其相关子系统展开时逐项检查现有依赖和验收条件，不因等级低自动跳过。视频录制、
云草稿、多账号/设备管理等记录需辨明是独立产品能力还是已承诺债务，不擅自改其立项结论。
必须保留的设计取舍、系统限制与外部人力条件，在债表明确现象、证据及可完成条件。

## Task 1: 基线、设计与审计归档

- [x] 检查工作区、本地 dev 与 origin/dev；保留两个本地未推送提交。
- [x] 从 `1196df9` 建 feature，接入文档归并 `78c5476`，不更改 main/dev 指针。
- [x] 读取 AGENTS、Claude 记忆、MASTER_PLAN、相关设计/计划与当前 CI。
- [x] 三个 gpt-6-astra agent 完成连贯审计，主 agent 核验 E2EE/认证/基线及设备。
- [x] 用户扩大为尽量解决全部既有债，并确认本地安全与 Android 文件方向。
- [x] 总设计与认证设计审阅，修正找回发送失败的冷却归属及新连接误踢边界。
- [x] 完成文档格式及链接检查，提交本轮完整设计、审计与首组计划。

审计文档：

- [认证与消息](../research/2026-11-07-auth-message-debt-audit.md)
- [客户端存储、通话与性能](../research/2026-11-07-client-storage-performance-audit.md)
- [管理端、可达性与质量](../research/2026-11-07-admin-accessibility-audit.md)

## Task 2: 逐组实现和验收

- [x] 认证可靠性。
- [ ] 本地安全与多标签。
- [ ] 管理端与审核。
- [ ] 下载与更新。
- [ ] 消息与贴纸一致性。
- [ ] 可达性与页面状态。
- [ ] Linux 通话。
- [ ] 性能与容量。
- [ ] 质量门禁和旧记录复核。

每组保存：开始/结束提交、实际测试命令与退出码、真实设备/版本、通过和未验项目、
问题修复与残留原因。源码已实现但真实验收未通过的项目不勾选。主 agent 负责跨文件
集成及最终审查；agent 一次承担完整功能组，明确文件归属，不并写同一文件。

## Task 3: feature 全量门禁

全部已实现组通过验收、未实现的外部阻塞明确登记后，在最终 feature 提交执行；已实现
但未通过测试或适用真实验收的功能不得合并。不得使用旧缓存结果
代替本轮验证。CI 依赖与配置如被本轮修订，以下命令同步更新为最终 workflow 的等价步骤。

```bash
pnpm check
LANG=C.UTF-8 pnpm test --force
LANG=C.UTF-8 pnpm test:coverage --force
pnpm exec turbo run typecheck --force
pnpm --filter @yuanchat/web exec tsc --noEmit
pnpm --filter @yuanchat/desktop exec tsc --noEmit
pnpm --filter @yuanchat/web test:e2e
```

在 `server/`：

```bash
go vet ./...
go test ./... -count=1 -coverprofile=coverage.out -covermode=atomic
node ../scripts/check-coverage.mjs 40 coverage.out
go test -race ./internal/ws/ -count=1
```

- [ ] 保存最终 feature SHA 对应的完整检查与真实验收记录，处理所有失败。
- [ ] 审查全部差异、契约、四语、生成文件和 README 核心页面截图。

## Task 4: 保留历史合并、再次门禁与远端确认

- [ ] 确认工作区已提交，`git switch dev`，`git merge --no-ff feature/data-and-media-hardening -m "chore(integration): merge data and media hardening"`。
- [ ] 在合并后的 dev 再执行 Task 3 全部命令，记录 merge SHA，失败先修复并复验。
- [ ] 全绿后 `git push origin dev`，核对该 SHA 的远端 Frontend、Backend、E2E 与新增作业全绿。
- [ ] 远端失败则修复、完整验证并跟进，不以已推送为结束。
- [ ] 记录本地功能提交、merge SHA 和 CI URL；纯文档结果仅本地提交。

## Task 5: 环境和证据收尾

- [ ] 停止本轮 dev 链路、Tauri、模拟器、助手及本轮容器；保留原先就运行的用户进程。
- [ ] 删除本轮无用途的临时 env、缓存、日志与构建产物，保留共享工具链、用户文件和必要证据。
- [ ] 回写 MASTER_PLAN 真正完成/残留债；报告平台、结果、提交与远端 CI，不外推未测平台。

## 执行记录

- 2026-11-07：完成只读核查及扩大范围；分支建立，产品决定已记录；当前进入认证首组。

- 2026-11-08：认证组完成真实 PostgreSQL/HTTP/WS、并发回归和 Web/Linux/Android/管理端验收；管理端遗漏的分页 GET 会话保护一并修复。额外 Linux Opus 协商缺陷在 `3b3a3bd` 修复并通过新客户端实际双向媒体及清理验收；本地证据目录静态检查范围在 `5ec714d` 对齐。准备进入本地保险库组，未执行 dev 集成或推送。

- 2026-11-14：恢复“续处理债”会话保留的修改，继续沿用本计划范围与 dev 集成门禁。头像同步补齐两项独立审查缺陷；更新说明与默认右键菜单、认证页键盘回归通过，已构建安装 Android x86_64 调试包并开始真实客户端验收。保险库迁移层针对性检查通过，进入独立审阅，尚未接入生产聊天或迁移真实账号数据。各完整修复验收后分别提交，MASTER_PLAN 保留尚未完成事项。

- 2026-11-14：保险库迁移层完成修复波 1 复审，两项 P1（大档案登出丢块、验证后锁定/退休仍删源）均已解决；shared 191、desktop 29、Chromium 7 及原独立探针 4 项通过。迁移层按完整能力提交，产品接线与真实迁移仍未启动。Linux 更新说明与三类窗口右键已完成实际 UI 验收；Android 认证键盘录帧仍有白带，继续定位原生布局时序，不按 Hook 回归核销。
