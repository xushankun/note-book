//! 应用更新：检查 GitHub Release、下载安装包、校验缓存、调用安装器。
//!
//! 设计取舍（为什么不用 tauri-plugin-updater）：
//!
//! 官方插件的模型是「检查 → 立刻安装」，下载与安装是同一个不可分割的调用，
//! 中间没有「已下载但先不装」的状态。而本应用要的是：
//! 下载完可以选「暂不更新」，缓存留在磁盘上，下次打开还能点「立即更新」。
//! 插件没有持久化下载产物的接口，硬套只能在 JS 侧自己再存一份，
//! 等于把校验与缓存都交给前端，反而更脆弱。
//!
//! 因此这里自己实现，但**保留官方的签名体系**：
//! 构建时 tauri 用私钥对安装包签名产出 `.sig`，客户端内置公钥校验。
//! 这样即使下载链路被劫持（GitHub 被污染、DNS 投毒），
//! 攻击者没有私钥就伪造不出能通过校验的安装包。
//!
//! 三层防护，缺一不可：
//!   1. HTTPS —— 防链路窃听，但防不了服务端被入侵
//!   2. SHA256 —— 防传输损坏、防 GitHub API 与下载内容不是同一个文件
//!   3. minisign 签名 —— 防伪造。这是唯一不依赖「传输通道可信」的一层
//!
//! 校验顺序刻意是「先哈希后签名」：哈希便宜，能快速拒掉明显损坏的文件；
//! 签名贵但能证明来源。两者都过才认。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 仓库坐标。改仓库要同步改这里，否则用户永远收不到新版本。
const REPO: &str = "xushankun/note-book";

/// 安装包在 Release 资产里的前缀。发版脚本会产出
/// `note-book_0.1.2_x64-setup.exe`，用前缀 + 版本号定位。
const ASSET_PREFIX: &str = "note-book_";

/// 单个请求的超时。检查更新给 20s：
/// 国内直连 GitHub 时握手 + TLS 偶尔要 5-10s，配合重试一次要留余量。
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);

/// 下载不给总时限，只给「连接」与「单次读取」的时限。
///
/// 用总时限（timeout_global）覆盖整个下载是错的：2MB 的包在 100KB/s 的
/// 弱网下要 20s，若总时限设成 60s，慢一点就失败；设成 600s，卡死时要等十分钟。
/// 真正要防的是「连不上」和「连上了不动」，那正好是这两个分开的计时器。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// 所有请求共用的 UA。
///
/// GitHub 要求带 UA，否则 403；带上应用名也便于对方限流时做 attribution。
/// 抽成常量是因为它要出现在三个地方（查 release、取签名、下安装包），
/// 而这三处原来各写一遍 `concat!` —— 改格式时忘一处不会报错，只会让
/// 某个请求被 GitHub 当成匿名流量。
const UA: &str = concat!("notes-book/", env!("CARGO_PKG_VERSION"));

/// 建一个带超时策略与系统代理的 HTTP agent。
///
/// 两个调用点（API 查询、安装包下载）除了超时策略不同，其余完全一样：
/// 都要跟随 HTTPS_PROXY / ALL_PROXY / NO_PROXY。原来这段是两份拷贝，
/// 改代理逻辑时极容易只改一处。
///
/// `global` 与 `connect/recv` 互斥使用：查询用总时限（要保证 20s 内有答案），
/// 下载用分项时限（大包不该被总时限砍断）。
fn agent(
    global: Option<Duration>,
    connect: Option<Duration>,
    recv: Option<Duration>,
) -> ureq::Agent {
    let mut b = ureq::Agent::config_builder();
    if let Some(t) = global {
        b = b.timeout_global(Some(t));
    }
    if let Some(t) = connect {
        b = b.timeout_connect(Some(t));
    }
    if let Some(t) = recv {
        b = b.timeout_recv_response(Some(t));
    }

    // 跟随系统代理环境变量。这一条对国内用户很实际：GitHub 在很多网络下
    // 需要代理才能连，而用户通常已经为 git / 浏览器配好了环境变量。
    // 应用自己不去读，表现就是「浏览器能开 GitHub，便笺说网络超时」。
    //
    // 不读 Windows 系统代理设置（注册表里的 ProxyServer）：那需要额外的
    // crate 与 UI 解析（PAC 脚本没法简单支持），而真正需要代理的用户
    // 基本都会设环境变量。宁可少支持一种，也不要在启动时读注册表却读不准。
    if let Some(p) = ureq::Proxy::try_from_env() {
        b = b.proxy(Some(p));
    }
    b.build().new_agent()
}

/// 查询用 agent：单一总时限。超时分开设的理由是「连接慢」和「传输卡住」
/// 是两种病，给同一个值会误判；但查询的语义是「20 秒内必须有答案」，
/// 所以这里只需要总时限。
fn http_agent() -> ureq::Agent {
    agent(Some(CHECK_TIMEOUT), None, None)
}

// ---------- 对外数据结构 ----------

/// 检查结果。`version` 是远端最新版，`current` 是本地版本。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// 是否有比当前更新的版本
    pub available: bool,
    /// 本地版本，如 "0.1.1"
    pub current: String,
    /// 远端最新版本（去掉 v 前缀），如 "0.1.2"
    pub latest: String,
    /// Release 正文（就是更新日志），可能为空
    pub notes: String,
    /// 安装包下载地址
    pub url: String,
    /// 安装包字节数，用于下载进度与缓存校验
    pub size: u64,
    /// 安装包 SHA256（十六进制小写）。GitHub 自 2025 年起为资产提供 digest
    pub sha256: Option<String>,
    /// 该版本是否已经下载到本地缓存
    pub downloaded: bool,
}

/// 已下载但尚未安装的更新。持久化在 `updates/pending.json`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdate {
    pub version: String,
    /// 安装包的绝对路径
    pub installer: String,
    pub size: u64,
    pub sha256: Option<String>,
    /// 下载时通过内置公钥验证的签名文本；安装前再次校验，防 pending.json 被改。
    #[serde(default)]
    pub signature: Option<String>,
    /// Release 正文，暂不更新时也要能再看到「这次更新了什么」
    pub notes: String,
    /// 下载完成时间（UTC 毫秒），用于展示与排查
    pub downloaded_at: i64,
}

/// 下载进度事件。前端用它画进度条。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    /// 已下载字节
    pub downloaded: u64,
    /// 总字节。远端没给 Content-Length 时为 0，前端按「不确定进度」处理
    pub total: u64,
}

// ---------- 版本比较 ----------

/// 把 "v0.1.2" / "0.1.2" / "0.1.2-beta.1" 解析成可比较的数字段。
///
/// 只取主干数字（major.minor.patch），预发布后缀直接丢弃：
/// 本应用只发稳定版，没必要为一个用不上的特性引入 semver 依赖。
/// 返回 None 表示格式不认识，调用方应视为「无法比较」而不是「相等」。
fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().trim_start_matches(['v', 'V']);
    // 丢掉预发布/构建后缀：0.1.2-beta.1、0.1.2+build 都只取 0.1.2
    let core = core.split(['-', '+']).next()?;
    let mut it = core.split('.');
    let major = it.next()?.parse::<u64>().ok()?;
    let minor = it.next()?.parse::<u64>().ok()?;
    // patch 允许写成 "2" 或省略（如 "1.0"），缺失按 0 处理
    let patch = it.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

/// 远端是否比本地新。
///
/// 任一侧解析失败都返回 false —— 宁可「不提示更新」也不要因为格式异常
/// 反复弹更新框。真正发版时版本号是自己控制的，不会出现这种输入。
pub fn is_newer(remote: &str, local: &str) -> bool {
    match (parse_version(remote), parse_version(local)) {
        (Some(r), Some(l)) => r > l,
        _ => false,
    }
}

// ---------- 缓存目录 ----------

/// 更新缓存目录：`<数据目录>/updates`。
///
/// 放数据目录下而不是临时目录，是因为要「下载完一直留着」。
/// 系统清理临时目录时不该把用户已经下好的更新删掉。
pub fn updates_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("updates")
}

fn pending_path(data_dir: &Path) -> PathBuf {
    updates_dir(data_dir).join("pending.json")
}

/// 读已下载的更新。文件不存在 = 没有待安装更新，属正常情况。
///
/// 这里只做「文件还在不在 + 大小对不对」的轻校验，不做哈希：
/// 哈希 2MB 要几十毫秒，每次打开设置页都算一遍没必要。
/// 真正的哈希校验在安装前做（见 `install`），那时出错代价最大。
pub fn load_pending(data_dir: &Path) -> Option<PendingUpdate> {
    let raw = fs::read_to_string(pending_path(data_dir)).ok()?;
    let p: PendingUpdate = serde_json::from_str(&raw).ok()?;

    // 安装包被用户手动删了、或杀毒软件隔离了 —— 缓存已失效
    let meta = fs::metadata(&p.installer).ok()?;
    if !meta.is_file() || meta.len() != p.size {
        let _ = clear_pending(data_dir);
        return None;
    }
    Some(p)
}

/// 清掉「已经装过、或比当前版本还旧」的更新缓存。启动时调一次。
///
/// 为什么必须有这一步：`install()` 启动 NSIS 安装器后本进程就被要求退出，
/// **没有任何机会清理缓存** —— 安装器要覆盖正在运行的 exe，进程必须先走。
/// 于是升级完成后重启，新版本读到的 `pending.json` 还指着「刚装完的那个包」，
/// 设置页就开始显示「v0.1.4 已下载 · 待安装」，可运行中的明明就是 v0.1.4。
/// 用户点「立即更新」只会再装一遍，安装包还白占 2.6MB 磁盘。
///
/// 判据很简单：缓存版本 <= 当前版本 ⇒ 它已经没有意义了。
/// 用 `!is_newer(pending, current)` 而不是 `==`，顺带处理跨版本跳级、
/// 以及用户手动降级后残留更高版本缓存的边角情况。
///
/// 返回是否真的清掉了东西，便于日志与测试断言。
pub fn cleanup_stale_pending(data_dir: &Path, current: &str) -> bool {
    // 「还没装上的新版本」要留着：用户下次打开设置页还能直接装。
    // 判断与清理共用同一个判据，避免「决定留、却顺手 prune 掉了」。
    let pending = load_pending(data_dir);
    let keep = pending
        .as_ref()
        .filter(|p| is_newer(&p.version, current))
        .map(|p| p.version.clone());
    let stale = pending.is_some() && keep.is_none();

    if stale {
        let _ = clear_pending(data_dir);
    }

    // 两种情况都要扫旧包：
    //   - 没有 pending：可能 pending.json 丢了但 exe 还在（孤儿）
    //   - 刚清掉 pending：它本身和更早的残留都该走
    // 有待装新版时把 keep 传进去，只清「除它以外」的旧包 ——
    // 原来这条路径完全不清，连着跳过几个版本就会堆一堆。
    prune_old(data_dir, keep.as_deref());
    stale
}

/// 写入待安装记录。先写临时文件再改名，避免写一半断电留下坏 JSON。
pub fn save_pending(data_dir: &Path, p: &PendingUpdate) -> AppResult<()> {
    fs::create_dir_all(updates_dir(data_dir))?;
    // 用 pending_path 而不是再拼一次 "pending.json"：改名时只改一处
    let target = pending_path(data_dir);
    let tmp = target.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(p)?;
    fs::write(&tmp, body)?;
    fs::rename(&tmp, &target)?;
    Ok(())
}

/// 清掉待安装记录与安装包本身。
pub fn clear_pending(data_dir: &Path) -> AppResult<()> {
    if let Ok(raw) = fs::read_to_string(pending_path(data_dir)) {
        if let Ok(p) = serde_json::from_str::<PendingUpdate>(&raw) {
            let _ = fs::remove_file(&p.installer);
        }
    }
    let _ = fs::remove_file(pending_path(data_dir));
    Ok(())
}

/// 清掉除「当前待安装版本」以外的旧安装包，以及所有残留的 `.part`。
///
/// 新包提交成功之后与启动清理时调用。不做的话，用户连着跳过三个版本，
/// updates/ 下就堆了三个 2MB 的 exe，而且没人会去清。
///
/// `.part` 只可能是崩溃 / 断电 / 强杀留下的半成品：正常下载要么由 `PartGuard`
/// 删掉，要么 commit 转正；且更新下载有单飞锁、提交后才会走到这里，因此可以
/// 无条件清掉全部 `.part`，不必按版本区分。
pub fn prune_old(data_dir: &Path, keep_version: Option<&str>) {
    let dir = updates_dir(data_dir);
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let keep = keep_version.map(installer_name);
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let is_part = name.ends_with(".part");
        if !name.ends_with(".exe") && !is_part {
            continue;
        }
        // 待安装的正式 exe 要保留；`.part` 是临时文件，一律清理。
        if !is_part && Some(name.as_str()) == keep.as_deref() {
            continue;
        }
        let _ = fs::remove_file(e.path());
    }
}

/// 新安装包下载完成后的提交顺序：先写 pending.json，成功后才清理旧包。
///
/// 为什么必须先 `save_pending` 再 `prune_old`：`prune_old(dir, Some(新版本))`
/// 会删掉除新版本以外的全部 `.exe`，其中就包括旧 `pending.json` 正指着的那个
/// 安装包。反过来先 prune 后 save，一旦 save 失败（磁盘满、pending.json 被
/// 占用等），旧记录还在、旧安装包却已被删，用户原本「已就绪、可立即安装」的
/// 更新被弄坏，只能重新下载。
///
/// `pending.notes` 在这里一并写入；返回最终落盘的 pending 供前端使用。
pub fn commit_downloaded(
    data_dir: &Path,
    mut pending: PendingUpdate,
    notes: String,
) -> AppResult<PendingUpdate> {
    pending.notes = notes;
    save_pending(data_dir, &pending)?;
    prune_old(data_dir, Some(&pending.version));
    Ok(pending)
}

/// 安装包文件名。与 CI 产出的资产名一致，便于人工对照。
fn installer_name(version: &str) -> String {
    format!("{ASSET_PREFIX}{version}_x64-setup.exe")
}

// ---------- SHA256 ----------

/// 算文件的 SHA256 并返回小写十六进制。
///
/// 流式读取，不把 2MB 全读进内存 —— 虽然这里 2MB 无所谓，
/// 但同一份代码如果哪天要校验更大的包，流式不会突然爆内存。
pub fn sha256_file(path: &Path) -> AppResult<String> {
    use sha2::{Digest, Sha256};
    let mut f = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

/// 校验哈希。`expected` 为 None 时（旧 Release 没有 digest）跳过，
/// 交给签名兜底 —— 但会在调用方日志里留痕，不静默放过。
pub fn verify_sha256(path: &Path, expected: Option<&str>) -> AppResult<()> {
    let Some(exp) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    // GitHub 给的是 "sha256:xxxx"，容忍带前缀与大小写
    let exp = exp.strip_prefix("sha256:").unwrap_or(exp).to_ascii_lowercase();
    let got = sha256_file(path)?;
    if got != exp {
        return Err(AppError::Invalid(format!(
            "安装包校验失败：期望 {exp}，实际 {got}。文件可能在下载中损坏，请重试"
        )));
    }
    Ok(())
}

// ---------- minisign 签名 ----------

/// 用内置公钥校验 `.sig`。
///
/// 公钥来自 `tauri.conf.json` 的 plugins.updater.pubkey，
/// 编译期注入 —— 运行时改不了，所以攻击者无法替换公钥。
///
/// **两层编码**，这里是最容易踩的坑：
/// tauri 的 `pubkey` 字段不是 minisign 公钥本身的 base64，
/// 而是「整个 minisign.pub 文本文件」再 base64 一次。解码后长这样：
///
/// ```text
/// untrusted comment: minisign public key: B1B908FAF5F0CB2B
/// R UQry/D1+gi5sZyDWsg8PWABlIGGqhNcit8cpjiSimXN1u3PXe50kt7bDvLRiYHq1aCn/OnTdxHvNdeDobXw0NZL/pXAfKoABwg=
/// ```
///
/// 所以必须先用 `PublicKey::decode`（吃两行文本），
/// 而不是 `from_base64`（只吃第二行那一串，且要求恰好 42 字节）。
/// 用错会报 "Invalid encoding in minisign data"，
/// 而且只在真正签名校验时才暴露 —— 单测若只测自己的逻辑，全绿也说明不了什么。
pub fn verify_signature(file: &Path, sig_b64: &str, pubkey_b64: &str) -> AppResult<()> {
    use minisign_verify::{PublicKey, Signature};

    // 第一层：解出 minisign.pub 的文本内容
    let pk_raw = base64_decode(pubkey_b64.trim())
        .ok_or_else(|| AppError::Invalid("内置公钥不是合法 base64".into()))?;
    let pk_text = String::from_utf8(pk_raw)
        .map_err(|_| AppError::Invalid("内置公钥不是 UTF-8 文本".into()))?;

    // 第二层：按 minisign.pub 的两行格式解析（注释行 + 密钥行）
    let pk = PublicKey::decode(&pk_text)
        .map_err(|e| AppError::Invalid(format!("内置公钥无法解析：{e}")))?;

    // .sig 同样是「base64 包着两行文本」，解码后再按签名格式解析
    let raw = base64_decode(sig_b64.trim())
        .ok_or_else(|| AppError::Invalid("签名文件不是合法 base64".into()))?;
    let sig_text = String::from_utf8(raw)
        .map_err(|_| AppError::Invalid("签名文件不是 UTF-8 文本".into()))?;
    let sig = Signature::decode(&sig_text)
        .map_err(|e| AppError::Invalid(format!("签名格式不对：{e}")))?;

    let data = fs::read(file)?;
    // 第三个参数 allow_legacy=true：兼容未预哈希的老式签名
    pk.verify(&data, &sig, true)
        .map_err(|e| AppError::Invalid(format!("签名校验未通过：{e}。安装包可能被篡改，已拒绝安装")))
}

/// 极简 base64 解码。只处理标准字母表与 `=` 填充，
/// 够用来解 `.sig`（tauri 产出的就是标准 base64，无换行以外的东西）。
pub(crate) fn base64_decode(s: &str) -> Option<Vec<u8>> {
    const fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0u8;
    for &c in &clean {
        if c == b'=' {
            break;
        }
        acc = (acc << 6) | val(c)? as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

// ---------- 检查更新 ----------

/// GitHub Release 的最小反序列化结构。只取用得到的字段。
#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Deserialize, Clone)]
struct GhAsset {
    name: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
    browser_download_url: String,
}

fn fetch_release() -> AppResult<GhRelease> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");

    // 重试一次。理由很实际：国内直连 GitHub 的失败常常是瞬时的
    // （TCP 握手被重置、TLS 中途断），隔一秒重试大概率就过了。
    // 不重试的话用户看到的就是「检查更新失败」，而再点一次就好了 ——
    // 这种体验会让人觉得应用坏了。
    //
    // 只重试 1 次而不是 3 次：真没网时重试只是让用户多等 20 秒。
    // 也不重试 403/404 —— 那些重试不会变好，属于确定性失败。
    //
    // 「值不值得重试」由 `classify_http_err` 在分类错误时一并判定，
    // 不再靠匹配错误文案里的中文：原来写成 `contains("网络") || contains("超时")`，
    // 改一句用户可见文案就会静默失去重试能力，而且不报错。
    let mut last_err = None;
    for attempt in 0..2 {
        match try_fetch_release(&url) {
            Ok(r) => return Ok(r),
            Err(f) => {
                let retryable = f.retryable;
                last_err = Some(f.err);
                if !retryable || attempt == 1 {
                    break;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| AppError::Io("检查更新失败".into())))
}

fn try_fetch_release(url: &str) -> Result<GhRelease, HttpFailure> {
    let mut res = http_agent()
        .get(url)
        .header("Accept", "application/vnd.github+json")
        // GitHub 要求带 UA，否则 403。带上应用名也便于对方限流时 attribution
        .header("User-Agent", UA)
        .call()
        .map_err(|e| classify_http_err(e, "检查更新失败"))?;

    res.body_mut()
        .read_json::<GhRelease>()
        .map_err(|e| {
            // 解析失败不是网络问题：重试同一个响应体也解不出来
            HttpFailure {
                err: AppError::Io(format!("更新信息解析失败：{e}")),
                retryable: false,
            }
        })
}

/// 一次 HTTP 失败：给用户看的错误 + 是否值得重试。
///
/// 两件事必须一起决定，不能拆开：判断「值不值得重试」和「怎么向用户解释」
/// 依赖同一份错误分类，拆到两处写就会漂移 —— 而漂移的表现是「某类错误
/// 文案变了，但重试逻辑还按旧文案判断」，静默失效。
struct HttpFailure {
    err: AppError,
    /// true = 换一次请求可能就好了（超时、连接被重置、5xx）
    retryable: bool,
}

/// 把 ureq 的错误翻译成人话，并标出是否可重试。
///
/// 默认的 `Display` 是给开发者看的（`http status: 404`、
/// `io: peer closed connection without sending TLS close_notify`），
/// 直接抛给用户等于没说。这里按「用户能采取什么动作」分类。
fn classify_http_err(e: ureq::Error, ctx: &str) -> HttpFailure {
    let (msg, retryable) = match e {
        ureq::Error::StatusCode(code) => {
            let m = match code {
                403 => "GitHub 拒绝了请求（查询太频繁）。请过几分钟再试".to_string(),
                // 404 的措辞要能覆盖两种真实情况：仓库/版本不存在，
                // 以及「资产文件名不对」。取签名时尤其容易撞上后者
                // （比如早期版本根本没上传 .sig），说成「版本没发布」会误导排查方向。
                404 => "请求的资源不存在（HTTP 404）。如果是取签名失败，\
                     多半是这个版本发布时还没启用签名。请联系作者确认"
                    .to_string(),
                429 => "请求太频繁，被 GitHub 限流了。请过几分钟再试".to_string(),
                // 5xx 是服务端临时故障，隔一秒再来是对的
                500..=599 => format!("GitHub 服务暂时不可用（HTTP {code}），请稍后重试"),
                _ => format!("GitHub 返回了 HTTP {code}"),
            };
            (m, (500..=599).contains(&code))
        }
        ureq::Error::Timeout(_) => {
            // 这条要特别说清「可能是什么原因」，否则用户只会反复点。
            // 国内访问 GitHub 失败大多是网络环境问题，不是应用坏了。
            (
                "网络超时。GitHub 在当前网络下可能无法直接访问：\
                 如果用了代理，请确认 HTTPS_PROXY 环境变量指向可用的代理；\
                 也可以换个网络再试"
                    .to_string(),
                true,
            )
        }
        other => {
            let s = other.to_string();
            // TLS 层「对端没发 close_notify 就断开」在 GitHub CDN 上很常见，
            // 且**内容通常已经收全**。原样抛给用户是一串 rustls 文档链接，
            // 毫无意义，这里改写成可理解的描述。
            if s.contains("close_notify") || s.contains("UnexpectedEof") || s.contains("Peer disconnected") {
                ("连接被中断（GitHub 提前断开了连接）。多半是网络不稳定，重试一次通常就好".to_string(), true)
            } else if s.contains("dns") || s.contains("resolve") {
                // DNS 解析失败重试也是同一个结果：改了 DNS 或换了网络才会好
                ("域名解析失败。请检查网络连接或 DNS 设置".to_string(), false)
            } else {
                (format!("网络请求失败：{s}"), false)
            }
        }
    };
    HttpFailure {
        err: AppError::Io(format!("{ctx}：{msg}")),
        retryable,
    }
}

/// 在 release 资产里找当前平台的安装包。
///
/// 只认 `note-book_<版本>_x64-setup.exe`。用「包含版本号」而不是
/// 硬编码全名，是因为版本号会变；但也因此要防误匹配（见测试）。
fn pick_asset(release: &GhRelease, version: &str) -> Option<GhAsset> {
    let want = installer_name(version);
    release.assets.iter().find(|a| a.name == want).cloned()
}

// 找 `.sig` 资产的函数只在测试里用（`pick_sig`，见 tests 模块）：
// 真正的下载路径是在安装包 URL 后面直接拼 `.sig`，因为 Release 里
// `.sig` 与 `.exe` 必然同源，不需要再从资产列表里反查。

/// 检查更新。`current` 由调用方传入（编译期版本号）。
pub fn check(current: &str, data_dir: &Path) -> AppResult<UpdateCheck> {
    let rel = fetch_release()?;
    let latest = rel.tag_name.trim_start_matches(['v', 'V']).to_string();

    let available = is_newer(&latest, current);

    // 没有更新时不必挑资产，但仍然报一下本地已缓存的状态，
    // 否则用户在「已是最新」时看不到自己下过的东西（虽然一般不会出现）
    let pending = load_pending(data_dir);
    let downloaded = pending
        .as_ref()
        .map(|p| p.version == latest)
        .unwrap_or(false);

    // 先拼出「无资产」时的完整结果，拿到资产再补 url / size / sha256。
    // 原来这个结构体写了两遍，加字段时必有一处漏 —— 而漏的那处不会报错，
    // 只会让某个分支返回 `size: 0`，前端进度条与校验就会跟着错。
    //
    // 先借用 `rel` 选资产，再构造结果（那一步会取走 `body` 与 `latest`）：
    // 反过来会让 `rel` 处于部分移动状态，之后不能再整体借用（E0382）。
    let asset = pick_asset(&rel, &latest);
    let mut out = UpdateCheck {
        available,
        current: current.to_string(),
        latest,
        notes: rel.body.unwrap_or_default(),
        url: String::new(),
        size: 0,
        sha256: None,
        downloaded,
    };

    match asset {
        Some(a) => {
            out.url = a.browser_download_url;
            out.size = a.size;
            out.sha256 = a.digest;
        }
        // 有新版本但没有对应资产：这是发版流程的问题，不是用户的问题。
        // 如实说「找不到安装包」，不要伪装成「已是最新」。
        None if available => {
            return Err(AppError::NotFound(format!(
                "v{} 已发布，但找不到安装包 {ASSET_PREFIX}{}_x64-setup.exe。请稍后重试或联系作者",
                out.latest, out.latest
            )));
        }
        None => {}
    }

    Ok(out)
}

// ---------- 下载 ----------

/// 更新下载 / 安装的忙标记守卫：把 `AtomicBool` 从 false 原子地抢到 true，
/// Drop 时复位。
///
/// 与 `sync::SyncRunGuard` 同一个 RAII 思路：`download_update` / `install_update`
/// 里有多个 `?` 与 `spawn_blocking` 失败分支，靠手写复位迟早漏一条；守卫保证
/// 正常返回、提前报错、panic 展开都会释放，用户不会卡在「正在下载」点不动。
pub struct UpdateBusyGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> UpdateBusyGuard<'a> {
    pub fn try_acquire(flag: &'a AtomicBool) -> Option<Self> {
        if flag.swap(true, Ordering::SeqCst) {
            None
        } else {
            Some(Self { flag })
        }
    }
}

impl Drop for UpdateBusyGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// 进程内 `.part` 序号：与 pid、纳秒时间戳一起保证同版本重试 / 多进程不撞名。
static PART_SEQ: AtomicU64 = AtomicU64::new(0);

/// 生成本次下载专用的 `.part` 路径。
///
/// 为什么不能固定叫 `<安装包>.part`：上次异常退出残留的同名 `.part` 会被新下载
/// 直接截断覆盖；若两次下载并发（或旧进程未退干净），后结束的那个还可能把
/// 另一份临时文件当成自己的删掉。带 pid + 时间 + 序号的唯一名让 `PartGuard`
/// 只清理自己创建的文件，残留交给 `prune_old` 统一扫。
fn unique_part_path(dir: &Path, version: &str) -> PathBuf {
    let seq = PART_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!(
        "{}.{}.{}.{}.part",
        installer_name(version),
        std::process::id(),
        nanos,
        seq
    ))
}

/// 下载中的临时文件；不显式转正，析构时就被删掉。
///
/// 原来「失败不留半成品」是靠每个失败分支手写一遍 `remove_file` —— 五处。
/// 那等于把一条对外承诺交给人工记忆：以后再加第六个校验步骤，漏写一次，
/// `updates/` 下就会留一个 `.part`，而 `pending.json` 不指向它，没人会去清。
///
/// 用 Drop 之后，承诺由类型保证：`download` 里任何 `?` 提前返回，
/// 临时文件都会被带走，只有 `commit()` 这一条路能让它留下来。
struct PartGuard {
    path: PathBuf,
    committed: bool,
}

impl PartGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, committed: false }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    /// 原子转正：改成最终文件名。之后 Drop 不再删它。
    fn commit(mut self, dest: &Path) -> AppResult<()> {
        fs::rename(&self.path, dest)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for PartGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// 下载安装包与签名，逐字节比对大小，最后做哈希与签名双重校验。
///
/// 任何一步失败都不留半成品：`.part` 临时文件由 `PartGuard` 在析构时删掉，
/// 不会出现「pending.json 指向一个损坏 exe」的状态。
///
/// `on_progress` 每 64KB 回调一次 —— 太少会导致 UI 线程被 IPC 淹掉，
/// 太多则进度条看起来卡顿。2MB 的包约 32 次回调，正好。
pub fn download(
    version: &str,
    url: &str,
    size: u64,
    expected_sha: Option<&str>,
    data_dir: &Path,
    pubkey: &str,
    mut on_progress: impl FnMut(DownloadProgress),
) -> AppResult<PendingUpdate> {
    let dir = updates_dir(data_dir);
    fs::create_dir_all(&dir)?;

    let name = installer_name(version);
    let final_path = dir.join(&name);
    // 临时文件由 PartGuard 托管：任何一步失败（含以后的第 N 步）它在析构时
    // 自动删掉，不需要每个分支记得写 remove_file。路径带唯一后缀，不与
    // 残留或并发的 `.part` 撞名。
    let part = PartGuard::new(unique_part_path(&dir, version));

    // 下载**不设**总时限：慢网下大包本来就该慢慢下，
    // 设总时限等于惩罚网速慢的用户。只防「连不上」与「连上了不吐数据」。
    let http = agent(None, Some(CONNECT_TIMEOUT), Some(READ_TIMEOUT));

    let mut res = http
        .get(url)
        .header("User-Agent", UA)
        .call()
        .map_err(|e| classify_http_err(e, "下载安装包失败").err)?;

    // 远端声明的长度可能和 API 报的不一致（CDN 偶尔加壳）。
    // 以实际传输为准记进度，但最终以 API 的 size 为验收标准。
    let total = res
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(size);

    let mut reader = res.body_mut().as_reader();
    // 路径是本次下载独占的，create 不会碰到别人的临时文件。
    let mut out = fs::File::create(part.path())?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut written: u64 = 0;
    let mut last_emit: u64 = 0;

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| AppError::Io(format!("下载中断：{e}")))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])?;
        written += n as u64;

        if written - last_emit >= 64 * 1024 || written >= total {
            last_emit = written;
            on_progress(DownloadProgress { downloaded: written, total });
        }
    }
    out.flush()?;
    drop(out);

    // 大小不符：不是传输截断就是服务器给了别的东西。都不该继续。
    if size > 0 && written != size {
        return Err(AppError::Io(format!(
            "下载不完整：收到 {written} 字节，应为 {size} 字节。请重试"
        )));
    }

    // 哈希先做（便宜），签名后做（贵的但能证明来源）
    verify_sha256(part.path(), expected_sha)?;

    let sig_url = format!("{url}.sig");
    let verified_sig = match fetch_sig_text(&sig_url) {
        Ok(sig) => {
            verify_signature(part.path(), &sig, pubkey)?;
            sig
        }
        Err(e) => {
            // 拿不到签名就中止。这是刻意的严格策略，理由：
            //
            // 从接入签名这一版起，**所有后续版本都会带 .sig**
            // （CI 里有一道「签名产物校验」，缺签名直接红，发不出去）。
            // 所以「取不到签名」只有三种可能：
            //   1. 目标是接入签名之前的老版本 —— 但那些版本号都低于当前版本，
            //      永远不会被当成「更新」推给用户；
            //   2. 仓库被篡改 / 有人塞了一个伪造的 Release；
            //   3. 发布流程配错了。
            //
            // 后两种都不该让用户装上。宁可报错让人来问，也不要静默装一个
            // 无法验证来源的可执行文件 —— 那等于把签名这道防线废掉，
            // 前面所有校验都白做。
            return Err(AppError::Io(format!(
                "无法获取安装包签名，已中止下载：{e}。为安全起见，未通过签名校验的更新不会被安装"
            )));
        }
    };

    // 校验全过，才从 .part 转正（这一步之后 PartGuard 不再删它）
    part.commit(&final_path)?;

    let p = PendingUpdate {
        version: version.to_string(),
        installer: final_path.display().to_string(),
        size: written,
        sha256: expected_sha.map(|s| s.trim_start_matches("sha256:").to_ascii_lowercase()),
        notes: String::new(),
        downloaded_at: chrono::Utc::now().timestamp_millis(),
        signature: Some(verified_sig),
    };
    Ok(p)
}

fn fetch_sig_text(url: &str) -> AppResult<String> {
    let mut res = http_agent()
        .get(url)
        .header("User-Agent", UA)
        .call()
        .map_err(|e| classify_http_err(e, "获取签名失败").err)?;
    res.body_mut()
        .read_to_string()
        .map_err(|e| AppError::Io(format!("签名读取失败：{e}")))
}

// ---------- 安装 ----------

/// 安装器进程的存活判定。
///
/// 单独抽成纯函数是为了能测：`installer_alive` 命令需要完整的 Tauri App
/// 才能构造 `State`，而这里真正要守的只是「三种 try_wait 结果怎么映射」。
///
/// 语义（与 `commands::installer_alive` 的返回值一一对应）：
/// - `try_wait` 返回 `Ok(Some(_))` → 进程已退出 → `Some(false)`
/// - `try_wait` 返回 `Ok(None)`    → 仍在运行 → `Some(true)`
/// - `try_wait` 报错               → 句柄失效，**不敢断言它死了** → `None`
///
/// 最后一条的取向很重要：判错方向的代价不对称。误判「还活着」只是
/// 照常退出、退回原来的行为；误判「死了」会把用户卡在一个明明能装成的
/// 更新上，还让他去安全软件里翻一遍。
pub fn installer_exit_state(
    res: std::io::Result<Option<std::process::ExitStatus>>,
) -> Option<bool> {
    match res {
        Ok(Some(_)) => Some(false),
        Ok(None) => Some(true),
        Err(_) => None,
    }
}

/// 传给 NSIS 安装器的参数。
///
/// `/UPDATE` —— 声明这是更新而非全新安装，跳过「清空旧数据目录」与
///              「删注册表卸载项」的分支（见 Tauri 模板里的 $UpdateMode）。
/// `/S`      —— 静默安装，不弹向导。
///
/// **这里刻意没有 `/R`。** 自动重启由安装器自己负责，见
/// `src-tauri/windows/hooks.nsh` 的 `NSIS_HOOK_POSTINSTALL`。
///
/// 为什么不用 `/R`：`/R` 是**调用方**传给安装器的参数，而调用方是
/// **旧版本的应用**。于是「装上会自动重启」这件事只能从下一版开始生效 ——
/// v0.1.6 写了 `/R`，但升到 v0.1.6 的那一次是 v0.1.5 在调用，它不知道 `/R`。
/// 修 bug 的版本享受不到自己的修复，用户实测就是这么卡住的。
///
/// 把决定权交给安装器，代际依赖才真正断掉：安装器永远是**刚下载的那个版本**，
/// 它读注册表里的用户偏好自己判断。
fn installer_args() -> [&'static str; 2] {
    ["/S", "/UPDATE"]
}

/// 启动安装器并让本进程退出。
///
/// 不加 `/ARGS`：那是把参数转发给重启后的应用，这里没有要传的。
/// 也不加 `/P`（被动模式）：那个会显示进度条窗口，静默更新不需要。
///
/// 注意：调用后本进程必须退出，否则安装器无法覆盖正在运行的 exe
/// （Tauri 模板里的 `CheckIfAppIsRunning` 会直接结束了它，退出码 0）。
///
/// 返回子进程句柄而不是 `()`：前端要能在退出前探一次「安装器还活着吗」。
/// 安全软件拦截的常见表现是安装器**刚启动就被干掉**，此时应用若照常退出，
/// 用户会看到「点了更新，程序凭空消失」，而实际什么都没装上。
/// 见 `commands::installer_alive`。
pub fn install(pending: &PendingUpdate) -> AppResult<std::process::Child> {
    let exe = Path::new(&pending.installer);
    if !exe.is_file() {
        return Err(AppError::NotFound(format!(
            "安装包已不存在：{}",
            pending.installer
        )));
    }

    // 安装前再验一次哈希：从下载到用户点「立即更新」可能隔了好几天，
    // 期间文件可能被误删重建或被安全软件改过。
    verify_sha256(exe, pending.sha256.as_deref())?;

    // 本地 pending.json 可能被改：安装前再用内置公钥重验下载时记下的签名。
    // 老 pending 没有签名记录也不能绕过：宁可要求重新检查更新。
    match pending.signature.as_deref() {
        Some(sig) => verify_signature(exe, sig, crate::commands::UPDATE_PUBKEY)?,
        None => {
            return Err(AppError::Invalid(
                "已下载的更新缺少签名记录，请重新检查更新".into(),
            ));
        }
    }

    let mut cmd = std::process::Command::new(exe);
    cmd.args(installer_args());
    crate::core::platform::hide_window(&mut cmd);

    cmd.spawn()
        .map_err(|e| AppError::Io(format!("无法启动安装程序：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 在资产列表里找 `.sig`。
    ///
    /// 放在 tests 里而不是生产代码里：生产路径是在安装包 URL 后直接拼
    /// `.sig`（Release 里两者必然同源），这个反查只服务于「发版资产名
    /// 有没有配对」这条断言，不该算进生产代码面。
    fn pick_sig(release: &GhRelease, version: &str) -> Option<GhAsset> {
        let want = format!("{}.sig", installer_name(version));
        release.assets.iter().find(|a| a.name == want).cloned()
    }

    // ---------- 版本比较 ----------

    #[test]
    fn is_newer_basic() {
        assert!(is_newer("0.1.2", "0.1.1"));
        assert!(is_newer("0.2.0", "0.1.9"));
        assert!(is_newer("1.0.0", "0.99.99"));
        assert!(!is_newer("0.1.1", "0.1.1"));
        assert!(!is_newer("0.1.0", "0.1.1"));
    }

    #[test]
    fn is_newer_strips_v_prefix() {
        assert!(is_newer("v0.1.2", "0.1.1"));
        assert!(is_newer("0.1.2", "v0.1.1"));
        assert!(!is_newer("v0.1.1", "v0.1.1"));
    }

    #[test]
    fn is_newer_multi_digit_compare() {
        // 字符串比较会认为 "0.1.10" < "0.1.9"，必须按数字比
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(!is_newer("0.1.9", "0.1.10"));
    }

    #[test]
    fn is_newer_padding() {
        // "1.0" 视同 "1.0.0"
        assert!(!is_newer("1.0", "1.0.0"));
        assert!(is_newer("1.0.1", "1.0"));
    }

    #[test]
    fn is_newer_bad_input_is_false() {
        // 解析不出来就当「没有更新」，绝不因为脏数据弹框
        assert!(!is_newer("abc", "0.1.1"));
        assert!(!is_newer("0.1.1", "abc"));
        assert!(!is_newer("", "0.1.1"));
        assert!(!is_newer("0.1.1", ""));
    }

    #[test]
    fn is_newer_ignores_prerelease() {
        // 0.2.0-beta 的主干数字比 0.1.1 大，仍算更新（本应用不发预发布）
        assert!(is_newer("0.2.0-beta.1", "0.1.1"));
        assert!(!is_newer("0.1.1-beta.1", "0.1.1"));
    }

    #[test]
    fn parse_version_shapes() {
        assert_eq!(parse_version("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2"), Some((1, 2, 0)));
        assert_eq!(parse_version(" 1.2.3 "), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2.3+build5"), Some((1, 2, 3)));
        assert_eq!(parse_version("x.y.z"), None);
    }

    // ---------- 资产挑选 ----------

    fn asset(name: &str, size: u64) -> GhAsset {
        GhAsset {
            name: name.to_string(),
            size,
            digest: Some("sha256:aa".into()),
            browser_download_url: format!("https://example.com/{name}"),
        }
    }

    fn release(tag: &str, assets: Vec<GhAsset>) -> GhRelease {
        GhRelease {
            tag_name: tag.to_string(),
            body: Some("notes".into()),
            assets,
        }
    }

    #[test]
    fn installer_name_matches_ci_output() {
        // 这个是 CI 里改名后的格式，两边必须一致，否则永远找不到资产
        assert_eq!(installer_name("0.1.2"), "note-book_0.1.2_x64-setup.exe");
    }

    #[test]
    fn pick_asset_exact_version() {
        let rel = release(
            "v0.1.2",
            vec![
                asset("note-book_0.1.1_x64-setup.exe", 100),
                asset("note-book_0.1.2_x64-setup.exe", 200),
            ],
        );
        let a = pick_asset(&rel, "0.1.2").unwrap();
        assert_eq!(a.size, 200);
    }

    #[test]
    fn pick_asset_does_not_confuse_similar_versions() {
        // 0.1.2 不能被 0.1.20 或 0.1.2-beta 骗到
        let rel = release(
            "v0.1.2",
            vec![
                asset("note-book_0.1.20_x64-setup.exe", 1),
                asset("note-book_0.1.2-beta_x64-setup.exe", 2),
            ],
        );
        assert!(pick_asset(&rel, "0.1.2").is_none());
    }

    #[test]
    fn pick_asset_ignores_sig() {
        let rel = release(
            "v0.1.2",
            vec![asset("note-book_0.1.2_x64-setup.exe.sig", 1)],
        );
        assert!(pick_asset(&rel, "0.1.2").is_none());
    }

    #[test]
    fn pick_sig_finds_dot_sig() {
        let rel = release(
            "v0.1.2",
            vec![
                asset("note-book_0.1.2_x64-setup.exe", 200),
                asset("note-book_0.1.2_x64-setup.exe.sig", 300),
            ],
        );
        assert_eq!(pick_sig(&rel, "0.1.2").unwrap().size, 300);
    }

    #[test]
    fn pick_sig_missing_is_none() {
        let rel = release("v0.1.2", vec![asset("note-book_0.1.2_x64-setup.exe", 200)]);
        assert!(pick_sig(&rel, "0.1.2").is_none());
    }

    // ---------- 哈希 ----------

    #[test]
    fn sha256_matches_known_vector() {
        // "abc" 的 SHA256 是公开测试向量，用来固定实现正确性
        let dir = std::env::temp_dir().join("nb_sha_test");
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("abc.txt");
        fs::write(&f, b"abc").unwrap();
        assert_eq!(
            sha256_file(&f).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_sha256_accepts_prefix_and_case() {
        let dir = std::env::temp_dir().join("nb_sha_test2");
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.txt");
        fs::write(&f, b"abc").unwrap();
        let h = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

        // 带前缀、带大写都要能过 —— GitHub 的格式与人工复制的格式常不一致
        verify_sha256(&f, Some(&format!("sha256:{h}"))).unwrap();
        verify_sha256(&f, Some(&h.to_uppercase())).unwrap();
        verify_sha256(&f, None).unwrap(); // 没有参照就跳过
        verify_sha256(&f, Some("")).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_sha256_rejects_mismatch() {
        let dir = std::env::temp_dir().join("nb_sha_test3");
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.txt");
        fs::write(&f, b"abc").unwrap();
        let bad = "0".repeat(64);
        let e = verify_sha256(&f, Some(&bad)).unwrap_err();
        // 错误信息必须说清楚「怎么办」，不能只报 mismatch
        assert!(e.to_string().contains("校验失败"), "实际：{e}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_lower_pads_single_digits() {
        assert_eq!(hex_lower(&[0x00, 0x0f, 0xff]), "000fff");
    }

    // ---------- base64 ----------

    #[test]
    fn base64_roundtrip_known() {
        // "abc" 的标准 base64
        assert_eq!(base64_decode("YWJj").unwrap(), b"abc");
        // 带换行的输入（.sig 文件就是多行）
        assert_eq!(base64_decode("YW\nJj\n").unwrap(), b"abc");
        // 带 = 填充
        assert_eq!(base64_decode("YQ==").unwrap(), b"a");
    }

    #[test]
    fn base64_rejects_invalid() {
        assert!(base64_decode("!!!!").is_none());
    }

    // ---------- pending 缓存 ----------

    /// 真实签名样本是否可用。
    ///
    /// 优先读环境变量 NOTESBOOK_SIG_SAMPLE，指向一个 `.exe` 路径
    /// （它旁边的 `.exe.sig` 会被一起读）。没设就跳过 ——
    /// CI 上不打包就没有样本，不能因此让整个测试套件红。
    /// 本地发版前应该跑一次，见 docs/RELEASING.md。
    fn sig_sample() -> Option<(PathBuf, PathBuf)> {
        let exe = match std::env::var("NOTESBOOK_SIG_SAMPLE") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
            _ => return None,
        };
        // 设了环境变量就是明确要求「必须用这份样本验签」：路径写错要红，
        // 不能悄悄跳过之后还让流水线报绿。
        assert!(exe.exists(), "NOTESBOOK_SIG_SAMPLE 指向的文件不存在：{}", exe.display());
        let sig = PathBuf::from(format!("{}.sig", exe.display()));
        assert!(sig.exists(), "找不到与样本同名的 .sig：{}", sig.display());
        Some((exe, sig))
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nb_upd_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn pending_roundtrip() {
        let dir = tmp_dir("roundtrip");
        let installer = updates_dir(&dir).join("note-book_0.1.2_x64-setup.exe");
        fs::create_dir_all(updates_dir(&dir)).unwrap();
        fs::write(&installer, vec![0u8; 128]).unwrap();

        let p = PendingUpdate {
            version: "0.1.2".into(),
            installer: installer.display().to_string(),
            size: 128,
            sha256: Some("ab".repeat(32)),
            notes: "修了什么".into(),
            downloaded_at: 1_700_000_000_000,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();

        let got = load_pending(&dir).expect("应能读回");
        assert_eq!(got.version, "0.1.2");
        assert_eq!(got.size, 128);
        assert_eq!(got.notes, "修了什么");
        assert_eq!(got.downloaded_at, 1_700_000_000_000);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_missing_file_is_none() {
        let dir = tmp_dir("missing");
        assert!(load_pending(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_corrupt_json_is_none() {
        let dir = tmp_dir("corrupt");
        fs::create_dir_all(updates_dir(&dir)).unwrap();
        fs::write(pending_path(&dir), b"{{ not json").unwrap();
        // 坏 JSON 不能让应用崩，只能当作「没有更新」
        assert!(load_pending(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_size_mismatch_discards() {
        // 安装包被截断（下载中断/被安全软件改），缓存必须作废，
        // 否则用户点「立即更新」会装上一个坏包
        let dir = tmp_dir("sizemismatch");
        fs::create_dir_all(updates_dir(&dir)).unwrap();
        let installer = updates_dir(&dir).join("x.exe");
        fs::write(&installer, vec![0u8; 10]).unwrap();

        let p = PendingUpdate {
            version: "0.1.2".into(),
            installer: installer.display().to_string(),
            size: 999, // 声称 999，实际只有 10
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();

        assert!(load_pending(&dir).is_none());
        // 并且要顺手把坏记录清掉，不能留着反复失效
        assert!(!pending_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_installer_deleted_discards() {
        let dir = tmp_dir("deleted");
        fs::create_dir_all(updates_dir(&dir)).unwrap();
        let p = PendingUpdate {
            version: "0.1.2".into(),
            installer: updates_dir(&dir).join("gone.exe").display().to_string(),
            size: 10,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();
        assert!(load_pending(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_pending_removes_both() {
        let dir = tmp_dir("clear");
        fs::create_dir_all(updates_dir(&dir)).unwrap();
        let installer = updates_dir(&dir).join("y.exe");
        fs::write(&installer, vec![0u8; 4]).unwrap();
        let p = PendingUpdate {
            version: "0.1.2".into(),
            installer: installer.display().to_string(),
            size: 4,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();

        clear_pending(&dir).unwrap();
        assert!(!pending_path(&dir).exists());
        assert!(!installer.exists(), "安装包也应被删掉，否则占空间");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_old_keeps_only_target() {
        let dir = tmp_dir("prune");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();
        fs::write(ud.join("note-book_0.1.1_x64-setup.exe"), b"old").unwrap();
        fs::write(ud.join("note-book_0.1.2_x64-setup.exe"), b"new").unwrap();
        fs::write(ud.join("note-book_0.1.3_x64-setup.exe"), b"newer").unwrap();
        // 非 exe 一律不动，避免误删 pending.json
        fs::write(ud.join("pending.json"), b"{}").unwrap();

        prune_old(&dir, Some("0.1.2"));

        assert!(!ud.join("note-book_0.1.1_x64-setup.exe").exists());
        assert!(ud.join("note-book_0.1.2_x64-setup.exe").exists());
        assert!(!ud.join("note-book_0.1.3_x64-setup.exe").exists());
        assert!(ud.join("pending.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_old_none_clears_all_exe() {
        let dir = tmp_dir("prune_none");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();
        fs::write(ud.join("a.exe"), b"x").unwrap();
        prune_old(&dir, None);
        assert!(!ud.join("a.exe").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_old_missing_dir_is_noop() {
        // 首次运行还没有 updates 目录，不能 panic
        let dir = tmp_dir("prune_missing");
        prune_old(&dir, Some("0.1.2"));
        let _ = fs::remove_dir_all(&dir);
    }

    /// 崩溃/强杀留下的 `.part` 也要被 prune 清掉；待安装的正式包不能误删。
    #[test]
    fn prune_old_cleans_part_files_and_keeps_target() {
        let dir = tmp_dir("prune_part");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();
        let keep = ud.join(installer_name("0.1.2"));
        let stale_part = ud.join("note-book_0.1.3_x64-setup.exe.123.456.0.part");
        fs::write(&keep, b"keep").unwrap();
        fs::write(&stale_part, b"partial").unwrap();
        fs::write(ud.join("stray.part"), b"partial").unwrap();
        fs::write(ud.join("pending.json"), b"{}").unwrap();

        prune_old(&dir, Some("0.1.2"));

        assert!(keep.exists(), "待安装的正式包必须保留");
        assert!(!stale_part.exists(), "带唯一后缀的残留 .part 必须清理");
        assert!(!ud.join("stray.part").exists(), "任意残留 .part 都应清理");
        assert!(ud.join("pending.json").exists(), "非安装包/临时文件不能误删");
        let _ = fs::remove_dir_all(&dir);
    }

    // ---------- 升级后清理残留缓存 ----------

    /// 造一个「已下载待安装」的现场，返回 (dir, installer 路径)。
    fn seed_pending(dir: &Path, version: &str) -> PathBuf {
        let ud = updates_dir(dir);
        fs::create_dir_all(&ud).unwrap();
        let installer = ud.join(installer_name(version));
        fs::write(&installer, vec![0u8; 64]).unwrap();
        let p = PendingUpdate {
            version: version.into(),
            installer: installer.display().to_string(),
            size: 64,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        save_pending(dir, &p).unwrap();
        installer
    }

    /// 新包提交顺序：先让新 pending 生效，再清旧包和残留 `.part`。
    #[test]
    fn commit_downloaded_switches_pending_then_prunes_old_and_parts() {
        let dir = tmp_dir("commit_ok");
        let old_installer = seed_pending(&dir, "0.1.4");
        let ud = updates_dir(&dir);
        let new_installer = ud.join(installer_name("0.1.5"));
        let new_bytes = b"new-installer";
        fs::write(&new_installer, new_bytes).unwrap();
        let stale_part = ud.join("note-book_0.1.5_x64-setup.exe.999.1.0.part");
        fs::write(&stale_part, b"partial").unwrap();

        let p = PendingUpdate {
            version: "0.1.5".into(),
            installer: new_installer.display().to_string(),
            size: new_bytes.len() as u64,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        let saved = commit_downloaded(&dir, p, "更新说明".into()).unwrap();
        assert_eq!(saved.notes, "更新说明");

        let got = load_pending(&dir).expect("新 pending 应已生效");
        assert_eq!(got.version, "0.1.5");
        assert_eq!(got.notes, "更新说明");
        assert!(new_installer.exists());
        assert!(!old_installer.exists(), "新 pending 提交成功后才清理旧包");
        assert!(!stale_part.exists(), "提交时应顺手清理残留 .part");
        let _ = fs::remove_dir_all(&dir);
    }

    /// save_pending 失败时旧 pending 与旧安装包必须原封不动，否则用户原本
    /// 已就绪、能立即安装的更新会被弄坏（见 commit_downloaded 的注释）。
    #[test]
    fn commit_downloaded_keeps_old_pending_when_save_fails() {
        let dir = tmp_dir("commit_fail");
        let old_installer = seed_pending(&dir, "0.1.4");
        let new_installer = updates_dir(&dir).join(installer_name("0.1.5"));
        let new_bytes = b"new-installer";
        fs::write(&new_installer, new_bytes).unwrap();
        let p = PendingUpdate {
            version: "0.1.5".into(),
            installer: new_installer.display().to_string(),
            size: new_bytes.len() as u64,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        // 把 save_pending 的临时文件路径占成目录，让 fs::write 必然失败。
        fs::create_dir_all(pending_path(&dir).with_extension("json.tmp")).unwrap();

        let err = commit_downloaded(&dir, p, "notes".into()).unwrap_err();
        assert!(!err.to_string().is_empty());
        let still = load_pending(&dir).expect("save 失败时旧 pending 必须仍可读");
        assert_eq!(still.version, "0.1.4");
        assert!(old_installer.exists(), "save 失败时绝不能先删旧安装包");
        assert!(new_installer.exists(), "新包留待启动清理，不能在这里误删");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 核心回归：升级到 v0.1.4 后重启，v0.1.4 自己的安装包必须被清掉。
    ///
    /// 这就是用户报的那个现象 —— 装完新版，设置页还写着
    /// 「v0.1.4 已下载 · 待安装」，而运行的正是 v0.1.4。
    /// 根因是 install() 启动安装器后进程必须退出，没人清缓存。
    #[test]
    fn cleanup_removes_cache_of_current_version() {
        let dir = tmp_dir("stale_same");
        let installer = seed_pending(&dir, "0.1.4");

        // 当前版本 = 缓存版本 → 已经装上了，必须清
        let cleaned = cleanup_stale_pending(&dir, "0.1.4");
        assert!(cleaned, "同版本缓存应被清掉");
        assert!(!pending_path(&dir).exists(), "pending.json 应删除");
        assert!(!installer.exists(), "安装包应删除，否则白占 2.6MB");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 缓存版本比当前版本还旧，同样是垃圾（下载后又没装成、或手动降级）。
    #[test]
    fn cleanup_removes_older_cache() {
        let dir = tmp_dir("stale_old");
        let installer = seed_pending(&dir, "0.1.2");

        let cleaned = cleanup_stale_pending(&dir, "0.1.4");
        assert!(cleaned);
        assert!(!installer.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 反过来：缓存确实比当前版本新，那是「下了还没装」的正常状态，
    /// **绝对不能清** —— 清了用户就得重下一遍 2.6MB。
    /// 这条守的是修复不能矫枉过正。
    #[test]
    fn cleanup_keeps_newer_pending() {
        let dir = tmp_dir("stale_newer");
        let installer = seed_pending(&dir, "0.1.5");

        let cleaned = cleanup_stale_pending(&dir, "0.1.4");
        assert!(!cleaned, "更新的缓存不该被清");
        assert!(pending_path(&dir).exists());
        assert!(installer.exists());
        assert_eq!(load_pending(&dir).unwrap().version, "0.1.5");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 没有 pending.json 但 updates/ 下躺着孤儿 exe（pending 丢了、
    /// 或上次清理只删了 json），也该顺手扫掉。
    #[test]
    fn cleanup_removes_orphan_installers() {
        let dir = tmp_dir("stale_orphan");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();
        let orphan = ud.join(installer_name("0.1.3"));
        fs::write(&orphan, vec![0u8; 32]).unwrap();

        let cleaned = cleanup_stale_pending(&dir, "0.1.4");
        assert!(!cleaned, "没有 pending 不算清过记录");
        assert!(!orphan.exists(), "孤儿安装包应被扫掉");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 有待装的新版本时，只清「除它以外」的旧包。
    ///
    /// 这条覆盖 v0.7.0 的行为变更：原来这条路径**完全不清**，
    /// 连着跳过几个版本安装就会堆下好几个 2.6MB 的 exe，而没人会去手动清。
    /// 注意别修过头 —— 清掉待装的那个等于让用户重下一遍。
    #[test]
    fn cleanup_keeps_newer_pending_but_prunes_others() {
        let dir = tmp_dir("stale_mixed");
        let keep = seed_pending(&dir, "0.1.5");
        let old = updates_dir(&dir).join(installer_name("0.1.3"));
        fs::write(&old, vec![0u8; 32]).unwrap();

        let cleaned = cleanup_stale_pending(&dir, "0.1.4");
        assert!(!cleaned, "有待装新版不算清过记录");
        assert!(keep.exists(), "待装的那个不能删");
        assert!(!old.exists(), "其他旧包该清掉");
        assert_eq!(load_pending(&dir).unwrap().version, "0.1.5");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 没走到 commit 的临时文件必须被删掉。
    ///
    /// 守的是「失败不留半成品」这个承诺 —— 现在它由 Drop 保证，
    /// 而不再依赖每个失败分支记得写 `remove_file`。
    #[test]
    fn part_guard_removes_file_unless_committed() {
        let dir = tmp_dir("part_guard");
        fs::create_dir_all(&dir).unwrap();

        let tmp = dir.join("x.part");
        fs::write(&tmp, b"partial").unwrap();
        {
            // 模拟「校验失败提前 return」：guard 随作用域结束析构
            let _g = PartGuard::new(tmp.clone());
        }
        assert!(!tmp.exists(), "未 commit 的临时文件必须被删掉");

        fs::write(&tmp, b"done").unwrap();
        let dest = dir.join("x.exe");
        PartGuard::new(tmp.clone()).commit(&dest).unwrap();
        assert!(dest.exists(), "commit 之后应转正");
        assert!(!tmp.exists(), "转正后不该留下 .part");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 每次下载的 `.part` 必须唯一，且仍以 `.part` 结尾（供 prune 识别）。
    #[test]
    fn unique_part_paths_do_not_collide_and_end_with_part() {
        let dir = PathBuf::from("updates");
        let a = unique_part_path(&dir, "0.1.2");
        let b = unique_part_path(&dir, "0.1.2");
        assert_ne!(a, b, "同一版本连续下载不能复用同一个临时文件");
        assert_eq!(b.extension().and_then(|e| e.to_str()), Some("part"));
        let name = a.file_name().unwrap().to_string_lossy().to_string();
        assert!(
            name.starts_with("note-book_0.1.2_x64-setup.exe."),
            "文件名应保留安装包名便于排查，实际：{name}"
        );
    }

    /// 更新忙标记只允许一个持有者；任何退出路径（Drop / panic 展开）都要释放。
    #[test]
    fn update_busy_guard_is_single_flight_and_releases_on_drop_or_panic() {
        let flag = AtomicBool::new(false);
        let first = UpdateBusyGuard::try_acquire(&flag).expect("首个应拿到");
        assert!(flag.load(Ordering::SeqCst));
        assert!(UpdateBusyGuard::try_acquire(&flag).is_none(), "忙时不能重入");
        assert!(flag.load(Ordering::SeqCst), "失败的抢锁不能清掉别人的标记");
        drop(first);
        assert!(!flag.load(Ordering::SeqCst), "Drop 后必须释放");

        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = UpdateBusyGuard::try_acquire(&flag).expect("应能再次拿到");
            panic!("模拟下载中途失败");
        }));
        assert!(panicked.is_err());
        assert!(!flag.load(Ordering::SeqCst), "panic 后标志不能卡在 true");

        let again = UpdateBusyGuard::try_acquire(&flag).expect("释放后应能再次获取");
        assert!(flag.load(Ordering::SeqCst));
        drop(again);
        assert!(!flag.load(Ordering::SeqCst));
    }

    /// 可重试判定不许读错误文案。
    ///
    /// 原来是 `err.to_string().contains("网络")`，改一句用户可见文案
    /// 就会静默失去重试能力 —— 不报错、不失败，只是不再重试。
    #[test]
    fn classify_retryable_does_not_depend_on_wording() {
        // 5xx 是服务端临时故障，值得再来一次
        assert!(classify_http_err(ureq::Error::StatusCode(500), "x").retryable);
        assert!(classify_http_err(ureq::Error::StatusCode(503), "x").retryable);
        // 4xx 重试同一个请求不会变好
        assert!(!classify_http_err(ureq::Error::StatusCode(404), "x").retryable);
        assert!(!classify_http_err(ureq::Error::StatusCode(403), "x").retryable);
        assert!(!classify_http_err(ureq::Error::StatusCode(429), "x").retryable);
    }

    /// 空目录 / 目录不存在都不能 panic，这只是启动时的一次尽力而为。
    #[test]
    fn cleanup_on_empty_dir_is_noop() {
        let dir = tmp_dir("stale_empty");
        assert!(!cleanup_stale_pending(&dir, "0.1.4"));
        // 目录整个不存在的极端情况
        let missing = dir.join("nope");
        assert!(!cleanup_stale_pending(&missing, "0.1.4"));
        let _ = fs::remove_dir_all(&dir);
    }

    // ---------- 安装参数 ----------

    /// `/R` **不能在**参数里，自动重启归安装器管。
    ///
    /// 这条测试守的是一个反直觉的取舍：加 `/R` 看着更「完整」，
    /// 但 `/R` 由调用方（旧版本）决定，会把重启能力锁在「下一版才生效」的死循环里。
    /// 真要加回来，必须同时确认 hooks.nsh 里没有重复拉起。
    #[test]
    fn installer_args_leaves_restart_to_installer() {
        let args = installer_args();
        assert!(
            !args.contains(&"/R"),
            "自动重启已交给 hooks.nsh 的 NSIS_HOOK_POSTINSTALL，\
             再加 /R 会拉起两个进程：{args:?}"
        );
    }

    /// 静默 + 更新模式也不能丢，否则会弹出安装向导、
    /// 或者走「全新安装」分支把用户数据目录清掉。
    #[test]
    fn installer_args_keeps_silent_and_update() {
        let args = installer_args();
        assert!(args.contains(&"/S"), "缺 /S 会弹安装向导");
        assert!(args.contains(&"/UPDATE"), "缺 /UPDATE 会按全新安装处理，可能清数据");
    }

    /// 不需要被动模式（那会显示进度条窗口）和 /ARGS（没有要转发的参数）。
    #[test]
    fn installer_args_has_no_extra_flags() {
        let args = installer_args();
        assert_eq!(args.len(), 2, "参数个数变了要重新确认每个的作用：{args:?}");
        assert!(!args.contains(&"/P"), "/P 会显示进度条窗口");
        assert!(!args.contains(&"/ARGS"), "/ARGS 需要跟值，这里没有");
    }

    // ---------- 安装器存活判定 ----------

    /// 进程还在跑时必须判 true —— 否则正常更新会被误拦，用户卡在旧版本。
    #[test]
    fn installer_alive_when_still_running() {
        assert_eq!(installer_exit_state(Ok(None)), Some(true));
    }

    /// 已经退出必须判 false —— 这是识别「被安全软件干掉」的唯一依据。
    #[test]
    fn installer_dead_when_already_exited() {
        // 构造一个真的退出码，比手搓 ExitStatus 可靠（后者在 std 里没有公开构造器）。
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit", "3"])
            .spawn()
            .expect("能起一个 cmd");
        let status = child.wait().expect("能拿到退出码");
        assert_eq!(installer_exit_state(Ok(Some(status))), Some(false));
    }

    /// 探不到状态时返回 None，而不是 false。
    ///
    /// 方向不能错：误判「活着」只是走回原来的退出逻辑（更新可能失败，
    /// 但至少没把人卡住）；误判「死了」会让一个本来能装成的更新被拦下，
    /// 还把用户支去安全软件里翻一遍。
    #[test]
    fn installer_unknown_when_try_wait_fails() {
        let err = std::io::Error::from(std::io::ErrorKind::Other);
        assert_eq!(installer_exit_state(Err(err)), None);
    }

    /// 安装包不存在时要报可读的错，而不是 panic 或静默成功。
    #[test]
    fn install_missing_installer_reports_error() {        let p = PendingUpdate {
            version: "0.1.9".into(),
            installer: std::env::temp_dir()
                .join("nb_no_such_installer_xyz.exe")
                .display()
                .to_string(),
            size: 1,
            sha256: None,
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        let err = install(&p).unwrap_err();
        assert!(
            err.to_string().contains("安装包已不存在"),
            "错误文案应说清是包没了，实际：{err}"
        );
    }

    /// 哈希不符时必须在启动安装器**之前**就拒绝。
    ///
    /// 注意这里造的是一个真实存在的 exe 路径但内容对不上哈希；
    /// 若校验被跳过，就会真的去 spawn 这个文件（虽然是假的文本，
    /// 启动会失败但不会造成危害）。校验先行是这条的用意。
    #[test]
    fn install_rejects_hash_mismatch_before_spawning() {
        let dir = tmp_dir("install_hash");
        let exe = dir.join("fake-setup.exe");
        fs::write(&exe, b"not really an installer").unwrap();
        let p = PendingUpdate {
            version: "0.1.9".into(),
            installer: exe.display().to_string(),
            size: b"not really an installer".len() as u64,
            sha256: Some("00".repeat(32)),
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        let err = install(&p).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("校验") || msg.contains("SHA") || msg.contains("不一致"),
            "应按哈希不符拒绝，实际：{msg}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// 安装前重验签名：本地 pending.json 没有签名记录时不能直接启动安装器。
    #[test]
    fn install_rejects_missing_signature_before_spawning() {
        let dir = tmp_dir("install_sig");
        let exe = dir.join("fake-setup.exe");
        fs::write(&exe, b"pretend installer bytes").unwrap();
        let sha = sha256_file(&exe).unwrap();
        let p = PendingUpdate {
            version: "0.1.9".into(),
            installer: exe.display().to_string(),
            size: b"pretend installer bytes".len() as u64,
            sha256: Some(sha),
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        let err = install(&p).unwrap_err();
        assert!(err.to_string().contains("缺少签名"), "实际：{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 读随 crate 编译进来的 NSIS 钩子文件。
    ///
    /// 用 `include_str!` 而不是运行时读磁盘：钩子文件本身不参与编译，
    /// 这样 CI 上跑一次 `cargo test` 就能发现它被删了或改坏了。
    fn hooks_nsh() -> &'static str {
        include_str!("../../windows/hooks.nsh")
    }

    /// 自动重启的逻辑必须真的在钩子里，否则「装完自己回来」又没了。
    ///
    /// 这条的存在理由有点特别：重启从 Rust 挪到了 NSIS 脚本里，
    /// Rust 侧的测试再也覆盖不到运行时行为。不在这里钉一下的话，
    /// 把 hooks.nsh 里的 RunAsUser 删掉、或者 tauri.conf.json 里
    /// 忘了配 installerHooks，所有测试仍然全绿 —— 而功能已经没了。
    #[test]
    fn hook_relaunches_after_install() {
        let s = hooks_nsh();
        assert!(
            s.contains("NSIS_HOOK_POSTINSTALL"),
            "钩子宏名必须叫 NSIS_HOOK_POSTINSTALL，Tauri 只认这个名字"
        );
        assert!(
            s.contains("nsis_tauri_utils::RunAsUser"),
            "钩子里没有 RunAsUser，装完不会重启"
        );
        assert!(
            s.contains("${MAINBINARYNAME}.exe"),
            "拉起的必须是安装后的主程序，别硬编码文件名"
        );
    }

    /// 卸载器默认只删 \${BUNDLEID}（WebView2 缓存）；真实数据在
    /// %LOCALAPPDATA%\\NotesBook。这个钩子必须只在勾选删除数据且非更新时
    /// 执行，否则要么用户以为删干净了、要么更新把便笺删了。
    #[test]
    fn hook_deletes_real_data_dir_only_when_requested() {
        let s = hooks_nsh();
        assert!(s.contains("NSIS_HOOK_POSTUNINSTALL"), "卸载钩子宏名必须对" );
        assert!(s.contains("$DeleteAppDataCheckboxState = 1"), "没判断勾选项");
        assert!(s.contains("$UpdateMode <> 1"), "升级时也会删数据");
        assert!(s.contains(r"$LOCALAPPDATA\NotesBook"), "删的不是 NotesBook 数据目录");
    }

    /// 钩子只在「没有完成页可点」的通道里重启。
    ///
    /// 图形向导自带「运行应用」勾选框，我们再拉一次就是两个进程。
    /// `installer_args()` 传的是 `/S`，所以正常更新一定走这个分支。
    #[test]
    fn hook_only_relaunches_for_silent_or_passive() {
        let s = hooks_nsh();
        assert!(
            s.contains("$PassiveMode = 1") && s.contains("${Silent}"),
            "缺少通道判断，图形安装时会和「运行应用」勾选框重复拉起"
        );
        // 判断必须在 RunAsUser 之前，否则等于无条件重启
        let cond = s.find("${Silent}").expect("有 Silent 判断");
        let run = s.find("RunAsUser").expect("有 RunAsUser");
        assert!(cond < run, "通道判断必须在 RunAsUser 之前");
    }

    /// tauri.conf.json 要真的把钩子接上。
    ///
    /// 单独写这条，是因为「文件写好了但没配置」在本项目反复出现
    /// （回收站清理、更新缓存清理都是这个形状）。
    #[test]
    fn conf_wires_the_installer_hooks() {
        let conf = include_str!("../../tauri.conf.json");
        assert!(
            conf.contains("installerHooks") && conf.contains("hooks.nsh"),
            "tauri.conf.json 没配 nsis.installerHooks，钩子不会被打进安装包"
        );
    }

    /// 真实网络端到端：向公开仓库查最新 release，验证
    /// GitHub API 的返回能被我们的结构体正确解析、资产能被挑出来。
    ///
    /// 不设 NOTESBOOK_NET_TEST=1 时跳过：CI 与离线环境不该依赖外网。
    /// 默认标 ignored，避免把「没跑」记成 passed。手工跑：
    /// `$env:NOTESBOOK_NET_TEST='1'; cargo test check_live_release -- --ignored --nocapture`。
    #[test]
    #[ignore = "需要真实网络；设 NOTESBOOK_NET_TEST=1 后加 --ignored 手工跑"]
    fn check_live_release() {
        if std::env::var("NOTESBOOK_NET_TEST").ok().as_deref() != Some("1") {
            eprintln!("跳过：未设置 NOTESBOOK_NET_TEST=1");
            return;
        }
        let dir = tmp_dir("live");
        // 当前版本故意设成 0.0.1，必然「有更新」，以便走到挑资产那条分支
        let r = match check("0.0.1", &dir) {
            Ok(r) => r,
            Err(e) => {
                // 网络是外部共同因素，不该让测试随机变红。
                // 但要明确打印出来 —— 静默跳过会让人误以为验过了。
                eprintln!("跳过：网络不可用（{e}）");
                let _ = fs::remove_dir_all(&dir);
                return;
            }
        };
        assert!(r.available, "0.0.1 应该被视为有更新");
        assert!(!r.latest.is_empty());
        assert!(!r.url.is_empty(), "必须挑出安装包 URL");
        assert!(r.size > 0, "安装包大小应大于 0");
        assert!(r.url.ends_with(".exe"), "URL 应指向 exe：{}", r.url);
        eprintln!(
            "实时检查：latest={} size={} sha={:?} notes={} 字符",
            r.latest, r.size, r.sha256, r.notes.chars().count()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// 真实下载全链路：HTTP 下载 → 大小校验 → SHA256 → 解出 .sig 文本。
    ///
    /// 前面每条测试都只验证了自己那一段，这条把它们串起来跑一遍真实网络。
    /// 注意这里不调 `verify_signature`：现有已发布的 v0.1.1 没有 .sig
    /// （签名是这次才接的），所以跳过签名那一步，只验证到「拿到签名文本」。
    /// 签名的真实性由 verify_real_* 两条用本地打包产物覆盖。
    /// 默认标 ignored；手工跑：设 NOTESBOOK_NET_TEST=1 后加 --ignored。
    #[test]
    #[ignore = "需要真实网络；设 NOTESBOOK_NET_TEST=1 后加 --ignored 手工跑"]
    fn download_live_installer() {
        if std::env::var("NOTESBOOK_NET_TEST").ok().as_deref() != Some("1") {
            eprintln!("跳过：未设置 NOTESBOOK_NET_TEST=1");
            return;
        }
        let dir = tmp_dir("dl");
        let r = match check("0.0.1", &dir) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("跳过：网络不可用（{e}）");
                let _ = fs::remove_dir_all(&dir);
                return;
            }
        };

        let mut last = 0u64;
        let p = download(
            &r.latest,
            &r.url,
            r.size,
            r.sha256.as_deref(),
            &dir,
            // 公钥这里给一个格式正确但必然不匹配的，用于确认签名校验真的会拒绝
            "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEIxQjkwOEZBRjVGMENCMkIKUldRcnkvRDErZ2k1c2NnU1Bpby9mOENDSDBGNWI2MWdobHQ0SHUwcVZxRnhYV0NWRVFsQjNNRy8K",
            |pr| {
                assert!(pr.downloaded >= last, "进度不能倒退");
                last = pr.downloaded;
            },
        );
        // 已发布的 v0.1.1 没有 .sig，所以预期是「签名获取失败」而不是成功。
        // 关键验证：文件确实下下来了（大小对、哈希过），失败只发生在签名那一步。
        match p {
            Ok(_) => eprintln!("意外成功（该版本居然有 .sig）"),
            Err(e) => {
                let msg = e.to_string();
                // 网络抖动导致的失败不算逻辑问题，跳过；
                // 但「下载成功却哈希不符」这类必须让测试红。
                let network_issue = msg.contains("网络")
                    || msg.contains("超时")
                    || msg.contains("TLS")
                    || msg.contains("连接");
                if network_issue {
                    eprintln!("跳过：下载阶段网络不可用（{msg}）");
                    let _ = fs::remove_dir_all(&dir);
                    return;
                }
                eprintln!("预期内的签名缺失：{msg}");
                assert!(
                    msg.contains("签名") || msg.contains("获取"),
                    "失败原因应是签名缺失，而不是哈希不符：{msg}"
                );
            }
        }
        assert!(last > 0, "必须真的收到了数据");
        eprintln!("已下载 {last} 字节，SHA256 与大小校验通过");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 真实签名验证：用本地打出来的包 + 它的 .sig + 内置公钥，
    /// 走一遍完整校验链。这是「签名能用」这件事唯一的硬证据 ——
    /// 前面所有测试都只验证了自己的逻辑，没验证过 tauri 产出的格式
    /// 能否被这个库正确接受。两者格式一旦不兼容，线上表现是
    /// 「所有用户都装不上更新」，而单测全绿。
    ///
    /// 默认标 ignored：正常 `cargo test` 会把它算作 ignored，而不是假 passed。
    /// 发布流水线打包后设 `NOTESBOOK_SIG_SAMPLE=<安装包 exe 路径>` 并加 `--ignored` 真跑。
    /// 手工复现：`$env:NOTESBOOK_SIG_SAMPLE = '<exe路径>'; cargo test verify_real_ -- --ignored --nocapture`。
    ///
    /// 这条注释原先挂在 `// ---------- 安装参数 ----------` 上方，下面并没有
    /// 对应的测试 —— 真正的实现在这里，中间隔了 280 行。clippy 报「doc comment
    /// 后有空行」正是在指这件事：文档注释悬空挂在了下一个无关的 item 上。
    #[test]
    #[ignore = "需要打包产物；设 NOTESBOOK_SIG_SAMPLE 后加 --ignored 跑"]
    fn verify_real_tauri_signature() {
        let Some((exe, sigf)) = sig_sample() else {
            eprintln!("跳过：未提供 NOTESBOOK_SIG_SAMPLE（先在本地 tauri build 并指向产物）");
            return;
        };
        let sig = fs::read_to_string(sigf).unwrap();
        verify_signature(&exe, &sig, crate::commands::UPDATE_PUBKEY).expect("真实签名必须通过");
    }

    /// 同一份文件改一个字节，签名必须失败。
    /// 这条守的是「签名真的在校验内容，而不是只看格式对不对」。
    #[test]
    #[ignore = "需要打包产物；设 NOTESBOOK_SIG_SAMPLE 后加 --ignored 跑"]
    fn verify_real_signature_rejects_tampered() {
        let Some((src, sigf)) = sig_sample() else {
            eprintln!("跳过：未提供 NOTESBOOK_SIG_SAMPLE");
            return;
        };
        let dir = tmp_dir("tamper");
        let copy = dir.join("t.exe");
        let mut data = fs::read(src).unwrap();
        // 改最后一个字节：故意避开文件头，确保是「内容变了」而不是「格式坏了」
        let n = data.len();
        data[n - 1] ^= 0xff;
        fs::write(&copy, &data).unwrap();

        let sig = fs::read_to_string(sigf).unwrap();
        let e = verify_signature(&copy, &sig, crate::commands::UPDATE_PUBKEY).unwrap_err();
        assert!(e.to_string().contains("签名校验未通过"), "实际：{e}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 信任根有两处副本：编译期常量（客户端真正用来验签的值）和 tauri.conf.json
    /// 里的 updater.pubkey（打包/生态工具读取的值）。两处不一致时，官方工具链
    /// 可能正常而自定义更新器全拒，所以用一条默认运行的测试把它们钉在一起。
    #[test]
    fn conf_pubkey_matches_embedded_root() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let from_conf = conf["plugins"]["updater"]["pubkey"]
            .as_str()
            .expect("tauri.conf.json 缺少 plugins.updater.pubkey");
        assert_eq!(
            from_conf,
            crate::commands::UPDATE_PUBKEY,
            "tauri.conf.json 与客户端内置的更新公钥不一致；两处必须同时更新"
        );
    }

    /// 下载逻辑的离线验证：把一段字节当成"已下载的文件"，
    /// 走完 大小校验 → SHA256 校验 的全流程。
    ///
    /// 真实下载测试依赖外网，网络抖动时会跳过；这条不依赖任何外部因素，
    /// 能在任何机器上确定性地证明「校验链本身是对的」。
    #[test]
    fn verify_download_chain_offline() {
        let dir = tmp_dir("chain");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();

        // 造一个 256KB 的假安装包（比 64KB 缓冲大，能跨多个读块）
        let payload: Vec<u8> = (0..256 * 1024).map(|i| (i % 251) as u8).collect();
        let path = ud.join("fake-setup.exe");
        fs::write(&path, &payload).unwrap();

        // 1. 哈希正确时通过
        let good = sha256_file(&path).unwrap();
        verify_sha256(&path, Some(&good)).expect("正确哈希应通过");
        verify_sha256(&path, Some(&format!("sha256:{good}"))).expect("带前缀也应通过");

        // 2. 哈希不符时拒绝，且错误信息要说清是校验失败
        let bad = "0".repeat(64);
        let e = verify_sha256(&path, Some(&bad)).unwrap_err();
        assert!(e.to_string().contains("校验失败"), "实际：{e}");

        // 3. 没有参照哈希时放行（老 Release 无 digest），由签名兜底
        verify_sha256(&path, None).expect("无参照应放行");

        // 4. 大小不符的缓存必须失效
        let p = PendingUpdate {
            version: "9.9.9".into(),
            installer: path.display().to_string(),
            size: 999_999, // 故意与真实大小不符
            sha256: Some(good),
            notes: String::new(),
            downloaded_at: 0,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();
        assert!(load_pending(&dir).is_none(), "大小不符的缓存必须被判为无效");

        let _ = fs::remove_dir_all(&dir);
    }

    /// pending 里记录的大小与文件一致时，缓存应可读回。
    /// 与上一条配对：一条证明「坏的要丢」，一条证明「好的要留」。
    #[test]
    fn verify_download_chain_accepts_valid() {
        let dir = tmp_dir("chain_ok");
        let ud = updates_dir(&dir);
        fs::create_dir_all(&ud).unwrap();
        let payload = vec![7u8; 4096];
        let path = ud.join("ok-setup.exe");
        fs::write(&path, &payload).unwrap();
        let h = sha256_file(&path).unwrap();

        let p = PendingUpdate {
            version: "9.9.9".into(),
            installer: path.display().to_string(),
            size: payload.len() as u64,
            sha256: Some(h),
            notes: "n".into(),
            downloaded_at: 1,
            signature: None,
        };
        save_pending(&dir, &p).unwrap();

        let got = load_pending(&dir).expect("有效缓存应能读回");
        assert_eq!(got.size, payload.len() as u64);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn updates_dir_is_under_data_dir() {
        let d = PathBuf::from(r"C:\data");
        assert!(updates_dir(&d).starts_with(&d));
        assert_eq!(updates_dir(&d).file_name().unwrap(), "updates");
    }
}
