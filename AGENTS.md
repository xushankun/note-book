# AGENTS.md — 便笺（note-book）

给在本仓库工作的 AI 与协作者的最短须知。产品与设计说明看 README。

## 它是什么

Windows 桌面便笺：Tauri v2 + React 19 + SQLite（rusqlite bundled）。数据默认全在本机，
只有用户主动点「检查更新」或登录并开启 GitHub 同步（私有仓库）时才联网。只支持 Windows。

## 先跑这些

```bash
npm install
npm run check                  # tsc + vitest + 覆盖率门槛，约 30s
npm run e2e:dev                # 真实 WebView2，按需构建
npm run regress                # 七层：单元 / e2e / 多窗口 / 视觉 / 交互 / UIA / Rust
npm run regress -- --fast      # 只单元，改前端时用
node .shots/e2e.mjs --exe <exe> # 指定任意带调试端口的产物（release 也行）
```

条数不要写死在这里 —— 看 `npm run regress` 的汇总行。源码里 `log(` 的个数和实际
执行数不同（有些在条件分支里），数源码会得到的多于汇总。

## 硬约束（破坏这些会出真问题）

只列**看代码看不出来、踩了才发现**的五条。细节与实测过程在 README 对应章节。

- **数据目录**：测试一律走 `NOTESBOOK_DATA_DIR`（指向 `.shots/.tmp/data`）。
  绝不删除或写入 `%LOCALAPPDATA%\NotesBook`，那是用户的真实便笺。
- **前端资源必须相对路径**：Tauri 用 `tauri://localhost`，写成 `/assets/x.js` 会 404 白屏。
- **每个贴纸窗是独立 WebView2**：浏览器参数必须继承主窗的 `additionalBrowserArgs`。
- **同一条便笺同一时刻只能有一个可写窗口**：主窗开着时贴纸降为只读；
  隐藏主窗必须走 `hide_main_window`，不能直接 `win.hide()`（贴纸永远等不到解锁）。
- **CSP 是 `script-src 'self'`**：入口页只能引用外部模块，内联脚本会被拦掉（症状是白屏，
  不报错）。首帧主题在 `src/boot-theme.ts`；`devCsp` 单独放行热更新的 ws。

## 约定

- 提交：一事一提交，中文祈使句标题 + 正文说清「为什么」；`docs:` / `chore:` 不升版本号。
- 版本号六处由 `npm run release:check` 检查：`package.json`、`package-lock.json` 两处、
  `src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`。
  日常 `ci.yml` 在 PR / push main 跑（含 clippy 与 `release:check -- --ci`）；发版只由 `v*` tag
  触发 `release.yml`：build job 只读验证 → draft Release 回读 → publish job 最后公开。发布后
  **不要删 tag 重推**；修 bug 发新 patch 版本。
- 行尾：仓库按 `.gitattributes` 归一为 LF。编辑已有 CRLF 文件时不要混用行尾。
- 覆盖率口径：`src/lib/` 十个文件必须 100%（分支 95%），其余只统计不设门槛。
  不要写「前端覆盖率 100%」——那只是 lib 层的数字。
- 注释与文案写「为什么」，不写「做了什么」；用户可见文案用中文。
- **GitHub 同步**：OAuth App 的 client_id 不是密钥（已勾选 Enable Device Flow），内置在
  `src-tauri/src/core/github.rs` 的 `BUILTIN_CLIENT_ID`（普通用户免配置）；设置页填写或
  环境变量 `NOTES_BOOK_GITHUB_CLIENT_ID` 会覆盖它（自建 App / 调试用）。
  token 只存 Windows 凭据管理器（target `notes-book:github-token`），**绝不落 SQLite / 设置 / 导出 / 仓库**。
  同步文件只写仓库的 `notes-book/` 目录；合并规则（LWW + 墓碑）在 `core/sync.rs`，改动必须保持幂等可交换。
  登录轮询在 Rust 后台线程（`github_login_start` 起线程，终态发 `github://login` 事件），设备码自动写剪贴板并打开浏览器；
  GitHub 请求走 `ureq` 且启用 `win-system-proxy`（Windows 系统代理），不能退回只读环境变量。
  示例便笺用 `sync_exclude=1` 排除在同步之外（编辑/改色/置顶后清 0）；`apply_sync_notes` 清理本地
  多余行时也必须按同一口径排除它，已有回归测试。
  「从云端恢复」走 `core/sync.rs`：与手动/自动同步、登录首同步共用 `SyncRunGuard`；**先 VACUUM INTO
  备份、先推送成功，再覆盖本地**；恢复载荷的全部戳重盖成 now + 本机 device，并对当前已知但快照外
  的 id 补墓碑；推送冲突最多重试 3 次并在每次重算。改恢复先看 `build_restore_payload` / `restore_snapshot_with`。
- **改完 Rust 跑一次 `npm run lint:rust`**（clippy `-D warnings`）。日常 CI 也会跑它；
  发版当天不该临时被风格问题挡住。v0.7.1 前攒过 11 条。
- **别信注释里的数字和行号**。这份仓库的注释写得很细，但版本一升，里面的
  「69 条」「2307 行」「第 N 行」就会过期。要数字就实测（跑命令），要位置就搜符号。

## 功能预算（v0.6.0 起生效）

**新增一块功能，必须先删掉一块。** 没有这条，砍掉的东西三个月后会被重新填回来。

（v0.8.0：用「自动备份」换来了「GitHub 同步」—— 手动整库备份与恢复仍在。）

这条规则是量出来的代价换来的：项目用 3 天发了 14 个版本，同期「自导入字体」
长到 872 行源码 + 68 条测试 —— 和贴纸窗（961 行，产品的真正差异化）一个量级，
而唯一的真实用户从未导入过任何字体。

判定一块功能该不该留，看四条（任一条成立就考虑砍）：

1. **与定位冲突**：产品是「想记一句 → 能搜到」的轻工具。编辑器级能力
   （字体、渲染、版本树）都在把它往另一个品类推。
2. **频率/成本倒挂**：真实使用痕迹 vs 代码量 + 测试量 + 每次改动的耦合。
   拿不到使用数据时，先问「这东西坏了用户会不会发现」。
3. **重复防线**：同一风险有两道以上独立防线时，最弱那道边际价值最低
   （例：撤销条 6 秒 → 回收站 30 天 → 历史版本，第三道从未被用过）。
4. **服务安装者而非使用者**：让人以为要配置、要装东西的功能，直接违反红线 5
   「不改设置也能用完」。

**砍的时候连测试一起砍**，不要留着「以防万一」——留着就是死代码，
而覆盖率会把死代码算进分母，让指标看起来虚高。

## 别踩

这里只留**会误判成别的问题**的那几条。装包、e2e 端口、target 目录这些的
完整做法与实测记录在 README「开发」与「测试」两节，不在这里重复。

- **Rust 有两套 target 目录**：`regress` 的 Rust 层走 `src-tauri/target-rust-test`，
  e2e 走 `target`。别让它们合并 —— feature 组合不同会让缓存互相失效，
  表现是全量重编、全程无输出，看起来像卡死。
- **静默安装必须在 Git Bash 里关掉路径转换**：`/S` 会被 MSYS 当成路径转掉，
  NSIS 收到非法参数就退回 GUI 向导并等人点确认，现象是「安装卡住十几分钟、版本号没变」。
  前缀加 `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL="*"`；装之前还要自己结束旧进程 ——
  Tauri 的 `CheckIfAppIsRunning` 在静默模式下**也会弹框**。
- **应用未签名**：首次运行有 SmartScreen、更新时可能被安全软件拦截 —— 已知行为，不是 bug。
- **`--no-sandbox` 是硬依赖**：本机 WebView2 沙箱异常，去掉后渲染进程不创建。
  看着像「该删的安全隐患」，实际删了应用就白屏。
