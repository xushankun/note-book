//! 对前端暴露的命令层。这一层只做参数转换与状态加锁，业务逻辑在 core/。

use tauri::{AppHandle, State};

use crate::core::db::Db;
use crate::model::{
    AppInfo, BackupResult, Note, NoteSummary, RemindState, RestoreResult, Settings, VersionItem,
};
use crate::AppState;

/// 取数据库锁的统一入口，避免每个命令重复 match。
fn with_db<T>(state: &State<'_, AppState>, f: impl FnOnce(&mut Db) -> Result<T, crate::error::AppError>) -> Result<T, String> {
    let mut guard = state.db.lock().map_err(|e| format!("数据库锁不可用：{e}"))?;
    f(&mut guard).map_err(|e| e.to_string())
}

// ---------- 便笺 ----------

#[tauri::command]
pub fn list_notes(
    state: State<'_, AppState>,
    query: Option<String>,
    color: Option<String>,
    include_trash: Option<bool>,
) -> Result<Vec<NoteSummary>, String> {
    let q = query.unwrap_or_default();
    let c = color.filter(|s| !s.is_empty());
    with_db(&state, |db| {
        db.list(&q, c.as_deref(), include_trash.unwrap_or(false))
    })
}

#[tauri::command]
pub fn get_note(state: State<'_, AppState>, id: String) -> Result<Option<Note>, String> {
    with_db(&state, |db| db.get(&id))
}

#[tauri::command]
pub fn save_note(state: State<'_, AppState>, id: String, content: String) -> Result<bool, String> {
    with_db(&state, |db| db.save(&id, &content))
}

#[tauri::command]
pub fn create_note(
    state: State<'_, AppState>,
    content: String,
    color: Option<String>,
) -> Result<Note, String> {
    with_db(&state, |db| db.create(&content, color.as_deref()))
}

#[tauri::command]
pub fn delete_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.trash(&id))
}

#[tauri::command]
pub fn restore_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.restore(&id))
}

#[tauri::command]
pub fn purge_note(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.purge(&id))
}

#[tauri::command]
pub fn empty_trash(state: State<'_, AppState>) -> Result<i64, String> {
    with_db(&state, |db| db.empty_trash())
}

#[tauri::command]
pub fn list_trash(state: State<'_, AppState>) -> Result<Vec<NoteSummary>, String> {
    with_db(&state, |db| db.list("", None, true))
}

#[tauri::command]
pub fn set_color(state: State<'_, AppState>, id: String, color: Option<String>) -> Result<(), String> {
    with_db(&state, |db| db.set_color(&id, color.as_deref()))
}

#[tauri::command]
pub fn toggle_pin(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |db| db.toggle_pin(&id))
}

// ---------- 提醒 ----------

#[tauri::command]
pub fn set_reminder(state: State<'_, AppState>, id: String, at: i64) -> Result<(), String> {
    with_db(&state, |db| db.set_reminder(&id, at))
}

#[tauri::command]
pub fn clear_reminder(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.clear_reminder(&id))
}

#[tauri::command]
pub fn due_reminders(state: State<'_, AppState>, now: i64) -> Result<Vec<Note>, String> {
    with_db(&state, |db| db.due_reminders(now))
}

#[tauri::command]
pub fn mark_reminder_fired(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.mark_reminder(&id, RemindState::Fired))
}

#[tauri::command]
pub fn mark_reminder_missed(state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.mark_reminder(&id, RemindState::Missed))
}

// ---------- 历史版本 ----------

#[tauri::command]
pub fn list_versions(state: State<'_, AppState>, id: String) -> Result<Vec<VersionItem>, String> {
    with_db(&state, |db| db.versions(&id))
}

#[tauri::command]
pub fn restore_version(
    state: State<'_, AppState>,
    id: String,
    content: String,
) -> Result<(), String> {
    with_db(&state, |db| db.restore_version(&id, &content))
}

// ---------- 设置 ----------

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<Settings, String> {
    with_db(&state, |db| Ok(db.settings()))
}

#[tauri::command]
pub fn update_settings(state: State<'_, AppState>, settings: Settings) -> Result<Option<String>, String> {
    let autostart = settings.autostart;
    // 设置必须无条件存下来：主题/字号是用户当下就要看到效果的，
    // 不能因为「开机自启写注册表失败」而被整体回滚。
    with_db(&state, |db| db.save_settings(&settings))?;

    // 自启需要动注册表，可能被组策略/安全软件拦截。
    // 这里只作为警告回传，由前端提示「其余设置已生效，自启未成功」。
    if let Err(e) = crate::core::platform::set_autostart(autostart) {
        return Ok(Some(e.to_string()));
    }
    Ok(None)
}

// ---------- 导出与备份 ----------

#[tauri::command]
pub fn export_all(state: State<'_, AppState>, path: String) -> Result<usize, String> {
    with_db(&state, |db| {
        db.export_all_markdown(std::path::Path::new(&path))
    })
}

#[tauri::command]
pub fn export_note(state: State<'_, AppState>, id: String, path: String) -> Result<(), String> {
    with_db(&state, |db| {
        let note = db.get(&id)?.ok_or_else(|| crate::error::AppError::NotFound(id.clone()))?;
        let body = format!(
            "---\ntitle: {:?}\ncreated: {}\nupdated: {}\ncolor: {}\npinned: {}\n---\n\n{}",
            note.title,
            note.created_at,
            note.updated_at,
            note.color.clone().unwrap_or_else(|| "null".into()),
            note.pinned,
            note.content
        );
        std::fs::write(&path, body)?;
        Ok(())
    })
}

#[tauri::command]
pub fn backup_database(state: State<'_, AppState>, path: String) -> Result<BackupResult, String> {
    with_db(&state, |db| db.backup(std::path::Path::new(&path)))
}

/// 从 .nbbackup 恢复。恢复前会自动把当前数据备份到同目录，
/// 返回 autoBackup 路径供前端展示「出事能退回哪里」。
#[tauri::command]
pub fn restore_backup(state: State<'_, AppState>, path: String) -> Result<RestoreResult, String> {
    with_db(&state, |db| db.restore_backup(std::path::Path::new(&path)))
}

/// 合并 WAL，让 notes.db 可被用户手动安全复制。
#[tauri::command]
pub fn checkpoint_wal(state: State<'_, AppState>) -> Result<(), String> {
    with_db(&state, |db| db.checkpoint())
}

#[tauri::command]
pub fn reveal_data_dir(state: State<'_, AppState>) -> Result<(), String> {
    let p = with_db(&state, |db| Ok(db.db_path().display().to_string()))?;
    crate::core::platform::reveal_in_explorer(&p).map_err(|e| e.to_string())
}

// ---------- 应用信息 ----------

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Result<AppInfo, String> {
    with_db(&state, |db| db.app_info())
}

/// 前端就绪后调用：此时才显示窗口，避免白屏闪烁。
#[tauri::command]
pub fn frontend_ready(app: AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(())
}
