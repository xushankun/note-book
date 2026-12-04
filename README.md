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

scripts/                  图标生成、产物校验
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

```bash
npm test                     # 纯函数单元测试（152 条）
npm run test:coverage        # 同上，并检查覆盖率门槛
node .shots/e2e.mjs          # 端到端（32 条），CDP 驱动真实 WebView2
node .shots/backup_test.mjs  # 备份恢复专项（13 条），含 WAL 陷阱与损坏文件
npm run verify:bundle        # 打包产物校验（6 条）
```

单元测试分五组，全部是**纯函数**：

| 文件 | 条数 | 覆盖什么 |
|---|---|---|
| `src/lib/text.test.ts` | 38 | 标题提取、待办解析、时间格式化、搜索高亮、导出文件名 |
| `src/lib/remind.test.ts` | 19 | 提醒到点判定、迟到 30 分钟边界、提醒正文拼装 |
| `src/lib/autosave.test.ts` | 21 | 自动保存队列、重试退避、**串稿防护**（id 与内容绑定） |
| `src/lib/remindQuick.test.ts` | 39 | 快捷时间（今晚 20 点 / 明早 9 点 / 下周同一时间）跨天、月末、年末、闰年 |
| `src/lib/sublabel.test.ts` | 16 | 列表副行文案与拼接顺序，置顶/已错过不重复 |
| `src/hooks/useStore.test.ts` | 19 | reducer 状态迁移 |

**为什么只测纯函数**：`useStore.ts` 的 hook 主体由 `useEffect` / `useCallback` 组成，必须在 React 渲染环境里才能执行，属于 e2e 的职责。硬塞进单元测试只会让覆盖率好看，测的却是 mock 之间的调用顺序，不是真实行为。`api.ts` 同理 —— 它只是 invoke 的名字映射，测它等于测字符串。

但这不意味着组件内逻辑就放任不管。组件里凡是**能脱离渲染的判断**（时间计算、文案拼装、边界处理）一律抽到 `src/lib/` 再测。`remindQuick.ts` 和 `sublabel.ts` 就是这么从 `Overlays.tsx` / `Sidebar.tsx` 里剥出来的 —— 剥之前它们没有任何测试，而 `sublabel.ts` 剥出来当天就抓到一个真实 bug（列表里显示「置顶 · 已置顶 · 16:25」）。

覆盖率门槛（`vitest.config.ts`）钉死在这五个文件上：语句 / 分支 / 函数 / 行 全部 100%。门槛是硬的，覆盖不到 `npm run check` 就失败。

端到端测试的原理：启动时设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`，再用 Chrome DevTools Protocol 直接操作 —— 跑的是真实浏览器内核，不是模拟环境。截图走 `Page.captureScreenshot`，不依赖窗口是否在最前。

> Win32 `PostMessage` 对 WebView2 **无效**（消息到不了浏览器内核），早期用 PostMessage 的测试全是假失败，已废弃。

**release 版和安装后的程序都要各跑一遍**。debug 版能过不代表交付物能过 —— 资源路径、图标、权限清单在 release 下才最终确定，白屏 bug 就只在 release 里出现。

2026-12-04 的验收结果：

| 层面 | 结果 |
|---|---|
| 单元测试 | 152 / 152 |
| 单元测试覆盖率 | 语句/分支/函数/行 全 100% |
| 端到端（debug 版） | 32 / 32 |
| 端到端（release exe） | 32 / 32 |
| 端到端（NSIS 安装后的程序） | 32 / 32 |
| 备份恢复专项 | 13 / 13 |
| `tsc --noEmit` | 零错误 |
| `cargo check` | 零告警 |
| 产物校验 | 6 / 6 |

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
