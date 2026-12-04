# Web 字号与浏览器缩放验收

日期：2026-11-14；修复后续验：2026-11-15。分支：`feature/data-and-media-hardening`。本记录的浏览器验收使用真实本机 Web 与后端，不使用 Tauri 替身、临时演示组件或云端浏览器。

## 修复前基线

证据目录：`/home/liaojie1314/env/yuanchat-debt-qa/20261114-font-layout/evidence/`。

- 独立 Chromium profile、CDP `127.0.0.1:19433`、browser-harness `BH_HOME` 与 `BU_NAME=fontlayout`。没有连接其他代理的 `:19431`、`:19432`，没有重启已有 Web `:5173` 或后端 `:8085/:8086`。浏览器可见窗口使用本机桌面；遥测和录制关闭。
- 经真实登录表单使用 desktop 专用测试账号登录 `http://localhost:5173`，页面的服务端配置指向本机 `http://127.0.0.1:8085`。未公开凭据，未修改账号资料。
- 通用设置的实际控件只有主题、语言、文件下载和快捷键，没有字号选择。源码的 `AppearanceSection` 也只挂载主题和语言；`setFontScale` 未被任何 UI 调用。修复前截图与控件清单分别为 `web-general-100.png`、`web-general-controls.json`。
- themeStore 已有四档 `small=0.85`、`normal=1`、`large=1.15`、`xlarge=1.3`，默认 `normal`；本机持久化键为 `yuanchat-theme-v2`。根字号固定 14px，设计系统文字 token 通过 `calc(rem * var(--font-scale))` 缩放。档位数值不等于操作系统或浏览器缩放。

## 真实浏览器 200% 的判定

对本次 Chromium 窗口实际发送普通 Ctrl+plus 快捷键五次，再用 Ctrl+0 恢复，没有调用 pinch、`setPageScaleFactor` 或以改视口代替浏览器缩放。

| 指标                         | 100%       | 200%       |
| ---------------------------- | ---------- | ---------- |
| `innerWidth`                 | 1248       | 624        |
| `innerHeight`                | 715        | 357        |
| `outerWidth` / `outerHeight` | 1280 / 900 | 1280 / 900 |
| `devicePixelRatio`           | 1.25       | 2.5        |
| `visualViewport.scale`       | 1          | 1          |
| 根字号 / `--font-scale`      | 14px / 1   | 14px / 1   |
| 文档横向宽度                 | 1248       | 624        |

证据：`web-general-100.json`、`web-general-before-fix-200.json`，以及同名截图。200% 时应用按 624px 布局进入手机导航，滚动后可实际进入通用设置；`web-general-controls-before-fix-200.png` 记录当时的真实页面。没有将普通页面滚动误称为内容裁切。

## 修复后续验（2026-11-15）

结论：Web 的四档字号在真实浏览器 100% / Ctrl+plus 200% 下共八组组合均通过即时生效、刷新恢复与文字尺寸检查。四语、深浅切换及下述操作可达性也已完成，不再是待验证项；不据此宣告 Android 最终整包通过。

续验证据目录：`/home/liaojie1314/env/yuanchat-debt-qa/20261115-font/`。汇总为 `result.json`，源码冻结指纹为 `final-source-hashes.log`；下文文件名均相对此目录。

### 真实运行与操作条件

- 沿用专用 QA profile `/home/liaojie1314/env/yuanchat-debt-qa/20261114-font-layout/profile` 与已有测试登录态，独立 Chromium CDP `127.0.0.1:19433`、browser-harness daemon `font20261115`。没有访问用户日常 Chrome，也没有注入登录态或打印凭据。
- 使用主线程启动的 `http://localhost:5173`，`VITE_ENABLE_MOCK=false`；观测到 `http://localhost:8085/api/v1` 的真实会话、联系人和 presence 请求，页面没有 Service Worker 控制器。原始记录：`real-service-evidence.json`。
- 字号、语言、主题和页面入口均通过实际控件鼠标操作；刷新使用 `Page.reload`。DOM / computed style 仅用于读取测量，没有写 store、CSS 或以临时组件冒充入口。
- 对自有 Chromium 窗口实际发送 Ctrl+plus 五次达到 200%，没有 pinch、`setPageScaleFactor` 或视口仿真。续验再次观测到 1248×715 → 624×357、DPR 1.25 → 2.5，外窗仍为 1280×900、`visualViewport.scale` 仍为 1；见 `browser-200-metrics.json`、`web-100.log`、`web-200.log`。

### 四档真实字号与持久化

下表是 `getComputedStyle` 的 CSS px，不是截图物理像素。浏览器 200% 放大由 DPR 翻倍与 CSS 视口减半体现，不能将应用内 `xlarge=1.3` 称为浏览器 200%。两种浏览器缩放下每一档的计算字号相同，根字号始终为 14px，默认档仍为 `normal`。

| 档位          | 比例 | body / 昵称 / 签名 / 密码输入框 | 字号按钮 / 资料保存按钮 | 100% 与 200% 原始记录                        |
| ------------- | ---- | ------------------------------- | ----------------------- | -------------------------------------------- |
| 小 `small`    | 0.85 | 11.9px                          | 10.4125px               | `web-100-small.json`、`web-200-small.json`   |
| 标准 `normal` | 1    | 14px                            | 12.25px                 | `web-100-normal.json`、`web-200-normal.json` |
| 大 `large`    | 1.15 | 16.1px                          | 14.0875px               | `web-100-large.json`、`web-200-large.json`   |
| 特大 `xlarge` | 1.3  | 18.2px                          | 15.925px                | `web-100-xlarge.json`、`web-200-xlarge.json` |

- 八组均从实际字号按钮选择，立即更新 body、输入框和按钮字号；刷新后比例恢复，再进入通用设置仍只有对应档位选中。
- 资料页实际昵称输入框、多行签名和修改密码弹窗的三个密码输入框均继承四档缩放。字号与保存按钮保留 M3 `text-label-lg`，与颜色类同时生效，而非被 `cn` 当作颜色冲突删除。
- 设置、资料和密码界面的已测记录没有文档横向溢出；100% / 200% 的文档宽度分别等于 1248px / 624px 视口宽度。
- 保留既有字号入口、body 比例继承与 `cn` 修复；本轮补充回归锁定输入/按钮继承、M3 字号与颜色共存及正常 Tailwind 冲突去重。未改根 14px、默认档、既有 themeStore / `6574232`，四语已有 notes 键保留。

### 四语、主题与操作可达性

- 在真实 200% + 特大档下，通过语言控件依次切换英语、日语、韩语、简体中文；四档标签分别为 `Small / Normal / Large / Extra Large`、`小 / 標準 / 大 / 特大`、`작게 / 보통 / 크게 / 아주 크게`、`小 / 标准 / 大 / 特大`。各语仍选中特大、比例保持 1.3，按钮文字无横向或纵向溢出。证据：`web-200-four-locales.json`、`web-locales.log`。
- 同一 200% + 特大档通过主题控件由浅色切深色再回浅色，字号档位与比例均保留；证据：`web-200-theme-preserves-scale.json`。这不是四语 × 深浅 × 四档 × 两种缩放的全排列验收。
- 200% 时应用进入手机导航布局；可实际进入通用设置、资料编辑和修改密码。内容采用内部纵向滚动，滚动后四档按钮均未被遮挡，资料“保存”按钮位于底部导航上方且可见；没有把正常滚动误报为裁切。证据：`web-200-xlarge-visible-controls.json`、`web-200-navigation-check.png`、`web-200-xlarge-settings-visible.png`、`web-200-xlarge-save-visible.png`。
- 字号选择确实经点击完成；资料与密码表单只检查入口、尺寸和可达性，没有提交修改，`formSubmissions=0`。对照截图另见 `web-100-xlarge-settings.png`、`web-200-xlarge-profile.png`、`web-200-xlarge-password.png`。

### 自动化测试与原始红绿

以下为 11-15 字号组冻结检查点的既有结果。测试使用 `LANG=C.UTF-8`，Vitest 最多两个 worker；包全量和类型检查串行执行。它们不代表之后并行 auth / IME 修改的最终整包门禁，本次文档收尾未重跑无变化测试。

| 检查                                            | 结果                                                 | 原始日志              |
| ----------------------------------------------- | ---------------------------------------------------- | --------------------- |
| shared utils / themeStore 专项                  | 41/41                                                | `shared-targeted.log` |
| UI 外观、设置、Button、Input 专项               | 46/46                                                | `ui-targeted.log`     |
| shared 全量                                     | 85 文件、1024/1024                                   | `shared-full.log`     |
| UI 全量                                         | 68 文件、546/546                                     | `ui-full.log`         |
| 六包 typecheck                                  | 全部通过                                             | `typecheck.log`       |
| 四语 i18n                                       | 基准及三种译文各 891 key；714 个静态引用存在、无死键 | `i18n.log`            |
| 定向 ESLint / Prettier / Stylelint / 主题类检查 | 通过                                                 | `lint-format.log`     |

各日志头保留具体命令；全量命令为 `LANG=C.UTF-8 pnpm --filter @yuanchat/shared test --maxWorkers=2 --minWorkers=1`、`LANG=C.UTF-8 pnpm --filter @yuanchat/ui test --maxWorkers=2 --minWorkers=1`；类型与 i18n 命令分别为 `LANG=C.UTF-8 pnpm -r --workspace-concurrency=1 typecheck`、`LANG=C.UTF-8 node scripts/check-i18n.mjs`。原始全量日志中的既有 storage 等警告保留，不将“测试通过”写成“无警告”。

11-14 修复阶段的原始红绿日志按原样保留，不冒充 11-15 重新执行的历史失败：

- UI 入口：6 失败 / 13 通过 → 19 全通过，见 `original-tests-before-fix.log`、`original-tests-after-fix.log`。
- `cn`：20 失败 / 7 通过 → 27 全通过，见 `original-cn-before-fix.log`、`original-cn-after-fix.log`。

八组 Web 记录、四语、测试计数和冻结指纹的已有证据一致性检查见 `evidence-self-check.log`。

## 边界与清理

Web 的关于页宿主注入浏览器通知区，没有原生更新卡。更新说明的长代码窄屏验收由同组 Android 实机记录承担，不在 Web 注入更新组件冒充真实入口。

- Android 边界（11-15 主线程反馈）：现有包已通过实际字号 UI 观测四档 11.9 / 14 / 16.1 / 18.2px 且无横向溢出；含 auth 修复的最终新包、系统大字、注册/找回密码返回与 IME 仍待主线程整包复验。本报告不替代该复验，也不宣称 Android 已最终验收。
- 未外推 Windows/macOS、iOS 实机、旧 Android WebView、读屏验收或上述未执行的组合矩阵；未重跑全仓 coverage / E2E / 后端 CI，也不代表发版或部署验收。
- 11-15 Web 验收结束后，通过 UI 将专用 profile 恢复为原有特大档、简体中文、浅色主题，并用 Ctrl+0 恢复浏览器 100%；这不是修改默认档。见 `cleanup-browser-restored.json`。
- 已仅停止自有 Chromium PID 90616 与 daemon PID 91252；`cleanup.log` 的最终确认段记录两进程退出、`:19433` 释放，主线程 Web `:5173` / API `:8085` / WS `:8086` 保持运行。本次补报告没有启停服务或浏览器。
