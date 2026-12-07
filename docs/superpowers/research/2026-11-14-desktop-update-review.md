# 桌面更新说明与右键菜单独立审阅

审阅日期：2026-11-14。审阅对象为 `desktop-update-review-20261114.diff` 的完整 16 文件快照，SHA-256 核验为 `ac8a733890ee34252f683078038ded8c8175c3a99e189bd4c140d4bd43d9df18`；逐 hunk 核对当前文件的 post-image，未发现偏差。

## 结论

- Spec：Compliant。实现覆盖桌面正文、Android 安全 Markdown、长文本换行、桌面默认右键取消，以及 Web/mobile 豁免；未更改 OTA 检查重试、协议、下载或安装状态机。
- Quality：Approved。未发现 Critical/Important 或其他需修改的代码问题。实际 Linux 原生菜单、剪贴板和 Android 窄屏大字排版仍须按主任务安排验收；本次批准不替代这些平台结果。

## 审阅证据

1. `ReleaseNotes.tsx:6–12` 使用无 base 的 URL 解析并只放行 HTTP(S)，相对、脚本、file/data/intent 协议变为普通文本。`31–57` 没有 HTML 插件，`skipHtml` 丢弃原始 HTML，`disallowedElements` 禁止 img；文本和代码交 React 转义，图片不会成为自动网络请求。链接点击取消当前导航，再交现有 openExternal，失败显示四语提示，不暴露异常详情。
2. 桌面 `UpdateChecker` 在 available/downloading/ready 使用插件的 `Update.body`；Android 使用同一组件读取 `update.notes`。冻结 diff 中两者的 check/install 回调、busyRef、重试及状态转换未改，变化限于正文与布局/Button 复用。空态、加载和失败分支都有既有交付测试。
3. `ReleaseNotes.tsx:24–28` 及两端卡片具有 max-width/min-width 约束、长词换行、pre-wrap 代码与有高度上限的可聚焦滚动区；卡片操作行 flex-wrap。house Button 没有 whitespace-nowrap 或固定高度限制。未发现新的固定宽度、无界 pre 或缺少收缩约束导致长 URL 必然撑宽的代码路径。像素层面的 320/360px、大字与旧 WebView 仍属实机验收，不能用 jsdom 宣称已测过。
4. `apps/desktop/src/main.tsx:35–40` 只在真实 Tauri 且非 android/ios 时安装 document 冒泡 contextmenu preventDefault；没有捕获监听、stopPropagation、键盘或 clipboard 监听。MessageBubble 的 React contextmenu 先处理菜单，ConversationList/EmojiPicker 的自定义菜单也没有被截断。全源码搜索未发现其他 contextmenu stopPropagation 路径绕过该默认菜单取消。
5. 主窗口、认证、搜索和通话窗口都使用同一应用入口；认证/搜索/通话构造参数为应用路由。tauri-plugin-os 2.3.2 的 platform 读取编译期注入值，Rust 插件通过 js_init_script 注入所有 WebView，不依赖某个窗口的异步 OS 权限。因此策略没有只覆盖 main 标签而遗漏辅助窗的问题。
6. Web/Desktop 入口最先导入 shared/polyfills，构建目标仍为 ES2019。只读检查 react-markdown 解析链的 74 个运行时包后，需要关注的较新 API 是 Object.hasOwn 和 structuredClone：前者由项目补丁提供，后者使用 @ungap/structured-clone 自带能力检测和回退。没有发现扫描范围内新增的 at/replaceAll/allSettled/toSorted/findLast 调用。另做关闭这两个原生 API 的最小解析探针，实际 polyfill 加实际解析链仍能渲染标题、列表并排除图片。
7. 包清单、锁文件及 re-export 齐全，没有为 HTML、GFM 或高亮另加插件；四語增加 update.notes/notesEmpty/openLinkFailed 并移除原 Android 专属死键。新增导出 ReleaseNotes 有中文 JSDoc。用户可见框架文案均由 i18n 取得，服务端正文仍作为内容处理。

## 验证与范围

- 冻结 diff 的 SHA-256 与 16 个 post-image 核对通过；只读，没有改代码或 Git。
- codebase-memory 首次和一次有针对性重试均返回 Transport closed，随后按冻结清单读取当前源码、调用点和已安装依赖。
- 未重跑交付者已通过的 27 项 UI / 70 项桌面整套测试；已逐项检查相应用例及其使用真实组件/共同入口而非替代实现的方式。
- 最小兼容探针使用独立 Node 进程，将 Object.hasOwn 和 global structuredClone 置为 undefined，加载实际 shared/polyfills 与 react-markdown 10.1.0 依赖链，SSR 验证标题、强调列表和图片排除，退出 0。另一个内存 ES2019 打包的完整 ReleaseNotes 探针也完成了 HTTP(S)/危险链接及 HTML/图片断言；其 React MessageChannel 持有事件循环，断言输出后已终止该独立进程，不把它当作平台 E2E。
- 没有启停设备、真实服务或浏览器窗口，也没有改动已冻结迁移代码。此前报告中的 vault TS18046 是交付时历史状态，后续迁移层已修复，不能继续当作当前构建阻断。

无须开发者决断的修改项。主线程继续实际 Linux 与 Web/Android 验收即可；Windows/macOS、旧 Android WebView 和系统剪贴板行为不从静态审阅外推。
