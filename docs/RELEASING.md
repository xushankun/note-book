# 发版流程

## 核心规则

**只认 tag。** 代码合并到 `main` 不会触发任何构建，只有推送 `v*` 形式的标签才会跑流水线、产出安装包、创建 Release。

这样设计的原因：`main` 上随时可能有不完整的提交，而 tag 是一次明确的"我要发这个版本"的声明。把发布权从"提交"收窄到"打标签"，等于把"能构建"和"该发布"分开。

## 更新签名（重要，且只有一次）

应用内「检查更新」靠**数字签名**判断安装包是不是我们发的。没有签名，客户端会拒绝安装 —— 这是防止有人伪造一个"新版本"把你的数据带走。

签名用 minisign 密钥对：

- **公钥**内置在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，随安装包分发，公开无妨
- **私钥**只存在于两处：你的本机 `~/.tauri/notes-book.key`，以及 GitHub 仓库 Secret

### 首次配置（已完成，此处仅备查）

```bash
npx tauri signer generate -w ~/.tauri/notes-book.key
# 把 ~/.tauri/notes-book.key.pub 的内容填进 tauri.conf.json 的 pubkey
# 把 ~/.tauri/notes-book.key 的全文（含 BEGIN/END 行）填进 GitHub Secret
```

仓库 → Settings → Secrets and variables → Actions，需要两个：

| Secret | 值 |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件全文 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码；生成时没设密码就留空字符串 |

> **私钥丢了会怎样**：已发布的客户端只认旧公钥，你换新密钥对之后，那些客户端永远收不到更新（会一直提示"签名校验未通过"）。只能让用户手动重新下载安装包。
>
> 所以 `~/.tauri/notes-book.key` 必须备份 —— 至少再存一份到密码管理器或离线介质。它比代码重要。

> **私钥绝不能进仓库**。`.gitignore` 里没有它（因为它在用户目录下，本来就不在仓库范围内），但别手动 `cp` 进去。

### 本地打包也要签名

不设环境变量时 `tauri build` 会跳过签名步骤，产出的包客户端装不上。本地验证打包要这样：

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/notes-book.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
npm run tauri build
```

CI 里由 Secret 自动注入，无需干预。

> **路径要用 `cat` 读出来，别直接写路径。** `export TAURI_SIGNING_PRIVATE_KEY="$HOME/.tauri/notes-book.key"`
> 传的是**路径字符串**而不是密钥内容，tauri 会把它当密钥解析然后失败（或静默产出坏签名）。

> **重打包前先删旧的 `.sig`。** 这个坑真实踩过：v0.1.3 本地重打了一次包，
> `.sig` 还是上一次的（16:33），`.exe` 已经是新的（17:04）。两个文件同时在
> `bundle/nsis/` 下，文件名叫法一致，很容易被一起传上去 —— 而签名对不上，
> **所有用户都会装不上更新**。CI 里有「校验更新签名产物」这一步兜住（会比对
> 签名里的版本号），但本地手工传包没有任何保护。
>
> 手工传包前务必确认：`(Get-Item *.exe).LastWriteTime` 与 `.sig` 是同一次构建。

## 版本号

三处必须一致，否则流水线在第一个质量门就失败：

| 文件 | 字段 |
|---|---|
| `package.json` | `version` |
| `src-tauri/tauri.conf.json` | `version` |
| `src-tauri/Cargo.toml` | `[package] version` |

用一条命令改齐：

```bash
npm version patch --no-git-tag-version   # 0.1.0 → 0.1.1
# minor / major 同理
```

`--no-git-tag-version` 让 npm 只改版本号，不自动提交、不打 tag —— 我们要自己控制这两步，因为还需要同步另外两个文件。

> **`Cargo.lock` 必须跟着改。** `Cargo.toml` 里 `[package] version` 一变，`Cargo.lock`
> 里 `name = "notes-book"` 那条的 `version` 也要同步。CI 跑的是 `cargo test --locked`，
> 锁文件不同步会直接失败，报 `cannot update the lock file ... because --locked was passed`。
>
> 本地不带 `--locked` 的命令会**自动**帮你改锁文件，所以很容易「本地过了、CI 挂了」。
> 改完版本号后跑一次 `cargo test --locked` 才能确认。

## 发版

```bash
# 1. 改版本号，三处同步
npm version patch --no-git-tag-version
# 手动改 src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml

# 2. 让 Cargo.lock 跟上（关键，漏了 CI 必挂）
cargo check --manifest-path src-tauri/Cargo.toml    # 会自动更新锁文件

# 3. 本地先过一遍质量门（建议全跑，CI 跑的就是这些）
npm run check
cargo test --locked --manifest-path src-tauri/Cargo.toml  # 顺带确认锁文件已同步

# 4. 写发布说明（可选，不写则按提交记录自动生成）
#    docs/release-notes/v0.1.1.md

# 5. 先预演一遍（不建 Release）
#    Actions → Release → Run workflow，dry_run 保持勾选。
#    跑的质量门、打包、签名校验与正式发版一模一样，唯一区别是不创建 Release。
git add -A   # 注意把 Cargo.lock 一起加上
git commit -m "chore: 发布 前调整"
git push origin main

# 6. 预演绿了再打标签
git tag v0.1.1

# 7. 推标签触发正式发版
git push origin main --tags
```

推完去 Actions 页面看进度。成功后会出现在 Releases 页面，附带 NSIS 安装包。

## 发布说明

两种写法，二选一：

**手写（推荐）**：在 `docs/release-notes/` 下建 `<tag>.md`，比如 `v0.1.1.md`。流水线检测到就用它，逐字作为 Release 正文。

**自动**：不建文件，流水线用 `git log` 生成变更列表。适合早期频繁迭代，懒得写的时候。

手写模板：

```markdown
## 新增

- 全局快捷键接入，`Ctrl+Alt+N` 可在任意界面唤出浮层

## 修复

- 修复切换便笺后 600ms 内输入的内容写进上一条的问题

## 变更

- 自动保存防抖从 1000ms 调整为 600ms

## 已知问题

- 应用未签名，首次安装会被 SmartScreen 拦截
```

只写用户能感知的变化。重构、依赖升级、测试补充这类，除非影响行为，否则不必列。

## 流水线在做什么

```
两种触发，质量门与打包是同一套：
  tag 推送 ────────────────→ 质量门 + 打包 + 创建 Release
  手动 workflow_dispatch ──→ 质量门 + 打包（dry_run=true 时不创建 Release）

  质量门与打包（两种触发共用）：
  ├─ 校验三处版本号一致（推 tag 时还要与 tag 相同）  ← 不一致就停在这里
  ├─ npm ci
  ├─ npm run check（类型检查 + 全部单元测试 + 覆盖率门槛）
  ├─ cargo test --locked（全部 Rust 测试；也覆盖了 cargo check 的作用）
  ├─ 生成 e2e 专用配置（打开 WebView2 调试端口）
  ├─ tauri build --debug --no-bundle（内嵌 dist，不需要 dev server）
  ├─ 四个真实窗口脚本串行跑（e2e / 备份 / 布局 / 多窗口）
  ├─ 组装 Release 说明（手写文件优先，否则 git log）
  ├─ tauri-action：构建 NSIS 安装包 + 签名 + 创建 Release
  │    （预演分支用 npx tauri build --bundles nsis 打同一个包，只是不发布）
  ├─ verify:bundle（体积、图标、前端资源相对路径）
  └─ 收尾：校验 .sig + 覆盖 Release 正文 + 资产名转 ASCII
```

> 具体条数不写在这里 —— 手写数字必然漂移（这个位置曾长期写着「152 条」而实际是 415）。
> 要查当前数量，跑 `npm run check` 或看 README 的测试表。

从「校验 tag 与版本号」到「收尾」全部是**质量门**：任何一步失败都不会产出 Release。
宁可发布失败，不要发出一个跑不起来的安装包。

（这里刻意不写「前 N 步」—— 步骤会增删，写死数字必然漂移。以上面那张图为准。）

### 为什么没有 cargo check

它曾经在这里，2026-12-11 删除。`cargo test` 编译的是它的**严格超集**：test 要编
全部依赖 + 测试目标，check 能过的 test 必然能过，反之不然。留着它等于每次发版
多付一整轮 dev profile 的全量依赖编译（本项目 525 个 crate，冷缓存 2~3 分钟）。

### 为什么四个窗口脚本合成一步

以前是四个独立 step。合并省下的不是脚本本身的耗时（本来就串行），而是每个
step 一次 shell 启动与日志分段——更要紧的是减少「四个绿点看起来像四倍保障」
的错觉。合并后**必须显式检查每一步的 `$LASTEXITCODE`**：PowerShell 多行 run
的步骤状态只取最后一条命令的退出码，e2e 挂了而最后一个脚本恰好绿，整步会显示
通过。这一点在 `.github/workflows/release.yml` 里写明了理由。

耗时参考：首次约 9–12 分钟（要编译全部 Rust 依赖），命中缓存后 6–9 分钟。
删掉 `cargo check` 之后比之前少约 2–3 分钟。

## 出问题怎么办

**`cannot update the lock file ... --locked was passed`**：`Cargo.lock` 没跟版本号同步。见上文「版本号」一节。

**版本号不一致**：流水线日志会打印三处实际值，改齐后删掉 tag 重推。

```bash
git tag -d v0.1.1                 # 删本地
git push origin :refs/tags/v0.1.1 # 删远程
```

**e2e 在 CI 上连不上 CDP**：Windows runner 是无声卡的 headless 会话，但 WebView2 仍能创建窗口。若持续失败，先在本地以同样命令重放：`node scripts/make-e2e-config.mjs 9222 && npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json && node .shots/e2e.mjs`。

**构建成功但页面白屏**：这是历史上真实出现过的 bug，根因是前端资源用了绝对路径。Tauri 走 `tauri://localhost` 自定义协议，`/assets/x.js` 会解析到协议根而 404。`vite.config.ts` 里的 `base: './'` 不能删。`verify:bundle` 里有一项专门守这个。

**Release 创建了但没附件**：检查 `tauri-action` 那一步的日志，通常是 `args: --bundles nsis` 没匹配上 `tauri.conf.json` 的 `bundle.targets`。

## 手动兜底

要发但 CI 挂了，本地打包：

```bash
npm install
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/nsis/`。手动传到 Release 页面即可。

国内网络下这一步可能卡在下载 NSIS 上，处理办法见 README 的「打包注意」。
