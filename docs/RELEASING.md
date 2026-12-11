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

> **2026-12-11 起，发版不再由「推 tag」自动触发** —— tag 推送只把代码送进仓库，
> 真正跑流水线要去 Actions 手动点。原因见下面「为什么改成手动触发」。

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

# 5. 提交并推送源码
git add -A   # 注意把 Cargo.lock 一起加上
git commit -m "chore: 发布前调整版本号"
git push origin main

# 6. 打 tag 并推送（这一步不再触发流水线，只是给源码打个不可变的标记）
git tag v0.1.1
git push origin v0.1.1
```

然后到 **Actions → Release → Run workflow**：

| 字段 | 预演时填 | 正式发版时填 |
|---|---|---|
| **tag** | `v0.1.1` | `v0.1.1`（同一个） |
| **dry_run** | 保持勾选（默认） | **去掉勾** |

**预演必须先跑一次**。它跑的质量门、打包、签名校验与正式发版完全一致，唯一区别是
不创建 Release。绿了再去掉勾跑第二遍 —— 两次跑的是同一个 tag，源码逐字相同，
所以预演绿了就等于告诉你「正式那次只差发布动作」。

### 为什么改成手动触发（而不是推 tag 自动跑）

旧写法是 `on: push: tags: v[0-9]*`，看着最自然，但它有一个**平时完全看不出来**的代价：
GitHub 的缓存作用域跟着 `github.ref` 走，而 tag 触发的运行 ref 是 `refs/tags/vX.Y.Z`。

- tag 与 tag 之间互不可见（官方文档：`release-a` 的缓存 `release-b` 读不到）
- tag 也读不到 `main` 上的缓存 —— 所以「在 main 上预热」这条常见解法在这里无效

每次发版都是新 tag，于是**存下来的缓存永远没人能读**。实证（不是推测）：
仓库里 17 份缓存的 `last_accessed_at` 全部精确等于 `created_at`，8 个 tag 各存
1169 MB，合计 **9.41 GB / 10 GB 配额（94%）**，而每次运行都还在冷编译 525 个 crate。

改成 `workflow_dispatch` 之后两件事解耦了：

```
github.ref  = refs/heads/main   → 缓存作用域是默认分支，可读写、自维持
checkout ref = 指定 tag          → 打出来的包仍然是那个不可变的 tag
```

实测收益：`cargo test` 从 206s 降到约 40s，打包里的编译部分同步缩短，
扣掉缓存上传后每次约省 5 分钟。**缓存也不需要额外的预热 workflow** ——
每次发版顺便刷新给下一次用。

代价两条，都不藏着：

1. 发版多一步（推完 tag 要去点一下）。
2. **工作流逻辑取自 main、源码取自 tag**。改构建步骤必须先合进 main 才生效。
   这条其实比旧方式好：以前某个旧 tag 里带着有 bug 的 workflow，根本没法修；
   现在修 main 就对所有后续版本生效。

### 校验逻辑守的三件事

`校验 tag 与三处版本号一致` 这一步拦三种错，每种都能真实发生：

| 检查 | 拦的是什么 |
|---|---|
| tag 形如 `vX.Y.Z` | 手滑填 `v0.4` 或 `0.4.1` |
| 与三处版本号逐字相同 | 版本号改了但没提交，或提交了但没打 tag |
| 检出的提交 == tag 指向的提交 | **checkout 没按 tag 检出**（这时会打出「名字是 v0.4.1、内容是 main」的包，而且不报任何错） |

最后一条尤其重要。它靠 `git rev-parse --verify --quiet "refs/tags/$tag^{commit}"`：
**`--verify --quiet` 不能省** —— 不带它时 tag 不存在会把参数原样打进 stdout 并返回
128，拿到的是非空字符串，后面的「非空即存在」判断会直接放行（实测确认过）。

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
只有一种触发（2026-12-11 起）：
  手动 workflow_dispatch（指定 tag）
    ├─ dry_run 勾选  ──→ 质量门 + 打包 + 签名校验，不创建 Release（预演）
    └─ dry_run 取消  ──→ 质量门 + 打包 + 创建 Release + 收尾（正式发版）

  质量门与打包（两种跑法共用）：
  ├─ checkout 到输入的 tag（**不是** main 的 HEAD）
  ├─ 校验 tag 与三处版本号一致，且检出的提交就是该 tag 指向的提交  ← 不一致就停
  ├─ npm ci
  ├─ npm run check（类型检查 + 全部单元测试 + 覆盖率门槛）
  ├─ cargo test --locked（全部 Rust 测试；也覆盖了 cargo check 的作用）
  ├─ 生成 e2e 专用配置（打开 WebView2 调试端口）
  ├─ tauri build --debug --no-bundle（内嵌 dist，不需要 dev server）
  ├─ 四个真实窗口脚本串行跑（e2e / 备份 / 布局 / 多窗口）
  ├─ 组装 Release 说明（手写文件优先，否则 git log）
  ├─ 预演分支：npx tauri build --bundles nsis（打同一个包，不发布）  ┐ 二选一
  ├─ 正式分支：tauri-action（打包 + 签名 + 创建 Release）           ┘
  ├─ verify:bundle（体积、图标、前端资源相对路径）
  └─ 收尾：校验 .sig + 覆盖 Release 正文 + 资产名转 ASCII（仅正式分支）
```

> 具体条数不写在这里 —— 手写数字必然漂移（这个位置曾长期写着「152 条」而实际是 415）。
> 要查当前数量，跑 `npm run check` 或看 README 的测试表。

从「校验 tag」到「收尾」全部是**质量门**：任何一步失败都不会产出 Release。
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

### 实测耗时（2026-12-11 核对 GitHub API）

**改动前**（`push: tags` 触发）三次真实运行：**1102s / 1167s / 1193s，约 19 分钟。**

发现的问题：**这条流水线的 Rust 缓存从来没命中过，一次都没有。**

证据（`GET /repos/{repo}/actions/caches`）：仓库里 17 份缓存，每一份的
`last_accessed_at` 都**精确等于** `created_at` —— 写进去之后没有被任何一次运行读过。
每份 Rust 缓存 1169 MB，8 个 tag 各存一份，合计 9.41 GB / 10 GB 配额（94%）。

原因不在缓存键（Rust 版本与 Cargo.lock 三次完全一致），在作用域：缓存按
`github.ref` 隔离，而 tag 触发的运行 ref 是 `refs/tags/vX.Y.Z`，tag 之间互不可见，
也读不到 `main`。每次发版都是新 tag，所以上一次存的缓存永远没人能读。

**改动后**（`workflow_dispatch` 触发）：`github.ref` 变成 `refs/heads/main`，
缓存可读写并自维持，**不需要额外的预热 workflow** —— 每次发版顺便刷新给下一次用。

| 阶段 | 改动前 | 改动后（预计） |
|---|---|---|
| `cargo test` | 206s | ~40s |
| 打包 NSIS + 建 Release | 432s | ~200s |
| 缓存上传（Post） | 48~70s（白传） | ~100s（真有用） |
| 其余步骤 | ~470s | ~470s |
| **合计** | **~19 分钟** | **~10–12 分钟** |

缓存体积约 2~3 GB（三个 profile 的产物各一份）。**`Cargo.lock` 一变整份失效**，
那一次会退回冷编译 —— 这是正常代价，不要为了「命中率」去改 key 结构。

下面这张表是改动前的实测分布，用来对照「时间到底花在哪」：

当前（推 tag 触发）的实测分布，来自 v0.4.0 / v0.3.6 / v0.3.4 三次运行：

| 阶段 | 耗时 | 说明 |
|---|---|---|
| 检出 + 工具链 | ~20s | 含 rust-cache 恢复尝试（必然 miss） |
| `npm ci` | 11s | |
| `npm run check` | 40s | 889 条单测，稳定 |
| `cargo test` | **~206s** | 冷编译，每份缓存都白存 |
| `tauri build --debug`（e2e 版） | ~49s | |
| 四个真实窗口脚本 | ~130s | e2e 72s + 备份 9s + 视觉 15s + 贴纸 34s |
| 打包 NSIS + 建 Release | **~432s** | 最大的一笔，同样是 release profile 冷编译 |
| 收尾（校验/写说明/改名） | ~8s | 合并前是 9s，四舍五入没差 |
| Post 缓存上传 | ~48–70s | 上传 1.2 GB，然后没人读 |
| **合计** | **~19 分钟** | 三次实测 1102s / 1167s / 1193s |

删掉 `cargo check` 省的是 204s，合并步骤省的是十几秒 —— 加起来约 3.5 分钟，
19.3 → ~15.9 分钟。**但真正的瓶颈是缓存完全失效，那 8 分钟在这一版里省不掉。**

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
