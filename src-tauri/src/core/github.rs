//! GitHub OAuth Device Flow 与 REST 客户端。
//!
//! 所有网络请求都在 Rust 侧：前端 CSP 的 connect-src 不用放开，token 也不经过 WebView。
//! 这里只负责「发请求 + 解析 + 分类错误」，合并与落库在 core::sync。

use std::fmt;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::model::{GithubUser, RepoRef};

pub const API_BASE: &str = "https://api.github.com";
pub const OAUTH_BASE: &str = "https://github.com";
const UA: &str = concat!("notes-book/", env!("CARGO_PKG_VERSION"));

/// 单次 GitHub HTTP 响应读取上限（有界）。
///
/// 同步文件单文件上限 12MiB（见 `core::sync::MAX_SYNC_JSON_BYTES`），Git blob 读取又以
/// base64 返回（约膨胀 4/3，再加 JSON 外壳与 GitHub 的换行），约 17MiB。这里放到 24MiB：
/// 既给旧版本已经推送的「略超 12MiB」文件留出读取余量，也防止异常/恶意响应吃光内存。
/// 上限任意调小前都要重新核对这个 4/3 关系，否则会重新出现「能推上去但拉不下来」。
pub const MAX_RESPONSE_BYTES: usize = 24 * 1024 * 1024;
/// Git blob 解码后的文本上限。24MiB 响应按 base64 解码最多约 18MiB，与响应上限对齐，
/// 兜底阻止伪造的超大 `content` 字段（或测试传输层）绕过 `MAX_RESPONSE_BYTES`。
pub const MAX_BLOB_TEXT_BYTES: usize = 18 * 1024 * 1024;

// 编译期守住常量关系：同步上限经 base64 膨胀 + JSON 外壳/换行后必须仍落在读取上限内，
// 且读取上限本身有界。改大任一上限时如果忘了同步调整另一个，这里会直接编译失败。
const _: () = assert!(MAX_BLOB_TEXT_BYTES < MAX_RESPONSE_BYTES);
const _: () = assert!(MAX_RESPONSE_BYTES <= 32 * 1024 * 1024);
const _: () = assert!(
    (crate::core::sync::MAX_SYNC_JSON_BYTES / 3 + 1) * 4
        + crate::core::sync::MAX_SYNC_JSON_BYTES / 50
        + 64 * 1024
        < MAX_RESPONSE_BYTES
);

/// 环境变量覆盖 client_id。部署/调试时不必改源码。
pub const CLIENT_ID_ENV: &str = "NOTES_BOOK_GITHUB_CLIENT_ID";
/// 内置 OAuth App client_id（便笺自己的 GitHub OAuth App，已勾选 Enable Device Flow）。
///
/// client_id 不是密钥，可以随安装包分发；所有用户共用这个应用、各自登录自己的
/// GitHub 账号，数据只写进各自绑定的私有仓库。环境变量 `NOTES_BOOK_GITHUB_CLIENT_ID`
/// 与设置页填写的值会覆盖它（自建 OAuth App / 调试用）。
pub const BUILTIN_CLIENT_ID: &str = "Ov23liA8UecuUj3z9EbM";

/// client_id 优先级：环境变量 > 用户在设置页填的 > 内置常量。
pub fn resolve_client_id(env: Option<&str>, stored: Option<&str>, builtin: &str) -> Option<String> {
    let pick = |s: Option<&str>| {
        s.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    };
    pick(env).or_else(|| pick(stored)).or_else(|| pick(Some(builtin)))
}

pub fn client_id(stored: Option<&str>) -> Option<String> {
    let env = std::env::var(CLIENT_ID_ENV).ok();
    resolve_client_id(env.as_deref(), stored, BUILTIN_CLIENT_ID)
}

/// 当前构建/环境是否已经自带 client_id（设置页据此决定要不要显示输入框）。
pub fn has_config_client_id() -> bool {
    std::env::var(CLIENT_ID_ENV)
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
        || !BUILTIN_CLIENT_ID.trim().is_empty()
}

// ---------- 传输层 ----------

#[derive(Debug, Clone, PartialEq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub token: Option<String>,
    pub body: Option<String>,
    pub accept: String,
}

/// 一次传输尝试失败的分类。
///
/// 把「网络抖动」和「响应读不出来/本地错误」分开：前者重试可能成功；后者（例如响应
/// 超过 `MAX_RESPONSE_BYTES` 上限、或方法不支持）重试只会白等并得到同样的失败。
#[derive(Debug, Clone, PartialEq)]
pub enum AttemptError {
    Network(String),
    Permanent(String),
}

/// 传输层单次尝试的完整结果：除了响应/错误，还带回重试需要的 `Retry-After` 原始值。
#[derive(Debug, Clone, PartialEq)]
pub struct HttpAttempt {
    pub result: Result<HttpResponse, AttemptError>,
    pub retry_after: Option<String>,
}

pub trait Transport: Send + Sync {
    fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String>;

    /// 发送一次请求并返回重试元数据。默认实现转发给 `send`，兼容现有测试替身与只
    /// 实现 `send` 的传输；`Err(String)` 视作网络错误（GET 最多重试 2 次，有界）。
    fn send_attempt(&self, req: &HttpRequest) -> HttpAttempt {
        HttpAttempt {
            result: self.send(req).map_err(AttemptError::Network),
            retry_after: None,
        }
    }
}

/// 真实网络：ureq（已有 rustls，不依赖系统 OpenSSL），跟随环境变量代理。
pub struct UreqTransport {
    agent: ureq::Agent,
}

impl UreqTransport {
    pub fn new() -> Self {
        Self::with_proxy(ureq::Proxy::try_from_env())
    }

    fn with_proxy(proxy: Option<ureq::Proxy>) -> Self {
        let mut b = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            // 非 2xx 也要拿到响应体：GitHub 的错误原因写在 JSON 的 message 里。
            .http_status_as_error(false);
        if let Some(p) = proxy {
            b = b.proxy(Some(p));
        }
        Self {
            agent: b.build().new_agent(),
        }
    }

    /// 测试用：绕过环境代理直连 127.0.0.1 上的本地桩服务，避免机器上的代理设置干扰单测。
    #[cfg(test)]
    fn direct() -> Self {
        Self::with_proxy(None)
    }
}

impl Default for UreqTransport {
    fn default() -> Self {
        Self::new()
    }
}

fn network_error(e: ureq::Error) -> String {
    match e {
        ureq::Error::Timeout(_) => "连接 GitHub 超时。请确认网络能访问 GitHub：在代理软件（v2rayN / Clash 等）里开启「系统代理」，或设置 HTTPS_PROXY 环境变量后重启应用".to_string(),
        other => {
            let s = other.to_string();
            if s.contains("dns") || s.contains("resolve") {
                "域名解析失败，请检查网络连接或 DNS 设置".to_string()
            } else if s.contains("close_notify") || s.contains("UnexpectedEof") || s.contains("Peer disconnected") {
                "连接被中断（GitHub 提前断开了连接），多半是网络不稳定，重试一次通常就好".to_string()
            } else {
                format!("连接 GitHub 失败：{s}")
            }
        }
    }
}

/// 响应读取失败时给用户能看懂的原因。ureq 的 `BodyExceedsLimit` 默认是英文且只带数字，
/// 直接透出会让用户误以为是网络故障；超限说明仓库里有异常大的文件。
fn describe_response_read_error(e: &ureq::Error) -> String {
    match e {
        ureq::Error::BodyExceedsLimit(limit) => format!(
            "GitHub 响应超过读取上限（{limit} 字节 / {} MiB），已中止读取；请检查同步仓库里是否有异常大的文件",
            MAX_RESPONSE_BYTES / (1024 * 1024)
        ),
        other => format!("读取 GitHub 响应失败：{other}"),
    }
}

impl Transport for UreqTransport {
    fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
        match self.send_attempt(req).result {
            Ok(r) => Ok(r),
            Err(AttemptError::Network(m) | AttemptError::Permanent(m)) => Err(m),
        }
    }

    fn send_attempt(&self, req: &HttpRequest) -> HttpAttempt {
        let auth = req.token.as_ref().map(|t| format!("Bearer {t}"));
        macro_rules! headers {
            ($b:expr) => {{
                let mut b = $b
                    .header("User-Agent", UA)
                    .header("Accept", &req.accept)
                    .header("X-GitHub-Api-Version", "2022-11-28");
                if let Some(a) = &auth {
                    b = b.header("Authorization", a);
                }
                b
            }};
        }
        let resp = match (req.method.as_str(), &req.body) {
            ("GET", _) => headers!(self.agent.get(&req.url)).call(),
            ("HEAD", _) => headers!(self.agent.head(&req.url)).call(),
            ("DELETE", _) => headers!(self.agent.delete(&req.url)).call(),
            ("POST", body) => headers!(self.agent.post(&req.url))
                .header("Content-Type", "application/json")
                .send(body.as_deref().unwrap_or("")),
            ("PATCH", body) => headers!(self.agent.patch(&req.url))
                .header("Content-Type", "application/json")
                .send(body.as_deref().unwrap_or("")),
            ("PUT", body) => headers!(self.agent.put(&req.url))
                .header("Content-Type", "application/json")
                .send(body.as_deref().unwrap_or("")),
            (m, _) => {
                return HttpAttempt {
                    result: Err(AttemptError::Permanent(format!("不支持的 HTTP 方法：{m}"))),
                    retry_after: None,
                }
            }
        };
        let mut resp = match resp {
            Ok(r) => r,
            Err(e) => {
                return HttpAttempt {
                    result: Err(AttemptError::Network(network_error(e))),
                    retry_after: None,
                }
            }
        };
        let status = resp.status().as_u16();
        // 响应头要在读取响应体前取；是否采用由重试层按状态码（429/503）决定。
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body = match resp
            .body_mut()
            .with_config()
            .limit(MAX_RESPONSE_BYTES as u64)
            .read_to_string()
        {
            Ok(body) => body,
            Err(e) => {
                return HttpAttempt {
                    result: Err(AttemptError::Permanent(describe_response_read_error(&e))),
                    retry_after,
                }
            }
        };
        HttpAttempt {
            result: Ok(HttpResponse { status, body }),
            retry_after,
        }
    }
}

// ---------- 重试策略 ----------

/// 最多重试 2 次（总 3 次尝试）。一次同步要串行发 6+ 个请求，无限重试会把局部故障
/// 放大成长时间卡住；2 次足够跨过最常见的单次网络抖动（原有错误文案也说「重试一次通常就好」）。
const MAX_RETRIES: usize = 2;
/// 指数退避：300ms、900ms……每次叠加 [0, 100ms] 正向抖动，避免多客户端同时重试。
const RETRY_BASE_DELAY_MS: u64 = 300;
const RETRY_BACKOFF_MULTIPLIER: u64 = 3;
const RETRY_JITTER_MAX_MS: u64 = 100;
/// 单次重试等待上限（`Retry-After` 也受它约束）。GitHub 限流头可能是 60s 甚至更久；
/// 同步是同步调用，阻塞线程几分钟比直接返回限流错误更糟，所以超过上限就钳制。
const MAX_RETRY_DELAY_MS: u64 = 4_000;
/// 一次请求所有重试等待的总上限。当前 2 次 × 4s 正好 8s；显式记账是为了以后调大
/// `MAX_RETRIES` 或单次上限时总等待仍有界。
const MAX_TOTAL_RETRY_WAIT_MS: u64 = 8_000;

fn is_idempotent_method(method: &str) -> bool {
    method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD")
}

/// 状态码是否值得重试。规则刻意保守：
/// - GET/HEAD 幂等：408、429、5xx 都可重试；
/// - 其它方法只在 429 时重试——429 表示被限流、服务端明确未处理；超时/5xx/408 时
///   POST 可能已经创建了 blob/tree/commit，PATCH 可能已经移动分支，重试会重复写入；
/// - 401/403/404/422 等 4xx 是鉴权/权限/校验错误，重试不会变好，直接交给上层分类。
fn is_retryable_status(method: &str, status: u16) -> bool {
    if status == 429 {
        return true;
    }
    is_idempotent_method(method) && (status == 408 || (500..=599).contains(&status))
}

/// 判断一次尝试失败后是否允许再试。
fn is_retryable_outcome(method: &str, attempt: &HttpAttempt) -> bool {
    match &attempt.result {
        Ok(resp) => is_retryable_status(method, resp.status),
        Err(AttemptError::Network(_)) => is_idempotent_method(method),
        Err(AttemptError::Permanent(_)) => false,
    }
}

/// 指数退避 + 正向小抖动。抖动只加不减，防止退避被抖到 0 造成即时连发；
/// 非法 jitter（NaN/超界）按 0/1 处理，保证延迟永远有界。
fn backoff_delay(retry_index: usize, jitter: f64) -> Duration {
    let jitter = if jitter.is_finite() {
        jitter.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let exponent = retry_index.min(8) as u32;
    let base_ms = RETRY_BASE_DELAY_MS.saturating_mul(RETRY_BACKOFF_MULTIPLIER.saturating_pow(exponent));
    let jitter_ms = (RETRY_JITTER_MAX_MS as f64 * jitter).round() as u64;
    Duration::from_millis(base_ms.saturating_add(jitter_ms).min(MAX_RETRY_DELAY_MS))
}

/// 解析 `Retry-After`：支持 delta-seconds（整数秒）与 HTTP-date（IMF-fixdate /
/// RFC 2822，如 `Wed, 21 Oct 2015 07:28:00 GMT`）。无法解析返回 None；已过期返回 0。
/// 这里只得到服务端希望等多久，单次/总等待上限由 `retry_delay` 与重试循环钳制。
fn parse_retry_after(value: &str, now: DateTime<Utc>) -> Option<Duration> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let when = DateTime::parse_from_rfc2822(value).ok()?.with_timezone(&Utc);
    // 过期时间得到负值 → to_std 失败 → 按 0 处理，立即重试。
    Some(
        when.signed_duration_since(now)
            .to_std()
            .unwrap_or(Duration::ZERO),
    )
}

/// 第 `retry_index` 次重试（从 0 开始）前等多久：有可解析的 `Retry-After` 就听服务端，
/// 否则用带抖动的指数退避；两者都钳到单次上限。
fn retry_delay(
    retry_after: Option<&str>,
    retry_index: usize,
    jitter: f64,
    now: DateTime<Utc>,
) -> Duration {
    let server_wait = retry_after.and_then(|value| parse_retry_after(value, now));
    let delay = server_wait.unwrap_or_else(|| backoff_delay(retry_index, jitter));
    delay.min(Duration::from_millis(MAX_RETRY_DELAY_MS))
}

fn time_jitter() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| f64::from(d.subsec_micros()) / 1_000_000.0)
        .unwrap_or(0.5)
}

fn attempt_result(attempt: HttpAttempt) -> GhResult<HttpResponse> {
    match attempt.result {
        Ok(resp) => Ok(resp),
        Err(AttemptError::Network(msg) | AttemptError::Permanent(msg)) => Err(GhError::Network(msg)),
    }
}

// ---------- 错误 ----------

#[derive(Debug, Clone, PartialEq)]
pub enum GhError {
    Auth,
    NotFound,
    Forbidden(String),
    RateLimit,
    Conflict,
    Http(u16, String),
    Network(String),
    Parse(String),
    Invalid(String),
}

impl fmt::Display for GhError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GhError::Auth => write!(f, "GitHub 登录已失效，请重新登录"),
            GhError::NotFound => write!(f, "GitHub 资源不存在（可能仓库被删除，或当前账号没有权限）"),
            GhError::Forbidden(m) => write!(f, "GitHub 拒绝访问：{m}"),
            GhError::RateLimit => write!(f, "GitHub 请求过于频繁（触发限流），请过几分钟再试"),
            GhError::Conflict => write!(f, "远端在同步期间发生了变化，需要重试"),
            GhError::Http(code, m) => {
                if m.is_empty() {
                    write!(f, "GitHub 返回 HTTP {code}")
                } else {
                    write!(f, "GitHub 返回 HTTP {code}：{m}")
                }
            }
            GhError::Network(m) => write!(f, "{m}"),
            GhError::Parse(m) => write!(f, "GitHub 响应解析失败：{m}"),
            GhError::Invalid(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for GhError {}

impl From<GhError> for crate::error::AppError {
    fn from(e: GhError) -> Self {
        crate::error::AppError::External(e.to_string())
    }
}

pub type GhResult<T> = Result<T, GhError>;

fn json_message(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_else(|| body.chars().take(200).collect())
}

fn map_error(status: u16, body: &str) -> GhError {
    let msg = json_message(body);
    match status {
        401 => GhError::Auth,
        403 | 429 => {
            if status == 429 || msg.to_ascii_lowercase().contains("rate limit") {
                GhError::RateLimit
            } else {
                GhError::Forbidden(msg)
            }
        }
        404 => GhError::NotFound,
        _ => GhError::Http(status, msg),
    }
}

// ---------- 数据结构 ----------

#[derive(Debug, Clone, Deserialize)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// GitHub 目前不返回这个字段；按 RFC 8628 预留，返回时优先用它直接打开。
    #[serde(default)]
    pub verification_uri_complete: Option<String>,
    pub expires_in: i64,
    #[serde(default = "default_interval")]
    pub interval: i64,
}

fn default_interval() -> i64 {
    5
}

#[derive(Debug, Clone, PartialEq)]
pub enum TokenPoll {
    Authorized(String),
    Pending,
    SlowDown(i64),
    Expired,
    Denied,
    Error(String),
}

/// 一次进行中的设备登录。存内存，不落库。
#[derive(Debug, Clone)]
pub struct PendingAuth {
    pub client_id: String,
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub interval: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
struct RawOwner {
    login: String,
}

#[derive(Debug, Clone, Deserialize)]
struct RawRepo {
    name: String,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    default_branch: String,
    owner: RawOwner,
}

impl RawRepo {
    fn into_ref(self) -> Option<RepoRef> {
        let branch = self.default_branch.trim();
        if branch.is_empty() {
            return None;
        }
        Some(RepoRef {
            owner: self.owner.login,
            name: self.name,
            default_branch: branch.to_string(),
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct GhTreeEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NewTreeEntry {
    pub path: String,
    pub mode: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sha: String,
}

impl NewTreeEntry {
    pub fn blob(path: &str, sha: &str) -> Self {
        Self {
            path: path.to_string(),
            mode: "100644".to_string(),
            kind: "blob".to_string(),
            sha: sha.to_string(),
        }
    }
}

/// 一次涉及同步文件的提交（供「从云端恢复」列表）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GhCommit {
    pub sha: String,
    pub short_sha: String,
    pub message: String,
    pub date_ms: i64,
}

// ---------- 客户端 ----------

pub struct Github {
    transport: Box<dyn Transport>,
    /// 重试等待函数；测试注入记录器，避免真实睡眠拖慢单测。
    sleeper: Box<dyn Fn(Duration) + Send + Sync>,
    /// 抖动来源，返回 [0, 1)；测试固定为 0 以便断言精确退避。
    jitter: Box<dyn Fn() -> f64 + Send + Sync>,
}

impl Default for Github {
    fn default() -> Self {
        Self::new()
    }
}

impl Github {
    pub fn new() -> Self {
        Self {
            transport: Box::new(UreqTransport::new()),
            sleeper: Box::new(std::thread::sleep),
            jitter: Box::new(time_jitter),
        }
    }

    #[cfg(test)]
    pub fn with_transport(transport: Box<dyn Transport>) -> Self {
        // 跨模块同步测试不验证等待时长；任何可重试响应都不该真的睡几百毫秒。
        Self::with_transport_and_sleeper(transport, Box::new(|_| {}))
    }

    #[cfg(test)]
    pub fn with_transport_and_sleeper(
        transport: Box<dyn Transport>,
        sleeper: Box<dyn Fn(Duration) + Send + Sync>,
    ) -> Self {
        Self {
            transport,
            sleeper,
            jitter: Box::new(|| 0.0),
        }
    }

    fn send(
        &self,
        method: &str,
        url: &str,
        token: Option<&str>,
        body: Option<&serde_json::Value>,
        accept: &str,
    ) -> GhResult<HttpResponse> {
        let body_text = match body {
            Some(v) => Some(
                serde_json::to_string(v)
                    .map_err(|e| GhError::Parse(format!("请求序列化失败：{e}")))?,
            ),
            None => None,
        };
        let req = HttpRequest {
            method: method.to_string(),
            url: url.to_string(),
            token: token.map(str::to_string),
            body: body_text,
            accept: accept.to_string(),
        };
        let total_cap = Duration::from_millis(MAX_TOTAL_RETRY_WAIT_MS);
        let mut waited = Duration::ZERO;
        for retry_index in 0..=MAX_RETRIES {
            let attempt = self.transport.send_attempt(&req);
            if retry_index == MAX_RETRIES || !is_retryable_outcome(method, &attempt) {
                return attempt_result(attempt);
            }
            // 只有 429/503 的 Retry-After 是协议定义的等待提示；其它状态上的同名头不采用。
            let header = match &attempt.result {
                Ok(resp) if matches!(resp.status, 429 | 503) => attempt.retry_after.as_deref(),
                _ => None,
            };
            let delay = retry_delay(header, retry_index, (self.jitter)(), Utc::now());
            let remaining = total_cap.saturating_sub(waited);
            if remaining.is_zero() {
                return attempt_result(attempt);
            }
            let wait = delay.min(remaining);
            (self.sleeper)(wait);
            waited += wait;
        }
        unreachable!("retry_index 到达 MAX_RETRIES 时必定在循环内返回")
    }

    fn get_json(&self, url: &str, token: Option<&str>) -> GhResult<serde_json::Value> {
        let r = self.send("GET", url, token, None, "application/vnd.github+json")?;
        if r.status != 200 {
            return Err(map_error(r.status, &r.body));
        }
        serde_json::from_str(&r.body).map_err(|e| GhError::Parse(e.to_string()))
    }

    fn post_json(&self, url: &str, token: &str, body: &serde_json::Value) -> GhResult<(u16, serde_json::Value)> {
        let r = self.send("POST", url, Some(token), Some(body), "application/vnd.github+json")?;
        let v = serde_json::from_str(&r.body).unwrap_or(serde_json::Value::Null);
        Ok((r.status, v))
    }

    // ----- 设备流登录 -----

    pub fn device_code_start(&self, client_id: &str) -> GhResult<DeviceCode> {
        let url = format!("{OAUTH_BASE}/login/device/code");
        let body = serde_json::json!({ "client_id": client_id, "scope": "repo" });
        let r = self.send("POST", &url, None, Some(&body), "application/json")?;
        if r.status != 200 {
            return Err(map_error(r.status, &r.body));
        }
        serde_json::from_str(&r.body).map_err(|e| GhError::Parse(format!("设备码响应异常：{e}")))
    }

    pub fn device_token_poll(&self, client_id: &str, device_code: &str) -> GhResult<TokenPoll> {
        let url = format!("{OAUTH_BASE}/login/oauth/access_token");
        let body = serde_json::json!({
            "client_id": client_id,
            "device_code": device_code,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        });
        let r = self.send("POST", &url, None, Some(&body), "application/json")?;
        let v: serde_json::Value = serde_json::from_str(&r.body)
            .map_err(|e| GhError::Parse(format!("登录响应异常：{e}")))?;
        if let Some(t) = v.get("access_token").and_then(|x| x.as_str()) {
            return Ok(TokenPoll::Authorized(t.to_string()));
        }
        match v.get("error").and_then(|x| x.as_str()).unwrap_or("") {
            "authorization_pending" => Ok(TokenPoll::Pending),
            "slow_down" => Ok(TokenPoll::SlowDown(
                v.get("interval").and_then(|x| x.as_i64()).unwrap_or(10).max(5),
            )),
            "expired_token" => Ok(TokenPoll::Expired),
            "access_denied" => Ok(TokenPoll::Denied),
            other => {
                let desc = v
                    .get("error_description")
                    .and_then(|x| x.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("GitHub 登录失败：{other}"));
                Ok(TokenPoll::Error(desc))
            }
        }
    }

    // ----- 用户与仓库 -----

    pub fn get_user(&self, token: &str) -> GhResult<GithubUser> {
        #[derive(Deserialize)]
        struct RawUser {
            login: String,
            id: i64,
            #[serde(default)]
            name: Option<String>,
        }
        let url = format!("{API_BASE}/user");
        let v = self.get_json(&url, Some(token))?;
        let u: RawUser = serde_json::from_value(v).map_err(|e| GhError::Parse(e.to_string()))?;
        Ok(GithubUser {
            login: u.login,
            id: u.id,
            name: u.name.filter(|s| !s.trim().is_empty()),
        })
    }

    pub fn list_private_repos(&self, token: &str) -> GhResult<Vec<RepoRef>> {
        let mut out = Vec::new();
        for page in 1..=5 {
            let url = format!(
                "{API_BASE}/user/repos?affiliation=owner&visibility=private&per_page=100&page={page}&sort=updated"
            );
            let v = self.get_json(&url, Some(token))?;
            let batch: Vec<RawRepo> =
                serde_json::from_value(v).map_err(|e| GhError::Parse(e.to_string()))?;
            let n = batch.len();
            for repo in batch {
                if repo.private {
                    if let Some(r) = repo.into_ref() {
                        out.push(r);
                    }
                }
            }
            if n < 100 {
                break;
            }
        }
        Ok(out)
    }

    pub fn get_repo(&self, token: &str, owner: &str, name: &str) -> GhResult<RepoRef> {
        let url = format!("{API_BASE}/repos/{owner}/{name}");
        let v = self.get_json(&url, Some(token))?;
        let repo: RawRepo = serde_json::from_value(v).map_err(|e| GhError::Parse(e.to_string()))?;
        if !repo.private {
            return Err(GhError::Invalid(
                "这个仓库不是私有的。同步只允许写入私有仓库".into(),
            ));
        }
        repo.into_ref()
            .ok_or_else(|| GhError::Parse("仓库信息缺少默认分支".into()))
    }

    pub fn create_private_repo(&self, token: &str, name: &str) -> GhResult<RepoRef> {
        let url = format!("{API_BASE}/user/repos");
        let body = serde_json::json!({
            "name": name,
            "private": true,
            "auto_init": true,
            "description": "便笺同步数据（由便笺桌面应用维护）",
        });
        let (status, v) = self.post_json(&url, token, &body)?;
        if status != 201 {
            return Err(map_error(status, &v.to_string()));
        }
        let repo: RawRepo = serde_json::from_value(v).map_err(|e| GhError::Parse(e.to_string()))?;
        repo.into_ref()
            .ok_or_else(|| GhError::Parse("新建仓库的响应缺少默认分支".into()))
    }

    /// 列出涉及某个路径的最近提交（GitHub Commits API），供「从云端恢复」按历史版本选。
    pub fn list_commits(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        path: &str,
        limit: usize,
    ) -> GhResult<Vec<GhCommit>> {
        let url = format!(
            "{API_BASE}/repos/{owner}/{repo}/commits?path={path}&per_page={}",
            limit.clamp(1, 100)
        );
        let r = self.send("GET", &url, Some(token), None, "application/vnd.github+json")?;
        if r.status != 200 {
            return Err(map_error(r.status, &r.body));
        }
        let raw: Vec<serde_json::Value> = serde_json::from_str(&r.body)
            .map_err(|e| GhError::Parse(format!("提交列表解析失败：{e}")))?;
        let mut out = Vec::new();
        for item in raw {
            let sha = item
                .get("sha")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if sha.is_empty() {
                continue;
            }
            let commit = item.get("commit").cloned().unwrap_or(serde_json::Value::Null);
            let message = commit
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let first_line = message.lines().next().unwrap_or("").trim().to_string();
            let date_str = commit
                .get("committer")
                .and_then(|c| c.get("date"))
                .or_else(|| commit.get("author").and_then(|c| c.get("date")))
                .and_then(|d| d.as_str())
                .unwrap_or("");
            let date_ms = chrono::DateTime::parse_from_rfc3339(date_str)
                .map(|d| d.timestamp_millis())
                .unwrap_or(0);
            out.push(GhCommit {
                short_sha: sha.chars().take(7).collect(),
                sha,
                message: first_line,
                date_ms,
            });
        }
        Ok(out)
    }

    // ----- Git Data API -----

    fn git_url(&self, owner: &str, repo: &str, tail: &str) -> String {
        format!("{API_BASE}/repos/{owner}/{repo}/{tail}")
    }

    /// 分支 head 的 commit sha。空仓库或分支不存在返回 None。
    pub fn get_branch_head(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        branch: &str,
    ) -> GhResult<Option<String>> {
        let url = self.git_url(owner, repo, &format!("git/ref/heads/{branch}"));
        let r = self.send("GET", &url, Some(token), None, "application/vnd.github+json")?;
        if r.status == 404 || r.status == 409 {
            return Ok(None);
        }
        if r.status != 200 {
            return Err(map_error(r.status, &r.body));
        }
        let v: serde_json::Value =
            serde_json::from_str(&r.body).map_err(|e| GhError::Parse(e.to_string()))?;
        Ok(v.get("object")
            .and_then(|o| o.get("sha"))
            .and_then(|s| s.as_str())
            .map(str::to_string))
    }

    pub fn get_commit_tree(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        commit_sha: &str,
    ) -> GhResult<String> {
        let url = self.git_url(owner, repo, &format!("git/commits/{commit_sha}"));
        let v = self.get_json(&url, Some(token))?;
        v.get("tree")
            .and_then(|t| t.get("sha"))
            .and_then(|s| s.as_str())
            .map(str::to_string)
            .ok_or_else(|| GhError::Parse("commit 响应缺少 tree.sha".into()))
    }

    pub fn get_tree(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        tree_sha: &str,
    ) -> GhResult<Vec<GhTreeEntry>> {
        let url = self.git_url(owner, repo, &format!("git/trees/{tree_sha}"));
        let v = self.get_json(&url, Some(token))?;
        let tree = v.get("tree").cloned().unwrap_or(serde_json::Value::Null);
        serde_json::from_value(tree).map_err(|e| GhError::Parse(e.to_string()))
    }

    /// 把 Git blob 响应解码成文本。真实传输层已经限制原始响应体，这里再校验一次
    /// `content` 与解码后的字节数：测试传输层、或将来新增的传输实现都不该绕过读取上限。
    fn decode_blob_response(v: &serde_json::Value) -> GhResult<String> {
        let encoding = v.get("encoding").and_then(|x| x.as_str()).unwrap_or("base64");
        let content = v.get("content").and_then(|x| x.as_str()).unwrap_or("");
        decode_blob_content(content, encoding, MAX_RESPONSE_BYTES, MAX_BLOB_TEXT_BYTES)
    }

    pub fn get_blob_text(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        sha: &str,
    ) -> GhResult<String> {
        let url = self.git_url(owner, repo, &format!("git/blobs/{sha}"));
        let v = self.get_json(&url, Some(token))?;
        Self::decode_blob_response(&v)
    }

    pub fn create_blob(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        content: &str,
    ) -> GhResult<String> {
        let url = self.git_url(owner, repo, "git/blobs");
        let body = serde_json::json!({ "content": content, "encoding": "utf-8" });
        let (status, v) = self.post_json(&url, token, &body)?;
        if status != 201 {
            return Err(map_error(status, &v.to_string()));
        }
        v.get("sha")
            .and_then(|s| s.as_str())
            .map(str::to_string)
            .ok_or_else(|| GhError::Parse("创建 blob 的响应缺少 sha".into()))
    }

    pub fn create_tree(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        base_tree: Option<&str>,
        entries: &[NewTreeEntry],
    ) -> GhResult<String> {
        let url = self.git_url(owner, repo, "git/trees");
        let mut body = serde_json::json!({ "tree": entries });
        if let Some(base) = base_tree {
            body["base_tree"] = serde_json::Value::String(base.to_string());
        }
        let (status, v) = self.post_json(&url, token, &body)?;
        if status != 201 {
            return Err(map_error(status, &v.to_string()));
        }
        v.get("sha")
            .and_then(|s| s.as_str())
            .map(str::to_string)
            .ok_or_else(|| GhError::Parse("创建 tree 的响应缺少 sha".into()))
    }

    pub fn create_commit(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        message: &str,
        tree: &str,
        parents: &[String],
    ) -> GhResult<String> {
        let url = self.git_url(owner, repo, "git/commits");
        let body = serde_json::json!({
            "message": message,
            "tree": tree,
            "parents": parents,
        });
        let (status, v) = self.post_json(&url, token, &body)?;
        if status != 201 {
            return Err(map_error(status, &v.to_string()));
        }
        v.get("sha")
            .and_then(|s| s.as_str())
            .map(str::to_string)
            .ok_or_else(|| GhError::Parse("创建 commit 的响应缺少 sha".into()))
    }

    pub fn update_branch(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        branch: &str,
        sha: &str,
    ) -> GhResult<()> {
        let url = self.git_url(owner, repo, &format!("git/refs/heads/{branch}"));
        let body = serde_json::json!({ "sha": sha, "force": false });
        let r = self.send("PATCH", &url, Some(token), Some(&body), "application/vnd.github+json")?;
        if r.status == 409 || r.status == 422 {
            return Err(GhError::Conflict);
        }
        if r.status != 200 {
            return Err(map_error(r.status, &r.body));
        }
        Ok(())
    }

    /// 空仓库第一次推送：没有 head 可更新，直接创建 refs/heads/<branch>。
    pub fn create_branch_ref(
        &self,
        token: &str,
        owner: &str,
        repo: &str,
        branch: &str,
        sha: &str,
    ) -> GhResult<()> {
        let url = self.git_url(owner, repo, "git/refs");
        let body = serde_json::json!({
            "ref": format!("refs/heads/{branch}"),
            "sha": sha,
        });
        let (status, v) = self.post_json(&url, token, &body)?;
        if status != 201 {
            return Err(map_error(status, &v.to_string()));
        }
        Ok(())
    }
}

/// 解码 blob 文本并按给定上限校验。上限作为参数传入，便于用很小的值覆盖边界
/// （否则测试要分配 24MiB 字符串才能碰到常量边界）。
fn decode_blob_content(
    content: &str,
    encoding: &str,
    max_response_bytes: usize,
    max_text_bytes: usize,
) -> GhResult<String> {
    if content.len() > max_response_bytes {
        return Err(GhError::Invalid(format!(
            "GitHub 返回的 blob 响应超过读取上限（{} 字节，上限 {max_response_bytes} 字节），无法读取",
            content.len()
        )));
    }
    let bytes = if encoding == "base64" {
        crate::core::update::base64_decode(content)
            .ok_or_else(|| GhError::Parse("GitHub 返回的 blob 不是合法 base64".into()))?
    } else {
        content.as_bytes().to_vec()
    };
    if bytes.len() > max_text_bytes {
        return Err(GhError::Invalid(format!(
            "GitHub 上的同步文件超过读取上限（{} 字节，上限 {max_text_bytes} 字节），无法读取",
            bytes.len()
        )));
    }
    String::from_utf8(bytes).map_err(|_| GhError::Parse("同步文件不是 UTF-8 文本".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Arc;
    use std::sync::Mutex;

    struct Fake {
        responses: Mutex<VecDeque<(u16, String)>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Fake {
        fn new(responses: Vec<(u16, String)>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                seen: Mutex::new(Vec::new()),
            }
        }
        fn requests(&self) -> Vec<HttpRequest> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl Transport for Fake {
        fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
            self.seen.lock().unwrap().push(req.clone());
            let (status, body) = self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or((500, "{\"message\":\"no fake response\"}".into()));
            Ok(HttpResponse { status, body })
        }
    }

    fn client(responses: Vec<(u16, String)>) -> (Github, std::sync::Arc<Fake>) {
        let fake = std::sync::Arc::new(Fake::new(responses));
        struct Shared(std::sync::Arc<Fake>);
        impl Transport for Shared {
            fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
                self.0.send(req)
            }
        }
        (Github::with_transport(Box::new(Shared(fake.clone()))), fake)
    }

    #[test]
    fn client_id_priority_env_then_stored_then_builtin() {
        assert_eq!(resolve_client_id(Some(" env "), Some("stored"), "built"), Some("env".into()));
        assert_eq!(resolve_client_id(Some("  "), Some(" stored "), "built"), Some("stored".into()));
        assert_eq!(resolve_client_id(None, None, " built "), Some("built".into()));
        assert_eq!(resolve_client_id(None, Some(""), ""), None);
    }

    #[test]
    fn device_flow_start_and_poll_states() {
        let (gh, fake) = client(vec![
            (200, r#"{"device_code":"dc1","user_code":"ABCD-1234","verification_uri":"https://github.com/login/device","expires_in":900,"interval":5}"#.into()),
            (200, r#"{"error":"authorization_pending"}"#.into()),
            (200, r#"{"error":"slow_down","interval":10}"#.into()),
            (200, r#"{"access_token":"gho_tok","token_type":"bearer"}"#.into()),
            (200, r#"{"error":"access_denied"}"#.into()),
            (200, r#"{"error":"expired_token"}"#.into()),
        ]);
        let dc = gh.device_code_start("cid").unwrap();
        assert_eq!(dc.user_code, "ABCD-1234");
        assert_eq!(dc.interval, 5);
        assert_eq!(gh.device_token_poll("cid", &dc.device_code).unwrap(), TokenPoll::Pending);
        assert_eq!(gh.device_token_poll("cid", &dc.device_code).unwrap(), TokenPoll::SlowDown(10));
        assert_eq!(
            gh.device_token_poll("cid", &dc.device_code).unwrap(),
            TokenPoll::Authorized("gho_tok".into())
        );
        assert_eq!(gh.device_token_poll("cid", &dc.device_code).unwrap(), TokenPoll::Denied);
        assert_eq!(gh.device_token_poll("cid", &dc.device_code).unwrap(), TokenPoll::Expired);

        let reqs = fake.requests();
        assert!(reqs[0].url.ends_with("/login/device/code"));
        let body: serde_json::Value = serde_json::from_str(reqs[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["client_id"], "cid");
        assert_eq!(body["scope"], "repo");
        assert!(reqs[0].token.is_none(), "登录前不应带 token");
        assert!(reqs[1].url.ends_with("/login/oauth/access_token"));
        let body: serde_json::Value = serde_json::from_str(reqs[1].body.as_deref().unwrap()).unwrap();
        assert_eq!(body["grant_type"], "urn:ietf:params:oauth:grant-type:device_code");
    }

    #[test]
    fn get_user_and_repo_parsing() {
        let (gh, _fake) = client(vec![
            (200, r#"{"login":"alice","id":7,"name":"Alice"}"#.into()),
            (200, r#"[{"name":"priv","private":true,"default_branch":"main","owner":{"login":"alice"}},{"name":"pub","private":false,"default_branch":"main","owner":{"login":"alice"}}]"#.into()),
            (200, r#"{"name":"priv","private":true,"default_branch":"trunk","owner":{"login":"alice"}}"#.into()),
            (200, r#"{"name":"pub","private":false,"default_branch":"main","owner":{"login":"alice"}}"#.into()),
        ]);
        let u = gh.get_user("tok").unwrap();
        assert_eq!(u.login, "alice");
        assert_eq!(u.name.as_deref(), Some("Alice"));
        let repos = gh.list_private_repos("tok").unwrap();
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].name, "priv");
        let r = gh.get_repo("tok", "alice", "priv").unwrap();
        assert_eq!(r.default_branch, "trunk");
        let err = gh.get_repo("tok", "alice", "pub").unwrap_err();
        assert!(matches!(err, GhError::Invalid(_)));
    }

    #[test]
    fn empty_repo_head_is_none_and_auth_errors_are_classified() {
        let (gh, _fake) = client(vec![
            (409, r#"{"message":"Git Repository is empty."}"#.into()),
            (401, r#"{"message":"Bad credentials"}"#.into()),
            (403, r#"{"message":"API rate limit exceeded for 1.2.3.4"}"#.into()),
        ]);
        assert_eq!(gh.get_branch_head("t", "o", "r", "main").unwrap(), None);
        assert_eq!(gh.get_user("bad").unwrap_err(), GhError::Auth);
        assert_eq!(gh.list_private_repos("t").unwrap_err(), GhError::RateLimit);
    }

    #[test]
    fn git_data_sequence_builds_commit_and_updates_ref() {
        let (gh, fake) = client(vec![
            (200, r#"{"object":{"sha":"head1"}}"#.into()),
            (200, r#"{"tree":{"sha":"root1"}}"#.into()),
            (200, r#"{"tree":[{"path":"notes-book","mode":"040000","type":"tree","sha":"dir1"},{"path":"README.md","mode":"100644","type":"blob","sha":"r1"}]}"#.into()),
            (201, r#"{"sha":"blob1"}"#.into()),
            (201, r#"{"sha":"tree1"}"#.into()),
            (201, r#"{"sha":"commit1"}"#.into()),
            (200, r#"{"ref":"refs/heads/main","object":{"sha":"commit1"}}"#.into()),
        ]);
        assert_eq!(gh.get_branch_head("t", "o", "r", "main").unwrap().as_deref(), Some("head1"));
        let root = gh.get_commit_tree("t", "o", "r", "head1").unwrap();
        assert_eq!(root, "root1");
        let entries = gh.get_tree("t", "o", "r", &root).unwrap();
        assert!(entries.iter().any(|e| e.path == "notes-book" && e.kind == "tree"));
        let blob = gh.create_blob("t", "o", "r", "{\"format\":1}").unwrap();
        let tree = gh
            .create_tree("t", "o", "r", Some(&root), &[NewTreeEntry::blob("notes-book/notes.json", &blob)])
            .unwrap();
        let commit = gh.create_commit("t", "o", "r", "sync", &tree, &["head1".to_string()]).unwrap();
        gh.update_branch("t", "o", "r", "main", &commit).unwrap();

        let reqs = fake.requests();
        assert!(reqs[0].url.ends_with("/repos/o/r/git/ref/heads/main"));
        let tree_body: serde_json::Value =
            serde_json::from_str(reqs[4].body.as_deref().unwrap()).unwrap();
        assert_eq!(tree_body["base_tree"], "root1");
        assert_eq!(tree_body["tree"][0]["path"], "notes-book/notes.json");
        let commit_body: serde_json::Value =
            serde_json::from_str(reqs[5].body.as_deref().unwrap()).unwrap();
        assert_eq!(commit_body["parents"][0], "head1");
        let ref_body: serde_json::Value =
            serde_json::from_str(reqs[6].body.as_deref().unwrap()).unwrap();
        assert_eq!(ref_body["force"], false);
        assert_eq!(reqs[6].method, "PATCH");
        assert!(reqs.iter().all(|r| r.token.as_deref() == Some("t")));
    }

    #[test]
    fn ref_update_conflict_is_reported() {
        let (gh, _fake) = client(vec![(422, r#"{"message":"Update is not a fast forward"}"#.into())]);
        assert_eq!(gh.update_branch("t", "o", "r", "main", "sha").unwrap_err(), GhError::Conflict);
    }

    #[test]
    fn blob_text_decodes_base64_with_newlines() {
        let (gh, _fake) = client(vec![(
            200,
            r#"{"content":"aGVsbG8K\nd29ybGQ=","encoding":"base64"}"#.into(),
        )]);
        assert_eq!(gh.get_blob_text("t", "o", "r", "sha").unwrap(), "hello\nworld");
    }

    #[test]
    fn blob_read_limit_boundaries_and_base64_decode() {
        // 正常 base64 解码仍可用（含 padding）。
        assert_eq!(
            decode_blob_content("aGVsbG8=", "base64", 16, 8).unwrap(),
            "hello"
        );
        assert_eq!(
            decode_blob_content("aGVsbG8K\nd29ybGQ=", "base64", 64, 16).unwrap(),
            "hello\nworld"
        );
        // 响应 content 恰好到上限应允许，超过 1 字节必须拒绝并给出中文上限错误。
        assert_eq!(
            decode_blob_content("12345678", "utf-8", 8, 100).unwrap(),
            "12345678"
        );
        let err = decode_blob_content("123456789", "utf-8", 8, 100).unwrap_err();
        assert!(matches!(err, GhError::Invalid(_)));
        assert!(err.to_string().contains("读取上限"), "{err}");
        // 解码后的文本超限也必须拒绝，不能只信响应体大小。
        assert_eq!(
            decode_blob_content("aGVsbG8=", "base64", 8, 5).unwrap()
                .as_str(),
            "hello"
        );
        let err = decode_blob_content("aGVsbG8=", "base64", 8, 4).unwrap_err();
        assert!(err.to_string().contains("读取上限"), "{err}");
    }

    #[test]
    fn response_read_limit_errors_are_readable_and_bounded() {
        // 常量之间的 base64/上限关系由模块顶部的 const assert 在编译期检查。
        let over = ureq::Error::BodyExceedsLimit(MAX_RESPONSE_BYTES as u64);
        let msg = describe_response_read_error(&over);
        assert!(msg.contains("读取上限"), "超限错误应可读：{msg}");
        assert!(msg.contains("24 MiB"), "错误里应说明上限：{msg}");
        let other = describe_response_read_error(&ureq::Error::HostNotFound);
        assert!(other.contains("读取 GitHub 响应失败"), "{other}");
    }

    #[test]
    fn list_commits_parses_sha_message_and_date() {
        let (gh, fake) = client(vec![(
            200,
            r#"[{"sha":"abcdef1234567890","commit":{"message":"便笺同步：2 条\n\n详情","committer":{"date":"2026-12-22T10:00:00Z"}}},{"sha":"1234567890abcdef","commit":{"message":"从历史版本恢复：abc（1 条）","author":{"date":"2026-12-21T08:30:00Z"}}}]"#.into(),
        )]);
        let list = gh
            .list_commits("t", "o", "r", "notes-book/notes.json", 20)
            .unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].short_sha, "abcdef1");
        assert_eq!(list[0].message, "便笺同步：2 条");
        assert!(list[0].date_ms > 0);
        assert_eq!(list[1].message, "从历史版本恢复：abc（1 条）");
        let req = &fake.requests()[0];
        assert!(req
            .url
            .contains("/repos/o/r/commits?path=notes-book/notes.json&per_page=20"));
        assert_eq!(req.token.as_deref(), Some("t"));
    }

    struct Scripted {
        attempts: Mutex<VecDeque<HttpAttempt>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Scripted {
        fn new(attempts: Vec<HttpAttempt>) -> Self {
            Self {
                attempts: Mutex::new(attempts.into()),
                seen: Mutex::new(Vec::new()),
            }
        }
        fn seen(&self) -> Vec<HttpRequest> {
            self.seen.lock().unwrap().clone()
        }
    }

    impl Transport for Scripted {
        fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
            match self.send_attempt(req).result {
                Ok(r) => Ok(r),
                Err(AttemptError::Network(m) | AttemptError::Permanent(m)) => Err(m),
            }
        }
        fn send_attempt(&self, req: &HttpRequest) -> HttpAttempt {
            self.seen.lock().unwrap().push(req.clone());
            self.attempts
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| HttpAttempt {
                    result: Err(AttemptError::Permanent("测试脚本响应已用尽".into())),
                    retry_after: None,
                })
        }
    }

    fn response_attempt(status: u16, body: &str, retry_after: Option<&str>) -> HttpAttempt {
        HttpAttempt {
            result: Ok(HttpResponse {
                status,
                body: body.to_string(),
            }),
            retry_after: retry_after.map(str::to_string),
        }
    }

    fn network_attempt(message: &str) -> HttpAttempt {
        HttpAttempt {
            result: Err(AttemptError::Network(message.to_string())),
            retry_after: None,
        }
    }

    fn permanent_attempt(message: &str) -> HttpAttempt {
        HttpAttempt {
            result: Err(AttemptError::Permanent(message.to_string())),
            retry_after: None,
        }
    }

    type Sleeper = Box<dyn Fn(Duration) + Send + Sync>;
    type SleepLog = Arc<Mutex<Vec<Duration>>>;
    type LoopbackResponse = (u16, Vec<(&'static str, &'static str)>, String);

    fn sleep_recorder() -> (Sleeper, SleepLog) {
        let sleeps = Arc::new(Mutex::new(Vec::<Duration>::new()));
        let recorded = sleeps.clone();
        (
            Box::new(move |wait| recorded.lock().unwrap().push(wait)),
            sleeps,
        )
    }

    fn scripted_client(
        attempts: Vec<HttpAttempt>,
    ) -> (Github, Arc<Scripted>, SleepLog) {
        let fake = Arc::new(Scripted::new(attempts));
        struct Shared(Arc<Scripted>);
        impl Transport for Shared {
            fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
                self.0.send(req)
            }
            fn send_attempt(&self, req: &HttpRequest) -> HttpAttempt {
                self.0.send_attempt(req)
            }
        }
        let (sleeper, sleeps) = sleep_recorder();
        let gh = Github::with_transport_and_sleeper(Box::new(Shared(fake.clone())), sleeper);
        (gh, fake, sleeps)
    }

    /// 在 127.0.0.1 随机端口起一个只处理 `responses.len()` 个连接的极简 HTTP 桩，
    /// 用来验证真实 `UreqTransport` 能从响应头读出 `Retry-After` 并接入重试循环。
    fn spawn_loopback(
        responses: Vec<LoopbackResponse>,
    ) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let handle = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            for (status, headers, body) in responses {
                loop {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream.set_nonblocking(false).ok();
                            stream.set_read_timeout(Some(Duration::from_secs(2))).ok();
                            let mut buf = Vec::new();
                            let mut chunk = [0u8; 1024];
                            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                match stream.read(&mut chunk) {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                                }
                            }
                            let reason = match status {
                                200 => "OK",
                                503 => "Service Unavailable",
                                _ => "Status",
                            };
                            let mut head = format!(
                                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                                body.len()
                            );
                            for (k, v) in headers {
                                head.push_str(&format!("{k}: {v}\r\n"));
                            }
                            head.push_str("\r\n");
                            let _ = stream.write_all(head.as_bytes());
                            let _ = stream.write_all(body.as_bytes());
                            let _ = stream.flush();
                            break;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            if std::time::Instant::now() >= deadline {
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => return,
                    }
                }
            }
        });
        (format!("http://{addr}/user"), handle)
    }

    #[test]
    fn retry_status_policy_only_retries_idempotent_and_429() {
        for status in [408, 429, 500, 502, 503, 504, 599] {
            assert!(is_retryable_status("GET", status), "GET {status} 应重试");
            assert!(is_retryable_status("HEAD", status), "HEAD {status} 应重试");
        }
        for status in [400, 401, 403, 404, 409, 422, 451] {
            assert!(!is_retryable_status("GET", status), "GET {status} 不应重试");
            assert!(!is_retryable_status("HEAD", status), "HEAD {status} 不应重试");
        }
        // 写请求只在 429（明确未处理）时重试；5xx/408 可能已写入，重试会重复创建 blob/commit。
        for method in ["POST", "PATCH", "PUT", "DELETE", "post"] {
            assert!(is_retryable_status(method, 429), "{method} 429 应重试");
            for status in [408, 500, 502, 503, 504, 401, 403, 422] {
                assert!(
                    !is_retryable_status(method, status),
                    "{method} {status} 不应重试"
                );
            }
        }
        assert!(is_retryable_status("get", 503));
        assert!(is_retryable_status("head", 408));
    }

    #[test]
    fn retryable_outcome_classifies_network_errors_by_method() {
        let network = network_attempt("连接 GitHub 超时");
        assert!(is_retryable_outcome("GET", &network));
        assert!(is_retryable_outcome("HEAD", &network));
        assert!(!is_retryable_outcome("POST", &network));
        assert!(!is_retryable_outcome("PATCH", &network));
        assert!(!is_retryable_outcome("DELETE", &network));

        // 响应读不出来（超过上限等）或本地错误：重复请求不会改变结果。
        let permanent = permanent_attempt("GitHub 响应超过读取上限");
        for method in ["GET", "HEAD", "POST"] {
            assert!(!is_retryable_outcome(method, &permanent), "{method}");
        }
        assert!(!is_retryable_outcome("GET", &response_attempt(401, "", None)));
        assert!(is_retryable_outcome("GET", &response_attempt(503, "", None)));
    }

    #[test]
    fn backoff_has_bounded_exponential_delay_with_small_jitter() {
        assert_eq!(backoff_delay(0, 0.0), Duration::from_millis(300));
        assert_eq!(backoff_delay(1, 0.0), Duration::from_millis(900));
        assert_eq!(backoff_delay(0, 1.0), Duration::from_millis(400));
        assert_eq!(backoff_delay(1, 1.0), Duration::from_millis(1000));
        // 抖动只在 [0, 100ms] 内；越界或 NaN 不能产生负延迟/未定义转换。
        assert_eq!(backoff_delay(0, -5.0), Duration::from_millis(300));
        assert_eq!(backoff_delay(0, f64::NAN), Duration::from_millis(300));
        assert_eq!(backoff_delay(0, 99.0), Duration::from_millis(400));
        // 继续指数增长但被单次上限钳住。
        assert_eq!(backoff_delay(2, 0.0), Duration::from_millis(2700));
        assert_eq!(backoff_delay(3, 0.0), Duration::from_millis(MAX_RETRY_DELAY_MS));
        assert_eq!(backoff_delay(100, 1.0), Duration::from_millis(MAX_RETRY_DELAY_MS));
    }

    #[test]
    fn retry_after_parses_seconds_and_http_date() {
        let now = DateTime::parse_from_rfc3339("2015-10-21T07:28:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(parse_retry_after("120", now), Some(Duration::from_secs(120)));
        assert_eq!(parse_retry_after("  3  ", now), Some(Duration::from_secs(3)));
        assert_eq!(parse_retry_after("0", now), Some(Duration::ZERO));
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:28:30 GMT", now),
            Some(Duration::from_secs(30))
        );
        // 已过去的 HTTP-date 视为立即重试；负数/小数/非法日期不采用，回退到退避。
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:27:00 GMT", now),
            Some(Duration::ZERO)
        );
        assert_eq!(parse_retry_after("-5", now), None);
        assert_eq!(parse_retry_after("1.5", now), None);
        assert_eq!(parse_retry_after("not-a-date", now), None);
        assert_eq!(parse_retry_after("", now), None);
    }

    #[test]
    fn retry_delay_prefers_retry_after_but_caps_single_wait() {
        let now = Utc::now();
        // 服务端明确给出秒数时优先采用，不叠加抖动。
        assert_eq!(retry_delay(Some("2"), 0, 0.0, now), Duration::from_secs(2));
        assert_eq!(retry_delay(Some("2"), 1, 1.0, now), Duration::from_secs(2));
        // 超大 Retry-After 被单次上限钳制，不能把同步线程阻塞几分钟。
        assert_eq!(
            retry_delay(Some("3600"), 0, 0.0, now),
            Duration::from_millis(MAX_RETRY_DELAY_MS)
        );
        assert_eq!(
            retry_delay(Some("Wed, 21 Oct 2099 07:28:00 GMT"), 0, 0.0, now),
            Duration::from_millis(MAX_RETRY_DELAY_MS)
        );
        // 没有/无法解析 Retry-After 时回退到带抖动的指数退避。
        assert_eq!(retry_delay(None, 0, 0.0, now), Duration::from_millis(300));
        assert_eq!(retry_delay(Some("garbage"), 1, 0.0, now), Duration::from_millis(900));
        assert_eq!(retry_delay(Some("garbage"), 0, 1.0, now), Duration::from_millis(400));
    }

    #[test]
    fn get_retries_transient_failures_with_backoff_and_retry_after() {
        let (gh, fake, sleeps) = scripted_client(vec![
            // 500 上的 Retry-After 不属于协议提示，应按退避 300ms 处理。
            response_attempt(500, r#"{"message":"boom"}"#, Some("60")),
            response_attempt(429, r#"{"message":"slow down"}"#, Some("2")),
            response_attempt(200, r#"{"login":"alice","id":1}"#, None),
        ]);
        let user = gh.get_user("tok").unwrap();
        assert_eq!(user.login, "alice");
        let reqs = fake.seen();
        assert_eq!(reqs.len(), 3, "500 -> 429 -> 200 共 3 次尝试");
        assert!(reqs.iter().all(|r| r.method == "GET"));
        assert!(reqs.iter().all(|r| r.url.ends_with("/user")));
        assert_eq!(
            *sleeps.lock().unwrap(),
            vec![Duration::from_millis(300), Duration::from_secs(2)]
        );
    }

    #[test]
    fn get_retries_network_errors_and_preserves_final_error() {
        let msg = "连接 GitHub 超时。请确认网络能访问 GitHub：在代理软件（v2rayN / Clash 等）里开启「系统代理」，或设置 HTTPS_PROXY 环境变量后重启应用";
        let (gh, fake, sleeps) = scripted_client(vec![
            network_attempt(msg),
            network_attempt(msg),
            network_attempt(msg),
        ]);
        let err = gh.get_user("tok").unwrap_err();
        assert_eq!(err, GhError::Network(msg.to_string()));
        assert_eq!(err.to_string(), msg, "最终失败保留原有可读中文错误");
        assert_eq!(fake.seen().len(), 3, "最多重试 2 次（总 3 次尝试）");
        assert_eq!(
            *sleeps.lock().unwrap(),
            vec![Duration::from_millis(300), Duration::from_millis(900)]
        );

        // 第一次超时后恢复：第二次成功，不再多请求。
        let (gh, fake, sleeps) = scripted_client(vec![
            network_attempt("连接被中断（GitHub 提前断开了连接），多半是网络不稳定，重试一次通常就好"),
            response_attempt(200, r#"{"login":"bob","id":2}"#, None),
        ]);
        assert_eq!(gh.get_user("tok").unwrap().login, "bob");
        assert_eq!(fake.seen().len(), 2);
        assert_eq!(*sleeps.lock().unwrap(), vec![Duration::from_millis(300)]);
    }

    #[test]
    fn get_stops_after_max_retries_and_caps_retry_after_total_wait() {
        let busy = r#"{"message":"Service Unavailable"}"#;
        let (gh, fake, sleeps) = scripted_client(vec![
            response_attempt(503, busy, Some("3600")),
            response_attempt(503, busy, Some("3600")),
            response_attempt(503, busy, Some("3600")),
        ]);
        let err = gh.get_user("t").unwrap_err();
        assert_eq!(err, GhError::Http(503, "Service Unavailable".into()));
        assert_eq!(fake.seen().len(), 3);
        let recorded = sleeps.lock().unwrap().clone();
        assert_eq!(recorded, vec![Duration::from_millis(MAX_RETRY_DELAY_MS); 2]);
        let total: Duration = recorded.iter().sum();
        assert!(
            total <= Duration::from_millis(MAX_TOTAL_RETRY_WAIT_MS),
            "两次重试等待总时长必须有上限：{total:?}"
        );
    }

    #[test]
    fn auth_validation_and_read_errors_are_not_retried() {
        let (gh, fake, sleeps) = scripted_client(vec![
            response_attempt(401, r#"{"message":"Bad credentials"}"#, Some("1")),
            response_attempt(403, r#"{"message":"API rate limit exceeded"}"#, Some("1")),
            response_attempt(404, r#"{"message":"Not Found"}"#, Some("1")),
            response_attempt(422, r#"{"message":"Validation Failed"}"#, None),
        ]);
        assert_eq!(gh.get_user("t").unwrap_err(), GhError::Auth);
        assert_eq!(gh.list_private_repos("t").unwrap_err(), GhError::RateLimit);
        assert_eq!(gh.get_repo("t", "o", "r").unwrap_err(), GhError::NotFound);
        assert_eq!(
            gh.get_user("t").unwrap_err(),
            GhError::Http(422, "Validation Failed".into())
        );
        assert_eq!(fake.seen().len(), 4, "4xx 鉴权/权限/校验错误不重试");
        assert!(sleeps.lock().unwrap().is_empty());

        let msg = "GitHub 响应超过读取上限（24 MiB），已中止读取";
        let (gh, fake, sleeps) = scripted_client(vec![permanent_attempt(msg)]);
        let err = gh.get_user("t").unwrap_err();
        assert_eq!(err, GhError::Network(msg.to_string()));
        assert_eq!(fake.seen().len(), 1, "响应读取失败重试没有意义");
        assert!(sleeps.lock().unwrap().is_empty());
    }

    #[test]
    fn non_get_only_retries_429_and_preserves_final_errors() {
        // POST 500：可能已经创建了 blob/tree/commit，不能重试（哪怕带 Retry-After）。
        let (gh, fake, sleeps) = scripted_client(vec![response_attempt(
            500,
            r#"{"message":"boom"}"#,
            Some("1"),
        )]);
        let err = gh.create_blob("t", "o", "r", "x").unwrap_err();
        assert_eq!(err, GhError::Http(500, "boom".into()));
        assert_eq!(fake.seen().len(), 1);
        assert_eq!(fake.seen()[0].method, "POST");
        assert!(sleeps.lock().unwrap().is_empty());

        // PATCH 503：远端可能已更新分支，同样不重试。
        let (gh, fake, sleeps) = scripted_client(vec![response_attempt(
            503,
            r#"{"message":"unavailable"}"#,
            None,
        )]);
        let err = gh.update_branch("t", "o", "r", "main", "sha").unwrap_err();
        assert_eq!(err, GhError::Http(503, "unavailable".into()));
        assert_eq!(fake.seen().len(), 1);
        assert_eq!(fake.seen()[0].method, "PATCH");
        assert!(sleeps.lock().unwrap().is_empty());

        // POST 429：明确未处理，允许重试；Retry-After 被钳制，最终仍返回限流错误。
        let rate = r#"{"message":"API rate limit exceeded"}"#;
        let (gh, fake, sleeps) = scripted_client(vec![
            response_attempt(429, rate, Some("3600")),
            response_attempt(429, rate, Some("3600")),
            response_attempt(429, rate, Some("3600")),
        ]);
        let err = gh.create_blob("t", "o", "r", "x").unwrap_err();
        assert_eq!(err, GhError::RateLimit);
        assert_eq!(fake.seen().len(), 3);
        let recorded = sleeps.lock().unwrap().clone();
        assert_eq!(recorded, vec![Duration::from_millis(MAX_RETRY_DELAY_MS); 2]);
        assert!(
            recorded.iter().sum::<Duration>() <= Duration::from_millis(MAX_TOTAL_RETRY_WAIT_MS)
        );
    }

    #[test]
    fn default_send_attempt_supports_retry_for_send_only_transports() {
        struct SendOnly(Mutex<VecDeque<(u16, String)>>);
        impl Transport for SendOnly {
            fn send(&self, _req: &HttpRequest) -> Result<HttpResponse, String> {
                let (status, body) = self
                    .0
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or((500, "exhausted".into()));
                Ok(HttpResponse { status, body })
            }
        }
        let (sleeper, sleeps) = sleep_recorder();
        let gh = Github::with_transport_and_sleeper(
            Box::new(SendOnly(Mutex::new(VecDeque::from([
                (503, "busy".to_string()),
                (200, r#"{"login":"dora","id":4}"#.to_string()),
            ])))),
            sleeper,
        );
        assert_eq!(gh.get_user("t").unwrap().login, "dora");
        assert_eq!(*sleeps.lock().unwrap(), vec![Duration::from_millis(300)]);
    }

    #[test]
    fn ureq_transport_reads_retry_after_and_retries_over_loopback_http() {
        let (url, server) = spawn_loopback(vec![
            (
                503,
                vec![("Retry-After", "1")],
                r#"{"message":"busy"}"#.to_string(),
            ),
            (200, vec![], r#"{"ok":true}"#.to_string()),
        ]);
        let (sleeper, sleeps) = sleep_recorder();
        let gh = Github::with_transport_and_sleeper(Box::new(UreqTransport::direct()), sleeper);
        let resp = gh
            .send("GET", &url, Some("tok"), None, "application/vnd.github+json")
            .expect("503 后应重试并成功");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, r#"{"ok":true}"#);
        assert_eq!(*sleeps.lock().unwrap(), vec![Duration::from_secs(1)]);
        server.join().unwrap();
    }

    /// 真实设备流：需要人在浏览器里完成授权，因此必须显式设 NOTESBOOK_DEVICE_FLOW_TEST=1。
    /// 只验证 device_code_start / 轮询 / get_user 三段的真实响应；不会写凭据管理器。
    #[test]
    #[ignore = "需要真实浏览器完成设备授权；设 NOTESBOOK_DEVICE_FLOW_TEST=1 后加 --ignored"]
    fn live_github_device_flow() {
        if std::env::var("NOTESBOOK_DEVICE_FLOW_TEST").ok().as_deref() != Some("1") {
            eprintln!("跳过：未设置 NOTESBOOK_DEVICE_FLOW_TEST=1");
            return;
        }
        let gh = Github::new();
        let dc = gh.device_code_start(BUILTIN_CLIENT_ID).expect("请求设备码");
        eprintln!("DEVICE_FLOW_USER_CODE={}", dc.user_code);
        eprintln!("DEVICE_FLOW_VERIFY={}", dc.verification_uri);
        let deadline = std::time::Instant::now()
            + std::time::Duration::from_secs((dc.expires_in.max(0) as u64).min(900));
        let mut interval = dc.interval.max(5) as u64;
        loop {
            if std::time::Instant::now() > deadline {
                panic!("设备码过期，未在浏览器里完成授权");
            }
            std::thread::sleep(std::time::Duration::from_secs(interval));
            match gh.device_token_poll(BUILTIN_CLIENT_ID, &dc.device_code).expect("轮询访问令牌") {
                TokenPoll::Authorized(tok) => {
                    let u = gh.get_user(&tok).expect("用设备流 token 读用户");
                    assert_eq!(u.login, "xushankun");
                    eprintln!("DEVICE_FLOW_OK login={}", u.login);
                    return;
                }
                TokenPoll::Pending => {}
                TokenPoll::SlowDown(s) => interval = s.max(5) as u64,
                other => panic!("设备流失败：{other:?}"),
            }
        }
    }
}
