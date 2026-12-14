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

写 Secret 不用手抄：`python scripts/set-gh-secret.py` 会读本机私钥文件，
用仓库公钥做 libsodium sealed box 加密后直接传到 GitHub，明文不落地也不打印。
换密钥时同样跑它，别去网页里粘贴（私钥含换行，手工粘贴极易贴坏）。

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

六处必须一致（`npm run release:check` 会一次查全，查不过就别打 tag）：

| 文件 | 字段 |
|---|---|
| `package.json` | `version` |
| `package-lock.json` | 根 `version` **与** `packages."".version` 两处 |
| `src-tauri/tauri.conf.json` | `version` |
| `src-tauri/Cargo.toml` | `[package] version` |
| `src-tauri/Cargo.lock` | `name = "notes-book"` 那条的 `version` |

> 2026-12-12 升 0.6.2 时漏过 `package-lock.json`：手改 `package.json` 不会连带改它，
> 而当时自检只查四处，于是全绿放行。要么用下面的 `npm version`（它会把 lock 一起改），
> 要么改完手查一遍。这条已由 `release:check` 兜住。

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

> **推 tag 即发版。** 推一个 `vX.Y.Z` 标签上去，流水线自动跑完质量门、打包、
> 签名校验并创建 Release，不需要再去 Actions 点一次。

```bash
# 1. 改版本号
npm version patch --no-git-tag-version   # 会同时改 package.json 与 package-lock.json
# 再手动改 src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml

# 2. 让 Cargo.lock 跟上（关键，漏了 CI 必挂）
cargo check --manifest-path src-tauri/Cargo.toml    # 会自动更新锁文件

# 3. 本地先过一遍质量门（建议全跑，CI 跑的就是这些）
npm run check
cargo test --locked --manifest-path src-tauri/Cargo.toml  # 顺带确认锁文件已同步

# 4. 写发布说明（**必填**：release:check 要求存在且 ≥200 字符）
#    docs/release-notes/v0.1.1.md

# 5. 提交并推送源码
git add -A   # 注意把 Cargo.lock 一起加上
git commit -m "chore: 发布前调整版本号"
git push origin main

# 6. 打 tag 之前的最后一道自检 —— 六处版本、发布说明、工作区干净
npm run release:check

# 7. 打 tag 并推送 —— 这一步就是发版本身
git tag v0.1.1
git push origin v0.1.1
```

推 tag 之后大约 10.9~16.8 分钟出包（区间而非单值，原因见下面「实测耗时」）。

### 预演（可选）

改过打包配置、或不确定签名 Secret 还在不在时，先预演一次更稳：

**Actions → Release → Run workflow**，选 **main 分支** 触发，`dry_run` 默认勾着。

它跑的质量门、打包、签名校验与正式发版**完全一样**，只是不创建 Release。因为它不是
从 tag 触发的，版本校验会跳过 tag 比对（只校验三处版本号彼此一致）,其余全跑。

预演跑绿并不等于可以跳过本地质量门 —— 它是「确认 CI 环境能打出合格的包」，
不是替代本地测试。

### 为什么没有 Rust 缓存步骤

这里曾经配了 `Swatinem/rust-cache`，2026-12-11 整步删除。理由不是「缓存不重要」，
而是它在 tag 触发的流水线上**结构性地不可能命中**：

- 缓存作用域跟着 `github.ref` 走，tag 触发的运行 ref 是 `refs/tags/vX.Y.Z`
- tag 与 tag 之间互不可见（官方文档：`release-a` 的缓存 `release-b` 读不到）
- tag 也读不到 `main` 上的缓存 —— 所以「在 main 上预热」这条常见解法在这里无效

每次发版都是新 tag，于是**存下来的缓存永远没人能读**。实证（不是推测）：
仓库里 17 份缓存的 `last_accessed_at` 全部精确等于 `created_at`，8 个 tag 各存
1169 MB，合计 **9.41 GB / 10 GB 配额（94%）**，而每次运行都还在冷编译 525 个 crate。

代价是两头都亏：每次发版白付约 30 秒压缩上传 992 MB，然后下一次必然 miss；
同时逼近配额后按 LRU 淘汰，变成「最大的几份互相挤掉对方」的抖动。

试过但都不成立的替代方案：

| 方案 | 为什么不成立 |
|---|---|
| `save-if: 'false'`（只恢复不保存） | 省掉上传，但仍然每次都 miss，冷编译一分不少 |
| 在 main 上预热一条 nightly workflow | tag 运行读不到 main 的缓存，白编译一份；且预热必须与这条逐字节对齐 runner / toolchain / target / env，漏一个变量就全盘失效，日志里只留一行 `No cache found.` |
| 改成 `workflow_dispatch` 对 main 触发 | 缓存确实能命中（实测 11 分钟），但它改变了发版方式：推 tag 不再自动跑，得去 Actions 手动触发两次 |

最后一条试过、跑通了、也被否掉了 —— **可以接受慢一点，不能接受发版流程变复杂**。
所以现在的取舍是：接受每次冷编译，换来「推 tag 就走」。

如果哪天真能接受手动触发，把这一步加回来即可，key 结构与 `Swatinem/rust-cache@v2`
默认一致，恢复后立刻就能命中。

### 校验逻辑守的三件事

`校验 tag 与三处版本号一致` 这一步拦三种错，每种都能真实发生：

| 检查 | 拦的是什么 |
|---|---|
| tag 形如 `vX.Y.Z` | 手滑填 `v0.4` 或 `0.4.1` |
| 与三处版本号逐字相同 | 版本号改了但没提交，或提交了但没打 tag |
| 检出的提交 == tag 指向的提交 | **checkout 没按 tag 检出**（这时会打出「名字是 v0.4.1、内容是 main」的包，而且不报任何错） |
| 手动触发且 ref 不是 tag 时，`dry_run` 必须为真 | 对分支跑正式发版会产出一个挂在 `main` 上、没有 tag 对应的 Release，客户端更新检查找不到它 |

最后两条尤其重要。第三条靠 `git rev-parse --verify --quiet "refs/tags/$tag^{commit}"`：
**`--verify --quiet` 不能省** —— 不带它时 tag 不存在会把参数原样打进 stdout 并返回
128，拿到的是非空字符串，后面的「非空即存在」判断会直接放行（实测确认过）。

第四条是回退到 tag 触发后才需要的：`workflow_dispatch` 允许选分支触发，而
`tauri-action` 的 `tagName` 取的是 `github.ref_name`，选 main 时就变成 `main`。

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
主路径：推 tag（v[0-9]*）自动触发
  ├─ checkout 到 tag 指向的提交
  ├─ npm ci
  ├─ 校验 tag 与三处版本号一致，且检出的提交就是该 tag 指向的提交  ← 不一致就停
  ├─ npm run check（类型检查 + 全部单元测试 + 覆盖率门槛）
  ├─ cargo test --locked（全部 Rust 测试；也覆盖了 cargo check 的作用）
  ├─ 生成 e2e 专用配置（打开 WebView2 调试端口）
  ├─ tauri build --debug --no-bundle（内嵌 dist，不需要 dev server）
  ├─ 四个真实窗口脚本串行跑（e2e / 备份 / 布局 / 多窗口）
  ├─ 组装 Release 说明（手写文件优先，否则 git log）
  ├─ tauri-action（打包 + 签名 + 创建 Release）
  ├─ verify:bundle（体积、图标、前端资源相对路径）
  ├─ release 冒烟（smoke-release.mjs：窗口尺寸 ≥200×200，塌缩成 16×16 即失败）
  └─ 收尾：校验 .sig + 覆盖 Release 正文 + 资产名转 ASCII

旁路：Actions → Run workflow（只用来看能不能打出合格的包）
  └─ 必须选分支、dry_run 必须勾着 —— 否则版本校验直接失败
     （对分支跑正式发版会产出挂在 main 上、没有 tag 对应的 Release）
```

共 17 步。其中 4 步带 `if:`，按触发方式二选一：

| 触发 | 打包步骤 | 创建 Release | 收尾 | 预演结论 |
|---|---|---|---|---|
| 推 tag | — | ✅ | ✅ | — |
| 手动 + `dry_run` | ✅ `tauri build` | — | — | ✅ |
| 手动 + 无 `dry_run` | — | ✅ | ✅ | — （但版本校验会先拦下） |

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

### 实测耗时（2026-12-12 核对 GitHub API）

**当前状态：`push: tags` 触发、无 Rust 缓存。连续五次真实运行：980s、688s、988s、1006s、657s —— 16.3 / 11.5 / 16.5 / 16.8 / 10.9 分钟。**

同一套配置、同一份工作流，总耗时差近 5 分钟 —— 差额几乎全在冷编译上（`cargo test`
288s → 176s，打包 421s → 294s）。**所以下面给区间，不给单点值**；把它当固定数值
去规划时间的人一定会踩空。

| 阶段 | 耗时 | 说明 |
|---|---|---|
| 检出 + 工具链 | ~23s | |
| `npm ci` | 11s | |
| `npm run check` | 26~44s | 881 条单测 |
| `cargo test` | **176~288s** | 冷编译 525 个 crate，**波动最大的一项** |
| `tauri build --debug`（e2e 版） | 41s | |
| 四个真实窗口脚本 | 114~133s | e2e + 备份 + 布局 + 多窗口 |
| 打包 NSIS + 建 Release | **294~431s** | 最大的一笔，release profile 冷编译 |
| 校验打包产物 | 1s | |
| **release 冒烟** | **3~24s** | 启动 release exe 等窗口渲染；release 冷启动快时第一次轮询就合格 |
| 收尾（校验/写说明/改名） | 8s | |
| **合计** | **10.9~16.8 分钟** | |

> **早期记录是 19 分钟（1102s / 1167s / 1193s）**，那是带缓存上传步骤、还没合并
> 重复步骤时的数字，现在比较基准已经不同了。
>
> **冒烟不是耗时来源**：它只占 3~24s。真正吃掉时间的是两次 Rust 冷编译
> （`cargo test` + release 打包），只要还是「推 tag 自动发版」就绕不开
> （见上面「为什么没有 Rust 缓存步骤」）。

删掉 `cargo check` 省的是 204s，合并步骤省的是十几秒，删掉无用的缓存上传省的是
48~70s。剩下那 ~290s + ~420s 的冷编译是这条路的固有成本：只要还是
「推 tag 自动发版」，缓存就没法命中（见上面「为什么没有 Rust 缓存步骤」）。

**留个档：缓存能命中时到底快多少。** 曾用 `workflow_dispatch` 对 main 触发、按 tag
检出跑通过一次完整预演，**660s = 11.0 分钟，全绿**，缓存成功存到 `refs/heads/main`
（992 MB，比旧方案的 1169 MB 更小），`73/73 + 14/14 + 52/52 + 31/31` 全部通过，
`7/7 产物校验`通过，版本校验输出 `v0.4.1 -> 9b09d71`。

| 阶段 | 推 tag（现在） | 对 main 触发（已弃用） |
|---|---|---|
| `cargo test` | 176~288s | 167s，后续可到 ~40s |
| 打包 NSIS + 建 Release | 294~421s | ~200s |
| 缓存上传（Post） | 无（删除前是白传 48~70s） | ~100s（真有用） |
| **合计** | **10.9~16.8 分钟** | **~11 分钟** |

省时间的幅度**没有当初估的那么确定**。当初拿一次 16.3 分钟的样本对一次 11.0 分钟的
样本，得出「省 5 分钟」；但后来推 tag 又跑出过 **11.5 分钟**（run 32）——
跟对 main 触发几乎持平。

也就是说：**冷编译的波动本身就有 5 分钟量级，跟缓存能省下的差不多**。
在样本这么少的情况下，「换方案省时间」这个理由站不住。

代价却是确定的：发版变成「推 tag 之后还要去 Actions 手动点两次」，且工作流逻辑
取自 main 而非 tag（这一步曾经真的产出过「名字是 v0.4.1、内容是 main」的包）。
**所以最终选了不换。** 如果哪天要把这条理由重新摆上桌，先攒够样本再谈。

## 验收「更新链路」——它和别的功能不一样

发布流水线能证明「包能构建、能启动、能渲染」，但**证明不了「用户点更新能装上」**：
更新是一个独立链路（检查 → 下载 → 验签 → 拉起安装器 → 退出让位），
而且它的执行环境是**用户机器的安全软件**，CI 上复现不了。

所以每次涉及更新代码的改动，都要在本地跑一次 `.shots/probe-update.mjs`。

### 怎么让它「发现有新版本」

版本号来自编译期的 `env!("CARGO_PKG_VERSION")`（`Cargo.toml`），**改不掉就测不出**。
本机的 debug 版如果和远端同为最新，`check_update` 只会返回「已是最新」。

做法：把 `Cargo.toml` 与 `tauri.conf.json` 临时降到上一个版本，构建后再用 git 恢复。

```bash
# 临时降版本（两处都要，否则 tauri 可能报不一致）
# 当前是 0.6.2，就降到它上一个已发布版本：0.6.1
# Cargo.toml: version = "0.6.1" / tauri.conf.json: "version": "0.6.1"
npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json
node .shots/probe-update.mjs
git checkout -- src-tauri/Cargo.toml src-tauri/tauri.conf.json src-tauri/Cargo.lock
```

**一定要 `git checkout` 恢复并核对六处版本**（`package.json` / `package-lock.json` 两处 /
`tauri.conf.json` / `Cargo.toml` / `Cargo.lock`）—— 忘了恢复，下一次构建会带着错版本号，
而 CI 的「校验 tag 与三处版本号一致」只在推 tag 时才拦。打 tag 之前先跑
`npm run release:check`，这六处它会一次查全。

> 期望版本不再写死在脚本里：`probe-update.mjs` 从 `package.json` 读「远端 latest 应为多少」，
> 并且只要求**本地构建比它旧**（不再要求正好是某个版本）。远端还没有更新时脚本以
> 退出码 2 显式跳过 —— 「版本号刚 bump、tag 还没推」的窗口里就该是这个结果。

### 脚本验到哪一步、为什么

验 **1~4 步**：检查 → 资产挑选 → 下载 → 验签，外加一条**篡改后必须被拒**的反向断言。
不验第 5 步（拉起安装器），因为：

- 它会弹 UAC，需要有人在屏幕前点；
- **未签名的安装器大概率被 360 拦截** —— 而这恰恰是需要人眼观察的场景，
  要确认的是「被拦之后应用有没有正确留在原地」，不是让它自己跑完。

样本断言（2026-12-12 实测，本机装了 360）：
`13/13 通过`，下载 2.9 MB 用时 5.1 s，**360 未拦截下载**；
篡改一个字节后 `install_update` 返回「安装包校验失败」。

### 最后一步只能人工做，且要盯这个现象

在设置页点「立即更新」后，正确行为是：

1. 安装器启动 → UAC 弹窗 → 通过后安装；
2. 若被 360 拦下，**应用不能凭空消失**。`installer_alive` 会在退出前探一次：
   `Some(false)` 表示安装器被杀 → 前端**不退出**，停在「可重试」状态并提示原因。

要验的就是第 2 条：**关掉 360 的拦截 → 点更新 → 应用应当留在原地**，
而不是退出后什么都没发生。若应用直接消失、硬盘没变化，说明这条保护失效了。

## 出问题怎么办

**`cannot update the lock file ... --locked was passed`**：`Cargo.lock` 没跟版本号同步。见上文「版本号」一节。

**版本号不一致**：流水线日志会打印三处实际值，改齐后删掉 tag 重推。

```bash
git tag -d v0.1.1                 # 删本地
git push origin :refs/tags/v0.1.1 # 删远程
```

**第 12 步（真实窗口验收）在 CI 上失败、本地却全过** —— v0.6.0 踩过，两个原因叠在一起：

1. **脚本末尾抛异常但所有断言都过**。当时删掉了「历史版本」整段，而后面导出用例
   引用了那段定义的 `histList`，于是 38 条断言全 PASS、脚本却在末尾
   `ReferenceError` 退出码 1。**教训：段落之间不要靠"上面定义的变量"耦合**，
   每个用例自己取数据；本地验收也不能只看「N/N 通过」那行，
   退出码和紧随其后的 `FATAL` 同样要查。
2. **测试自己造的数据没清干净**。历史段造了一条便笺没删，
   后面「便笺总数 = 6+1+2」的断言就多出一条，而失败信息只说"实际 10 条"，
   看不出是谁多出来的。

**tag 已推、CI 失败了怎么重来**：Release 没创建（卡在 15 之前）时，删 tag 重推即可，
不必发新版本号——重推会沿用同一个版本号、重新生成 Release：

```bash
git tag -d v0.6.0
git push origin :refs/tags/v0.6.0
git tag v0.6.0 && git push origin v0.6.0
```

注意：**修复要先进 main、再打 tag**。tag 指向的 commit 决定了 CI 跑的是哪份代码，
"改了工作区就重推 tag"是无效的（CI 从头 checkout tag）。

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
