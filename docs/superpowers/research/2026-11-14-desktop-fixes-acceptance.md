# Linux 桌面更新说明与右键菜单原生验收

日期：2026-11-14。分支：`feature/data-and-media-hardening`。本记录接续同日的[实现报告](2026-11-14-desktop-update-report.md)与[独立审查](2026-11-14-desktop-update-review.md)。本次验收为真实 Linux Tauri 窗口，测试数据仅指向本机服务。

## 环境与来源

- 使用现有 `DISPLAY=:1`、X11 桌面与 WebKitGTK 2.50.4，没有使用 Xvfb。操作通过 AT-SPI 定位及 xdotool 实际键鼠完成；每次操作重新激活窗口并读取坐标。截图由窗口实际画面取得并逐张检查。
- 主窗客户区为 1200 × 800；搜索辅助窗为 880 × 657；通话辅助窗为 960 × 680。系统原有缩放保持不变。
- 本机后端为 `http://localhost:8085` 与 `ws://localhost:8086`，沿用已运行的共享服务；没有重启后端、数据库或其他验收设备。
- 单独使用 `/home/liaojie1314/env/yuanchat-debt-qa/20261114-desktop/{config,data,cache}` 的 XDG 目录和 desktop 专用测试账号，登录经真实界面完成。没有修改测试账号密码，也没有公开凭据。
- 临时 `tauri.linux.conf.json` 仅将 updater 的两次检查指向本机、允许本机 HTTP 并关闭 QA 包 updater 签名产物。主配置、CSP 与正式更新公钥未变。平台配置的自动合并方式由当前 `tauri build --help` 确认。
- UI 验收运行的是新编译的 `target/debug/yuanchat-desktop`，PID `688973`；字节数 `64125656`，SHA-256 `ffd8c94a6566f43a49d06c3986533e53e7175176aaedaacecba9308ff17e6921`。该进程启动时 AppImage 包装尚未完成，因此这些 UI 结果不称为 AppImage 安装验收。

证据目录：`/home/liaojie1314/env/yuanchat-debt-qa/20261114-desktop/evidence/`。`native-run.json` 保存执行文件来源；`tauri.linux.qa-overlay.json` 保存临时配置副本。原生日志可能含本机临时对象签名 URL，只作为本地证据保留，不复制进仓库。

## 真实界面结果

| 验收项                 | 操作与可观察结果                                                                                                                                                                                                            | 本地证据                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 正常更新正文           | 在“设置 → 关于”实际点击“检查更新”，服务返回 0.7.2；说明显示标题、粗体、列表和 HTTP 链接，而非原始 Markdown。长 URL 在卡片宽度内换行，正文有独立滚动条；滚动到底可见第 15 条，更新按钮仍可操作。夹具含长代码块；未点击安装。 | `update-notes-top.png`、`update-notes-scroll.png`、`native-ui.log`                    |
| 空更新正文             | 主任务只清空两条 Linux 0.7.2 QA release 的 notes，实际接口返回 200、空 notes。重新进入关于页并检查，显示“暂无更新说明”，更新按钮可见。                                                                                      | `update-notes-empty.png`；QA 根目录 `release-fixtures.json` 的 `linuxNotesEmpty=true` |
| 主窗默认右键菜单       | 在主窗普通区域实际右键，没有出现 WebView 系统菜单。                                                                                                                                                                         | `main-rightclick.png`、`main-rightclick-tree.jsonl`                                   |
| 消息自定义菜单         | 对专用会话中既有问候消息实际右键，显示回应、复制、回复、转发、收藏和举报等应用菜单。                                                                                                                                        | `message-custom-menu.png`                                                             |
| 菜单复制与真实粘贴     | 点击应用菜单“复制”，GTK 系统剪贴板读回与原消息的 22 个字符完全一致；再向真实消息输入框发送 Ctrl+V，画面显示同一文本。                                                                                                       | `clipboard-pasted.png`                                                                |
| 真实 Ctrl+C / Ctrl+V   | 在输入框键入不同测试串 `YUANCHAT-CLIPBOARD-20261114`，Ctrl+A、Ctrl+C 后系统剪贴板读回精确匹配 27 个字符；删除输入后 Ctrl+V 恢复相同文本。随后清空草稿，没有发送测试文本，并恢复之前的剪贴板文本、删除私有备份。             | `keyboard-copy-paste.png`、`native-ui-finished.json`                                  |
| 搜索辅助窗默认右键菜单 | 实际点击会话内“搜索聊天记录”打开独立窗口，在搜索结果空白区域右键，无系统菜单；随后点击“关闭搜索”。                                                                                                                          | `search-rightclick.png`、`search-rightclick-tree.jsonl`                               |
| 通话辅助窗默认右键菜单 | 向专用 web 测试账号发起真实语音呼叫，等待首次绘制完成后，在显示“正在呼叫…”的窗口普通区域右键，无系统菜单；随后实际点击挂断，辅助窗关闭。对端没有接听，本项不证明媒体链路。                                                  | `call-rightclick.png`、`call-rightclick-tree.jsonl`                                   |
| 改密入口及浅色遮罩     | 从“账号与安全”实际点击修改密码，弹窗完整显示当前密码、新密码、确认密码与取消/确认按钮；背景遮罩覆盖主内容，取消可关闭。                                                                                                     | `password-light.png`                                                                  |
| 深色遮罩               | 关闭弹窗，实际切换暗色模式，再打开修改密码，弹窗、输入区与背景遮罩可辨；取消后恢复亮色模式。                                                                                                                                | `password-dark.png`                                                                   |

通话截图前有两次尝试：第一次无人接听后自动结束，第二次右键与挂断成功但截图早于首次绘制，呈白底。最终第三次等待绘制后的截图才计入验收。没有把白底截图或仅有可访问性树当作可视通过证据。

## 外链与大字号的边界

- 点击说明中的“本机健康检查”确实启动了系统 Chrome 进程，启动参数为 `http://localhost:8085/api/v1/health`。浏览器停留在首次运行条款窗口，browser-harness 返回 `chrome-not-running`，未擅自接受条款。只结束了本次链接新启动的 Chrome PID `705673`。本项只能确认系统 opener 已启动目标 URL，不能确认最终网页加载成功。
- 尝试 Ctrl+plus 后，原生主窗的可访问性控件尺寸未变化，未取得明确 200% 缩放状态。因此不宣称 Linux 200% 缩放/字号通过，也没有修改用户的全局显示设置。
- 本机 UI 验证了正常、空说明；加载、检查失败、下载失败、危险协议、原始 HTML、远程图片与 opener 失败仍以实现报告中的自动化测试为证据，没有把它们说成真实故障注入或真实 OTA 安装。

## 打包与清理

最终使用项目规定的 `pnpm build:pkg`，交互选择“桌面端 → Debug → AppImage”。环境为 Node 22.23.0、pnpm 10.22.0、`VITE_ENABLE_MOCK=false`、本机 localhost API/WS、空 Sentry 配置、`CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_INCREMENTAL=0`、`CARGO_BUILD_JOBS=4`、`CARGO_NET_OFFLINE=true`。通过 `LDAI_RUNTIME_FILE` 指向已下载并校验的官方 type2 runtime；没有跳过前端类型检查、Vite 或 Rust 编译。

最终日志 `build-appimage-final.log` 显示 `tsc --noEmit`、Vite、Rust 和 AppImage bundle 均成功，`pnpm build:pkg` 总耗时 2 分 24 秒，外层 `script -e` 及命令退出码均为 0。Vite 原有的动态/静态混合导入与大 chunk 警告仍在，未将其描述为无警告构建。

| 产物     | 结果                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 生成路径 | `apps/desktop/src-tauri/target/debug/bundle/appimage/yuanchat_0.7.1_amd64.AppImage`                                                                                                    |
| 字节数   | `93792760`                                                                                                                                                                             |
| SHA-256  | `110bd081e3cc74c4d192a6e5a4d96039b43e12286f4a0fca67a453836905c182`                                                                                                                     |
| 直接启动 | 实际运行此 AppImage，PID `759096` 的 executable 为 `/tmp/.mount_yuanchHDGpaj/usr/bin/yuanchat-desktop`，证实来自包内挂载目录。保留的测试登录可恢复，再次从关于页检查得到空说明 0.7.2。 |
| 启动证据 | `appimage-about.png`、`appimage-about-tree.jsonl`、`appimage-final.json`、`packaged-ui.log`                                                                                            |
| 保留位置 | `/home/liaojie1314/env/yuanchat-debt-qa/20261114-desktop/artifacts/yuanchat_0.7.1_linux-x86_64-qa.AppImage`；含本机更新端点的 QA 包，不作正式分发。                                    |

此前三次构建没有计为成功：初次在官方 AppImage 插件下载完成后手动中止；第二次等待插件自动下载 type2 runtime 时手动中止；第三次 frontend/Rust 已过并产出包，但运行中的测试执行文件导致 bundler 报 `Text file busy (os error 26)`、退出 1。最终构建前先停止 PID `688973`，这次没有覆盖运行中执行文件，日志明确退出 0。

缺失工具均来自 AppImage 官方发布源并留存哈希；type2 runtime 的 SHA-256 为 `617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46`。工具缓存在 QA 目录 `tools/`，新建的 `~/.cache/tauri` 链接指向该缓存。超时的错误命名重复下载文件已删除；未清理共享 Cargo 缓存。

最终 AppImage 启动验收结束后，停止了 PID `759096` 及本次进程组；删除仓库中的临时 `tauri.linux.conf.json`，配置副本仅存证据目录。新包移到上述 QA artifact 目录，删除本次 AppDir staging。主配置的 Git diff 仍为空；共享后端与其他代理的浏览器、模拟器均未停止。服务端 QA 发布行及 dummy 对象已通知主任务可回滚。

## 范围

本次没有修改实现代码、协议或正式更新配置，没有进行 Git add/commit/push。Linux 验收不外推 Windows/macOS、Android、旧 WebView、ARM 真机、Deb/RPM 安装或正式 OTA。主任务分别负责 Android 验收、服务端 QA release / dummy 对象回滚，以及总文档与最终提交。
