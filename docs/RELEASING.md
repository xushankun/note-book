# 发版流程

> 2026-12-23 起：日常有 CI，发版改成 **build 只读验证 → draft 回读 → publish 最后公开**。
> 旧文档里「合并 main 不跑任何 CI」「tauri-action 先创建公开 Release 再验证」「删 tag 重推」等做法已废除。

## 核心规则

- **日常质量门**（`ci.yml`）：`pull_request`、`push main`、`workflow_dispatch` 会跑类型检查、单测+覆盖率、Rust 测试、`cargo clippy -D warnings`、发版元数据自检。不跑 e2e、不打包、不签名、不建 Release。
- **发版只由 tag 触发**：推 `vX.Y.Z` 才会跑 `release.yml`；手动触发时只有 `dry_run=false` 且 ref 本身就是 `vX.Y.Z` tag 才允许发布。选分支 + 非 dry-run 会被版本校验直接拒绝。
- **draft-first**：流水线先验证并打包，再创建 **draft** Release；回读核对资产名、大小、digest、正文都一致后，最后一步才把 draft 公开。任何一步失败最多留下 draft，不会让用户看到未验证的包。
- **发布后不改资产、不移动/删除 tag**。有 bug 就 bump version 发新 patch；删 tag 重推同一个版本号，已经装过旧包的设备因版本比较只看数字，永远收不到修复后的包。

### 触发矩阵

| 触发 | build job | publish job |
|---|---|---|
| push `vX.Y.Z` tag（且 HEAD 等于 tag commit、六处版本一致、提交在 main 历史里） | 跑 | 跑：draft → 回读 → 公开 |
| `workflow_dispatch` + `dry_run=true`，选 main | 跑 | 跳过（不创建任何 Release） |
| `workflow_dispatch` + `dry_run=true`，选已推 tag | 跑 | 跳过 |
| `workflow_dispatch` + `dry_run=false`，选 tag | 跑 | 跑 |
| `workflow_dispatch` + `dry_run=false`，选分支 | 立即失败 | 跳过 |
| 推错格式的 tag / tag 与版本不一致 / HEAD 不是 tag commit | 立即失败 | 跳过 |

### 两个 job、两种权限

- **build**（`contents: read`）：跑全部质量门 + 构建，能拿到更新签名私钥；私钥只注入「构建 NSIS 安装包并签名」这一个 step 的 env。checkout 设 `persist-credentials: false`。
- **publish**（`contents: write`）：**不 checkout 仓库、不接触签名私钥**，只下载 build 刚产出的 `release-assets` artifact，检查后创建 draft 并公开。
- 两个 job 共用同一 workflow run；同一个 ref 的发布串行、不打断已开始的构建（`cancel-in-progress: false`）。

## 更新签名（重要）

应用内「检查更新」靠 **minisign 签名**判断安装包是不是我们发的；验不过就删包不装。客户端真正使用的信任根是编译期常量 `UPDATE_PUBKEY`（`src-tauri/src/commands.rs`）；`src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 是给生态/打包工具的另一份副本。二者由默认运行的测试 `conf_pubkey_matches_embedded_root` 钉住；改公钥必须两处同时改。

- **私钥**只存在于两处：本机 `~/.tauri/notes-book.key`，以及 GitHub 仓库 Secret。
- 仓库 → Settings → Secrets and variables → Actions 需要两个 Secret：

| Secret | 值 |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件全文 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码；生成时没设密码就留空字符串 |

写 Secret 用 `python scripts/set-gh-secret.py`（会读本机私钥文件做 sealed box 加密后上传，明文不落地也不打印），不要手抄私钥。

> **私钥丢了会怎样**：已发布的客户端只认旧公钥；换新密钥对后，旧客户端永远收不到自动更新，只能手动重新下载。请把 `~/.tauri/notes-book.key` 另存到密码管理器或离线介质。
>
> **私钥绝不能进仓库。** 它本来在用户目录下，不在仓库范围；别手动 `cp` 进去。

### 本地打包也要签名

不设环境变量时 `tauri build` 会跳过签名，产出的包客户端装不上。本地验证打包：

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/notes-book.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
npm run tauri build
```

CI 里由 Secret 自动注入。**路径要用 `cat` 读出来，别直接写路径**：传路径字符串会被 tauri 当成密钥解析。
**重打包前清掉旧的 `.sig`**（`bundle/nsis` 同目录里旧签名很容易被一起上传）；`stage-release.mjs` 会检查 exe 与 `.sig` 的 mtime 差 ≤300 秒、签名结构和版本号，但本地手工产物仍要自己确认。

### CI 如何真的验签

光检查「`.sig` 看起来像签名」不够。发版 build job 在打包后：

1. `scripts/stage-release.mjs` 把最新 NSIS exe 和同名 `.sig` 复制成 ASCII 资产，顺带检查结构 / 版本 / 新旧；
2. 设 `NOTESBOOK_SIG_SAMPLE=<staged exe 路径>`，执行：`cargo test --locked --manifest-path src-tauri/Cargo.toml verify_real_ -- --ignored --nocapture`；
3. 断言 `verify_real_tauri_signature` 与 `verify_real_signature_rejects_tampered` 两条都真实执行并通过（用内置公钥做密码学验签 + 篡改一字节必须被拒），而不是 0 条测试也绿；
4. `stage-release.mjs` 生成 `SHA256SUMS.txt`（覆盖 exe 与 `.sig`）；publish job 上传后再核对 GitHub 资产的大小与 digest。

`verify_real_*` 和真实网络测试在 `update.rs` 里标了 `#[ignore]`：普通 `cargo test` 显示 `ignored`，不再把「没跑」算成 passed。手工复现：

```powershell
$env:NOTESBOOK_SIG_SAMPLE = '<安装包 exe 路径>'
cargo test --locked --manifest-path src-tauri/Cargo.toml verify_real_ -- --ignored --nocapture
```

## 版本号

六处必须一致，`npm run release:check` 一次查全：

| 文件 | 字段 |
|---|---|
| `package.json` | `version` |
| `package-lock.json` | 根 `version` **与** `packages."".version` 两处 |
| `src-tauri/tauri.conf.json` | `version` |
| `src-tauri/Cargo.toml` | `[package] version` |
| `src-tauri/Cargo.lock` | `name = "notes-book"` 那条的 `version` |

用 `npm version patch --no-git-tag-version` 改 package 两处；再手动改 `tauri.conf.json` 与 `Cargo.toml` 的 `version`，跑 `cargo check --manifest-path src-tauri/Cargo.toml` 让 `Cargo.lock` 跟上。**别漏 lock 文件**：CI 跑 `cargo test --locked`，不一致会直接失败。

`release:check` 的三种口径：

- 本地 `npm run release:check`：要求六处一致、手写发布说明 `docs/release-notes/vX.Y.Z.md` 存在且 ≥200 字符、工作区干净、同名 tag **不存在**。已有同名 tag 会失败并提示 bump version。
- 日常 CI `npm run release:check -- --ci`：允许当前版本已有同名 tag（如 main 上的 0.8.0）；其余照查（手写说明必填）。
- 发版流水线 `--ci --allow-missing-notes`：允许已有 tag，也允许缺手写说明（`stage-release.mjs` 会按 git log 回退生成）。**本地发版仍建议手写发布说明**，自动回退只是兜底。

`release:check` 读不到 git 状态 / tag 列表时一律失败，不会再把「读不到」当「工作区干净」。

## 发版步骤

```bash
# 1. 改六处版本号
npm version patch --no-git-tag-version
#    手动改 src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml 的 version
cargo check --manifest-path src-tauri/Cargo.toml

# 2. 写 docs/release-notes/vX.Y.Z.md（≥200 字符）

# 3. 本地门禁：六处版本、说明、干净树、同名 tag 不存在
npm run release:check

# 4. 提交并推 main；日常 CI 会跑
git add -A
git commit -m "chore: 发布 vX.Y.Z"
git push origin main

# 5. 打 tag 并推送 —— 这一步触发 build → publish
git tag vX.Y.Z
git push origin vX.Y.Z
```

推 tag 之前先看 Actions 上 main 的 CI 是否绿；CI 不替代本地 `release:check`。

### 预演（dry_run）

Actions → Release → Run workflow：

- 选 **main 分支**，`dry_run` 默认勾着：跑 build job 全部内容（质量门、真实窗口、打包、verify:bundle、release 冒烟、stage-release、真实签名校验、SHA256SUMS），不创建任何 Release。
- 也可以选已推的 tag 预演，同样不创建 Release。
- 手动触发且 `dry_run=false` 只允许 tag；选分支会被版本步骤拒绝。
- 预演不会建 draft，所以「GitHub 上的回读」只能在真正发版时验证；其余本地可证的都在 build 里。

## 流水线在做什么

```text
build（contents: read）
  checkout（固定 SHA，persist-credentials: false）
  → Node 22 / Rust 1.100.0 + clippy
  → release-check --ci --allow-missing-notes（六处版本 / 说明 / 干净树）
  → 校验 tag 格式 / 与版本逐字一致 / HEAD == tag commit
  → 移除国内 cargo 镜像
  → npm ci → npm run check → cargo test --locked → cargo clippy -D warnings
  → 构建 e2e 调试版 → e2e / 备份 / 视觉 / 多窗口 / 交互 + UIA 六个真实窗口脚本
  → npx tauri build --bundles nsis（只此 step 注入签名私钥）
  → verify:bundle → release exe 冒烟
  → stage-release.mjs（ASCII 资产 + SHA256SUMS + release-notes，旧签结构检查）
  → 真实签名校验（verify_real_*，内置公钥，--ignored 真跑）
  → upload-artifact(release-assets, 7 天)

publish（contents: write，不 checkout）
  download-artifact → 核对 4 个文件 / sig 配对 / SHA256SUMS / 正文非空
  → 查已有 Release（已公开直接拒绝；只允许删掉上次失败的 draft 重建，不删 tag）
  → gh release create --draft --verify-tag
  → 上传 exe / .sig / SHA256SUMS.txt
  → 回读 draft：isDraft=true、tag、3 个资产名/数量/大小/digest、正文与 release-notes.md 一致
  → 最后一步 gh release edit --draft=false --latest
  → 只读回读 isDraft=false；latest 指针最多重试 5 次（每次隔 2s）；公开后不再改任何资产/tag
```

某一步失败时：build 失败 → 不建 Release；publish 在 draft 之前失败 → 无 Release；draft 创建/上传/回读失败 → 只剩 draft，重跑会删掉该 draft 重新建；公开后 → 只读，不再改。**绝不再出现「先公开、后冒烟」**。

> 旧的单 job、tauri-action 流程实测约 10.9–16.8 分钟；新拆成两个 job 后的耗时以 Actions 实际为准，不要拿旧数字当 SLA。

## 发布说明

手写（推荐）：`docs/release-notes/vX.Y.Z.md`，要求以 `## ` 开头、≥200 字符。流水线优先逐字采用它；缺失时 `stage-release.mjs` 才按 `git log` 回退生成（只应作为兜底，日常 CI 会拦缺说明）。

模板：

```markdown
## 新增 / 修复 / 变更 / 已知问题
- 只写用户能感知的变化
```

## 已发布事故 / 回滚

- **发布前失败**：正常重跑即可；如果留下 draft，下一次 publish 会删除它重建（不会删 tag）。不要手工改公开资产。
- **已公开版本有严重问题**：客户端只更新到版本号更大的版本，不会自动降级。先把该 Release 标成 pre-release，让 `/releases/latest` 回退到上一个稳定版（GitHub 允许已发布甚至 immutable release 修改 pre-release / latest 标记；先查帮助确认当前 API 标志），然后发新的 patch 版本修复。已装用户需要手动安装修复版或等下一次更新。
- **绝不删 tag 重推同一版本号**：版本号比较只看数字，同一版本发两次没有用；而且发布后 tag 应当不可变。

## 维护者一次性的 GitHub 设置

代码里能保证 draft-first、最小权限、固定 action SHA；下面这些要在仓库设置里打开（无法靠提交完成）：

1. **Settings → General → Releases → Immutable Releases**：发布后资产和 tag 不能改；私有仓库是否可用以 GitHub 当前 plan 为准。开启前先确认 draft-first 流程已跑通（旧流程会在公开后改资产名，会直接锁死）。
2. **Rules → Rulesets → tag ruleset**（`refs/tags/v*`）：restrict updates + restrict deletions（可选 restrict creations），防止移动/删除已发布 tag。
3. **main 分支保护 / ruleset**：要求 PR、required status check `Check (Windows x64)`、禁止 force push。
4. **Settings → Code security**：打开 Dependabot alerts / security updates、Secret scanning、Push protection、Private vulnerability reporting；Actions 默认权限设 read-only（workflow 已显式声明权限）；可开启 Delete branches on merge 清理已合分支。`SECURITY.md` 提供私密报告入口。
5. 可选：给 `publish` job 加 `environment: production` 审批与分支限制（单人自审时可暂缓）。

## 验收「更新链路」

发布流水线能证明「包能构建、能启动、能渲染、签名对得上」，但**证明不了用户机器上能点更新并装上**（需要 Windows 安装器、UAC / 安全软件环境）。涉及更新代码改动时，本地仍要跑 `.shots/probe-update.mjs` 或手工验一次：

- 检查 / 资产挑选 / 下载 / 验签（含篡改一字节必须拒）/ 拉起安装器 / 退出让位。
- 本地测法：把版本临时降到上一个版本号，重打 debug exe，再跑 `node .shots/probe-update.mjs`；跑完恢复版本号与六处一致并重跑 `npm run release:check`。
- 安装器被安全软件拦截时，应用不应凭空消失；应按提示留在原地可重试。
- 安装后的程序目前仍靠人工验收（见 README「安装版怎么验的」）；安装器不会在 CI 里动用户真实目录。

## 手工兜底

CI 挂但必须出包时，不要手工往公开 Release 塞附件。本地按上面步骤打签名包，走 `node scripts/stage-release.mjs --version X.Y.Z --tag vX.Y.Z` 生成 `release-assets/`，先建 draft、核对后再公开；或者先修 CI 重新跑。发版前照例跑 `npm run release:check`。
