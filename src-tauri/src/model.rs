use serde::{Deserialize, Serialize};

/// 提醒状态。与前端 TS 类型一一对应（serde snake_case）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemindState {
    None,
    Pending,
    Fired,
    Missed,
}

impl RemindState {
    pub fn as_str(self) -> &'static str {
        match self {
            RemindState::None => "none",
            RemindState::Pending => "pending",
            RemindState::Fired => "fired",
            RemindState::Missed => "missed",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "pending" => RemindState::Pending,
            "fired" => RemindState::Fired,
            "missed" => RemindState::Missed,
            _ => RemindState::None,
        }
    }
}

/// 一条便笺。时间戳统一为 UTC 毫秒。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub color: Option<String>,
    pub pinned: bool,
    pub remind_at: Option<i64>,
    pub remind_state: RemindState,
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
    pub remind_at: Option<i64>,
    pub remind_state: RemindState,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    /// 搜索命中时的片段（含关键词前后文），无搜索时为 None。
    pub snippet: Option<String>,
    /// 未完成待办数。
    pub open_todos: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionItem {
    pub content: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: String,
    pub font_size: String,
    /// 界面与正文字体标识（system / yahei / source / kaiti / dengxian）。
    ///
    /// 同样要 `#[serde(default)]`：老配置里没有这个字段，缺了会让整份
    /// settings 反序列化失败，进而把主题、字号、侧栏宽一起重置。
    /// 存标识而不是完整 CSS 栈：字体栈是前端的事，改栈不该动已有数据。
    #[serde(default = "default_font_family")]
    pub font_family: String,
    pub sidebar_width: i64,
    pub close_to_tray_hint_shown: bool,
    /// 唤出窗口的全局快捷键，形如 `Ctrl+Alt+N`；空串表示关闭。
    ///
    /// 用 `Option` + `#[serde(default)]` 而不是裸 String：老版本存下来的
    /// settings JSON 里没有这个字段，反序列化会失败 —— 而 `settings()` 的
    /// 兜底是「解析失败回落默认值」，等于把用户的主题、字号、侧栏宽
    /// 全部悄悄重置。加 default 才能真正兼容旧配置。
    #[serde(default = "default_global_shortcut")]
    pub global_shortcut: String,
    /// 首启引导条是否已被用户关掉。
    ///
    /// 加 `#[serde(default)]`（bool 默认 false）：老配置里没有这一项，
    /// 缺字段会让整份 settings 反序列化失败 —— 而 `settings()` 的兜底是
    /// 「解析失败回落默认值」，等于把主题、字号、侧栏宽一起悄悄重置。
    ///
    /// 默认 false 意味着**升级上来的老用户也会看到一次引导条**。这是
    /// 有意为之：他们同样从没被告知过全局快捷键，而这条提示只出现一次，
    /// 关掉后永久不再出现。
    #[serde(default)]
    pub first_run_tip_shown: bool,
    /// 本地使用统计开关（PRD NFR-11：仅存本地、不含正文、可关闭）。
    ///
    /// 默认**开启**：不开启就拿不到 M-06（找回成功率）与 M-07（周留存）的
    /// 任何数据，产品无法回答「有没有用」。但它是可关的，且关掉后不再写入。
    #[serde(default = "default_true")]
    pub usage_stats_enabled: bool,
}

fn default_true() -> bool {
    true
}

fn default_global_shortcut() -> String {
    "Ctrl+Alt+N".to_string()
}

fn default_font_family() -> String {
    "system".to_string()
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            font_size: "md".into(),
            font_family: default_font_family(),
            sidebar_width: 258,
            close_to_tray_hint_shown: false,
            global_shortcut: default_global_shortcut(),
            first_run_tip_shown: false,
            usage_stats_enabled: true,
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
