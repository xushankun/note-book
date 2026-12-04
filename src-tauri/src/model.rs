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
    pub sidebar_width: i64,
    pub autostart: bool,
    pub close_to_tray_hint_shown: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            font_size: "md".into(),
            sidebar_width: 258,
            autostart: false,
            close_to_tray_hint_shown: false,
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
