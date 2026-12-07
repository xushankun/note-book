# 便笺

Windows 桌面便笺。打开就能写，关掉不会丢。

Tauri v2 + React 19 + SQLite，全部数据留在本机 —— 不联网、不登录、不上传。
安装包 2 MB 级，主程序 5 MB 级。

---

## 它解决什么

临时记点东西，最烦的不是记不下来，是找不回来。

所以我把它做成一个**只有两栏**的窗口：左边是便笺列表，右边是正文。没有文件夹、没有笔记本、没有标签树。写的时候不用想它该归哪类，找的时候靠搜索 —— 标题和正文一起搜。

三条设计原则：

1. **零整理成本**。新建就是开始写，没有"请先选择分类"。
2. **关闭不等于丢失**。点 × 收进托盘，内容 600 ms 内已经落盘。
3. **数据是你的**。一个 SQLite 文件，可备份、可搬走、可脱离本应用读取。

## 功能

| | |
|---|---|
| **自动保存** | 停止输入 600 ms 落盘，不需要按 Ctrl+S（按了也不会弹保存框） |
| **全文搜索** | 标题 + 正文实时过滤，`Ctrl+F` 聚焦 |
| **待办行** | 行首输入 `- [ ]` 自动识别，可勾选；已完成项自动划线 |
| **置顶** | 右键置顶，排序时永远在最前 |
| **定时提醒** | 单次提醒，系统通知 + 错过补偿（休眠唤醒后补发） |
| **历史版本** | 每次覆盖前留旧版，最近 5 版可回滚 |
| **回收站** | 删除进回收站，30 天保留，可恢复 |
| **颜色标签** | 6 色单选 |
| **托盘常驻** | 关闭窗口收进托盘，`Ctrl+K` 唤起快速记录浮层 |
| **开机自启** | 登录后静默启动到托盘 |
| **深浅主题** | 跟随系统或手动切换，字号可调 |
| **整库备份** | 一键 `VACUUM INTO` 快照，或导出单条为 Markdown |

## 安装

到 [Releases](https://github.com/xushankun/note-book/releases) 下载最新的 `note-book_X.Y.Z_x64-setup.exe`，双击安装。

- 当前用户级安装，**不需要管理员权限**
- 安装位置 `%LOCALAPPDATA%\便笺\`
- 应用未签名，首次运行 Windows SmartScreen 会拦一下，点「更多信息 → 仍要运行」

要求：Windows 10 1809+ / Windows 11，x64。

> 安装包在本地构建时叫 `便笺_X.Y.Z_x64-setup.exe`，但 GitHub 的 Release 资产名只接受
> `[A-Za-z0-9._-]`，中文会被静默剥离成 `_X.Y.Z_x64-setup.exe`。CI 因此会把资产重命名为
> `note-book_*`，两者是同一个文件。`productName` 保持 `便笺` 不变 —— 它是窗口标题和安装路径的一部分，
> 改它会影响已安装用户的升级识别。

## 快捷键

| 操作 | 按键 |
|---|---|
| 快速记录浮层（应用内） | `Ctrl+K` |
| 聚焦搜索 | `Ctrl+F` |
| 新建便笺 | `Ctrl+N` |
| 撤销删除 | `Ctrl+Z` |
| 浮层内保存并关闭 | `Enter` |
| 浮层内换行 | `Shift+Enter` |

> 全局快捷键（窗口不在前台也能唤出）尚未接入，当前 `Ctrl+K` 只在应用窗口有焦点时生效。见[已知限制](#已知限制)。

## 开发

需要 Node 20+、Rust 1.77+、Visual Studio Build Tools（C++ 桌面开发）。

```bash
npm install
npm run tauri dev      # 完整应用（推荐）
npm run dev            # 只跑前端，Tauri API 不可用，界面能看
```

常用命令：

```bash
npm run check          # 类型检查 + 单元测试
npm test               # 只跑单元测试
npm run build          # 前端构建（tsc --noEmit 后 vite build）
npm run tauri build    # 打包 release exe + NSIS 安装包
npm run verify:bundle  # 校验打包产物
```

### 打包注意（国内网络）

首次 `tauri build` 会从 GitHub 下载 NSIS 与 `nsis_tauri_utils` 插件，**这一步没有超时**。GitHub 不通时表现为 exe 已生成但命令几十分钟不退出，或直接报 `CONNECT proxy failed: ... 502`。

Tauri 校验的是 SHA 而非"文件存在"，所以缓存必须版本正确。当前冻结 NSIS 3.13 + utils v0.6.1：

```
%LOCALAPPDATA%\tauri\
  NSIS-3.13\NSIS.exe, makensis.exe, Plugins\, Stubs\...
  NSIS-plugins\nsis_tauri_utils-0.6.1\Plugins\
    x86-unicode\nsis_tauri_utils.dll
    x86-ansi\nsis_tauri_utils.dll
    amd64-unicode\nsis_tauri_utils.dll
```

版本号不能猜，从 CLI 二进制里抠：

```bash
strings node_modules/@tauri-apps/cli-win32-x64-msvc/cli.win32-x64-msvc.node \
  | grep -oE "binary-releases/releases/download/[^\" ]+" | sort -u
```

`src-tauri/.cargo/config.toml` 把 crates 源指向了 `rsproxy.cn`（实测握手 155 ms，crates.io 直连 2062 ms）。这是**仅对本项目生效**的覆盖，不动全局配置；CI 在海外，构建时会临时移除它。

## 架构

```
src/                      前端
  components/             TitleBar / Sidebar / Editor / 浮层 / 抽屉
  hooks/                  useStore（全局状态）、useAutosave、useReminders
  lib/api.ts              所有 invoke 调用集中处
  lib/text.ts             纯函数（标题提取、待办解析、时间格式、高亮切分）
  index.css               设计令牌 + 全部样式，深浅主题只换 CSS 变量

src-tauri/                Rust 后端
  src/core/db.rs          SQLite：CRUD、历史版本、VACUUM INTO 备份、恢复
  src/core/platform.rs    Windows 系统调用（开机自启、资源管理器）
  src/core/text.rs        与前端 text.ts 对齐的纯函数
  src/commands.rs         命令层（薄，只做参数转换与加锁）
  src/tray.rs             托盘、窗口显隐、窗口状态持久化

scripts/                  图标生成、产物校验、e2e 配置生成、zip 解包
.shots/                   端到端与专项测试脚本（截图产物不入库）
```

前端与 Rust 各有一份 `text.ts` / `text.rs`，是刻意的重复：同一套规则要在两侧一致（列表标题提取不能靠 IPC 往返），代价是改规则必须改两处，对应测试两边都有。

## 数据

`%LOCALAPPDATA%\NotesBook\notes.db`

WAL 模式。**不要直接复制 `notes.db`** —— 最近写入可能还在 `notes.db-wal` 里，单拷主文件会丢最后几条。

正确做法：用设置页的「整库备份」，或先点「合并写入日志并打开目录」。

## 关键设计决定

| 决定 | 理由 |
|---|---|
| SQLite 静态编译进 exe | 用户机器不用装任何东西，也没有后台进程 |
| 自动保存 600 ms 防抖 | 比 1 s 更激进，代价只是多几次写盘 |
| 待落盘内容绑定便笺 id | 只存字符串会串稿：切换便笺后防抖到点，A 的字写进了 B |
| 保存用队列消费而非"正在存就跳过" | 否则飞行中继续输入的内容没人触发，关窗就丢 |
| 空内容不留库 | 避免 Ctrl+N 之后没输入就留下一堆空便笺 |
| 备份用 `VACUUM INTO` | WAL 下唯一安全的一致快照方式 |
| 恢复用 SQLite Backup API | 不依赖替换文件句柄，Windows 上更可靠 |
| 备份失败不阻塞设置保存 | 自启被组策略拦截时，主题字号仍要生效 |
| 前端资源走相对路径 | Tauri 用 `tauri://localhost`，绝对路径 `/assets/x.js` 会 404 白屏 |

## 测试

### 日常回归（改完代码就跑这个）

```bash
npm run regress              # 完整：单元 + e2e + Rust
npm run regress -- --fast    # 只单元（约 25s，改前端时用）
npm run regress -- --no-e2e  # 单元 + Rust（改后端时用）
```

输出是一张表，不是滚屏：

```
════════════════════════════════════════
 回归结果  通过   3/3 层   64s
════════════════════════════════════════
 ✓ 单元    440 条通过      覆盖 98.24%    21.0s
 ✓ e2e   41/41 通过                    35.6s
 ✓ Rust  72 条通过                     3.3s
════════════════════════════════════════
```

耗时说明（重要，否则会误以为脚本慢）：

| 场景 | 耗时 |
|---|---|
| 没改代码 / 只改前端 | **约 25s**（快档）/ **约 64s**（完整，构建被跳过） |
| 改了前端组件 | 约 60s（e2e 重建前端 + 断言） |
| 改了 Rust，首次 | 约 340s（dev 与 test 两个 profile 各编一次） |
| 改了 Rust，之后 | 约 64s |

`cargo test` 用 test profile，`tauri build --debug` 用 dev profile，产物不共享且互相让缓存失效。
这是 Cargo 的固有行为，单次完整回归无法低于这个量级。脚本能做的是：
e2e 只在「源码比 exe 新」时才构建（否则直接跑，36 秒），以及把两层各自编一次而不是编三次。

### 分项命令

```bash
npm run check                # 类型检查 + 单元测试 + 覆盖率门槛
npm run e2e:dev              # 端到端（自动按需构建，35~60s）
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 测试（72 条）
node .shots/backup_test.mjs  # 备份恢复专项（14 条），含 WAL 陷阱与损坏文件
npm run verify:bundle        # 打包产物校验（6 项）
```

> **端到端测试不会碰你的真实便笺。** 它通过 `NOTESBOOK_DATA_DIR` 把数据目录
> 指向 `.shots/.tmp/data`，每次运行前只清空那个目录。
> `%LOCALAPPDATA%\NotesBook` 里的真实数据全程不受影响。
> 相关实现：`.shots/lib/testenv.mjs`（断言测试目录不等于真实目录，不等才运行）
> 与 `src-tauri/src/core/db.rs` 的 `data_dir()`。

**这些全部在 CI 里跑**（`release.yml`），任一步失败都不会产出 Release：

```
单元测试 → Rust 检查与测试 → 构建 e2e 版 → 端到端 → 备份专项
        → 打包 → 产物校验 → 资产改名 → 发布
```

### 前端测试

440 条，分三类：

| 文件 | 条数 | 覆盖什么 |
|---|---|---|
| `src/lib/text.test.ts` | 38 | 标题提取、待办解析、时间格式化、搜索高亮、导出文件名 |
| `src/lib/remind.test.ts` | 19 | 提醒到点判定、迟到 30 分钟边界、提醒正文拼装 |
| `src/lib/autosave.test.ts` | 21 | 自动保存队列、重试退避、**串稿防护**（id 与内容绑定） |
| `src/lib/remindQuick.test.ts` | 39 | 快捷时间（今晚 20 点 / 明早 9 点 / 下周同一时间）跨天、月末、年末、闰年 |
| `src/lib/sublabel.test.ts` | 16 | 列表副行文案与拼接顺序，置顶/已错过不重复 |
| `src/hooks/useStore.test.ts` | 22 | reducer 状态迁移（全部 action） |
| `src/hooks/useStore.hook.test.tsx` | 26 | **重载丢弃过期响应**、首启失败进 fatal、卸载后不写入、主题/字号/侧栏宽副作用、toast 与撤销条自动关闭 |
| `src/hooks/useAutosave.test.tsx` | 10 | 防抖时序、**切便笺不串稿**、失败重试与内容保全、迟到响应不回填 |
| `src/hooks/useReminders.test.tsx` | 14 | 3s 首启延迟、同条提醒去重、30 分钟分档、**通知模块抛异常时仍降级** |
| `src/components/Sidebar.test.tsx` | 28 | 三种空状态文案、搜索高亮、颜色筛选、统计与徽标、**拖拽调宽的 200/420 夹紧** |
| `src/components/Editor.test.tsx` | 19 | 输入三处同步、**待办勾选回写正文**、保存状态指示 |
| `src/components/TitleBar.test.tsx` | 7 | 关闭是 hide 到托盘而非 close |
| `src/components/Overlays.test.tsx` | 37 | **Confirm 的 Esc/遮罩/Enter**、Drawer、右键菜单贴边与外部关闭、提醒浮层、Toast、撤销条 |
| `src/components/TrashDrawer.test.tsx` | 17 | 加载态不显示「空」、**彻底删除与清空都要二次确认**、取消不执行、失败可重试 |
| `src/components/SettingsDrawer.test.tsx` | 30 | **恢复必二次确认且提示自动备份**、自启失败如实回填、备份校验失败额外警告、WAL 合并后才开目录 |
| `src/components/UpdateSection.test.tsx` | 25 | **「暂不更新」绝不删缓存**、重启后仍能装已下载的包、最新时清理旧包、下载失败可重试、安装失败不假装成功、下载进度与不确定进度 |
| `src/components/CaptureOverlay.test.tsx` | 14 | **中文输入法选词时 Enter 不提交**、Shift+Enter 换行、空内容不产生空便笺、长内容截到 40 字 |
| `src/components/HistoryDrawer.test.tsx` | 14 | 回滚必确认且写明「当前内容会保留」、回滚的是选中那版而非第一条、失败不关闭 |
| `src/App.test.tsx` | 43 | 快捷键分发、**Ctrl+Z 在正文框里不抢编辑器撤销**、删除→撤销、搜索后编辑区跟随、托盘事件、关窗前落盘、右键改色、抽屉回滚后刷新 |

### 覆盖率怎么说才诚实

`npm run test:coverage` 现在统计 `src` 下**全部**源码，真实数字：

| 指标 | 数字 |
|---|---|
| 语句 / 行 | 98.5%（2153 / 2185 行） |
| 分支 | 94.1% |
| 函数 | 93.9% |
| `src/lib/*` | 100% |
| `Overlays` / `TitleBar` / `SettingsDrawer` / `TrashDrawer` / `CaptureOverlay` / `HistoryDrawer` / `Sidebar` | 100% |
| `useStore` / `useReminders` | 100% / 100% |
| `Editor` | 99.0% |
| `App.tsx` | 94.8% |
| `icons.tsx` | 97.3% |
| `useAutosave` | 94.9% |

分母是 2185 行 = `src` 下全部可执行代码，**含 `App.tsx` 的 476 行**。
（不含 `main.tsx` 的三行挂载与 `types.ts` 的纯类型声明 —— 它们算进分母没有信息量。）

**门槛只卡 `src/lib/` 五个文件**（全 100%），从 `vitest.config.ts` 的 glob 阈值生效。其余只统计、不设门槛，理由：

- 98.5% 是**单元测试打出来的**，剩下的 1.5% 是 jsdom 里做不到的东西：
  真实布局（`getBoundingClientRect` 恒为 0）、pointer capture、
  以及某些只有在 WebView2 里才会走到的分支。
- 这些归 e2e（跑真实 WebView2）+ Rust 命令层测试保证。

所以不要再写「前端覆盖率 100%」—— 那只是五个纯逻辑文件的数字。要说「lib 层 100%，全 src 98.5%，端到端另算」。

> **口径这件事踩过三次**：第一次只统计 5 个文件就报「100%」（真实 12.7%）；
> 第二次把组件加进来报 51.5%；第三次报 84.5% 但 `include` 里**漏了 `App.tsx`**
> 的 476 行。现在分母 2185 行是真全了，`App.tsx` 也在里面。
> 每次都是同一个毛病：只挑好算的报。写覆盖率第一件事是核对分母。

> **剩余未覆盖的具体位置**（都是有理由的）：
> `App.tsx` 的右键菜单失败分支与抽屉回调；`Editor.tsx:60-61` 的
> `setSelectionRange`（jsdom 不模拟选区）；`icons.tsx:127-129` 一个当前没被引用的图标；
> `useAutosave.ts:55-57` 的并发等待（需要两个真实并发的 `flush`）；
> `Overlays.tsx:43-46` 的菜单贴边翻转（依赖真实 `getBoundingClientRect`，
> 在 jsdom 里永远是 0，无法触发）。

### Rust 测试

72 条，分两层：

| 位置 | 条数 | 覆盖什么 |
|---|---|---|
| `core/db.rs` | 11 | 建库、软删恢复、彻底删除、置顶排序、搜索、版本保留上限、**WAL 未合并时备份仍完整**、设置 JSON 损坏兜底 |
| `core/text.rs` | 8 | 标题提取（去 Markdown 前缀、跳过空行、截断）、待办计数、摘要多字节处理 |
| `commands_test.rs` | 18 | 命令层的**参数默认值语义**、导出 front-matter 拼装与转义、错误文案可读性、提醒状态迁移、备份恢复异常路径 |
| `core/update.rs` | 35 | 版本比较（多位数字、v 前缀、预发布后缀）、资产挑选不误匹配相邻版本、SHA256 已知向量、**真实 tauri 签名的通过与被篡改拒绝**、pending 缓存的往返/失效/清理、真实网络检查更新 |

`commands_test.rs` 放在 `src/` 下而不是 `tests/` 目录，因为 `core` / `error` 是私有模块，外部集成测试访问不到。

**这层测试上线当天就抓到 2 个真问题**：
1. `empty_content_not_saved` 里的 `let db` 少了 `mut` —— 这个测试**从来没编译过**，证明此前 CI 确实没跑 `cargo test`
2. `list()` 用 `!query.is_empty()` 判断，前端清空搜索框残留空格时列表会全空。改为先 `trim()`

### 端到端测试

32 条，跑的是真实 WebView2 内核。覆盖：首屏渲染、待办勾选、自动保存落库、**防串稿**、搜索高亮、Ctrl+K 浮层、主题切换、颜色标签、置顶、删除二次确认、撤销、回收站、数据一致性。

数据校验走**前端自己的 IPC 通道**（`window.__TAURI__.core.invoke`），不直读 SQLite —— 零外部依赖（CI 的 Windows runner 没有 Python），且顺带验证了命令层真能调通。

备份专项 14 条，重点是 WAL 陷阱：刚保存就备份，内容必须已在快照里。解包 `.nbbackup` 用 `scripts/unzip.mjs`（纯 Node zlib 实现的最小 zip 解析器），不用 `Expand-Archive` —— 后者按扩展名判类型，会拒绝 `.nbbackup`。

端到端测试的原理：用 Chrome DevTools Protocol 直接操作真实浏览器内核，不是模拟环境。截图走 `Page.captureScreenshot`，不依赖窗口是否在最前。

**开启调试端口的方式（踩过坑，别走弯路）**：

必须在 `src-tauri/tauri.conf.json` 的窗口配置里加 `additionalBrowserArgs`：

```json
"app": {
  "windows": [{
    "label": "main",
    "additionalBrowserArgs": "--remote-debugging-port=9222"
  }]
}
```

> **设环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 是无效的**。Tauri 的 wry 会自己传
> `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`，一旦它显式传了浏览器参数，
> WebView2 就不再读那个环境变量（[tauri-utils 文档][args] 明确写：*"By default wry passes
> `--disable-features=...` so if you set this, you also need to disable these components by
> yourself"*）。实测设了环境变量后查 `Get-CimInstance Win32_Process` 看 `msedgewebview2.exe`
> 的命令行，里面根本没有 `--remote-debugging-port`。早期文档写的「设环境变量即可」是错的。
>
> 注意：加了 `additionalBrowserArgs` 会连带丢掉上面那三个 `--disable-features`，跑测试时
> 无影响，但**不要把这行提交进仓库** —— 正式包不该开调试端口。

[args]: https://docs.rs/tauri-utils/latest/tauri_utils/config/struct.WindowConfig.html#structfield.additional_browser_args

跑 e2e 前**不需要** `npm run dev`：CI 与本地都用 `npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json` 构建出内嵌 dist 的 debug exe，测试直接跑这个 exe。配置由 `scripts/make-e2e-config.mjs` 生成（注入调试端口 + 打开 `withGlobalTauri`）。

> 早先说「必须 `npm run dev`」是因为当时用 `cargo build` 出的 debug 版连的是 `devUrl: http://localhost:1420`，不内嵌 dist。改用 `tauri build --debug --no-bundle` 后这个约束就没了。

> Win32 `PostMessage` 对 WebView2 **无效**（消息到不了浏览器内核），早期用 PostMessage 的测试全是假失败，已废弃。
>
> 另一条备选路：不开 CDP，用 `PrintWindow(hwnd, hdc, 2)` 直接截窗口。第二个参数必须传
> `PW_RENDERFULLCONTENT`（值为 2），否则 WebView2 的直合成表面截出来是空白。脚本见
> `.shots/shot-win.ps1`。这条路只能截图，不能操作页面。

**release 版和安装后的程序都要各跑一遍**。debug 版能过不代表交付物能过 —— 资源路径、图标、权限清单在 release 下才最终确定，白屏 bug 就只在 release 里出现。

2026-12-04 的验收结果：

| 层面 | 结果 | 是否在 CI |
|---|---|---|
| 前端单元测试 | 415 / 415 | ✅ |
| lib 层覆盖率 | 语句/分支/函数/行 全 100% | ✅ 硬门槛 |
| 全 src 覆盖率 | 98.5%（含 App.tsx，不设门槛） | ✅ 仅统计 |
| Rust 测试 | 37 / 37 | ✅ |
| 端到端（debug 版） | 32 / 32 | ✅ |
| 备份恢复专项 | 14 / 14 | ✅ |
| 端到端（release exe） | 32 / 32 | 手动 |
| 端到端（NSIS 安装后的程序） | 32 / 32 | 手动 |
| `tsc --noEmit` | 零错误 | ✅ |
| `cargo check` | 零告警 | ✅ |
| 产物校验 | 6 / 6 | ✅ |
| Release 资产名为纯 ASCII | 1 / 1 | ✅ |

> release exe 与安装后的程序仍需手动各跑一遍。debug 能过不代表交付物能过 ——
> 资源路径、图标、权限清单在 release 下才最终确定，白屏 bug 就只在 release 里出现。
> 这两项因为要装 NSIS 包、依赖 GitHub 下载，没塞进流水线。

## 发版

只认 tag。推一个 `v*` 标签，GitHub Actions 自动跑测试、构建 NSIS 安装包、创建 Release：

```bash
# 三处版本号改成一致，提交
npm version patch --no-git-tag-version

git commit -am "chore: 发布 v0.2.0"
git tag v0.2.0
git push origin main --tags
```

流水线会先校验 tag 与 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处版本号完全一致，不一致直接失败，不会产出半成品 Release。

日常提交、合并到 main **不触发任何 CI** —— 见 [.github/workflows/release.yml](.github/workflows/release.yml)。详细流程与发布说明写法在 [docs/RELEASING.md](docs/RELEASING.md)。

## 已知限制

- **全局快捷键没接**。设置页写着 `Ctrl+Alt+N`，但 `Cargo.toml` 里没有 global-shortcut 插件，实际只有应用内 `Ctrl+K` 和托盘菜单「记一条」。这是未完成的项。
- **开机自启可能失败**。写 `HKCU\...\Run`，被组策略或安全软件拦截时会提示「自启未生效」，其余设置照常保存。
- **通知可能被静默拦截**。未签名应用的系统通知在部分环境不弹，已降级为应用内提示。
- **未签名**。首次运行有 SmartScreen 提示。
- **只支持 Windows**。`platform.rs` 是 Win32 实现，跨平台需要重写。

## 许可

MIT
