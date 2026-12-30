# 便笺

Windows 桌面便笺。打开就能写，关掉不会丢。

Tauri v2 + React 19 + SQLite，数据默认全留在本机 —— 不登录、不上传；只有你主动点「检查更新」或登录并开启 GitHub 同步时才会联网。
安装包 2 MB 级，主程序 7 MB 级。

---

## 它解决什么

临时记点东西，最烦的不是记不下来，是找不回来。

所以我把它做成一个**只有两栏**的窗口：左边是便笺列表，右边是正文。没有文件夹、没有笔记本、没有标签树。写的时候不用想它该归哪类，找的时候靠搜索 —— 标题和正文一起搜。

三条设计原则：

1. **零整理成本**。新建就是开始写，没有"请先选择分类"。
2. **关闭不等于丢失**。点 × 收进托盘，内容 600 ms 内已经落盘。
3. **数据是你的**。一个 SQLite 文件，可备份、可搬走、可脱离本应用读取。

> 空白便笺的处理值得说明，两个入口的意图正好相反：`Ctrl+K` 浮层里空内容按 Enter
> **什么都不产生**；「+」/`Ctrl+N` 则**真的留下一条空白便笺** —— 你要一张白纸，
> 它得先有 id 和时间戳才能往里写。
>
> 这条草稿不会一直赖在列表里：新建后一个字没写就切走时，会自动丢弃它。
> 这是恒定行为，设置里没有开关 —— 空便笺留着没有任何用途。
> 实现见 `App.tsx` 的 `select()` 与后端 `drop_empty_drafts`。

## 功能

| | |
|---|---|
| **自动保存** | 停止输入 600 ms 落盘，不需要按 Ctrl+S（按了也不会弹保存框） |
| **全文搜索** | 标题 + 正文实时过滤，`Ctrl+F` 聚焦；从结果打开长便笺会**自动滚到命中处并选中** |
| **待办行** | 行首输入 `- [ ]` 自动识别，可勾选；已完成项自动划线。`Ctrl+Enter` 加一条、行尾 `Enter` 续写、`Ctrl+D` 勾选 |
| **待办抽屉** | 编辑器工具栏的清单按钮打开，整行可点即勾选；顶部进度条与剩余项数（吸顶，长列表滚动时仍可见）。顺序恒等于正文，勾选前后都不重排。文字单行省略，悬停看全文（原生 title） |
| **桌面贴纸窗** | 列表右键「贴到桌面」，把一条便笺钉在桌面上：只读镜像 + 可勾待办，顶栏可置顶 / 回主窗 / 撕掉。最多同时贴 8 个，重启后原样贴回 |
| **拖放导入** | 把 `.txt` / `.md` 拖进窗口即导入，一个文件一条便笺；自动识别 UTF-8 / GBK / UTF-16（带 BOM） |
| **置顶** | 右键置顶，排序时永远在最前；右键还可复制正文、删除 |
| **手动排序** | 按住列表项上下拖动调整顺序，顺序持久化（搜索、颜色筛选或多选整理时禁用拖动） |
| **历史版本（已移除）** | v0.6.0 移除界面、v0.7.0 停写入、v0.7.1 删命令与后端。`versions` 表与存量数据保留，需要旧内容时直接查 sqlite |
| **回收站** | 删除进回收站，可恢复；30 天自动彻底删除，也可手动清理 |
| **批量整理** | 右键「多选」进入整理模式：行内出现复选框，点击即勾选，`Shift+点击` 连选，底部「全选 / 取消」；可**批量删除**（先二次确认，进回收站）或**批量改色**。删除/改色都是一次事务，不会删一半 |
| **颜色标签** | 6 色单选 + 「未分类」筛选 |
| **托盘常驻** | 关闭窗口收进托盘，`Ctrl+K` 唤起快速记录浮层 |
| **全局快捷键** | 默认 `Ctrl+Alt+N`，窗口在后台/托盘也能唤出到前台，设置里可改 |
| **深浅主题** | 跟随系统或手动切换，字号三档，字体 5 种内置预设（界面与正文共用，中文界面跟着变） |
| **整库备份** | 一键 `VACUUM INTO` 快照（`.nbbackup`），或导出全部为 Markdown 文件夹 |
| **GitHub 同步** | 可选：点「登录 GitHub」自动复制设备码并打开默认浏览器，后台轮询完成授权；随后自动创建/绑定私有仓库并首次同步。便笺与外观配置写入仓库 `notes-book/` 目录，双向合并（按修改时间 LWW + 墓碑），默认每 5 分钟最多自动同步一次；**支持从云端历史版本恢复**（恢复前自动备份本地）；示例便笺不参与同步；支持 Windows 系统代理；token 存 Windows 凭据管理器 |
| **导出单条** | 右键「另存为 TXT」，UTF-8 with BOM + CRLF，记事本直接打开不乱码 |
| **检查更新** | 应用内检查 GitHub Release，带签名校验 |

## 视觉与动效规范

这一节只写**已经被强制执行**的规则（都有对应 token 或统一写法），
不是愿望清单。改界面时先对照这里，能避免"每加一个组件就多一种圆角"。

| 维度 | 规则 | 落点 |
|---|---|---|
| 颜色 | 只用 CSS 变量，组件里不写死色值；深浅主题只换变量 | `index.css` 的 `:root` / `[data-theme='dark']` |
| 圆角 | 四档：`--r-1` 4px（小控件）、`--r-2` 7px（中控件）、`--r-3` 10px（浮层）、`--r-4` 14px（大卡片）、`--r-pill` 胶囊 | 例外：插入指示线与选中竖条用 1~2px，不参与 |
| 阴影 | 三档：`--shadow-sm` 贴地、`--shadow` 抽屉/浮层、`--shadow-pop` 悬浮菜单 | 深色主题各有一份对应值 |
| 时长 | `--dur-1` 120ms 反馈 / `--dur-2` 180ms 出现消失 / `--dur-3` 240ms 大面积位移 | 按**信息量**选档，不按元素大小 |
| 缓动 | `--ease-std`（快出慢收）、`--ease-out`（进入） | 只此两条 |
| 可动画属性 | 只动 `transform` / `opacity` | 动 `width`/`height`/`top` 会重排，打字与滚动时掉帧 |
| 减少动态效果 | 系统开启后全部过渡压到 1ms；**保存脉搏与更新进度条例外**（指示器不能停） | 文件末尾的媒体查询 |
| 键盘焦点 | 统一 `outline: 2px solid var(--accent)`，只对 `:focus-visible` 生效 | 清单在 `index.css` 的「键盘焦点」段 |
| 图标尺寸 | **与文字并排时用 `1.15em` 跟随字号**；独立图标按钮用固定档（11/15/17/24） | 反例：11.5px 文字配 15px 图标是 1.30，会读成「没对齐」 |
| 交互反馈 | 按压下沉 `0.5px`（不缩放）；hover 只对图标放大 6%，不动按钮本体 | 动按钮会推开相邻元素 |
| 空状态 | 统一用 `.list-empty`，文案说清"为什么空"而不是只写"暂无数据" | Sidebar / TrashDrawer |

间距**没有**完全令牌化 —— 这是已知的欠账：现存 `padding` 有 6~10 的多种组合，
不影响观感，但会让后续加组件时继续靠手感。等真有明显不齐时再收，
不为统一而统一（大范围改间距的回归风险高于收益）。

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
| **唤出 / 收起窗口（全局，窗口在后台也生效）** | `Ctrl+Alt+N` |
| 快速记录浮层（应用内） | `Ctrl+K` |
| 聚焦搜索 | `Ctrl+F` |
| 列表上下移动 | `↑` `↓`（搜索框里按 `↓` 也能进列表） |
| 列表 → 正文 | `Enter` |
| 正文：插入当前时间 | `Ctrl+;` |
| 新建便笺 | `Ctrl+N` |
| 删除当前便笺 | `Del` |
| 撤销删除 | `Ctrl+Z` |
| 正文：新增一条待办 | `Ctrl+Enter` |
| 正文：待办行尾续写下一条 | `Enter` |
| 正文：勾选 / 取消当前待办 | `Ctrl+D` |
| 待办抽屉（应用内） | 编辑器工具栏的清单按钮 |
| 贴到桌面 | 列表右键 →「贴到桌面」 |
| 浮层内保存并关闭 | `Enter` |
| 浮层内换行 | `Shift+Enter` |
| 贴纸窗：勾选该行待办 | 点整行 / `Enter` / 空格 |

右键列表项还有：置顶 / 取消置顶、复制正文、另存为 TXT、删除。

- **全局快捷键是显隐切换**：窗口没开着就打开，已经在前台就收起。默认 `Ctrl+Alt+N`，可在「设置 → 全局快捷键」里改，留空即关闭。设成已被别的软件占用的组合会提示失败并退回旧键。
- **`Del` 只在焦点不在输入框时删便笺**。光标在正文里按 `Del` 只删一个字，不会误删便笺；有弹层（确认框、右键菜单、抽屉、浮层）打开时也不接管。
- **键盘流**：搜索框里按 `↓` 进入列表，`↑↓` 切换（切换即落盘当前条），`Enter` 把焦点交给正文。
  光标在正文里时方向键只移动光标 —— 绝不会跳条。
- **搜索命中定位**：从搜索结果打开便笺，正文会滚到第一处命中并把那几个字选中，不用自己往下翻。
- **拖动排序**：按住列表项上下拖。搜索或颜色筛选状态下禁用拖动（列表只是全量数据的子集，「插到第几条」没有清晰语义，隐藏条目的位置也不该被猜）；置顶组与非置顶组之间不能互拖，多选整理时同样不开放拖动。
- **拖放导入**：把 `.txt` / `.md` 拖进窗口，拖入时会出现「松手导入」的虚线框。非这两种后缀的文件会被跳过并提示原因，不影响同批里的其他文件。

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
npm run lint:rust      # clippy（-D warnings，零警告才算过）
npm run build          # 前端构建（tsc --noEmit 后 vite build）
npm run tauri build    # 打包 release exe + NSIS 安装包
npm run verify:bundle  # 校验打包产物
```

> **`lint:rust` 会在 PR / push main 的日常 CI 里跑**（`-D warnings`），不能靠拖到发版后再说。
> 它确实会攒 —— v0.7.1 前积了 11 条，其中一条是**孤儿文档注释**
> （`update.rs` 里描述「真实签名验证」的注释，那个测试早已挪走，
> 注释却悬空挂到了下一个无关的测试上）。那种警告有信息量，只是不会自己喊。
> 改完 Rust 顺手跑一次，比攒到某个版本再清便宜得多。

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
  components/             TitleBar / Sidebar / Editor / 浮层 / 抽屉 / StickerBody / SyncSection
  hooks/                  useStore（全局状态）、useAutosave、useActiveNoteSync、
                          useStickerWindow、useStickerAppearance、useImportDrop、useTrayEvents、useNoteDeletion、useNoteColor
  lib/api.ts              所有 invoke 调用集中处（60 个封装）
  lib/text.ts             纯函数（标题提取、待办解析与编辑、时间格式、高亮切分）
  lib/autosave.ts         自动保存队列与重试退避
  lib/sublabel.ts         列表副行文案（更新时间 + 待办数）
  lib/version.ts          版本号比较（与后端 is_newer 同语义）
  lib/fonts.ts            字体预设的 CSS 字体栈（界面与正文共用）
  lib/appearance.ts       主题换算（system 偏好 → light/dark），主窗与贴纸窗共用
  lib/stickerLabel.ts     贴纸窗 label 编解码（与 Rust window_policy 一一对应）
  lib/listWindow.ts       变高列表的几何纯函数（前缀和 / 滚动窗口 / 拖放落点），侧栏窗口化与拖动排序共用
  lib/hotkeys.ts          键盘快捷键的决策（按键 + 上下文 → 意图），与执行分离，可穷举测试
  lib/perf.ts             启动与切换的耗时打点（只打印，不做断言）
  index.css               设计令牌 + 全部样式，深浅主题只换 CSS 变量
  main.tsx / sticker.tsx  两个入口：主窗、贴纸窗（各自只做挂载）
  boot-theme.ts           首帧主题：在设置到手之前先按系统偏好定一次（外部模块，不是内联脚本）

src-tauri/                Rust 后端
  src/core/db.rs          SQLite：CRUD、手动排序、VACUUM INTO 备份、恢复、迁移
                          （旧 versions 表是历史遗留，已有数据不动，但不再读写）
  src/core/platform.rs    Windows 系统调用（清理遗留自启项、资源管理器）
  src/core/text.rs        与前端 text.ts 对齐的纯函数
  src/core/import.rs      txt / md 导入：编码嗅探（BOM / UTF-8 / GB18030）、清洗、校验
  src/core/hotkey.rs      全局快捷键：组合键归一、注册/热更新、失败回传
  src/core/update.rs      检查 GitHub Release、下载校验、调用安装器
  src/core/github.rs      GitHub OAuth Device Flow + REST 客户端（用户 / 仓库 / Git Data API）
  src/core/sync.rs        同步快照格式、LWW 合并、拉取与原子提交编排
  src/core/secret.rs      GitHub token 存 Windows 凭据管理器（不落库）
  src/core/clipboard.rs   设备码自动写入 Windows 剪贴板
  src/core/window_policy.rs 窗口策略纯函数（关窗该隐藏还是销毁、label 编解码）
  windows/hooks.nsh       NSIS 钩子：装完自己把应用拉起来（见 PRD 16.3.5）
  src/commands.rs         命令层（参数转换、加锁与 Tauri 边界），61 个命令
  src/tray.rs             托盘、窗口显隐切换、窗口状态持久化
  src/sticker_window.rs   贴纸窗的创建、恢复、几何节流

scripts/                  图标生成、产物校验、e2e 配置生成、回归编排、zip 解包、Secret 上传
.shots/                   端到端与专项测试脚本（截图产物不入库）
  e2e.mjs                 77 条端到端断言（CDP 驱动真实 WebView2）
  probe-sticker.mjs       33 条多窗口验收（贴纸窗作为独立 CDP target）
  verify-v032.mjs         视觉与交互核对（真实布局、主题与字号）
  backup_test.mjs         14 条备份/恢复专项
  shot-settings-full.mjs  设置页整页截图 + 布局量测（人工核对用，非断言）
  verify-update-link.mjs  发版后实测 check_update 能否取到新版本
```

前端与 Rust 各有一份 `text.ts` / `text.rs`，是刻意的重复：同一套规则要在两侧一致（列表标题提取不能靠 IPC 往返），代价是改规则必须改两处，对应测试两边都有。`text.ts` 里多出的待办编辑逻辑（Ctrl+Enter / 续写 / 勾选 / 自动补全）只在前端用，后端不需要，所以没有对应实现。

## 数据

`%LOCALAPPDATA%\NotesBook\notes.db`

WAL 模式。**v0.6.1 起 `notes.db-wal` 会在「关窗到托盘」和「退出」时自动归零**（`wal_checkpoint(TRUNCATE)`），
所以正常用完关窗后，`notes.db-wal` 是空的、主库即完整数据 —— 此时直接复制是安全的。

但**应用还开着的时候不要复制**：那时的写入还在 WAL 里（实测常见 4 MB / 1000 帧），
单拷主文件会漏掉最近上千笔改动。

任何时候都正确的做法：用设置页的「整库备份」（`VACUUM INTO` 一致快照，不依赖 WAL 是否已合并）。

### GitHub 同步的数据在哪

- 仓库里的 `notes-book/notes.json`（便笺 + 墓碑）与 `notes-book/settings.json`（主题/字号/字体/侧栏宽），
  每次同步一次原子提交，只写这两个文件，不碰仓库其它内容。
- 本机 `settings` 表里多两行：`device_id`（本机设备 id）与 `sync`（绑定仓库、上次同步结果、配置字段修改戳）。
- 示例便笺在 `notes` 表里标 `sync_exclude=1`，不进入同步快照、删除时不写墓碑；用户编辑/改色/置顶后标记清 0，从此正常同步。
- 「从云端恢复」列出 `notes-book/notes.json` 的最近提交；选中后先 `VACUUM INTO` 备份本地（`notes-before-restore-*.nbbackup`），重盖时间戳、补墓碑并把恢复快照**先推回云端**；推送成功后才覆盖本地。推送冲突会重拉重算（最多 3 次）。
- **token 不在数据库里**：只存 Windows 凭据管理器（target `notes-book:github-token`），不参与备份、导出与同步。
- OAuth App 的 client_id 不是密钥：仓库已内置便笺自己的 OAuth App（`src-tauri/src/core/github.rs` 的
  `BUILTIN_CLIENT_ID`，已勾选 Enable Device Flow），普通用户点「登录 GitHub」即可，无需配置；
  自建 OAuth App 或调试时可在设置页填写，或用环境变量 `NOTES_BOOK_GITHUB_CLIENT_ID` 覆盖。
  `repo` 权限范围较宽，应用只访问你绑定的那一个私有仓库。

## 关键设计决定

| 决定 | 理由 |
|---|---|
| SQLite 静态编译进 exe | 用户机器不用装任何东西，也没有后台进程 |
| 自动保存 600 ms 防抖 | 比 1 s 更激进，代价只是多几次写盘 |
| 待落盘内容绑定便笺 id | 只存字符串会串稿：切换便笺后防抖到点，A 的字写进了 B |
| 保存用队列消费而非"正在存就跳过" | 否则飞行中继续输入的内容没人触发，关窗就丢 |
| 空内容按入口分别处理 | 「快速记录」拒绝空内容（否则误按 Enter 就是一条空便笺）；「+」/`Ctrl+N` 放行（用户要的就是一张白纸）。两条路意图相反，所以 `create()` 有个显式 `allow_empty` 参数，而不是一刀切 |
| 备份用 `VACUUM INTO` | WAL 下唯一安全的一致快照方式 |
| 恢复用 SQLite Backup API | 不依赖替换文件句柄，Windows 上更可靠 |
| 备份失败不阻塞设置保存 | 备份出问题不该连累主题字号这类无关设置 |
| 前端资源走相对路径 | Tauri 用 `tauri://localhost`，绝对路径 `/assets/x.js` 会 404 白屏 |
| CSP 收到 `script-src 'self'` | 前提是入口页不再有内联脚本：首帧主题搬进 `src/boot-theme.ts`。`devCsp` 单独放行 HMR 的 ws，正式策略里没有 ws |
| 同步走 JSON 快照而非 notes.db | 二进制不能合并、WAL 下直接拷不安全、仓库里也不可读 |
| 便笺 / 配置 LWW + 墓碑 | 每条按 `(modifiedAt, deviceId, 内容)` 取最大，合并幂等可交换；彻底删除留 180 天墓碑防复活 |
| token 只存凭据管理器 | 设置、备份、导出、同步仓库都可能被看到；token 不进其中任何一处 |

## 测试

### 日常回归（改完代码就跑这个）

```bash
npm run regress               # 完整：单元 + e2e + 备份 + 多窗口 + 视觉 + 交互 + UIA + Rust
npm run regress -- --fast --allow-skip     # 只单元（约 27s，改前端时用）
npm run regress -- --no-e2e --allow-skip   # 单元 + Rust（改后端时用）
npm run regress -- --no-multi --allow-skip # 跳过两层探针（少等一分钟）
```

输出是一张表，不是滚屏（下面是 2026-12-30 各层实测汇总）：

**e2e 那一步的耗时波动最大**：需要重建前端与 debug exe 时会到 90s 以上，一次完整回归实测 253s（7 层、2026-12-13）；纯增量时 60s 上下。其余几层与缓存无关。

```
════════════════════════════════════════
 回归结果  通过   8/8 层
════════════════════════════════════════
 ✓ 单元     908 条通过      覆盖 约 92.4%
 ✓ e2e    69/69 通过
 ✓ 备份     14/14 通过
 ✓ 多窗口    33/33 通过
 ✓ 视觉     47/47 通过
 ✓ 交互     14/14 通过
 ✓ UIA      8/8 通过
 ✓ Rust   274 passed + 6 ignored
════════════════════════════════════════
```

> 上面的数字只是一次实测的快照，**会漂移**（加测试就变）。要看当前真实数量，
> 直接跑 `npm run regress`，脚本自己数；这里刻意不写耗时，因为机器差异比条数
> 差异还大。
>
> 注意 e2e 的「69」与脚本里 `log(` 的个数（77）不同：有些 `log` 在条件分支里，
> 只有走到那条路径才计数。看汇总行，不要数源码。

**多窗口与视觉这两层是这一版加进来的**（以前只在 CI 里跑）。它们复用 e2e 构建出的
debug exe，不额外编译，合起来约 55s。少了这两层，改贴纸窗或界面布局时本地「全绿」
其实什么都没验到 —— jsdom 里没有第二个窗口，也没有真实布局与字体像素测量。

耗时说明（重要，否则会误以为脚本慢）：

| 场景 | 耗时 |
|---|---|
| 只跑单元（`--fast`） | **27s**（实测） |
| 完整（缓存热） | **203s**（实测） |
| 完整但需要重建 e2e 版 | 约 6 分钟量级（e2e 那一步单独实测 243.9s，其余层不变） |
| 改了 Rust，首次 | 再加一次 test profile 全量编译，约 5~7 分钟量级 |

> **profile 隔离是硬约束**：`cargo test` 用 test profile，`tauri build --debug` 用 dev
> profile，产物不共享且互相让对方的缓存失效。所以「八层都跑」必然有一层要付一次
> 全量编译 —— 这不是脚本能优化掉的，是 Rust 构建模型的固有成本。脚本能做的是：
> e2e 只在源码比 exe 新时才构建，以及把两层各编一次而不是编三次。
>
> v0.1.9 起 Rust 层用独立目录 `src-tauri/target-rust-test`（`regress.mjs` 里设
> `CARGO_TARGET_DIR`）：e2e 走 default features（带 `custom-protocol`），Rust 层走
> `--no-default-features`，同一个 target 目录里它们是两套指纹的产物，会互相让对方
> 失效 —— 实测 262 个 crate 重编、**全程没有任何输出**，看起来就是卡死。顺带
> `LNK1104` 也消失了：那个错是编辑器占着主 target 里的 `serde_derive-*.dll`。
>
> **踩过一次的坑**：`run()` 用 `shell: true` 却没给命令加引号，Node 装在
> `C:\Program Files` 下时 `process.execPath` 会被 cmd.exe 按空格切开，
> 报错是 `'C:\Program' is not recognized`。现在带空格的命令会先加引号。

### 分项命令

```bash
npm run check                # 类型检查 + 单元测试 + 覆盖率门槛
npm run e2e:dev              # 端到端（自动按需构建，35~90s）
node .shots/probe-sticker.mjs # 多窗口验收（33 条断言，含 ACL 拒绝），需先有 debug exe
node .shots/verify-v032.mjs   # 视觉与交互核对（实测 47 条通过），同上
node .shots/verify-round.mjs  # 交互细节核对（14 条断言：拖动排序 / Del / 空白草稿），同上
python uia/run.py             # 原生窗口层（8 条断言：关窗进托盘后二次启动回到前台），零第三方依赖
node .shots/probe-wal.mjs     # WAL 归零专项（5 条），同上
node .shots/probe-update.mjs  # 更新链路专项（13 条，验到待安装为止），需要旧版本号的构建
node .shots/e2e.mjs --exe <path>  # 换成任意带调试端口的产物（release 版也行）
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 测试（274 passed + 6 ignored）
node .shots/backup_test.mjs  # 备份恢复专项（14 条），含 WAL 陷阱与损坏文件
npm run verify:bundle        # 打包产物校验（7 项）
```

> **端到端测试不会碰你的真实便笺。** 它通过 `NOTESBOOK_DATA_DIR` 把数据目录
> 指向 `.shots/.tmp/data`，每次运行前只清空那个目录。
> `%LOCALAPPDATA%\NotesBook` 里的真实数据全程不受影响。
> 相关实现：`.shots/lib/testenv.mjs`（断言测试目录不等于真实目录，不等才运行）
> 与 `src-tauri/src/core/db.rs` 的 `data_dir()`。
> 清理残留实例同样按**实际被测 exe 的路径**匹配（`prepareTestApp(exe)` / `killTestApp(exe)`），
> 且杀完会等到进程树真正退出再继续 —— 用 `--exe` 驱动 release / 安装版时不会漏杀或误杀正式版。

**两级 CI，职责分开：**

- **日常 CI**（`.github/workflows/ci.yml`，PR + push main）：单 job `Check (Windows x64)`
  （main ruleset 的 required check 精确依赖这个名字，不要改名或拆 job），跑类型检查 + 单测 +
  覆盖率门槛、Rust 测试、`cargo clippy -D warnings`、发版元数据自检（六处版本 / 发布说明 / 干净树）；
- **发版门**（`.github/workflows/release.yml`，tag 或手动预演）：日常 CI 的检查（现在含 `cargo clippy -D warnings`），加构建 e2e 版 →
  e2e / 备份 / 视觉 / 多窗口 / 交互 / UIA 六个真实窗口脚本 → 打包 → 产物校验 → **release 冒烟** →
  **真实密码学验签** → **安装/升级验收（上一版静默安装 → 当前版覆盖安装 → 安装后冒烟 → 卸载）** →
  ASCII 资产 / `SHA256SUMS` / 说明 → **draft Release 回读** → 最后一步公开。

> **日常 CI 的 Rust 缓存只由 `main` 写入。** `Swatinem/rust-cache` 接在 Setup Rust 之后，
> 缓存 `~/.cargo`（registry/git/bin）与 `src-tauri/target`（`workspaces: src-tauri -> target`）；
> `save-if` 绑定 `refs/heads/main`，只有 main 上的成功运行写缓存，PR 只读恢复 base 分支缓存、
> 不写 PR 作用域 —— 仓库缓存配额共 10 GB，PR 每次写一份既占配额又对 main 不可见。缓存 key
> 绑固定 Rust 工具链、runner OS/arch 与 Cargo 清单/锁文件哈希，锁文件小改时靠 restore-key 回退
> 旧缓存、只重编变化依赖；首次运行、锁文件大改或工具链变化后仍需冷/半冷编译，workspace 自身
> crate 不缓存（只缓存依赖产物）。rust-cache 的 post 清理会调用 `cargo metadata`，
> 因此发版自检之后会再次移除 `.cargo/config.toml`，让清理阶段和构建阶段一样走官方源。
>
> 工作流里的 action 都固定完整 commit SHA（行尾注释标版本，Dependabot 按它更新），并已升到
> Node24 运行时版本（要求 Runner ≥ 2.327.1，GitHub 托管 runner 满足；自托管 runner 需先升级）。
> `setup-node` 仍显式 `cache: npm`；v7 的 `package-manager-cache` 自动探测只在未显式指定
> `cache` 且 `package.json` 用 `packageManager` / `devEngines.packageManager` 声明 npm 时生效，
> 本项目的 `cache: npm` 优先，不受影响。

> `probe-wal`、`probe-update`、`--scale` 仍只在本地或手动脚本里。`verify-round` 与 UIA 已加入发版门；
> `backup_test` 也作为备份层进入 `npm run regress`（完整八层）。部分运行会留下未执行层，默认退出码 2；
> 明确接受跳过时加 `--allow-skip`。下面表里的「是否在 CI」只按实际触发算。

> **`release 冒烟` 补的是一个存在很久的缺口**：前面五个 CDP 窗口脚本（e2e / 备份 /
> 视觉 / 多窗口 / 交互）跑的都是
> `tauri build --debug` 的产物，而用户装的是 release 包。历史上最严重的故障
> （「装完双击没有任何窗口」）**只在 release 包里出现** —— WebView2 没渲染出页面，
> 页面停在 `about:blank`，前端 JS 一行不跑，而窗口配的是 `visible:false`，
> 于是永远不显示。那次四个窗口脚本全绿、产物校验也全绿。
> 现在由 `.shots/smoke-release.mjs` 守着，判据是**窗口尺寸 + 真实渲染内容**：
> 窗口正常不小于 200×200（WebView2 没渲染出页面时会塌缩成 16×16），并且还要拿到
> 真实界面内容的证据 —— 优先读 UIA 可访问树，必须出现「新建一条 / 搜索标题和正文 /
> 示例便笺标题」这类只可能来自 React DOM 的文本；UIA 未就绪或被环境拦截时，改用
> `PrintWindow(PW_RENDERFULLCONTENT)` 截图采样像素多样性（正常界面 100+ 色、主色约 64%，
> 要求 >=20 色且主色 <=92%）。两个探针都拿不到证据就明确 FAIL，不会因为「偶尔取不到」
> 默默放行。注意 UIA 要查 WebView2 子窗口（`WRY_WEBVIEW`）——对 Tauri 主窗查只能拿到
> 外壳 Pane；Chromium 首次被查询时才建可访问树，所以脚本按轮询等到超时。
>
> 判据为什么不是「子进程里有没有 `type=renderer`」：那是这个脚本的第一版，
> **验不出来**。实测把 `--no-sandbox` 去掉重新构建，renderer 进程照样创建、
> 按旧判据算通过，但窗口是 16×16、标题退化成应用标识、页面 URL 停在 `about:blank`。
> 「renderer 存在」只能证明起了一个进程，不能证明页面渲染了。
>
> 也不判「窗口可见」：`lib.rs` 里有 2.5 秒兜底，前端没调 `frontend_ready` 就强制
> `show()`，所以两种状态下 `visible` 都是 `true` —— 它恰好是最不能区分的信号。
>
> 它对单实例锁敏感：`tauri_plugin_single_instance` 的锁按应用标识走、不按数据目录
> 隔离，所以本机跑之前要先把便笺退干净，否则新进程会转交参数后自己 `exit(0)`，
> 脚本会明确报「撞上单实例锁」并指出 PID。CI 是干净机器，不存在这个问题。
>
> 没有独立的 `cargo check`：`cargo test` 编译的是它的严格超集。
> 五个 CDP 脚本加 UIA 合成了一个步骤，所以那里**逐个检查退出码** ——
> PowerShell 多行 run 只看最后一条命令的退出码，不显式检查会漏掉中间失败。
>
> **发版门不配 Rust 缓存；触发方式是 `push: tags`，推上去就自动跑。** 这里曾经配了 `Swatinem/rust-cache`，
> 但它在 tag 触发的流水线上**结构性地不可能命中**：GitHub 的缓存作用域跟着
> `github.ref` 走，tag 之间互不可见，而每次发版都是一个新 tag。
> 实证是仓库里 17 份缓存的 `last_accessed_at` 全部精确等于 `created_at`
> —— 写进去之后一次都没被读过，8 个 tag 各存 1169 MB，合计 9.41 GB / 10 GB 配额。
> 所以那一步已整步删除：反正每次都是冷编译，白付上传时间还占满配额。
> 日常 CI 的缓存只在 `ci.yml` 且只有 `main` 保存，不要为了发版快再把它加回 tag 流水线。
> 详见 [docs/RELEASING.md](docs/RELEASING.md)。

### 前端测试

2026-12-30 实测：36 个文件、**908 条**（v0.8.1 后新增：恢复后全量刷新、`boot-theme`、同步删除脏草稿另存、云端恢复锁编辑、回焦不覆盖、贴纸初始置顶、保存重试、键盘与恢复等回归；v0.8.7 又补了云恢复单路径/错误处理、监听稳定性、焦点管理与存储竞态用例）。下面各文件的条数是早先快照，会继续漂移。

| 文件 | 条数 | 覆盖什么 |
|---|---|---|
| `src/lib/csp.test.ts` | 3 | 入口页不许有内联脚本、首帧主题必须走外部模块、`csp` 不能为空且不许放行 `unsafe-inline` |
| `src/lib/text.test.ts` | 94 | 标题提取、待办解析与时间格式化、搜索高亮、导出文件名、**待办增删改（Ctrl+Enter 插入 / 行尾续写 / 空待办删除 / 行首自动补全）的四类边界** |
| `src/App.test.tsx` | 79 | 快捷键分发、**Ctrl+Z 在正文框里不抢编辑器撤销**、**Ctrl+N 传 allowEmpty=true**、删除→撤销、搜索后编辑区跟随、托盘事件、关窗前落盘、右键改色、抽屉回滚后刷新、**切走时丢弃空白草稿（恒定行为，无开关）** |
| `src/components/SettingsDrawer.test.tsx` | 37 | 恢复必二次确认且提示恢复前自动备份、快捷键保存失败回填、备份校验失败额外警告、**「关于与更新」只有一个标题且版本号不重复**、下拉分组 |
| `src/components/SyncSection.test.tsx` | 20 | 未配置 client_id 的输入框、等待态由 `status.pending` 驱动（重开设置页可恢复）、后台授权/拒绝/过期/错误事件、选/建私有仓库、立即同步先 flushPending、从云端恢复（列历史版本、确认、先 flushPending、提示备份）、自动同步 switch、错误只显示一处、退出登录 |
| `src/lib/api.test.ts` | 68 | 60 个命令封装的**调用参数契约**（对照手写 cases，不直接解析 Rust 签名）：命令名与参数键必须精确对上约定；`createNote` 的 `allowEmpty` 默认必须是 false、`downloadUpdate` 必须展开成参数而非包一层；新增方法忘了补断言会直接红 |
| `src/lib/hotkeys.test.ts` | 42 | 快捷键决策的穷举：**批量整理优先于 Del**（整理时按 Del 是删勾选的、不是删当前条）、正文/搜索框里按 Del 绝不删整条、待办抽屉开时 Del 挡住但方向键放行、导航以**焦点行**为基准（搜索框里 ↓ 从第一条开始）、窗口化下不按 DOM 停在边界、contenteditable 里一律不接管 |
| `src/hooks/useSelection.test.ts` | 14 | 批量整理状态机：进入可带初始选中、范围选择（正反向、锚点失效退化）、全选、**prune 剔除失效 id 且无变化时返回同一引用** |
| `src/hooks/useCtxMenu.test.ts` | 19 | 右键菜单六个动作**第一次可以单独断言**：置顶后当前便笺要重拉、复制/另存/贴纸的失败原因不许吞成「操作失败」、标题里非法字符替换、空标题给「未命名」、取消对话框不导出 |
| `src/components/Sidebar.test.tsx` | 62 | 三种空状态文案、搜索高亮、颜色筛选、统计与徽标、拖拽调宽的 200/420 夹紧、**拖动排序（合成分组的落点夹紧、阈值、失败回读）**、**窗口化（只挂一屏、占位总高、滚动后换段、选中行钉住、reveal 滚动与聚焦）** |
| `src/components/Overlays.test.tsx` | 41 | **Confirm 的 Esc/遮罩/Enter**、Drawer、右键菜单贴边与外部关闭、Toast、撤销条、**Row 的 row-main 结构与 info 圆感叹号**、**气泡方向与滚动收起的捕获监听** |
| `src/components/Editor.test.tsx` | 30 | 输入三处同步、**待办勾选回写正文**、保存状态指示、**待办快捷键接线（含输入法组词不误触）** |
| `src/components/UpdateSection.test.tsx` | 32 | **「暂不更新」绝不删缓存**、重启后仍能装已下载的包、最新时清理旧包、下载失败可重试、安装失败不假装成功、**被安全软件拦下时不退出应用且可重试**、下载进度与不确定进度 |
| `src/hooks/useStore.hook.test.tsx` | 28 | **重载丢弃过期响应**、首启失败进 fatal、卸载后不写入、主题/字号/侧栏宽副作用、toast 与撤销条自动关闭 |
| `src/components/TodoDrawer.test.tsx` | 24 | 整行可点即勾选、**顺序不随勾选重排**、进度与剩余项数、空状态文案、**复制 / 定位按钮已移除（v0.4.1 把宽度还给文字）**、**长文字单行省略但全文留在 DOM 与 title 里**、**进度条在列表内部且吸顶（不挂抽屉底沿）** |
| `src/hooks/useStore.test.ts` | 21 | reducer 状态迁移（全部 action） |
| `src/lib/autosave.test.ts` | 20 | 自动保存队列、重试退避、**串稿防护**（id 与内容绑定） |
| `src/lib/fonts.test.ts` | 9 | 预设字体栈拼装、自定义字体名映射与回退栈 |
| `src/components/TrashDrawer.test.tsx` | 17 | 加载态不显示「空」、**彻底删除与清空都要二次确认**、取消不执行、失败可重试 |
| `src/lib/sublabel.test.ts` | 10 | 列表副行文案与拼接顺序（待办数 → 更新时间），置顶不在副行里重复 |
| `src/components/StickerBody.test.tsx` | 16 | 只读态点不动、整行勾选、颜色带与顶栏三个动作、空行保留高度 |
| `src/hooks/useStickerWindow.test.tsx` | 15 | 只读/可写切换、跨窗口事件忽略自身回显、乐观置顶回滚、彻底删除后自关 |
| `src/components/CaptureOverlay.test.tsx` | 14 | **中文输入法选词时 Enter 不提交**、Shift+Enter 换行、**空内容不产生空便笺**、长内容截到 40 字 |
| `src/hooks/useActiveNoteSync.test.tsx` | 13 | 声明与撤销声明、**主窗藏起来先 flush 再解锁**、重新获得焦点后补读正文 |
| `src/lib/appearance.test.ts` | 12 | system 偏好折算、显式 light/dark 优先、两个窗口共用同一份规则 |
| `src/hooks/useAutosave.test.tsx` | 10 | 防抖时序、**切便笺不串稿**、失败重试与内容保全、迟到响应不回填 |
| `src/components/TitleBar.test.tsx` | 9 | 关闭是 hide 到托盘而非 close；隐藏走 `hide_main_window` |
| `src/hooks/useStickerAppearance.test.tsx` | 9 | 外观三项到手前不显示窗口、热更新跟随主窗主题 |
| `src/hooks/useTrayEvents.test.tsx` | 4 | 退出请求「先落盘再退出」的顺序、落盘失败不退出并叫回窗口、快速记录事件、卸载后不再回调 |
| `src/lib/version.test.ts` | 9 | 版本号解析与比较，带 `v` 前缀与预发布后缀；单段 `"1"`、`"0.1.x"` 等非法输入一律判「没有更新」 |
| `src/hooks/useNoteDeletion.test.tsx` | 6 | 删除前先落盘（顺序断言）、删当前条自动切下一条、删最后一条清空编辑区、失败只提示、撤销恢复并重选 |
| `src/hooks/useImportDrop.test.tsx` | 6 | 拖放三态（enter 亮遮罩 / leave 收起 / drop 先收再导）、扩展名分拣、三种结论文案、卸载时注销监听 |
| `src/hooks/useNoteColor.test.tsx` | 3 | 改当前条要回读正文、改别的条只刷新列表、失败只提示 |
| `src/lib/listWindow.test.ts` | 13 | 前缀和与总高、空列表与负高度、滚动窗口的 overscan 与夹紧、按行中线反查插入点（含末行下半段要落到末尾这个差一） |
| `src/lib/stickerLabel.test.ts` | 5 | label 编解码；非法 label 返回 null 而不是去查一条不存在的便笺 |

### 覆盖率怎么说才诚实

`npm run test:coverage` 统计 `src` 下 **35 个运行时源码文件**（App + 12 个组件 + 11 个 hook
 + 10 个 lib 文件 + `boot-theme.ts`），下面是 2026-12-30 的实测（v8 provider）。不在分母里的有四个：
`types.ts`（纯类型声明）、`main.tsx`（三行挂载）、`sticker.tsx`（贴纸入口，逻辑全在
`useStickerWindow` 里，有测试）、`perf.ts`（只有打点与 `console`）。前两个写在
`vitest.config.ts` 的 `exclude` 里，后两个本来就不在 `include` 的匹配范围内：

| 指标 | 数字 |
|---|---|
| 语句 / 行 | 约 92.4%（行约 95.4%） |
| 分支 | 约 87.1% |
| 函数 | 91.24% |
| `src/lib/*`（10 个文件） | **语句 / 行 / 函数 100%，分支 99.16%**（硬门槛） |
| `lib` 分支最低的 | `text.ts` 97.77%（门槛 95%，其余 9 个文件均 ≥ 100%） |
| 行 100% 的组件 | `CaptureOverlay` / `TitleBar` / `TodoDrawer` / `StickerBody` / `Overlays` / `TrashDrawer` |
| `Sidebar` | 90.50%，分支 82.80%，函数 95.00%（窗口化之后不再是 100%：测量/聚焦那几条只在真实布局里走到的分支） |
| `SettingsDrawer` / `UpdateSection` | 92.45% / 86.66% |
| `Editor` | 92.30%，分支 89.52%，函数 92.85% |
| `icons.tsx` | 97.67%，分支 95.00%，函数 95.23% |
| `useStore` / `useActiveNoteSync` / `useStickerAppearance` | 100% / 93.33% / 100% |
| `useAutosave` | 92.30%，函数 70.00% |
| `useStickerWindow` | 87.64%，分支 66.66%，函数 95.23% |
| `App.tsx` | 83.37%，分支 80.18%，函数 **72.97%**（最弱一环；拖放、托盘、删除与改色都已搬出，剩内联箭头） |

**门槛只卡 `src/lib/` 十个文件**（语句 / 行 / 函数 100%，分支 95%），从 `vitest.config.ts` 的 glob 阈值生效。其余只统计、不设门槛，理由：

- 剩下那一点是**单元测试做不到**的东西：真实布局（jsdom 里 `getBoundingClientRect` 恒为 0）、
  pointer capture、以及只有在 WebView2 里才会走到的分支。
- 这些归 e2e（69 条）+ 三层探针（多窗口 33 条、视觉 47 条、交互 14 条）+ UIA 8 条 + Rust 命令层测试保证。

所以不要再写「前端覆盖率 100%」—— 那只是十个纯逻辑文件的数字。
要说「lib 层 100%，全 src 约 92.4%，端到端另算」。

> 2026-12-25 把 vitest 升到 4.1.12 修掉 npm 安全告警后，同一批 838 条测试的覆盖率数字从 96.69% 降到 91.92%：
> 这是新版本 coverage 的语句计数口径变化（总语句数从 4514 变成 2503），不是删了测试。阈值仍按文件生效并全部通过。
> 数字仍有少量抖动（与异步分支和计时器有关），以本次 `npm run check` 的输出为准。

> **口径这件事踩过六次**：第一次只统计 5 个文件就报「100%」；第二次把组件加进来报 51.5%；
> 第三次报 84.5% 但 `include` 里漏了 `App.tsx`；第四次是发布说明把测试条数写错；
 > 第五次是 `version.ts` 只测不统计；第六次是 `api.ts`（60 个命令封装）不在分母里，
> 导致「lib 层 100%」从来没有把它算进去过。
> 每次都是同一个毛病：**只挑好算的报，或者改了代码没回头同步数字**。
> 现在的核对办法：用 `Get-ChildItem src -Recurse -File` 取出运行时文件（排除 `*.test.*`、
> `types.ts`、`main.tsx`），逐个对 `include` 列表，缺一个就补测试或写明理由。
> 写覆盖率第一件事是核对分母；写测试条数第一件事是等测试跑完再填。

> **剩余未覆盖集中在这些位置**（都有理由）：
> `App.tsx` 里的内联箭头（`onClose={() => …}` / `onNew={() => …}`，函数覆盖 74.5% 的缺口几乎全在这里）；
> 右键菜单贴边翻转（依赖真实 `getBoundingClientRect`，jsdom 里永远是 0）；
> `Editor` 的 `setSelectionRange` 与受控光标还原（jsdom 不模拟选区）；
> `UpdateSection` 的下载进度中间态；`useStickerWindow` 的跨窗口事件组合分支。
> 这些要么只能在 WebView2 里验（e2e / 两层探针），要么只是纯提示文案。

### Rust 测试

2026-12-30 实测：**280 条 = 274 passed + 6 ignored**（`cargo test --lib -- --list` 汇总）。

> 6 条 `#[ignore]` 是真需要外部样本的：2 条要连真实 GitHub（`NOTESBOOK_NET_TEST=1`），
> 2 条要对打包产物做真实 minisign 验签（`NOTESBOOK_SIG_SAMPLE=<安装包 exe>`），
> 1 条是真实 GitHub 同步回环（`NOTESBOOK_SYNC_TEST_TOKEN` + `NOTESBOOK_SYNC_TEST_REPO`，
> 用一次性私有仓库跑 A 推 → B 拉 → B 改推 → A 拉，跑完由调用方删仓），
> 1 条是真实 OAuth 设备流（`NOTESBOOK_DEVICE_FLOW_TEST=1`，需在浏览器完成授权；走到 sudo 重确认页时仍要本人操作）。普通
> `cargo test` 会把它们显示为 ignored，不再把「没跑」算成 passed。发版 build job 打包后
> 会设置 `NOTESBOOK_SIG_SAMPLE` 并加 `--ignored` 真跑那 2 条签名测试；联网测试仍由人工跑。

| 位置 | 条数 | 覆盖什么 |
|---|---|---|
| `core/update.rs` | 57 | 版本比较（多位数字、v 前缀、预发布后缀）、资产挑选不误匹配相邻版本、SHA256 已知向量、**真实 tauri 签名的通过与被篡改拒绝**、pending 缓存的往返/失效/清理、**NSIS 钩子与 `installerHooks` 配置的静态断言**、**内置公钥与 tauri.conf 一致性**、真实网络检查更新（ignored） |
| `core/db.rs` | 65 | 建库、软删恢复、彻底删除、置顶排序、搜索、**WAL 未合并时备份仍完整**、设置 JSON 损坏兜底、**空内容按 `allow_empty` 分别处理**、**回收站 30 天清理**、**手动排序**、**空白草稿清理**、**贴纸表与配额**、**v4/v5 迁移**、**示例便笺不参与同步（编辑后解除）且远端合并后不会被误删**、恢复快照覆盖、**备份原子替换与临时目录清理、恢复失败清理** |
| `core/text.rs` | 19 | 标题提取（去 Markdown 前缀、跳过空行、截断）、待办计数、摘要多字节处理 |
| `core/import.rs` | 17 | **编码嗅探三段式（BOM → 严格 UTF-8 → GB18030）**、真实 GBK / UTF-16 文件往返、CRLF 归一、**行首缩进必须保留（缩进是嵌套待办的语义）**、扩展名与大小上限、**批量导入中坏文件不拖累好文件** |
| `commands_test.rs` | 19 | 命令层的**参数默认值语义**、**`allow_empty` 漏传时维持严格校验**、`list` 空串/纯空格等价于不筛选、错误文案可读性、整库导出的文件名清洗、备份恢复异常路径、**关窗兜底/登录轮询取消与重入竞态** |
| `core/window_policy.rs` | 10 | 关窗分流（主窗隐藏 / 贴纸销毁）、label 编解码往返、只有主窗写窗口状态 |
| `core/github.rs` | 9 | client_id 优先级、设备流开始与轮询各状态、用户与私有仓库解析、空仓库 head=None、401/403 分类、Git Data 提交序列与 `force:false`、blob base64 解码、历史提交列表解析 |
| `core/sync.rs` | 21 | **合并可交换且幂等**、同时间按设备/正文决胜、**墓碑先胜出后过期**、配置按字段 LWW 与非法值清洗、快照戳/墓碑/设置戳只 bump 变化字段、假 transport 的推送/拉取/401 清登录态、**同步单飞守卫**、**云端恢复重盖章/补墓碑/冲突重算/推送失败本地不动**、**示例便笺不被合并误删（端到端）**、**元数据相同仍可交换、恢复冲突重试耗尽** |
| `core/secret.rs` | 2 | Windows 凭据管理器往返、覆盖、删除、空串与 Unicode（测试用独立 target，不碰真实 token） |
| `core/clipboard.rs` | 1 | 设备码写入 Windows 剪贴板后能原样读回 |
| `commands.rs` 内联 `txt_tests` | 6 | `render_txt` 的三个易错判断：**标题是否重复**、**换行归一（CRLF 输入不能变成 `\r\r\n`）**、**BOM 必带**；外加空标题、尾随空白折叠、中文 + emoji 往返 |
| `core/hotkey.rs` | 4 | 快捷键别名归一（control/option/win）、空串=关闭、拒绝纯修饰键、只认按下不认松开 |
| `sticker_window.rs` | 5 | 贴纸默认落点：跟随主窗所在显示器（含副屏原点偏移）、错开堆叠不越界、屏幕比贴纸还窄时不产生负偏移、**贴纸索引只计数打开的贴纸窗** |

`commands_test.rs` 放在 `src/` 下而不是 `tests/` 目录，因为 `core` / `error` 是私有模块，外部集成测试访问不到。
`render_txt` 是私有函数，同模块的内联 `txt_tests` 才够得着 —— 所以单条 txt 导出的拼装逻辑测在那里，不在 `commands_test.rs`。

**这层测试上线当天就抓到 2 个真问题**：
1. `empty_content_not_saved` 里的 `let db` 少了 `mut` —— 这个测试**从来没编译过**，证明此前 CI 确实没跑 `cargo test`
2. `list()` 用 `!query.is_empty()` 判断，前端清空搜索框残留空格时列表会全空。改为先 `trim()`

**v0.1.3 又抓到第 3 个**：`create()` 无条件拒绝空内容，导致「+」按钮和 Ctrl+N
从上线起就是坏的。原来的测试只覆盖了「快速记录」该拒绝的那条路，没有一条问到
「新建该放行」的那条路 —— **测了一个入口，就以为测了全部入口**。
现在两个方向各有测试，并做过反向验证（去掉 `allow_empty` 判断后 2 条变红）。

### 端到端测试

69 条（脚本内有 77 处 `log`，其余在条件分支里未走到），跑的是真实 WebView2 内核。多窗口与真实布局不在这里，分别由 `.shots/probe-sticker.mjs`（33 条）、`.shots/verify-v032.mjs`（实测 47 条）与 `uia/run.py`（8 条原生窗口断言）覆盖。覆盖：首屏渲染、待办勾选、自动保存落库、**防串稿**、搜索高亮、Ctrl+K 浮层、设置抽屉（含「关于与更新」区块与版本号）、主题切换、颜色标签、置顶、删除二次确认、撤销、回收站、**导出单条 txt（校验落到磁盘的那个文件真带 BOM、真用 CRLF、不存在的 id 会报错且不留空文件）**、**拖放导入（真实 GBK / BOM 文件解码校验）**、数据一致性、**搜索含下划线与百分号能命中（v0.7.1 修的 ESCAPE 缺失）**。

> 导出这几条值得单说：Rust 单测测的是 `render_txt` 的**返回值**，e2e 测的是
> **写进磁盘的文件** —— 中间隔着一次 `fs::write`，编码在这个环节出错单测发现不了。
> 断言是逐字节的：`raw[0..3] === ef bb bf`，再对 BOM 之后的内容查裸 LF 残留。

另有 `.shots/verify-round.mjs`（实测 14 条）专验交互细节，不混进 e2e 主套件，但已加入发版门（`release.yml`）的真实窗口步骤：侧栏颜色行与顶部「新建」的对齐、拖动排序并按精确顺序断言 + 刷新后落库、`Del` 在正文内不触发删除、空白草稿切走后不留残余。

**release 版也要跑一遍，但不该靠人眼。** 断言脚本都支持 `--exe <path>`
（或环境变量 `NOTESBOOK_E2E_EXE`；e2e-dev 也会透传），指过去即可：

```bash
npx tauri build --no-bundle -c .shots/tauri.e2e.conf.json   # release + 调试端口
node .shots/e2e.mjs --exe src-tauri/target/release/notes-book.exe
node .shots/probe-sticker.mjs --exe src-tauri/target/release/notes-book.exe
```

用 e2e 专用配置构建是为了拿到调试端口；正式发布包**没有**也不该有调试端口，
所以「安装后的程序」跑不了 CDP 级断言；但启动/渲染与升级保留由发版门的
`verify-install.ps1` + `smoke-release.mjs` 自动验收（见下），不用人眼。

> 2026-12-10 实测（v0.3.6，release profile）：e2e **68/68**、多窗口 **30/30** 全过。
> release 下才会暴露的资源路径与白屏问题，从此有自动覆盖，不再靠人眼。

数据校验走**前端自己的 IPC 通道**（`window.__TAURI__.core.invoke`），不直读 SQLite —— 零外部依赖（CI 的 Windows runner 没有 Python），且顺带验证了命令层真能调通。

备份专项实测 14 条，重点是 WAL 陷阱：刚保存就备份，内容必须已在快照里。解包 `.nbbackup` 用 `scripts/unzip.mjs`（纯 Node zlib 实现的最小 zip 解析器），不用 `Expand-Archive` —— 后者按扩展名判类型，会拒绝 `.nbbackup`。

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

2026-12-30（v0.8.7）的验收结果：

| 层面 | 结果 | 是否在 CI |
|---|---|---|
| 前端单元测试 | 908 / 908 | ✅ |
| lib 层覆盖率 | 语句/行/函数 100%，分支 99.16%（门槛 ≥95%） | ✅ 硬门槛 |
| 全 src 覆盖率 | 约 92.4%（行约 95.4%） | ✅ 仅统计 |
| Rust 测试 | 274 passed / 6 ignored（共 280 条；6 条 ignored 见上） | ✅（ignored 显式列出） |
| 端到端（debug 版） | 69 / 69 | ✅ |
| 多窗口验收 | 33 / 33 | ✅ |
| 视觉与交互核对 | 47 / 47 | ✅ |
| 交互细节 | 14 / 14 | ✅ 发版门（`release.yml`；日常 CI 不跑） |
| 备份恢复专项 | 14 / 14 | ✅ |
| `tsc --noEmit` | 零错误 | ✅ |
| 产物校验 | 7 / 7 | ✅ |
| Release 资产名为纯 ASCII + `.sig` 同名配对 + SHA256SUMS | ✅ | ✅ |
| 端到端（release exe） | 68 / 68（`--exe` 驱动，v0.3.6 发包前跑的，当时脚本共 68 条） | 手动 |
| 端到端（NSIS 安装后的程序） | 静默安装/升级 + 安装后 `smoke-release`（窗口尺寸 + UIA/像素内容判据）+ 升级前后 notes 行数核对（`node:sqlite`） | ✅ 发版门 |

> 这张表是**某一次**的实测快照，条数随测试增加会变。要当前数字就自己跑
> `npm run regress`（八层汇总）或 `npm run check`（只单元）。真实签名校验（2 条 ignored）
> 由发版 build job 打包后自动运行；本地可用 `NOTESBOOK_SIG_SAMPLE=<exe>` 手工复现。
>
> 表里没有 `cargo check` —— 流水线已经不跑它了，`cargo test` 编译的是它的严格超集
> （见上一节）。本地愿意跑可以跑，但它不构成额外的一道门。
>
> 「是否在 CI」标「手动」的一行（release exe 的完整 CDP 套件）是本地实跑的结果：
> `--exe` 指向用 `.shots/tauri.e2e.conf.json` 构建的 release 产物。正式发布包没有
> 调试端口，跑不了 CDP；安装后的程序由发版门的 `verify-install.ps1` 做静默安装/升级、
> `smoke-release.mjs`（窗口尺寸 + UIA/PrintWindow 内容判据）与 notes 行数核对，
> 全程使用隔离的 `NOTESBOOK_DATA_DIR`，不会碰用户真实的 `%LOCALAPPDATA%\便笺`。

**安装版怎么验的（2026-12-10，v0.3.6）**：正式配置打包 `便笺_0.3.6_x64-setup.exe`
（2.79 MiB，`createUpdaterArtifacts` 关掉才不用签名密钥），`/S` 静默装，然后

| 检查 | 结果 |
|---|---|
| 安装器退出码 | 0，装上 `%LOCALAPPDATA%\便笺\notes-book.exe`（7,362,560 字节） |
| 文件版本 / 产品名 | 0.3.6 / 便笺 / shankun |
| 卸载项 | `便笺` 0.3.6，`UninstallString` 指向 `uninstall.exe` |
| 启动 | 进程存活，可见窗口标题「便笺」，外框 916×629（客户区 900×620） |
| 渲染 | `PrintWindow(hwnd, hdc, 2)` 截图 415 种颜色、主色占比 64% —— 空白页只会有一两种颜色 |
| 后端 | 新建数据目录里 `notes.db` / `-wal` / `backups` 齐全，WAL 里能查到 6 条示例便笺 |

两条边界，写清楚：

1. **DOM 级行为在安装版上验不了**。正式包不带调试端口（`additionalBrowserArgs` 只有
   `--no-sandbox` 那几个），而一旦应用自己传了浏览器参数，WebView2 就不再读
   `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`。之前那个 `.shots/check_installed.mjs`
   CDP 路子对正式包已失效，而且会碰真实数据目录、按进程名 taskkill；已删除。
   窗口化、键盘导航、拖动这些由 release 产物的 e2e 保证：装进包里的前端与 Rust 代码和那份产物同源，安装器只做复制与快捷方式。
   安装后的启动与内容渲染由发版门的 `verify-install.ps1` 调 `smoke-release.mjs`
   （UIA 可访问树 / PrintWindow 像素判据，不依赖 CDP）覆盖。
2. **验证不碰真实便笺**。`verify-install.ps1` 把 `NOTESBOOK_DATA_DIR` 指到
   `$RUNNER_TEMP/nb-install-verify-*\data`，安装器 POSTINSTALL 拉起的实例也继承这个变量；
   升级前后用 Node 22 内置 `node:sqlite` 只读查询 `notes` 行数，断言条数不减且库可读，
   跑完 `%LOCALAPPDATA%\NotesBook\notes.db` 不受影响。

### 性能基线

**先有数字，再谈"丝滑"。** 这几项由 `src/lib/perf.ts` 打点，e2e 每次跑完会打印，
不需要额外工具（它只把数字打出来，**不做断言** —— 不同机器差异太大，
断言会把 e2e 变成会随机变红的性能测试）。

| 指标 | 本机实测（v0.3.6，Windows 11 / i7-10750H） | 含义 |
|---|---|---|
| boot → ready | **101 ms** | 依赖与 CSS 加载完 → 界面可用（窗口随即显示） |
| 切换便笺 | 6 次，**均值 22 ms，最大 27 ms** | 点列表到正文就位、遮罩撤掉 |

复现：`npm run e2e:dev`，看输出末尾的「性能基线」块。规模那一组用
`node .shots/e2e.mjs --scale` 或 `npm run regress -- --scale`。

> v0.1.9 时这两项是 207 ms / 24 ms。启动变快主要来自 v0.3.6：贴纸恢复挪到后台线程，
> 不再在启动路径上串行建 WebView2（见发布说明「启动时串行建 8 个贴纸窗会拖慢首屏」）。

**规模（5000 条，`node .shots/e2e.mjs --scale`）**

| 指标 | 优化前 | v0.2.1 | 现在 |
|---|---|---|---|
| 清空搜索 → 全量列表渲染 | 624 ms | 444 ms | **99 ms** |
| 一次渲染挂多少个行节点 | 5009 | 5009 | **16** |
| 滚动到底 | — | — | **66 ms**（内容高 275014px） |
| 搜索到出结果 | 371 ms | 289 ms | 289 ms（本次没动） |

数字来自 release 产物（`--exe target/release/notes-book.exe`），5010 条。

- v0.2.1：搜索输入加 140ms 防抖（原来每敲一个字都跑一次全表 `LIKE`），
  列表项加 `content-visibility: auto` 让屏外行跳过布局与绘制。
- 现在：**列表窗口化**。只渲染视口附近的行（上下各留 8 行 overscan），
  屏外的行不建 DOM，节点数与总条数无关。`content-visibility` 随之删掉 ——
  屏外本来就没有节点了，留着它反而有害：它会让 `getBoundingClientRect`
  对屏外的行返回 `contain-intrinsic-size` 的占位值，而我们的行高缓存正是
  靠这个读数建的，喂错一次就再也纠正不回来。
- 行高不是常量（标题可以折行、副行可能带标记、字号设置也会变），所以位置
  由 `lib/listWindow.ts` 的前缀和算；还没量过的行按**已测行的平均值**估，
  量完第一屏就基本精确。写死 44px 时 5000 条会少报五万像素 —— 表现是拖到
  最底落不到底、最后一行被裁掉一截。

`--scale` 除了打印数字，还断言 4 条**结构性不变量**（不是耗时）：顶部只挂一屏的行、
占位高度 ≈ 条数 × 均行高（容差 1%）、滚动条能滚到真正的底部、最后一行完整可见。
它们与机器快慢无关，所以敢放进回归：`npm run regress -- --scale` 会把断言总数从 68 变成 72。
护栏做过负向验证 —— 临时把窗口化关掉，第一条立刻红（5010 行 → 71/72，退出码 1）。

> 「搜索到出结果」这一项本次没有改动。`--scale` 打出来的 5014ms 是探针
> 自己卡在 5 秒采样上限（它要等连续 3 帧行数不变）：同一份代码用逐帧序列
> 测，输入后 221ms 就落定，后端 `list_notes` 带查询只要 4ms。这个读数与
> 以前不可比，暂不作为回归指标。

还没量的两项，诚实标出来：

- **按键到字符上屏**：需要在输入路径上打点，会碰到编辑器热路径，暂不做
- **连续运行 8 小时内存增长**：需要挂着跑，不进自动化

## 发版

**推 tag 触发，但先草稿、后公开。** 流水线先跑质量门、构建并做真实签名校验，再创建
**draft Release** 回读核对；全部通过后，最后一步才把它公开。中途失败最多留下 draft，
不会让用户看到未验证的包；发布后也不再改资产或 tag。

```bash
# 1. 六处版本号改成一致（package.json / package-lock.json 两处 / tauri.conf.json /
#    Cargo.toml / Cargo.lock）
npm version patch --no-git-tag-version
# 手动改 src-tauri/tauri.conf.json 与 src-tauri/Cargo.toml 的 version
cargo check --manifest-path src-tauri/Cargo.toml   # 让 Cargo.lock 同步

# 2. 写 docs/release-notes/vX.Y.Z.md（npm run release:check 会要求 ≥200 字符）

# 3. 本地门禁：六处版本一致、发布说明存在、工作区干净、同名 tag 不存在
npm run release:check

git add -A
git commit -m "chore: 发布 vX.Y.Z"
git push origin main

# 4. 打 tag 并推送 —— 这一步才是发版
git tag vX.Y.Z
git push origin vX.Y.Z
```

流水线会校验六处版本一致、tag 形如 `vX.Y.Z`、与版本号逐字相同、检出的提交就是该 tag
指向的提交（防止打出「名字是 v0.2.0、内容是 main」的包），且该提交位于 `main` 历史里（堵住任意分支打 tag 绕过 PR/CI）；任一不符直接失败。

**想先预演**（刚改过打包配置、或不确定 Secret 是否还在时建议做）：去 Actions → Release →
Run workflow，选 **main 分支**，`dry_run` 默认勾着 —— 跑的质量门、打包、**真实签名校验**
与正式发版完全一样，但不创建任何 Release。也可以选一个已推的 tag 预演；手动触发且
`dry_run=false` 只接受 `vX.Y.Z` tag，选分支会被直接拒绝。

日常 PR 和推 `main` 会跑 `.github/workflows/ci.yml`（类型检查、单测+覆盖率、Rust 测试、
clippy、发版元数据自检；Rust 缓存只在 `main` 保存、PR 只读恢复）；真正发版由
`.github/workflows/release.yml` 负责，tag 流水线不配 Rust 缓存（原因见上文 CI 说明）。
**发布后不要删 tag 重推**：出错就发新的 patch 版本；发布失败留下的 draft 会被下次重跑清理。
详细流程、预演和事故处理见 [docs/RELEASING.md](docs/RELEASING.md)。

> 仓库维护者还需在 GitHub 设置里一次性打开 **Immutable Releases**，并给 `v*` 加 tag ruleset
> （禁止删改/移动已发布 tag）。这些是仓库设置，不在代码里；打开前请确认草稿流程已跑通
> （公开后不可再改资产名）。

## 安全

这一节写清楚：哪些面是关着的、哪些是有意留开的、留开的那部分靠什么兜住。
只写有代码依据的；没做的加固会明说是缺口。

### 两个威胁面：WebView 里的脚本 + 联网的 GitHub 边界

**默认不登录、不开启同步时，便笺不联网**：唯一的出站是用户主动点「检查更新」，
没有服务端，也没有账号。开启 GitHub 同步后，应用才会在 Rust 侧访问 GitHub：

- `github.com`：OAuth Device Flow 与设备授权页；
- `api.github.com`：用户、仓库、Git 数据与历史提交；
- Release 的安装包下载与 `.sig` 地址（可能是 `github.com`，GitHub 会重定向到其 CDN 域名）。

页面本身仍然没有网络出口（CSP 的 `connect-src` 只有 `'self'` 与 Tauri IPC），
所有请求都由 Rust 发出。WebView 这一侧要防的是**把不受信任的内容当成代码执行**。三道闸：

1. **CSP**（`src-tauri/tauri.conf.json` 的 `csp`）：

   ```
   default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
   img-src 'self' data: blob:; font-src 'self' data: blob:;
   connect-src 'self' ipc: http://ipc.localhost;
   object-src 'none'; base-uri 'self'; form-action 'none'
   ```

   `script-src` 只有 `'self'` —— 内联脚本、`eval`、远程脚本全被拦。这条能成立的前提，
   是把首帧主题那段内联脚本搬成了外部模块 `src/boot-theme.ts`（`8a8499d`）。
   护栏测试 `src/lib/csp.test.ts` 钉住三件事：入口页不许有内联脚本、首帧主题必须走外部模块、
   `csp` 不能为空且不许放行 `unsafe-inline`。

   `style-src` 保留 `'unsafe-inline'` 是有意的：组件大量用 `style` 属性，而样式面执行不了代码；
   真正的执行面（script）是关的。`connect-src` 只放 `ipc:` 与 Tauri 的 `http://ipc.localhost`，
   所以即使有人往页面里塞了 `fetch('https://…')`，浏览器层面直接拒绝。
   `devCsp` 单独放行 HMR 的 `ws://localhost:1420/1421` 与脚本 `'unsafe-inline'`，
   它只在 `npm run dev` 生效，不进正式包。

2. **远程内容只按数据读，不按代码执行**。标题、正文、待办、搜索高亮全部按文本渲染
   （React 转义），正文是 `textarea`，里面就算写了 `<script>` 也只是字；同步拉回的
   `notes-book/notes.json` 也只解析成字段再走 React 文本渲染。
   没有 `dangerouslySetInnerHTML` / `innerHTML`，也没有 `fs` / `shell` / `http` 这三个
   插件，前端碰不到任意文件与任意 URL。会访问外部网络的是 Rust 的更新器与 GitHub 同步。

3. **能力清单是收窄的，应用自定义命令也进 ACL**。`build.rs` 的 `AppManifest::commands`
   为 61 条自定义命令生成 `allow-*` 权限；`capabilities/default.json`（主窗）才放行全部，
   `capabilities/sticker.json`（贴纸窗）只放行它实际用到的 9 条（get_note / list_stickers /
   close_sticker / sticker_ready / sticker_can_write / sticker_appearance / toggle_sticker_todo /
   set_sticker_pinned / show_note_in_main）和事件 listen/unlisten，连 `core:default` 都不再给。
   主窗另有具体窗口操作与 dialog 的 open/save。

### GitHub 同步：数据的可见性与权限边界

- **它是可选的**。不登录、不开启同步时，自动定时器不会发网络请求。开启后默认每 5 分钟最多
  自动同步一次（启动 5 秒后先问一次，此后每 60 秒检查节流）；也可随时手动「立即同步」。
- **同步文件是明文 JSON**。仓库里的 `notes-book/notes.json`（便笺 + 墓碑）与
  `notes-book/settings.json`（主题/字号/字体/侧栏宽）由 GitHub 和你授权的人可见；
  它不是端到端加密，也不是零知识备份。
- **OAuth 权限是 `repo`**。这是 GitHub OAuth 的粗粒度权限：token 有能力访问该账号的相关
  私有仓库；应用代码只读写你绑定的那一个仓库，但 OAuth 无法把 token 限制到单仓。
  需要更细粒度得换成 GitHub App（未实现）。内置 OAuth App 的 client_id 不是密钥，
  可在设置里或通过 `NOTES_BOOK_GITHUB_CLIENT_ID` 换成自建 App。
- **token 只存 Windows 凭据管理器**（target `notes-book:github-token`），不进 SQLite、
  设置、备份、导出或同步仓库；退出登录会删本地 token 与绑定。设备码会写入剪贴板并打开
  `github.com` 的设备授权页。
- **`.nbbackup` 和 Markdown 导出同样不加密**；私有仓库也不是备份保险箱 —— 删库、封号、
  撤销授权都会影响同步。重要数据请自己另外留一份整库备份。

### 更新链路的信任边界

- 安装包用 minisign 公钥验签，验不过就删包不装（`update.rs` 的 `verify_signature`，
  有「拒绝被篡改的包」的用例）。客户端真正使用的信任根是编译期常量 `UPDATE_PUBKEY`；
  它与 `tauri.conf.json` 的 `plugins.updater.pubkey` 由默认运行的测试钉成一致。
  发布流水线打包后还会用同一把内置公钥对实际 `.sig` 做真实密码学验签，失败即阻断发布。
  这是唯一不依赖「传输通道可信」的一层 —— 用户可能挂着代理、也可能被人换了 hosts。
- **exe 本身没有 Authenticode 签名**，所以首次运行有 SmartScreen 提示，更新时可能被
  360/火绒判成「安装包替换程序自身」而拦截。被拦时应用不退出，停在「安装没能开始」并允许重试；
  代码层面消不掉这个判定，根治只有买证书。
- **实测到哪一步了**（2026-12-12，本机装有 360）：检查 / 资产挑选 / 下载 / 验签
  **四步全部通过**（`.shots/probe-update.mjs`，13 条），并含一条反向断言 ——
  篡改一个字节后必须被拒，证明校验真的在跑而不是摆设。
  下载 2.9 MB 用时 5.1 s，**360 未拦截下载**。
  仍然没验的是**拉起安装器那一步**：它要弹 UAC，且被拦时正是需要人眼确认
  「应用有没有留在原地」。验收方法与要观察的现象写在 `docs/RELEASING.md`。
- 本地验安装版时要关掉 `createUpdaterArtifacts`（没有签名私钥构建会失败），
  所以那种包只适合自测，不能当发布资产。

### `--no-sandbox`：已知的、有意保留的让步

WebView2 的渲染进程沙箱在本机起不来：去掉这个参数后渲染进程根本不创建，
窗口标题退化成 `com.shankun.notesbook-siw`、前端 JS 一行不跑（多次实测复现）。
于是 `additionalBrowserArgs` 里带了 `--no-sandbox` —— **渲染进程没有沙箱隔离**，
在安全软件眼里也多一条可疑特征。

它的风险被上面三道闸压着：页面只加载打包进 exe 的本地资源、脚本面只有 `'self'`、
页面自身没有网络出口（网络请求只在 Rust 侧）、没有 fs/shell 能力。但这不等于安全：
哪天引入页面侧远程内容或第三方脚本，这一条会立刻从「让步」变成「真问题」。

### 还没做的加固（缺口，不掩饰）

- **没有显式禁用外部导航**。没有挂 `on_navigation` 钩子，也就是「跳到别的 origin」
  目前靠 CSP 和「页面里没有可点的东西」兜，而不是靠代码禁止。要加固就在建窗时拦 `navigation`。
- **正文里的链接不可点**（不是出于安全考虑，是没做）。所以暂时也没有「点了就去开浏览器」
  这条需要审核的路径 —— 一旦加上，必须只允许 `http/https` 并交给系统默认浏览器。

## 已知限制

- **列表窗口化之后，屏外的行没有 DOM**。按序号抓「第 N 条」只能抓到视口附近的
  那一段，写脚本要按 `data-id` 或文本找，或者先滚动到位。屏幕阅读器同理只能读到
  已渲染的部分 —— 这是窗口化的固有代价，换来的是几千条时只挂十几个节点。
- **全局快捷键可能注册失败**。目标组合被其他软件占用（或被安全软件拦截）时注册不上，设置页会提示「可能已被其他软件占用」并退回上一个可用的键。
- **单条导出只有 `.txt`**。这是有意的取舍，不是没做完：`.md` + YAML front matter
  那条路是给「喂给 Obsidian / Logseq / 版本管理」的开发者场景，而单条便笺的实际
  分享方式是粘贴正文或存成纯文本。原先代码里有个 `export_note` 导 `.md`，
  但从来没接过 UI，已删除（连同一个空的 `api.exportNote`）。
  **整库导出仍然是 `.md`**（设置 → 数据 →「导出全部便笺」），那才是装机迁移的主路径。
- **导出全部只有 Markdown**。设置 → 数据 → 「导出全部便笺」输出一个文件夹，
  每条一个 `.md`（文件名带 `{更新时间}` 前缀防重名），没有「全部导出为 .txt」的选项。
  整库备份走 `.nbbackup`（zip 封装），可用。
- **退出时若落盘失败，会被拦住**。托盘「退出应用」先等前端 `flush()` 成功；
  保存重试耗尽时 `flush()` 返回 `false`（不会假装成功），程序不退出，窗口回到前台并提示
  「内容还没写进磁盘」。切条、删除、关窗到托盘、恢复备份、从云端恢复同样会在保存失败时中止。
  后端另有 3 秒兜底，前端卡死时仍会退出。更新流程的取舍不同：安装器已开始覆盖 exe，
  那里落盘失败也照退（否则会留下半成品状态）。
- **同步按墙钟时间做 LWW**：设备时钟明显偏差时，时间戳较晚的版本会压过更晚的真实编辑；
  同一条便笺没有逐字合并或冲突界面。彻底删除留 180 天墓碑，离线超过 180 天的设备可能把
  已删便笺带回来。
- **从云端恢复是全量回滚**：先自动备份成 `notes-before-restore-*.nbbackup`，把所选快照重盖时间戳、
  给当前已知但快照中没有的便笺补墓碑，**推送成功后才覆盖本地**；推送冲突会重拉重算。
  恢复期间不能与同步并发。请保留返回的备份文件。
- **卸载默认不删除本地数据**。卸载确认页勾选「删除应用程序数据」时，安装器会删除 `%LOCALAPPDATA%\NotesBook\`；
  不勾选则保留。Windows 凭据管理器里的 `notes-book:github-token` 不随卸载删除，若登录过请手动清除；
  要彻底清除建议先备份再卸载并勾选该选项。
- **不再写入开机自启项**（v0.4.1 移除）。老版本勾过「开机自动启动」的机器，保存
  设置时会主动删掉那条遗留注册表项 —— 界面上已经找不到的开关，不该继续生效。
  清理失败只记一条警告，不挡住其它设置落库。
  自启的 `--silent` 参数分支也已在 v0.7.1 删除：注册表那侧从 v0.4.1 起就「只删不写」，
  这个参数再也不会出现。**清理老用户注册表残留的逻辑保留** —— 卸载或升级后还在偷偷
  自启，比没有更糟。
- **未签名**。首次运行有 SmartScreen 提示。同样因为未签名，点「立即更新」时
  安全软件（360、火绒等）可能把「安装包替换程序自身 exe」判为可疑并拦截。
  被拦时应用**不会退出**：它会探一次安装器进程，发现它刚启动就没了，就停在
  「安装没能开始」并说明原因，允许你在放行后重试。代码层面无法消除这个判定
  —— 根治只有代码签名（见下）。
- **`--no-sandbox` 是硬依赖**。本机 WebView2 沙箱环境异常，去掉后渲染进程
  根本不创建（窗口标题退化成 `com.shankun.notesbook-siw`，前端 JS 一行不跑）。
  多次实测均复现，见 `.workbuddy/memory/2026-12-08.md` 与 `2026-12-09.md`。
  副作用（渲染进程没有沙箱隔离）与兜底手段见上面的 [安全](#安全) 一节。
- **只支持 Windows**。`platform.rs` 是 Win32 实现，跨平台需要重写。
- **贴纸窗最多 8 个**。每个贴纸窗是一个独立 WebView2 进程（约 50–80 MB），上限存在的
  意义是让「贴太多」变成一句明确提示，而不是慢慢吃掉内存。
- **贴纸里不能编辑正文**，只能勾待办。主窗正开着同一条时贴纸降为只读（界面上写明原因）：
  两个窗口同时写同一条，主窗的自动保存会用它的旧文本静默覆盖贴纸的改动，而且两边都不报错。
- **贴纸窗没有阴影**。圆角已经生效（透明窗口 + body 透明 + radius 三件齐全），
  但无边框窗的阴影要逐像素透明加系统合成，得单独验核显，暂不做。

## 许可

MIT
