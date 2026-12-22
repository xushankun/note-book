use serde::{Deserialize, Serialize};

/// 一条便笺。时间戳统一为 UTC 毫秒。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub color: Option<String>,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

/// 列表项：正文只在需要时加载，列表查询不返回完整 content。
/// 一条桌面贴纸窗的记录。
///
/// `deleted_at` 透传给前端：便笺进了回收站时窗口要关，但记录保留 ——
/// 用户从回收站恢复后贴纸应当自动回来，而不是让他重新贴一遍。
/// 贴纸窗勾掉一条待办后的结果。
///
/// 直接带回新正文：贴纸窗据此就地重渲染，不必再发一次 get_note。
/// 同时广播给主窗（见命令层），主窗只需刷新列表里的待办计数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerToggle {
    /// 这一行翻完之后是否已完成。
    pub done: bool,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerRow {
    pub note_id: String,
    pub title: String,
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub width: i64,
    pub height: i64,
    pub always_on_top: bool,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: String,
    pub title: String,
    pub color: Option<String>,
    pub pinned: bool,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    /// 搜索命中时的片段（含关键词前后文），无搜索时为 None。
    pub snippet: Option<String>,
    /// 未完成待办数。
    pub open_todos: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// 每个字段都必须能单独缺省。
    ///
    /// 原来只有 font_family / global_shortcut 带 default，
    /// 而 theme / font_size / sidebar_width /
    /// close_to_tray_hint_shown 没有。而 `settings()` 的兜底是「整份 JSON
    /// 解析失败就回落默认值」—— 只要以后新增一个必填字段，或者某个老版本
    /// 恰好没写这一项，用户的主题、字号、侧栏宽会**一起**被悄悄重置。
    ///
    /// 这条是 2026-12-12 写迁移夹具时测出来的：手工造了一份缺
    /// `closeToTrayHintShown` 的老配置，读回来 theme 变成 system。
    /// 缺一个字段就丢全部偏好，代价和「字段不兼容」完全不成比例。
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_font_size")]
    pub font_size: String,
    /// 界面与正文字体标识（system / yahei / source / kaiti / dengxian）。
    ///
    /// 同样要 `#[serde(default)]`：老配置里没有这个字段，缺了会让整份
    /// settings 反序列化失败，进而把主题、字号、侧栏宽一起重置。
    /// 存标识而不是完整 CSS 栈：字体栈是前端的事，改栈不该动已有数据。
    #[serde(default = "default_font_family")]
    pub font_family: String,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: i64,
    #[serde(default)]
    pub close_to_tray_hint_shown: bool,
    /// 唤出窗口的全局快捷键，形如 `Ctrl+Alt+N`；空串表示关闭。
    ///
    /// 用 `Option` + `#[serde(default)]` 而不是裸 String：老版本存下来的
    /// settings JSON 里没有这个字段，反序列化会失败 —— 而 `settings()` 的
    /// 兜底是「解析失败回落默认值」，等于把用户的主题、字号、侧栏宽
    /// 全部悄悄重置。加 default 才能真正兼容旧配置。
    #[serde(default = "default_global_shortcut")]
    pub global_shortcut: String,
}

fn default_theme() -> String {
    "system".to_string()
}

fn default_font_size() -> String {
    "md".to_string()
}

fn default_sidebar_width() -> i64 {
    258
}

fn default_global_shortcut() -> String {
    "Ctrl+Alt+N".to_string()
}

fn default_font_family() -> String {
    "system".to_string()
}

impl Default for Settings {
    fn default() -> Self {
        // 刻意复用上面几个 default 函数：这些值在「字段缺省的 JSON」和
        // 「全新安装」两条路径上必须是同一个，写两遍迟早会不一致。
        Self {
            theme: default_theme(),
            font_size: default_font_size(),
            font_family: default_font_family(),
            sidebar_width: default_sidebar_width(),
            close_to_tray_hint_shown: false,
            global_shortcut: default_global_shortcut(),
        }
    }
}

/// 窗口尺寸记录。统一使用客户区口径（inner_size ↔ set_size）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub data_dir: String,
    pub db_path: String,
    pub note_count: i64,
    pub trash_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub path: String,
    pub note_count: i64,
    pub size_bytes: u64,
    pub integrity_ok: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// 恢复后库里的便笺条数
    pub note_count: i64,
    /// 恢复前自动生成的备份路径（出事能退回去）
    pub auto_backup: String,
    /// 备份文件里原本的条数，用于和 note_count 对照
    pub source_count: i64,
}

/// 已登录的 GitHub 用户（只保留展示需要的字段；token 单独放凭据管理器）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GithubUser {
    pub login: String,
    pub id: i64,
    #[serde(default)]
    pub name: Option<String>,
}

/// 绑定的私有同步仓库。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoRef {
    pub owner: String,
    pub name: String,
    pub default_branch: String,
}

impl RepoRef {
    pub fn full_name(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

/// 单个可同步配置字段的修改戳。合并时比较 (modified_at, device_id)。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    #[serde(default)]
    pub modified_at: i64,
    #[serde(default)]
    pub device_id: String,
}

/// 四个可同步配置字段各自的修改戳。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsMeta {
    pub theme: Stamp,
    pub font_size: Stamp,
    pub font_family: Stamp,
    pub sidebar_width: Stamp,
}

/// 本机同步状态（存在 settings 表 key='sync'，不参与同步）。
///
/// 所有字段都带 serde default：老版本没有这个键、或以后加字段，
/// 都不能让整份状态解析失败 —— 失败会退回默认值，等于把用户绑定的仓库忘掉。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncState {
    /// 用户在设置页填的 OAuth App client_id（可选，本地状态）。
    pub client_id: Option<String>,
    pub user: Option<GithubUser>,
    pub repo: Option<RepoRef>,
    pub auto: bool,
    pub last_sync_at: Option<i64>,
    /// 最近一次尝试同步的时间（成功或失败都算），自动同步按它节流。
    pub last_attempt_at: Option<i64>,
    pub last_commit: Option<String>,
    /// "ok" | "error"
    pub last_result: Option<String>,
    pub last_error: Option<String>,
    /// 上次成功同步的结果文案（显示在设置页状态行）
    pub last_message: Option<String>,
    pub settings_meta: SettingsMeta,
}

impl Default for SyncState {
    fn default() -> Self {
        Self {
            client_id: None,
            user: None,
            repo: None,
            auto: true,
            last_sync_at: None,
            last_attempt_at: None,
            last_commit: None,
            last_result: None,
            last_error: None,
            last_message: None,
            settings_meta: SettingsMeta::default(),
        }
    }
}

/// 设备流登录开始后返回给前端的码。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLogin {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: i64,
    pub interval: i64,
}

/// 正在等待授权的设备码登录（重新打开设置页时据此恢复等待界面）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingLogin {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_at: i64,
}

/// 设置页显示的同步状态。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// 是否已经有可用的 client_id（内置 / 环境变量 / 设置页填写）。
    pub configured: bool,
    /// client_id 是否来自构建或环境变量（是的话设置页不再显示输入框）。
    pub client_id_from_config: bool,
    pub logged_in: bool,
    pub user: Option<GithubUser>,
    pub repo: Option<RepoRef>,
    pub auto: bool,
    pub syncing: bool,
    pub last_sync_at: Option<i64>,
    pub last_result: Option<String>,
    pub last_error: Option<String>,
    /// 上次成功同步的结果文案
    pub last_message: Option<String>,
    /// 正在等待浏览器授权的设备码；null 表示当前没有进行中的登录
    pub pending: Option<PendingLogin>,
    pub note_count: i64,
}

/// 一次同步的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    /// 从远端合并进本地的便笺条数（新增 / 更新 / 删除）。
    pub pulled: usize,
    /// 是否向远端产生了新提交。
    pub pushed: bool,
    pub total_notes: usize,
    pub commit: Option<String>,
    pub message: String,
}

/// 同步快照里的一条便笺（含回收站状态与同步戳）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncNote {
    pub id: String,
    pub content: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    /// 同步用的最后修改时间：任何会被同步的字段变更都会 bump 它。
    #[serde(default)]
    pub modified_at: i64,
    /// 最后修改来自哪台设备（同一毫秒冲突时的确定性 tie-break）。
    #[serde(default)]
    pub device_id: String,
}

/// 已彻底删除便笺的墓碑：防止离线设备把已删便笺复活。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncTombstone {
    pub id: String,
    pub purged_at: i64,
    #[serde(default)]
    pub device_id: String,
}

/// 从云端历史版本恢复的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSnapshotResult {
    /// 恢复前本地数据的自动备份路径（.nbbackup）
    pub backup_path: String,
    pub note_count: usize,
    pub commit: Option<String>,
    pub message: String,
}
