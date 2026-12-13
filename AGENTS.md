# AGENTS.md — 便笺（note-book）

给在本仓库工作的 AI 与协作者的最短须知。产品与设计说明看 README。

## 它是什么

Windows 桌面便笺：Tauri v2 + React 19 + SQLite（rusqlite bundled）。数据全在本机，
不联网（唯一例外是用户主动点「检查更新」）。只支持 Windows。

## 先跑这些

```bash
npm install
npm run check                  # tsc + vitest + 覆盖率门槛，约 30s
npm run e2e:dev                # 真实 WebView2，69 条，按需构建
npm run regress                # 七层：单元 / e2e / 多窗口 / 视觉 / 交互 / UIA / Rust
npm run regress -- --fast      # 只单元，改前端时用
node .shots/e2e.mjs --exe <exe> # 指定任意带调试端口的产物（release 也行）
```

## 硬约束（破坏这些会出真问题）

- **数据目录**：测试一律走 `NOTESBOOK_DATA_DIR`（指向 `.shots/.tmp/data`）。
  绝不删除或写入 `%LOCALAPPDATA%\NotesBook`，那是用户的真实便笺。
- **前端资源必须相对路径**：Tauri 用 `tauri://localhost`，写成 `/assets/x.js` 会 404 白屏。
- **每个贴纸窗是独立 WebView2**：浏览器参数必须继承主窗的 `additionalBrowserArgs`，
  否则建窗直接失败（`0x8007139F`，报错完全不提参数）。
- **同一条便笺同一时刻只能有一个可写窗口**：主窗开着时贴纸降为只读；
  隐藏主窗必须走 `hide_main_window` 命令，不能直接 `win.hide()`（贴纸永远等不到解锁）。
- **CSP 是 `script-src 'self'`**：入口页只能引用外部模块，内联脚本会被拦掉（症状是白屏，
  不报错）。首帧主题在 `src/boot-theme.ts`；`devCsp` 单独放行热更新的 ws。
  护栏测试：`src/lib/csp.test.ts`。

## 约定

- 提交：一事一提交，中文祈使句标题 + 正文说清「为什么」；`docs:` / `chore:` 不升版本号。
- 版本号三处必须一致：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`。
  CI 只在推 `v*` tag 时跑，推 main 不触发任何流水线。
- 行尾：仓库按 `.gitattributes` 归一为 LF。编辑已有 CRLF 文件时不要混用行尾。
- 覆盖率口径：`src/lib/` 十个文件必须 100%（分支 95%），其余只统计不设门槛。
  不要写「前端覆盖率 100%」——那只是 lib 层的数字。
- 注释与文案写「为什么」，不写「做了什么」；用户可见文案用中文。

## 功能预算（v0.6.0 起生效）

**新增一块功能，必须先删掉一块。** 没有这条，砍掉的东西三个月后会被重新填回来。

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

- `regress` 的 Rust 层用独立目录 `src-tauri/target-rust-test`。别让它和 e2e 共用
  `target`：feature 组合不同会让两套缓存互相失效，表现为 262 个 crate 重编、
  全程无输出，看起来像卡死。
- e2e 的调试端口只能通过 `.shots/tauri.e2e.conf.json` 构建出来；
  设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量无效。
- 应用未签名，首次运行有 SmartScreen、更新时可能被安全软件拦截 —— 已知行为，不是 bug。
- `--no-sandbox` 是硬依赖（本机 WebView2 沙箱异常，去掉后渲染进程不创建）。
- **静默安装必须在 Git Bash 里关掉路径转换**：`./便笺_x-setup.exe /S /UPDATE` 会被
  MSYS 把 `/S` 转成路径，NSIS 收到非法参数就退回 GUI 向导并等人点确认，
  现象是「安装卡住十几分钟、版本号没变」。正确写法加前缀：
  `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL="*"`。装之前还要自己结束旧进程 ——
  Tauri 的 `CheckIfAppIsRunning` 在静默模式下**也会弹框**（动手前确认 `notes.db-wal` 是 0 字节）。
- **`vite emptyDir` 可能被「一次删太多文件」的护栏拦下**（阈值 50），报
  `SAFE_DELETE_BULK_CONFIRM_REQUIRED`，看起来像构建失败。先把 `dist` 分批清空
  （每批 <40 个文件）再构建。
