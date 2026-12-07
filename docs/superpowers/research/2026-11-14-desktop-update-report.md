# 桌面更新说明与右键菜单修复报告

日期：2026-11-14。分支：`feature/data-and-media-hardening`。本报告仅覆盖更新说明和桌面 WebView 默认菜单，不代表整批功能或原生平台验收完成。

后续真实 Linux Tauri 窗口和 AppImage 打包/启动的结果见[原生验收记录](2026-11-14-desktop-fixes-acceptance.md)；下文保留实现阶段的检查时间与边界。

## 根因与范围

先使用 codebase-memory 搜索并追踪 `UpdateChecker`、`AndroidUpdateCard`、`openExternal`、桌面 `main` 入口及 `contextmenu`，再核对源码、调用点和插件类型定义。

- 桌面 `UpdateChecker` 只显示版本和进度，没有读取 updater 插件返回的 `Update.body`。
- `AndroidUpdateCard` 将 `notes` 原样放在 `whitespace-pre-wrap` 段落；标题行不换行，说明没有长词换行或高度约束。
- 桌面所有页面均进入同一 `main.tsx`，没有取消 WebView 默认右键菜单；消息自定义菜单有独立的 React `onContextMenu`。
- 调用链为桌面 `SettingsPage` 按平台选择两个更新卡；两端外链复用 `openExternal`，原生实现最终调用仅接受 HTTP(S) 的 `open_external`。

未修改 OTA 协议、更新源选择、重试次数、校验、下载、安装或灰度逻辑；旧改密入口和遮罩修复未重复处理。

## 实现

1. 新增共用 `ReleaseNotes`，桌面使用 `Update.body`，Android 使用 `AndroidUpdate.notes`。标题、列表、强调、代码与链接由 Markdown 解析器生成 React 元素。空白和缺失正文显示四语空态。
2. 仓库源码、各包清单和锁文件均无现有 Markdown 渲染能力，故仅给 `@yuanchat/ui` 增加 `react-markdown@10.1.0`。没有增加 GFM、语法高亮、HTML 插件或自写解析器；锁文件只新增解析器及其依赖条目。
3. `skipHtml` 禁止原始 HTML；图片节点被排除，不自动请求远程图片。链接只接受绝对 HTTP(S) URL，其他协议及相对地址呈现为文本。点击交给现有平台 opener，失败显示本地化轻提示。
4. 说明采用可换行的正文、`pre-wrap` 代码块和最多 `20rem` 的独立滚动区域；滚动区域可键盘聚焦。两端卡片均有 `min-w-0`、`max-w-full` 和长词换行，标题/操作行允许换行；按钮复用 house `Button`。
5. 桌面共同入口在原生平台为非 Android/iOS 时，于 document 冒泡阶段仅调用 `preventDefault()`。不调用 `stopPropagation()`，不监听键盘或剪贴板事件。浏览器运行桌面 bundle 时也不注册此监听。
6. 四语将 Android 专属说明标题键替换为共用 `update.notes`，增加 `update.notesEmpty`、`update.openLinkFailed`，删除不用的 `ota.android.body`。

## 兼容性核对

- Web、Desktop 的 `build.target` 保持 `es2019`，Desktop `cssTarget` 保持 `chrome74`，未修改构建目标。
- `react-markdown` 使用的 `Object.hasOwn` 由已有 `@yuanchat/shared/polyfills` 提供；Web/Desktop 入口均先导入该补丁。
- 解析器依赖中的结构克隆使用其自身的 `@ungap/structured-clone`，无需新增全局补丁。
- 新增 UI 未引入 API 请求或图片加载；沿用原更新接口和行为注入。正常、空、失败、加载状态通过组件测试覆盖。

## 验证记录

以下成功检查使用仓库指定 Node `22.23.0`、pnpm `10.22.0`；前端测试带 `LANG=C.UTF-8`。命令前通过 `PATH=/home/liaojie1314/.local/share/fnm/node-versions/v22.23.0/installation/bin:$PATH` 选择 Node。

| 检查                    | 命令/范围                                                                                                                                                                        | 退出码与结果                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 修复前 Android 回归     | `pnpm --filter @yuanchat/ui test src/__tests__/AndroidUpdateCard.test.tsx`                                                                                                       | 1；新增用例找不到正文 heading，DOM 显示原始 Markdown，旧 4 项通过  |
| 修复前桌面回归          | `pnpm --filter @yuanchat/desktop test src/__tests__/UpdateChecker.test.tsx`                                                                                                      | 1；新增用例找不到正文 heading，旧 3 项通过                         |
| 修复前共同入口回归      | `pnpm --filter @yuanchat/desktop test src/__tests__/contextMenu.test.tsx`                                                                                                        | 1；排除测试夹具错误后，5 个桌面路由均未取消默认菜单；其他 4 项通过 |
| 最终 UI 回归            | `pnpm --filter @yuanchat/ui test src/__tests__/AndroidUpdateCard.test.tsx src/__tests__/ReleaseNotes.test.tsx src/__tests__/MessageBubble.test.tsx`                              | 0；3 文件、27 项通过                                               |
| 最终桌面回归            | `pnpm --filter @yuanchat/desktop test src/__tests__/UpdateChecker.test.tsx src/__tests__/contextMenu.test.tsx src/__tests__/otaUpdater.test.ts src/__tests__/otaSources.test.ts` | 0；4 文件、70 项通过                                               |
| UI 类型检查             | `pnpm --filter @yuanchat/ui typecheck`                                                                                                                                           | 0                                                                  |
| Desktop 类型检查        | `pnpm --filter @yuanchat/desktop typecheck`                                                                                                                                      | 0                                                                  |
| 四语检查                | `pnpm check:i18n`                                                                                                                                                                | 0；891 个键，709 个静态引用，无死键                                |
| ESLint                  | `pnpm exec eslint` 加下文 9 个 TS/TSX 文件及 `--max-warnings 0`                                                                                                                  | 0                                                                  |
| 格式检查                | `pnpm exec prettier --check` 加本组 TS/TSX、四语 JSON 与 UI 包清单                                                                                                               | 0                                                                  |
| 空白检查                | `git diff --check --` 加本组文件                                                                                                                                                 | 0                                                                  |
| Web 构建                | `pnpm --filter @yuanchat/web build`                                                                                                                                              | 1；下述并行保险库类型错误阻断，未进入 Vite                         |
| Desktop 构建/Android 包 | 主任务统一执行 `pnpm build:pkg`                                                                                                                                                  | 本子任务未启动，避免并写 `dist/assets`；最终结果由主任务追加       |

Web 构建阻断的唯一错误：

```text
../../packages/shared/src/vault/legacySources.ts(43,105): error TS18046: 'x' is of type 'unknown'.
```

该文件由保险库子任务维护，本子任务未修改，已将准确错误交给主任务。早先 UI/Desktop 类型检查已通过；它们与后续 Web 构建之间存在其他子任务写入，不能用前面的成功外推整个共享工作区当前类型状态。

安装依赖的首次尝试在终端默认 Node `22.21.1` 下因已有 `lint-staged` 引擎限制失败；切换到项目指定 `22.23.0` 后安装退出 0。安装提示已有 ESLint peer 范围警告，无其他包版本升级。

正常/空/错误/加载用例均通过；安全测试覆盖脚本、文件、data、intent、相对链接、HTML、远程图片和外链失败。原消息测试仍输出其异步 `act` 提示，故不将测试日志描述为无警告；测试退出码为 0。故意抛错用例的 `captureException` 输出为既有错误路径。

## 实机与功能边界

共同入口回归加载真实 `main`，对原生启动 API 和根组件挂载使用测试替身，分别验证 `/chat`、`/login`、`/register`、`/search-window`、`/call` 的默认事件取消；另以真实 `MessageBubble` 验证自定义菜单仍出现，以及 Ctrl/Cmd+C/V、copy、paste 事件未被取消。此证据是 jsdom 入口与组件行为验证，不是五种真实窗口或系统剪贴板验收。

本子任务没有启停服务、浏览器窗口、Tauri 窗口或模拟器。以下交由主任务的真实 Linux Tauri/Android 验收：

- 桌面发现更新后能读到真实更新正文，空说明与检查/下载失败显示正确。
- 手机 320/360px 等窄视口与大字号下，长 URL、标题、列表和代码不撑宽卡片；正文可滚动，更新/稍后操作可达。
- 主窗和辅助窗口普通区域不弹系统菜单，消息自定义菜单与真实键盘复制粘贴可用。
- HTTP(S) 说明链接实际由系统浏览器打开。Windows/macOS、旧 Android WebView 和 ARM 真机不能从本报告外推通过。

没有执行 Git add/commit/branch/push；没有修改 MASTER_PLAN 或 FEATURE_MECHANISMS。主任务需按真实验收结果回写对应两项债务，以及共用安全说明和菜单事件边界。

## 交付文件

TS/TSX（9 个）：

- `apps/desktop/src/main.tsx`
- `apps/desktop/src/components/UpdateChecker.tsx`
- `apps/desktop/src/__tests__/UpdateChecker.test.tsx`
- `apps/desktop/src/__tests__/contextMenu.test.tsx`（新增）
- `packages/ui/src/index.ts`
- `packages/ui/src/settings/AndroidUpdateCard.tsx`
- `packages/ui/src/settings/ReleaseNotes.tsx`（新增）
- `packages/ui/src/__tests__/AndroidUpdateCard.test.tsx`
- `packages/ui/src/__tests__/ReleaseNotes.test.tsx`（新增）

清单、四语与报告（7 个）：

- `packages/ui/package.json`
- `pnpm-lock.yaml`
- `packages/design-system/src/i18n/locales/zh-CN.json`
- `packages/design-system/src/i18n/locales/en-US.json`
- `packages/design-system/src/i18n/locales/ja-JP.json`
- `packages/design-system/src/i18n/locales/ko-KR.json`
- `docs/superpowers/research/2026-11-14-desktop-update-report.md`
