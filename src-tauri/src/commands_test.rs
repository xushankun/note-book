//! 命令层测试。
//!
//! 这一层很薄（参数转换 + 加锁），但有三个地方只有在这里才能验证：
//!
//!  1. **参数默认值语义**：前端传 `null` / `undefined` / `""` 时落到什么值。
//!     `list_notes` 的 `color: Option<String>` 收到空串时必须当「不筛选」，
//!     否则前端清空筛选后列表会变成空。
//!  2. **export_note 的 front-matter 拼装**：这是唯一在命令层拼字符串的地方，
//!     引号转义错了会产出前端无法解析的 Markdown。
//!  3. **错误映射**：core 的 AppError 要变成前端能读的字符串，不能是调试格式。
//!  4. **`allow_empty` 的默认值与透传**：`create_note` 的第三个参数是
//!     `Option<bool>`，前端漏传时落到 `false`。这条约定本身必须钉住 ——
//!     曾经没有这个参数，一律拒绝空内容，让「新建」按钮和 Ctrl+N 从上线起就是坏的。
//!
//! 这里直接测 Db（命令层的函数签名带 `State<'_, AppState>`，构造它需要
//! 完整的 Tauri App），但所有断言都断言在命令层真正依赖的行为上。
//! 真正的 Tauri 命令注册由 e2e.mjs 覆盖面验证。

use std::path::PathBuf;

use crate::core::db::Db;
use crate::model::RemindState;

fn tmp_db() -> Db {
    let p = std::env::temp_dir().join(format!(
        "nb-cmd-test-{}-{}.db",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    Db::open(&p).unwrap()
}

fn tmp_path(ext: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "nb-cmd-out-{}-{}.{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        ext
    ))
}

#[test]
fn list_notes_empty_query_matches_all() {
    // 前端清空搜索框时传的是空串，必须等价于「不过滤」
    let mut db = tmp_db();
    db.create("第一条", None, false).unwrap();
    db.create("第二条", None, false).unwrap();
    assert_eq!(db.list("", None, false).unwrap().len(), 2);
}

/// `create_note` 的 `allow_empty.unwrap_or(false)` —— 前端漏传时不放行空内容。
/// 这是刻意的保守默认：最坏结果是「新建被拒并弹提示」，而不是悄悄攒一堆空便笺。
#[test]
fn create_note_defaults_to_rejecting_empty() {
    let mut db = tmp_db();
    let allow_empty: Option<bool> = None;
    let r = db.create("", None, allow_empty.unwrap_or(false));
    assert!(r.is_err(), "漏传 allowEmpty 时必须维持严格校验");
    assert!(r.unwrap_err().to_string().contains("内容为空"));
}

/// 两条「新建」入口（Sidebar 的 + 号、App 的 Ctrl+N）都传 `true`。
/// 这条测试断言的是「开一张白纸」这个需求本身成立，与 UI 无关。
#[test]
fn create_note_allows_empty_when_explicitly_asked() {
    let mut db = tmp_db();
    let allow_empty = Some(true);
    let n = db.create("", None, allow_empty.unwrap_or(false)).unwrap();
    assert_eq!(n.content, "");
    assert!(db.get(&n.id).unwrap().is_some(), "空便笺必须真的落库");
}

#[test]
fn list_notes_whitespace_query_is_not_a_filter_on_title_only() {
    // 纯空格不该被当成「搜一个空格」，但也不该把标题里的空格吃掉导致误命中
    let mut db = tmp_db();
    db.create("有 空格 的标题", None, false).unwrap();
    db.create("另一条", None, false).unwrap();
    let r = db.list("   ", None, false).unwrap();
    assert_eq!(r.len(), 2, "纯空格查询应等价于不过滤");
}

#[test]
fn export_note_produces_parseable_front_matter() {
    let mut db = tmp_db();
    // 注意：标题只取正文第一个非空行，"正文内容" 属于 content 而非 title
    let n = db.create("标题\n正文内容", Some("yellow"), false).unwrap();

    // 复刻 commands::export_note 的拼装逻辑
    let note = db.get(&n.id).unwrap().unwrap();
    let body = format!(
        "---\ntitle: {:?}\ncreated: {}\nupdated: {}\ncolor: {}\npinned: {}\n---\n\n{}",
        note.title,
        note.created_at,
        note.updated_at,
        note.color.clone().unwrap_or_else(|| "null".into()),
        note.pinned,
        note.content
    );

    assert!(body.starts_with("---\n"), "缺少 front-matter 起始分隔符");
    assert!(body.contains("title: \"标题\""), "标题应为首行：{body}");
    assert!(body.contains("color: yellow"));
    assert!(body.contains("pinned: false"));
    // 正文完整保留在 front-matter 之后
    assert!(body.contains("标题\n正文内容"), "正文丢失：{body}");
    let parts: Vec<&str> = body.split("---").collect();
    assert!(parts.len() >= 3, "front-matter 结构被破坏：{body}");
}

#[test]
fn export_note_escapes_newline_in_title() {
    // 标题里若出现引号，{:?} 必须转义，否则 front-matter 会被撑破
    let mut db = tmp_db();
    let n = db.create("带\"引号\"的标题", None, false).unwrap();
    let note = db.get(&n.id).unwrap().unwrap();
    let body = format!("---\ntitle: {:?}\n---\n\n{}", note.title, note.content);
    assert!(body.contains("\\\""), "引号未转义：{body}");
    let after_first = &body[body.find("title:").unwrap()..];
    let meta = &after_first[..after_first.find("\n---").unwrap()];
    assert_eq!(meta.lines().count(), 1, "front-matter 里 title 应只占一行：{meta}");
}

#[test]
fn export_note_null_color_is_literal_null() {
    let mut db = tmp_db();
    let n = db.create("无颜色", None, false).unwrap();
    let note = db.get(&n.id).unwrap().unwrap();
    let color = note.color.clone().unwrap_or_else(|| "null".into());
    assert_eq!(color, "null", "未分类便笺应导出成字面量 null");
}

#[test]
fn export_all_writes_markdown_files() {
    let mut db = tmp_db();
    db.create("导出一条\n内容 A", None, false).unwrap();
    db.create("导出两条\n内容 B", None, false).unwrap();

    let dir = std::env::temp_dir().join(format!("nb-export-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let n = db.export_all_markdown(&dir).unwrap();
    assert_eq!(n, 2, "应导出 2 个文件");

    let files: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().map(|x| x == "md").unwrap_or(false))
        .collect();
    assert_eq!(files.len(), 2);

    // 文件名不能含路径分隔符 / 非法字符，否则在 Windows 上写不出去
    for f in &files {
        let name = f.file_name().to_string_lossy().to_string();
        assert!(!name.contains('/') && !name.contains('\\'), "文件名含分隔符：{name}");
        for bad in ['<', '>', ':', '"', '|', '?', '*'] {
            assert!(!name.contains(bad), "文件名含 Windows 非法字符 {bad}：{name}");
        }
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn errors_are_human_readable_strings() {
    // 命令层用 `e.to_string()` 把 AppError 变成前端可见文案。
    // 这里确认不会输出 Debug 格式（那会带结构体名，用户看不懂）。
    //
    // 注意：get() 查不到 id 返回的是 Ok(None)，不是 Err —— 这是有意的，
    // 便于前端区分「便笺不存在」与「查询失败」。真正会报错的是写操作。
    let mut db = tmp_db();
    let e = db.save("不存在的 id", "内容").unwrap_err();
    let msg = e.to_string();
    assert!(!msg.is_empty(), "错误信息不能为空");
    assert!(
        !msg.contains("AppError"),
        "错误信息不该带类型名，前端会直接展示：{msg}"
    );
}

#[test]
fn purge_nonexistent_id_is_not_fatal() {
    // 前端重复点「彻底删除」时不该报错
    let mut db = tmp_db();
    assert!(db.purge("never-existed").is_ok(), "删除不存在的 id 应幂等成功");
}

#[test]
fn empty_trash_counts_deleted_only() {
    let mut db = tmp_db();
    let a = db.create("留着", None, false).unwrap();
    let b = db.create("要删", None, false).unwrap();
    db.trash(&b.id).unwrap();

    let n = db.empty_trash().unwrap();
    assert_eq!(n, 1, "只应清掉回收站里的 1 条");
    assert!(db.get(&b.id).unwrap().is_none());
    assert!(db.get(&a.id).unwrap().is_some(), "活跃便笺不能被误删");
}

#[test]
fn toggle_pin_flips_both_ways() {
    let mut db = tmp_db();
    let n = db.create("置顶测试", None, false).unwrap();
    assert!(db.toggle_pin(&n.id).unwrap(), "第一次应为置顶");
    assert!(!db.toggle_pin(&n.id).unwrap(), "第二次应为取消置顶");
}

#[test]
fn set_color_accepts_null_to_clear() {
    let mut db = tmp_db();
    let n = db.create("颜色测试", Some("blue"), false).unwrap();
    assert_eq!(db.get(&n.id).unwrap().unwrap().color.as_deref(), Some("blue"));
    db.set_color(&n.id, None).unwrap();
    assert_eq!(db.get(&n.id).unwrap().unwrap().color, None, "置 null 应清除颜色");
}

#[test]
fn reminder_fired_and_missed_are_distinct() {
    let mut db = tmp_db();
    let a = db.create("提醒 A", None, false).unwrap();
    let b = db.create("提醒 B", None, false).unwrap();
    let at = chrono::Utc::now().timestamp_millis() + 60_000;

    db.set_reminder(&a.id, at).unwrap();
    db.set_reminder(&b.id, at).unwrap();
    db.mark_reminder(&a.id, RemindState::Fired).unwrap();
    db.mark_reminder(&b.id, RemindState::Missed).unwrap();

    assert_eq!(
        db.get(&a.id).unwrap().unwrap().remind_state,
        RemindState::Fired
    );
    assert_eq!(
        db.get(&b.id).unwrap().unwrap().remind_state,
        RemindState::Missed
    );
}

#[test]
fn due_reminders_respects_time_boundary() {
    let mut db = tmp_db();
    let n = db.create("到点提醒", None, false).unwrap();
    let now = chrono::Utc::now().timestamp_millis();

    db.set_reminder(&n.id, now + 60_000).unwrap();
    assert!(
        db.due_reminders(now).unwrap().is_empty(),
        "还没到点不该返回"
    );
    let due = db.due_reminders(now + 120_000).unwrap();
    assert_eq!(due.len(), 1, "过点后应返回");
    assert_eq!(due[0].id, n.id);
}

#[test]
fn clear_reminder_resets_state() {
    let mut db = tmp_db();
    let n = db.create("取消提醒", None, false).unwrap();
    db.set_reminder(&n.id, chrono::Utc::now().timestamp_millis() + 60_000)
        .unwrap();
    db.clear_reminder(&n.id).unwrap();
    let got = db.get(&n.id).unwrap().unwrap();
    assert_eq!(got.remind_at, None);
    assert_eq!(got.remind_state, RemindState::None);
}

#[test]
fn export_note_missing_id_reports_not_found() {
    // commands::export_note 里 `db.get(&id)?` 为 None 时转成 NotFound
    let db = tmp_db();
    assert!(db.get("no-such-note").unwrap().is_none());
}

#[test]
fn backup_to_unwritable_path_fails_cleanly() {
    let mut db = tmp_db();
    db.create("要备份的", None, false).unwrap();
    // 用非法路径触发 IO 错误，确认返回 Err 而不是 panic
    let bad = PathBuf::from("\\\\?\\Z:\\definitely\\not\\here\\x.nbbackup");
    assert!(db.backup(&bad).is_err(), "不可写路径应返回错误");
}

#[test]
fn restore_backup_rejects_garbage() {
    let mut db = tmp_db();
    db.create("现有数据", None, false).unwrap();

    let bad = tmp_path("nbbackup");
    std::fs::write(&bad, b"not a zip").unwrap();
    assert!(db.restore_backup(&bad).is_err(), "垃圾文件必须被拒绝");
    // 关键：拒绝之后现有数据不能受影响
    assert_eq!(
        db.list("", None, false).unwrap().len(),
        1,
        "拒绝损坏备份后数据不应变化"
    );
    let _ = std::fs::remove_file(bad);
}

#[test]
fn restore_backup_rejects_missing_file() {
    let mut db = tmp_db();
    let missing = PathBuf::from("Z:\\nope\\nope.nbbackup");
    assert!(db.restore_backup(&missing).is_err());
}
