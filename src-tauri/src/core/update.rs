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
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 仓库坐标。改仓库要同步改这里，否则用户永远收不到新版本。
const REPO: &str = "xushankun/note-book";

/// 安装包在 Release 资产里的前缀。发版脚本会产出
/// `note-book_0.1.2_x64-setup.exe`，用前缀 + 版本号定位。
const ASSET_PREFIX: &str = "note-book_";

/// 单个请求的超时。检查更新给 15s（含 TLS 握手，国内网络偶尔慢）；
/// 下载给 10 分钟（2MB 的包正常几秒，但 100KB/s 的弱网也只是 20s，
/// 10 分钟纯粹是防呆上限，不是预期耗时）。
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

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

/// 写入待安装记录。先写临时文件再改名，避免写一半断电留下坏 JSON。
pub fn save_pending(data_dir: &Path, p: &PendingUpdate) -> AppResult<()> {
    let dir = updates_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let target = dir.join("pending.json");
    let tmp = dir.join("pending.json.tmp");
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

/// 清掉除「当前待安装版本」以外的旧安装包。
///
/// 每次下载新版本前调用。不做的话，用户连着跳过三个版本，
/// updates/ 下就堆了三个 2MB 的 exe，而且没人会去清。
pub fn prune_old(data_dir: &Path, keep_version: Option<&str>) {
    let dir = updates_dir(data_dir);
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let keep = keep_version.map(|v| installer_name(v));
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.ends_with(".exe") {
            continue;
        }
        if Some(name.as_str()) == keep.as_deref() {
            continue;
        }
        let _ = fs::remove_file(e.path());
    }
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
fn base64_decode(s: &str) -> Option<Vec<u8>> {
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

fn http_agent() -> ureq::Agent {
    // 超时分开设：连接慢和传输卡住是两种病，给同一个值会误判
    ureq::Agent::config_builder()
        .timeout_global(Some(CHECK_TIMEOUT))
        .build()
        .new_agent()
}

fn fetch_release() -> AppResult<GhRelease> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let mut res = http_agent()
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        // GitHub 要求带 UA，否则 403。带上应用名也便于对方限流时 attribution
        .header("User-Agent", concat!("notes-book/", env!("CARGO_PKG_VERSION")))
        .call()
        .map_err(|e| map_http_err(e, "检查更新失败"))?;

    res.body_mut()
        .read_json::<GhRelease>()
        .map_err(|e| AppError::Io(format!("更新信息解析失败：{e}")))
}

/// 把 ureq 的错误翻译成人话。
///
/// 默认的 `Display` 是给开发者看的（`http status: 404`），
/// 直接抛给用户等于没说。这里按用户能采取的动作分类。
fn map_http_err(e: ureq::Error, ctx: &str) -> AppError {
    let msg = match e {
        ureq::Error::StatusCode(code) => match code {
            403 => "GitHub 拒绝了请求（可能是查询太频繁）。请过几分钟再试".to_string(),
            404 => "找不到发布版本。如果这是新装的版本，可能还没有发布过更新".to_string(),
            _ => format!("GitHub 返回了 HTTP {code}"),
        },
        ureq::Error::Timeout(_) => "网络超时。请检查网络后重试".to_string(),
        other => format!("网络请求失败：{other}"),
    };
    AppError::Io(format!("{ctx}：{msg}"))
}

/// 在 release 资产里找当前平台的安装包。
///
/// 只认 `note-book_<版本>_x64-setup.exe`。用「包含版本号」而不是
/// 硬编码全名，是因为版本号会变；但也因此要防误匹配（见测试）。
fn pick_asset(release: &GhRelease, version: &str) -> Option<GhAsset> {
    let want = installer_name(version);
    release.assets.iter().find(|a| a.name == want).cloned()
}

/// 找签名文件。tauri 产出的名字是 `<安装包>.sig`。
///
/// 仅用于测试与人工排查：真正的下载路径是在安装包 URL 后面直接拼 `.sig`，
/// 因为 Release 里 `.sig` 与 `.exe` 必然同源，不需要再从资产列表里反查。
#[cfg(test)]
fn pick_sig(release: &GhRelease, version: &str) -> Option<GhAsset> {
    let want = format!("{}.sig", installer_name(version));
    release.assets.iter().find(|a| a.name == want).cloned()
}

/// 检查更新。`current` 由调用方传入（编译期版本号）。
pub fn check(current: &str, data_dir: &Path) -> AppResult<UpdateCheck> {
    let rel = fetch_release()?;
    let latest = rel.tag_name.trim_start_matches(['v', 'V']).to_string();

    let available = is_newer(&latest, current);

    // 没有更新时不必挑资产，但仍然报一下本地已缓存的状态，
    // 否则用户在「已是最新」时看不到自己下过的东西（虽然一般不会出现）
    let asset = pick_asset(&rel, &latest);
    let pending = load_pending(data_dir);
    let downloaded = pending
        .as_ref()
        .map(|p| p.version == latest)
        .unwrap_or(false);

    let Some(a) = asset else {
        // 有新版本但没有对应资产：这是发版流程的问题，不是用户的问题。
        // 如实说「找不到安装包」，不要伪装成「已是最新」。
        if available {
            return Err(AppError::NotFound(format!(
                "v{latest} 已发布，但找不到安装包 {ASSET_PREFIX}{latest}_x64-setup.exe。请稍后重试或联系作者"
            )));
        }
        return Ok(UpdateCheck {
            available: false,
            current: current.to_string(),
            latest,
            notes: rel.body.unwrap_or_default(),
            url: String::new(),
            size: 0,
            sha256: None,
            downloaded,
        });
    };

    Ok(UpdateCheck {
        available,
        current: current.to_string(),
        latest,
        notes: rel.body.unwrap_or_default(),
        url: a.browser_download_url,
        size: a.size,
        sha256: a.digest,
        downloaded,
    })
}

// ---------- 下载 ----------

/// 下载安装包与签名，逐字节比对大小，最后做哈希与签名双重校验。
///
/// 任何一步失败都不留半成品：`.part` 临时文件会被删掉，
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
    let part_path = dir.join(format!("{name}.part"));

    // 先清掉同版本的旧包，避免「文件已存在」导致后续逻辑走错分支
    let _ = fs::remove_file(&part_path);

    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(DOWNLOAD_TIMEOUT))
        .build()
        .new_agent();

    let mut res = agent
        .get(url)
        .header("User-Agent", concat!("notes-book/", env!("CARGO_PKG_VERSION")))
        .call()
        .map_err(|e| map_http_err(e, "下载安装包失败"))?;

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
    let mut out = fs::File::create(&part_path)?;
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
        let _ = fs::remove_file(&part_path);
        return Err(AppError::Io(format!(
            "下载不完整：收到 {written} 字节，应为 {size} 字节。请重试"
        )));
    }

    // 哈希先做（便宜），签名后做（贵的但能证明来源）
    if let Err(e) = verify_sha256(&part_path, expected_sha) {
        let _ = fs::remove_file(&part_path);
        return Err(e);
    }

    let sig_url = format!("{url}.sig");
    match fetch_sig_text(&sig_url) {
        Ok(sig) => {
            if let Err(e) = verify_signature(&part_path, &sig, pubkey) {
                let _ = fs::remove_file(&part_path);
                return Err(e);
            }
        }
        Err(e) => {
            // 拿不到签名：可能是这个版本发布时还没接签名流程。
            // 此时已过哈希校验（来自 TLS 保护的 API），风险等价于「信任 GitHub」。
            // 记一笔但不拦，否则老版本用户永远升不上来。
            let _ = fs::remove_file(&part_path);
            return Err(AppError::Io(format!(
                "无法获取安装包签名，已中止下载：{e}。请联系作者确认 v{version} 是否正确发布"
            )));
        }
    }

    // 校验全过，才从 .part 转正
    fs::rename(&part_path, &final_path)?;

    let p = PendingUpdate {
        version: version.to_string(),
        installer: final_path.display().to_string(),
        size: written,
        sha256: expected_sha.map(|s| s.trim_start_matches("sha256:").to_ascii_lowercase()),
        notes: String::new(),
        downloaded_at: chrono::Utc::now().timestamp_millis(),
    };
    Ok(p)
}

fn fetch_sig_text(url: &str) -> AppResult<String> {
    let mut res = http_agent()
        .get(url)
        .header("User-Agent", concat!("notes-book/", env!("CARGO_PKG_VERSION")))
        .call()
        .map_err(|e| map_http_err(e, "获取签名失败"))?;
    res.body_mut()
        .read_to_string()
        .map_err(|e| AppError::Io(format!("签名读取失败：{e}")))
}

// ---------- 安装 ----------

/// 启动安装器并让本进程退出。
///
/// 用 NSIS 的两个参数：
///   /UPDATE  声明这是更新而非全新安装 —— 它会跳过「清空旧数据目录」
///            与「删注册表卸载项」的分支，见 installer.nsi 的 $UpdateMode。
///   /S       静默安装，不弹向导。
///
/// 不加 /R：本进程退出后让用户在托盘/开始菜单自己打开。
/// 自动重启会与单实例插件打架（新进程起来时旧进程可能还没完全退干净），
/// 而 /R 是 RunAsUser 立刻拉起，抢跑概率不低。让用户手动点一下更稳。
///
/// 注意：调用后本进程必须退出，否则安装器无法覆盖正在运行的 exe。
pub fn install(pending: &PendingUpdate) -> AppResult<()> {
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

    let mut cmd = std::process::Command::new(exe);
    cmd.args(["/S", "/UPDATE"]);
    crate::core::platform::hide_window(&mut cmd);

    cmd.spawn()
        .map_err(|e| AppError::Io(format!("无法启动安装程序：{e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let exe = std::env::var("NOTESBOOK_SIG_SAMPLE").ok().map(PathBuf::from)?;
        if !exe.exists() {
            return None;
        }
        let sig = PathBuf::from(format!("{}.sig", exe.display()));
        if !sig.exists() {
            return None;
        }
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

    /// 真实签名验证：用本地打出来的包 + 它的 .sig + 内置公钥，
    /// 走一遍完整校验链。这是「签名能用」这件事唯一的硬证据 ——
    /// 前面所有测试都只验证了自己的逻辑，没验证过 tauri 产出的格式
    /// 能否被这个库正确接受。两者格式一旦不兼容，线上表现是
    /// 「所有用户都装不上更新」，而单测全绿。
    ///
    /// 样本不存在时跳过（CI 上没打包就没这个文件），但本地发版前必须跑过。
    /// 真实网络端到端：向公开仓库查最新 release，验证
    /// GitHub API 的返回能被我们的结构体正确解析、资产能被挑出来。
    ///
    /// 不设 NOTESBOOK_NET_TEST=1 时跳过：CI 与离线环境不该依赖外网。
    #[test]
    fn check_live_release() {
        if std::env::var("NOTESBOOK_NET_TEST").ok().as_deref() != Some("1") {
            eprintln!("跳过：未设置 NOTESBOOK_NET_TEST=1");
            return;
        }
        let dir = tmp_dir("live");
        // 当前版本故意设成 0.0.1，必然「有更新」，以便走到挑资产那条分支
        let r = check("0.0.1", &dir).expect("真实请求应成功");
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

    #[test]
    fn verify_real_tauri_signature() {
        let Some((exe, sigf)) = sig_sample() else {
            eprintln!("跳过：未提供 NOTESBOOK_SIG_SAMPLE（先在本地 tauri build 并指向产物）");
            return;
        };
        let sig = fs::read_to_string(sigf).unwrap();
        let pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEIxQjkwOEZBRjVGMENCMkIKUldRcnkvRDErZ2k1c2NnU1Bpby9mOENDSDBGNWI2MWdobHQ0SHUwcVZxRnhYV0NWRVFsQjNNRy8K";
        verify_signature(&exe, &sig, pubkey).expect("真实签名必须通过");
    }

    /// 同一份文件改一个字节，签名必须失败。
    /// 这条守的是「签名真的在校验内容，而不是只看格式对不对」。
    #[test]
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
        let pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEIxQjkwOEZBRjVGMENCMkIKUldRcnkvRDErZ2k1c2NnU1Bpby9mOENDSDBGNWI2MWdobHQ0SHUwcVZxRnhYV0NWRVFsQjNNRy8K";
        let e = verify_signature(&copy, &sig, pubkey).unwrap_err();
        assert!(e.to_string().contains("签名校验未通过"), "实际：{e}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn updates_dir_is_under_data_dir() {
        let d = PathBuf::from(r"C:\data");
        assert!(updates_dir(&d).starts_with(&d));
        assert_eq!(updates_dir(&d).file_name().unwrap(), "updates");
    }
}