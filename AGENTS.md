# AGENTS.md — 便笺（note-book）

给在本仓库工作的 AI 与协作者的最短须知。产品与设计说明看 README。

## 它是什么

Windows 桌面便笺：Tauri v2 + React 19 + SQLite（rusqlite bundled）。数据全在本机，
不联网（唯一例外是用户主动点「检查更新」）。只支持 Windows。

## 先跑这些

```bash
npm install
npm run check                  # tsc + vitest + 覆盖率门槛，约 30s
npm run e2e:dev                # 真实 WebView2，73 条，按需构建
npm run regress                # 五层：单元 / e2e / 多窗口 / 视觉 / Rust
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
- 覆盖率口径：`src/lib/` 十三个文件必须 100%（分支 95%），其余只统计不设门槛。
  不要写「前端覆盖率 100%」——那只是 lib 层的数字。
- 注释与文案写「为什么」，不写「做了什么」；用户可见文案用中文。

## 别踩

- `regress` 的 Rust 层用独立目录 `src-tauri/target-rust-test`。别让它和 e2e 共用
  `target`：feature 组合不同会让两套缓存互相失效，表现为 262 个 crate 重编、
  全程无输出，看起来像卡死。
- e2e 的调试端口只能通过 `.shots/tauri.e2e.conf.json` 构建出来；
  设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量无效。
- 应用未签名，首次运行有 SmartScreen、更新时可能被安全软件拦截 —— 已知行为，不是 bug。
- `--no-sandbox` 是硬依赖（本机 WebView2 沙箱异常，去掉后渲染进程不创建）。
