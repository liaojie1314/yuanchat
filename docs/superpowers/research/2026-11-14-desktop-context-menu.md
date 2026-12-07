# 桌面默认右键菜单修复验收

日期：2026-11-14。此提交仅收口桌面 WebView 默认右键策略，更新说明和字号修订分别继续验收。

真实 Tauri 桌面入口在 document 冒泡阶段取消默认菜单，不截断应用菜单事件，也不监听键盘或剪贴板。所有窗口共用该入口；Android、iOS 和浏览器运行桌面页面时保留原行为。实现只有平台判断和默认动作取消，没有新增依赖、配置或用户文案。

原实现已通过独立 Spec/Quality 审阅，未发现阻断问题。主线程复核共同入口和测试后，在当前工作区运行 `LANG=C.UTF-8 pnpm --filter @yuanchat/desktop test src/__tests__/contextMenu.test.tsx`，退出 0，9/9 通过，覆盖五种路由、两种移动平台、浏览器例外、应用消息菜单及键盘/剪贴板事件。日志为 `/home/liaojie1314/env/yuanchat-debt-qa/20261114-desktop/contextmenu-final-test.log`。

Linux 使用实际 X11 桌面、WebKitGTK 2.50.4 和新编译 Tauri 程序，连接本机真实后端。主窗口、实际打开的搜索窗口、实际呼叫中的通话窗口空白区域右键均不出现系统菜单；消息自定义菜单仍可用。菜单复制和 Ctrl+C/V 分别读回系统剪贴板并在消息输入框验证，草稿已清空、原剪贴板已恢复。通话未接听，随后挂断并关闭窗口，不把此项当媒体验收。

证据在 `/home/liaojie1314/env/yuanchat-debt-qa/20261114-desktop/evidence/`：`main-rightclick.png`、`search-rightclick.png`、`call-rightclick.png`、对应可访问性树、`message-custom-menu.png`、`keyboard-copy-paste.png` 与 `native-ui-finished.json`。程序 SHA-256 为 `ffd8c94a6566f43a49d06c3986533e53e7175176aaedaacecba9308ff17e6921`，64,125,656 字节；主线程复看了有效通话窗截图。

同轮 `pnpm build:pkg` 的 Debug AppImage 完整退出 0，新包实际启动并验证关于页；该包还包含同工作区的更新说明修订，不能仅凭本提交复现整个包。临时配置和本次原生进程已清理。本项 Linux 验收不外推 Windows/macOS、触屏设备或其他 WebView；相关平台分支由入口回归覆盖。
