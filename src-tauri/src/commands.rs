//! 对前端暴露的命令层。这一层只做参数转换与状态加锁，业务逻辑在 core/。

use tauri::{AppHandle, Emitter, Manager, State};

use crate::core::db::Db;
use crate::core::update::{self, DownloadProgress, PendingUpdate, UpdateCheck};
use crate::model::{
    AppInfo, BackupResult, Note, NoteSummary, RestoreResult, Settings,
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
pub fn save_note(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    id: String,
    content: String,
) -> Result<bool, String> {
    let ok = with_db(&state, |db| db.save(&id, &content))?;
    // 告诉其它窗口（主要是这条便笺的贴纸窗）正文变了。
    // 写入者自己会收到并忽略 —— 见 EVENT_NOTE_CHANGED 的注释。
    broadcast_note_changed(&app, &id, window.label());
    Ok(ok)
}

/// 新建便笺。
///
/// `allowEmpty`：见 `db::create` 的注释 —— 「新建一条」需要一条空白便笺，
/// 「快速记录」则必须拒绝空内容。默认 false 保持原有严格行为，
/// 只有明确要"开一张白纸"的调用方才传 true。
#[tauri::command]
pub fn create_note(
    state: State<'_, AppState>,
    content: String,
    color: Option<String>,
    allow_empty: Option<bool>,
) -> Result<Note, String> {
    with_db(&state, |db| {
        db.create(&content, color.as_deref(), allow_empty.unwrap_or(false))
    })
}

#[tauri::command]
pub async fn delete_note(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.trash(&id))?;
    // 贴一条回收站里的便笺没意义，关窗；但记录留着，恢复后能自动贴回来
    crate::sticker_window::hide_for_trashed_note(&app, &id);
    Ok(())
}

#[tauri::command]
pub async fn restore_note(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.restore(&id))?;
    // 之前贴过的话，恢复后自动贴回来 —— 用户不用重新贴一遍
    crate::sticker_window::reopen_after_restore(&app, &id);
    Ok(())
}

#[tauri::command]
pub async fn purge_note(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    with_db(&state, |db| db.purge(&id))?;
    // 记录已被 purge 一起删掉，这里只负责把窗口收走
    crate::sticker_window::destroy(&app, &id);
    Ok(())
}

#[tauri::command]
pub async fn empty_trash(app: AppHandle, state: State<'_, AppState>) -> Result<i64, String> {
    let ids: Vec<String> = with_db(&state, |db| {
        Ok(db
            .list("", None, true)?
            .into_iter()
            .map(|n| n.id)
            .collect::<Vec<_>>())
    })?;
    let n = with_db(&state, |db| db.empty_trash())?;
    for id in ids {
        crate::sticker_window::destroy(&app, &id);
    }
    Ok(n)
}

#[tauri::command]
pub fn list_trash(state: State<'_, AppState>) -> Result<Vec<NoteSummary>, String> {
    with_db(&state, |db| db.list("", None, true))
}

#[tauri::command]
pub fn set_color(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    color: Option<String>,
) -> Result<(), String> {
    with_db(&state, |db| db.set_color(&id, color.as_deref()))?;
    // 贴纸底色跟着便笺颜色走，也要通知
    broadcast_note_changed(&app, &id, "main");
    Ok(())
}

#[tauri::command]
pub fn toggle_pin(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    with_db(&state, |db| db.toggle_pin(&id))
}

/// 拖动排序：传入拖动结束后**当前列表从上到下**的 id 顺序。
///
/// 传整段顺序而不是「从哪挪到哪」，是因为后者要靠前端算插入点，
/// 前端算错（比如拖到列表末尾）就会静默写错位置；而整段顺序是
/// 用户眼睛看到的结果，写进库就是那个结果。
#[tauri::command]
pub fn reorder_notes(state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    with_db(&state, |db| db.reorder(&ids))
}

/// 清掉没写过一个字的空白草稿（Ctrl+N 开了白纸又切走的情况）。
///
/// `keep` 是当前正在编辑的那条 —— 必须豁免，否则用户刚新建就被清掉。
/// 返回清掉的条数；0 表示没什么可清，前端不必刷新。
#[tauri::command]
pub fn drop_empty_drafts(state: State<'_, AppState>, keep: Option<String>) -> Result<i64, String> {
    with_db(&state, |db| db.drop_empty_drafts(keep.as_deref()))
}

// ---------- 设置 ----------

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<Settings, String> {
    with_db(&state, |db| Ok(db.settings()))
}

#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
) -> Result<Option<String>, String> {
    let global_shortcut = settings.global_shortcut.clone();

    // 改全局快捷键前先读旧值：新键注册失败时要能回退，
    // 否则用户把键改成了一个被占用的组合，结果连旧的也不能用了。
    let old_shortcut = with_db(&state, |db| Ok(db.settings().global_shortcut))?;

    // 设置必须无条件存下来：主题/字号是用户当下就要看到效果的。
    with_db(&state, |db| db.save_settings(&settings))?;

    // 通知所有贴纸窗：外观可能变了。
    //
    // 只传这三项而不是整份 Settings —— 贴纸窗只关心它们，多传业务配置
    // 只会诱使以后有人在那里读不该读的东西。前端负责把标识解析成字体栈
    // （见 lib/appearance.ts），后端不参与 CSS 的细节。
    let _ = app.emit(
        "app://appearance",
        serde_json::json!({
            "theme": settings.theme,
            "fontSize": settings.font_size,
            "fontFamily": settings.font_family,
        }),
    );

    let mut warnings: Vec<String> = Vec::new();

    // 开机自启不再是可配置项（v0.4.1 移除）。这里主动清一次遗留的注册表项：
    // 老版本勾过「开机自动启动」的用户，卸载或升级后不该还在偷偷自启 ——
    // 那是一个界面上已经找不到、却仍在生效的设置。清理失败只记警告，
    // 不挡住其它设置落库。
    if let Err(e) = crate::core::platform::clear_autostart() {
        warnings.push(e.to_string());
    }

    // 全局快捷键：改动才重新注册。热键服务可能拒绝（被占用），
    // 此时退回旧键并如实告知 —— 「设置里显示 Ctrl+Alt+N，实际按了没反应」
    // 比「提示注册失败」糟得多。
    if global_shortcut != old_shortcut {
        match crate::core::hotkey::apply(&app, &global_shortcut) {
            Ok(_) => {}
            Err(e) => {
                // 尽量把旧键恢复回去，恢复失败也不额外报错：
                // 用户此刻最需要知道的是"新键没生效"，不是"旧键也没了"。
                let _ = crate::core::hotkey::apply(&app, &old_shortcut);

                // 数据库里也必须退回去。否则本次运行按旧键、下次启动按新键，
                // 用户会遇到「重启之后快捷键又变了」这种更迷惑的现象。
                let fallback = Settings {
                    global_shortcut: old_shortcut.clone(),
                    ..settings.clone()
                };
                let _ = with_db(&state, |db| db.save_settings(&fallback));

                warnings.push(e);
            }
        }
    }

    // 多条警告合并成一句话回传，避免"修好一个才看见下一个"。
    if warnings.is_empty() {
        Ok(None)
    } else {
        Ok(Some(warnings.join("；")))
    }
}

// ---------- 导出与备份 ----------

#[tauri::command]
pub fn export_all(state: State<'_, AppState>, path: String) -> Result<usize, String> {
    with_db(&state, |db| {
        db.export_all_markdown(std::path::Path::new(&path))
    })
}

/// 把单条便笺另存为纯文本。
///
/// **单条只提供 `.txt` 一种格式**（2026-12-08 决定）。原先还有一个
/// `export_note` 导出带 YAML front matter 的 `.md`，但它从来没接过 UI ——
/// 前端 `api.exportNote` 定义了却全局无人调用，是死代码。
/// 与其为消灭死代码硬加一个菜单项，不如删掉：个人便笺分享走的是
/// 粘贴正文或存 txt，`.md` + front matter 那条路是给「喂给 Obsidian /
/// 版本管理」的开发者场景，这个产品不需要。整库导出仍然是 `.md`
/// （见 `export_all`），那才是装机迁移的主路径。
///
/// **写 UTF-8 with BOM**：Windows 记事本到现在的「UTF-8」选项在某些版本上
/// 仍会按本地编码（GBK）打开无 BOM 的 UTF-8，中文全变乱码。加 BOM 是
/// 唯一能让记事本、Word、WPS、VS Code 全部正确识别的写法。
/// 代价是若日后要导入给 git 或 Markdown 解析器，得有意识地剥掉 BOM ——
/// 所以**不要**把这个格式用于 `.md`。
#[tauri::command]
pub fn export_note_txt(state: State<'_, AppState>, id: String, path: String) -> Result<(), String> {
    with_db(&state, |db| {
        let note = db.get(&id)?.ok_or_else(|| crate::error::AppError::NotFound(id.clone()))?;
        std::fs::write(&path, render_txt(&note.title, &note.content))?;
        Ok(())
    })
}

/// 从拖放进来的文件批量导入便笺。
///
/// **每个文件建一条便笺**，而不是把多个文件合并成一条：用户拖进来 3 个文件，
/// 期待的是列表里多 3 条，合并成一条等于逼他再手动拆开。
///
/// 部分失败不整体失败 —— 拖 5 个进来其中 1 个是图片，另外 4 个照常导入，
/// 只把那 1 个的原因回给前端弹提示。这个函数只有"锁坏了"才会返回 Err。
#[tauri::command]
pub fn import_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<ImportReport, String> {
    let (items, mut errors) = crate::core::import::read_many(&paths);
    if items.is_empty() {
        return Ok(ImportReport {
            imported: Vec::new(),
            errors,
        });
    }

    let mut imported = Vec::with_capacity(items.len());
    with_db(&state, |db| {
        for (content, name, _title) in items {
            // 导入的便笺不设颜色：颜色是用户自己的分类习惯，替他挑一个反而要改。
            // allow_empty 用 true —— 前面已经挡掉空文件了，这里不该再被拒一次。
            match db.create(&content, None, true) {
                Ok(note) => imported.push(crate::core::import::Imported {
                    name,
                    id: note.id,
                    title: note.title,
                    chars: content.chars().count(),
                }),
                Err(e) => errors.push(format!("{name}：{e}")),
            }
        }
        Ok(())
    })?;

    Ok(ImportReport { imported, errors })
}

/// 导入结果。`errors` 非空时前端要提示，但 `imported` 里的已经落库了。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<crate::core::import::Imported>,
    pub errors: Vec<String>,
}

/// 把便笺渲染成纯文本字节（含 BOM、CRLF）。
///
/// 单独拆出来是为了能测：这段逻辑有三个容易出错的判断
/// （标题是否重复、换行归一化、BOM），夹在 IO 里就测不到。
fn render_txt(title: &str, content: &str) -> Vec<u8> {
    // 标题单独一行，正文空一行再接 —— 便笺的标题就是正文第一行，
    // 导出时不重复写一遍。
    let title = title.trim();
    let body = content.trim_end();
    let text = if title.is_empty() || body.starts_with(title) {
        // content 已经以标题开头（绝大多数情况）：直接写正文，
        // 不再加一行标题，否则标题会重复两次。
        format!("{body}\n")
    } else {
        format!("{title}\n\n{body}\n")
    };

    // Windows 换行。记事本至今仍不认裸 \n，一行会挤成一段。
    // 先归一再转换，避免已经是 \r\n 的内容变成 \r\r\n。
    let text = text.replace("\r\n", "\n").replace('\n', "\r\n");

    let mut bytes = Vec::with_capacity(text.len() + 3);
    bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]); // UTF-8 BOM
    bytes.extend_from_slice(text.as_bytes());
    bytes
}

#[cfg(test)]
mod txt_tests {
    use super::render_txt;

    fn body_of(bytes: &[u8]) -> String {
        // 跳过 BOM 再解码，模拟记事本"识别出 UTF-8"之后看到的内容
        assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF], "必须带 UTF-8 BOM");
        String::from_utf8(bytes[3..].to_vec()).expect("BOM 之后应当是合法 UTF-8")
    }

    #[test]
    fn title_is_not_duplicated_when_content_starts_with_it() {
        // 便笺的常态：content 第一行就是标题
        let bytes = render_txt("买菜", "买菜\n西红柿\n鸡蛋");
        let s = body_of(&bytes);
        assert_eq!(s, "买菜\r\n西红柿\r\n鸡蛋\r\n");
        assert_eq!(s.matches("买菜").count(), 1, "标题不能出现两次");
    }

    #[test]
    fn title_prepended_when_content_does_not_start_with_it() {
        let bytes = render_txt("会议记录", "- 决议一\n- 决议二");
        let s = body_of(&bytes);
        assert!(s.starts_with("会议记录\r\n\r\n"), "标题后应空一行，实际：{s:?}");
        assert!(s.contains("- 决议一"));
    }

    #[test]
    fn empty_title_writes_body_only() {
        let bytes = render_txt("   ", "只有正文");
        assert_eq!(body_of(&bytes), "只有正文\r\n");
    }

    #[test]
    fn crlf_input_does_not_become_cr_crlf() {
        // 用户从别处粘贴过 CRLF 内容，直接 replace 会得到 \r\r\n
        let bytes = render_txt("标题", "标题\r\n第二行");
        let s = body_of(&bytes);
        assert!(!s.contains("\r\r\n"), "不能出现双重回车：{s:?}");
        assert_eq!(s, "标题\r\n第二行\r\n");
    }

    #[test]
    fn trailing_whitespace_collapsed_to_single_newline() {
        let bytes = render_txt("标题", "标题\n\n\n");
        assert_eq!(body_of(&bytes), "标题\r\n");
    }

    #[test]
    fn chinese_survives_roundtrip() {
        let bytes = render_txt("便笺", "便笺\n中文内容，含标点、emoji 🍜 和空格");
        let s = body_of(&bytes);
        assert!(s.contains("中文内容，含标点、emoji 🍜 和空格"));
    }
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
///
/// 返回 `bool`：本次是否真的把窗口显示出来了。历史上开机自启（`--silent`）
/// 会走「只驻留托盘、不显示」的分支并返回 false；自启功能在 v0.4.1 移除后
/// 那个分支已无入口，v0.7.1 删除，现在恒为 true。保留返回值是为了不动
/// 命令签名与前端封装 —— 前端本来就丢弃它。
#[tauri::command]
pub fn frontend_ready(app: AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(true)
}

// ---------- 桌面贴纸窗 ----------
//
// 贴纸窗的核心约束：**一条便笺同一时刻只有一个可写窗口**。
// 主窗正在看这条时，贴纸降为只读 —— 否则主窗的自动保存会用它的旧正文
// 覆盖掉贴纸刚做的勾选，而且两边都不报错。判断依据是 AppState.active_note。

/// 便笺内容被改动时广播给所有窗口。
///
/// 必须带 `source`：不带的话，写入者自己也会收到，然后重载刚刚编辑的内容，
/// 光标和滚动位置都会跳掉。各窗口按 label 比对自己是不是写入者。
const EVENT_NOTE_CHANGED: &str = "note://changed";
/// 主窗切换「正在看哪条」。贴纸据此在只读/可写之间切换。
const EVENT_ACTIVE_CHANGED: &str = "note://active";
/// 贴纸要求「在主窗打开这条」。
const EVENT_OPEN_NOTE: &str = "app://open-note";

fn broadcast_note_changed(app: &AppHandle, note_id: &str, source: &str) {
    let _ = app.emit(
        EVENT_NOTE_CHANGED,
        serde_json::json!({ "noteId": note_id, "source": source }),
    );
}

/// 贴纸窗可以写这条便笺吗。
fn can_write(state: &State<'_, AppState>, note_id: &str) -> bool {
    match state.active_note.lock() {
        Ok(active) => active.as_deref() != Some(note_id),
        // 锁坏了按「只读」处理：宁可少做一次勾选，也不能冒覆盖主窗正文的风险
        Err(_) => false,
    }
}

#[tauri::command]
pub fn list_stickers(state: State<'_, AppState>) -> Result<Vec<crate::model::StickerRow>, String> {
    with_db(&state, |db| db.list_stickers())
}

/// 把主窗藏起来（关到托盘）。
///
/// **前端所有「隐藏主窗」都必须走这个命令，不能直接 `getCurrentWindow().hide()`。**
/// 原因：`hide()` 之后 WebView2 的 `document.visibilityState` 仍是 `visible`，
/// 也不触发 `visibilitychange`（实测），所以只有后端知道「主窗不在屏幕上了」。
/// 绕过这里直接 hide，贴纸就永远等不到解锁通知 —— 表现为主窗收进托盘后，
/// 那张贴纸一直显示「主窗正在编辑这条，此处只读」，而主窗里什么都没在写。
#[tauri::command]
pub async fn hide_main_window(app: AppHandle) -> Result<(), String> {
    crate::tray::hide_main_window(&app);
    Ok(())
}

/// 贴纸窗启动时读一次外观设置（主题 / 字号 / 字体）。
///
/// 单独开一个命令而不是让贴纸调 `get_settings`：那个命令返回整份 Settings，
/// 贴纸窗只需要三项。少给的字段不只是省流量 —— 以后往 Settings 里加
/// 「备份目录」这类东西时，贴纸窗自动就看不到，不用每次重新审一遍权限。
#[tauri::command]
pub fn sticker_appearance(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let s = with_db(&state, |db| Ok(db.settings()))?;
    Ok(serde_json::json!({
        "theme": s.theme,
        "fontSize": s.font_size,
        "fontFamily": s.font_family,
    }))
}

/// 把一条便笺贴到桌面。
///
/// **必须是 async**：同步命令跑在主线程上，而建窗的 `build()` 需要回到
/// 主线程创建 WebView 并等它完成 —— 于是主线程在等自己，直接死锁。
/// 实测症状很隐蔽：IPC 调用永不返回、应用不报错也不退出、日志一片安静。
/// 标成 async 后命令落到工作线程，主线程能继续处理建窗请求。
#[tauri::command]
pub async fn open_sticker(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
) -> Result<(), String> {
    // 只能贴存在的、没进回收站的便笺
    let note = with_db(&state, |db| db.get(&note_id))?;
    let Some(note) = note else {
        return Err("这条便笺不在了".into());
    };
    if note.deleted_at.is_some() {
        return Err("回收站里的便笺不能贴到桌面".into());
    }

    let already = with_db(&state, |db| {
        Ok(db
            .list_stickers()?
            .iter()
            .any(|s| s.note_id == note_id))
    })?;

    if !already {
        // 配额只数「桌面上真贴着的那几张」。
        //
        // 判断口径必须与用户能看到的窗口一致：`count_stickers` 已经排除了
        // 「便笺在回收站」（那类记录故意留着等恢复，窗口却是关着的）。
        // 光靠库里计数还是可能和窗口对不上（例如启动恢复时某个窗建失败），
        // 所以再按实际存在的窗口校正一次：库里的数是上限，窗口数是现状。
        let by_db = with_db(&state, |db| db.count_stickers())?;
        let by_window = app.webview_windows().keys()
            .filter(|l| crate::core::window_policy::is_sticker_label(l))
            .count() as i64;
        let count = by_db.max(by_window);

        if count >= crate::core::db::Db::MAX_STICKERS {
            return Err(format!(
                "最多同时贴 {} 个便笺。先在桌面上关掉几个再贴。",
                crate::core::db::Db::MAX_STICKERS
            ));
        }
        // 先记一条没有位置的记录：真正的落点由建窗逻辑挑，
        // 存 NULL 表示「这一张还没被用户挪过」。
        with_db(&state, |db| db.add_sticker(&note_id, None, None, 260, 300))?;
    }

    crate::sticker_window::open(&app, &note_id)
}

/// 用户关掉一个贴纸（撕掉）。
#[tauri::command]
pub async fn close_sticker(app: AppHandle, note_id: String) -> Result<(), String> {
    crate::sticker_window::forget(&app, &note_id);
    Ok(())
}

#[tauri::command]
pub async fn close_all_stickers(app: AppHandle) -> Result<(), String> {
    crate::sticker_window::close_all(&app);
    Ok(())
}

#[tauri::command]
pub fn save_sticker_geometry(
    state: State<'_, AppState>,
    note_id: String,
    x: i64,
    y: i64,
    width: i64,
    height: i64,
) -> Result<(), String> {
    with_db(&state, |db| {
        db.save_sticker_geometry(&note_id, x, y, width, height)
    })
}

#[tauri::command]
pub async fn set_sticker_pinned(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
    on_top: bool,
) -> Result<(), String> {
    with_db(&state, |db| db.set_sticker_pinned(&note_id, on_top))?;
    if let Some(w) = app.get_webview_window(&crate::core::window_policy::sticker_label(&note_id)) {
        let _ = w.set_always_on_top(on_top);
    }
    Ok(())
}

/// 贴纸页面就绪：这时才显示窗口（防白屏，与主窗同一套逻辑）。
///
/// 特意**不** set_focus：连贴几个便笺时，每次都不该把焦点从用户手里抢走。
#[tauri::command]
pub fn sticker_ready(app: AppHandle, note_id: String) -> Result<(), String> {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window(&crate::core::window_policy::sticker_label(&note_id)) {
        let _ = w.show();
    }
    Ok(())
}

/// 贴纸窗当前能不能写（主窗没在看这条时可写）。
#[tauri::command]
pub fn sticker_can_write(state: State<'_, AppState>, note_id: String) -> Result<bool, String> {
    Ok(can_write(&state, &note_id))
}

/// 主窗切到某条便笺（或切走时传 None）。
///
/// 只影响内存，不落库 —— 这是「此刻谁在看什么」。
#[tauri::command]
pub fn set_active_note(app: AppHandle, state: State<'_, AppState>, note_id: Option<String>) -> Result<(), String> {
    set_active_note_inner(&app, &state, note_id);
    Ok(())
}

/// `set_active_note` 的实际实现，供命令层与托盘/窗口事件共用。
///
/// 抽出来是因为「释放声明」有三个触发源：前端的 currentId 变化、主窗被藏起来、
/// 进程要退出。三处各写一遍加锁 + 广播，迟早会漏掉广播那一行 ——
/// 而漏掉的表现是「贴纸永远只读」，从日志上完全看不出来。
pub(crate) fn set_active_note_inner(app: &AppHandle, state: &AppState, note_id: Option<String>) {
    {
        let Ok(mut active) = state.active_note.lock() else {
            // 锁中毒时按「没人看」处理：宁可让贴纸可写一次（行级读改写本身是
            // 原子的，最坏是一次多余的勾选），也不要把它永久锁死。
            let _ = app.emit(EVENT_ACTIVE_CHANGED, serde_json::json!({ "noteId": null }));
            return;
        };
        if *active == note_id {
            return;
        }
        *active = note_id.clone();
    }
    // 广播出去，让贴纸窗重新判断自己的只读态
    let _ = app.emit(EVENT_ACTIVE_CHANGED, serde_json::json!({ "noteId": note_id }));
}

/// 贴纸窗「在主窗打开这条」。
///
/// 做成命令而不是让贴纸直接 emit：贴纸窗的 capability 里没有
/// 「向别的窗口发事件」的权限，而它也不该有 —— 一个只读小窗
/// 能任意给主窗发消息，是没必要的攻击面。
#[tauri::command]
pub async fn show_note_in_main(app: AppHandle, note_id: String) -> Result<(), String> {
    crate::tray::show_main_window(&app);
    let _ = app.emit_to(
        "main",
        EVENT_OPEN_NOTE,
        serde_json::json!({ "noteId": note_id }),
    );
    Ok(())
}

/// 贴纸窗勾掉/取消勾选一行待办。
///
/// 这是贴纸唯一的写路径，刻意做成**行级读-改-写**而不是整篇覆盖：
/// 所有写操作都串行在同一个 `Mutex<Db>` 上，所以「读最新正文 → 只翻转
/// 那一行 → 写回」在事务内是原子的，不会碰到正文其它段落。
#[tauri::command]
pub fn toggle_sticker_todo(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    note_id: String,
    line_index: usize,
    line_text: String,
) -> Result<crate::model::StickerToggle, String> {
    if !can_write(&state, &note_id) {
        return Err("这条便笺正在主窗编辑，暂时只读".into());
    }

    let result = with_db(&state, |db| {
        let Some(note) = db.get(&note_id)? else {
            return Err(crate::error::AppError::NotFound(format!("便笺 {note_id}")));
        };
        let Some(toggled) = crate::core::text::toggle_todo_at(&note.content, line_index, &line_text)
        else {
            return Err(crate::error::AppError::Invalid(
                "这一行已经变了，刷新一下再试".into(),
            ));
        };
        db.save(&note_id, &toggled.content)?;
        Ok(crate::model::StickerToggle {
            done: toggled.done,
            content: toggled.content,
        })
    })?;

    broadcast_note_changed(&app, &note_id, window.label());
    Ok(result)
}

// ---------- 应用更新 ----------
//
// 前端只负责展示与转发，所有判断都在 core::update 里：
// 版本比较、下载校验、缓存有效性。命令层不重复实现这些逻辑，
// 否则「界面上说已是最新」和「实际有新版」就可能因为两处判断不一致而打架。

/// 下载进度事件名。前端 `listen(EVENT_UPDATE_PROGRESS, ...)` 对接。
const EVENT_UPDATE_PROGRESS: &str = "update://progress";

/// 取数据目录。更新缓存放在数据目录下，与 notes.db 同级。
fn data_dir_of(state: &State<'_, AppState>) -> Result<std::path::PathBuf, String> {
    let guard = state.db.lock().map_err(|e| format!("数据库锁不可用：{e}"))?;
    Ok(guard.data_dir().to_path_buf())
}

/// 内置公钥。与 tauri.conf.json 里的一致，用于校验安装包签名。
///
/// 这里再写一份而不从配置读：配置是运行时文件，理论上可被替换；
/// 编译期常量才是「改不了」的信任根。两处都改才生效，改错一处签名就过不了，
/// 属于「失败得响亮」而不是「悄悄放宽」。
const UPDATE_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEIxQjkwOEZBRjVGMENCMkIKUldRcnkvRDErZ2k1c2NnU1Bpby9mOENDSDBGNWI2MWdobHQ0SHUwcVZxRnhYV0NWRVFsQjNNRy8K";

/// 检查更新。`available` 决定前端显示「已是最新」还是「发现新版本」。
#[tauri::command]
pub async fn check_update(state: State<'_, AppState>) -> Result<UpdateCheck, String> {
    let dir = data_dir_of(&state)?;
    let current = env!("CARGO_PKG_VERSION");
    tauri::async_runtime::spawn_blocking(move || update::check(current, &dir))
        .await
        .map_err(|e| format!("检查更新任务失败：{e}"))?
        .map_err(|e| e.to_string())
}

/// 读已下载但未安装的更新。返回 None 表示磁盘上没有缓存。
#[tauri::command]
pub fn pending_update(state: State<'_, AppState>) -> Result<Option<PendingUpdate>, String> {
    let dir = data_dir_of(&state)?;
    Ok(update::load_pending(&dir))
}

/// 下载更新。
///
/// 下载是阻塞 IO，必须放 spawn_blocking，否则会卡住 Tauri 的主线程 ——
/// 表现就是整个窗口无响应（Windows 会把它标成「未响应」）。
///
/// 进度通过事件推送而不是回调返回值：一次下载几十次进度更新，
/// 用 invoke 的返回值表达不了过程，只能用事件。
#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, AppState>,
    version: String,
    url: String,
    size: u64,
    sha256: Option<String>,
    notes: String,
) -> Result<PendingUpdate, String> {
    let dir = data_dir_of(&state)?;

    // 下新版前清旧包，避免 updates/ 越堆越多
    update::prune_old(&dir, Some(&version));

    let handle = app.clone();
    let mut pending = tauri::async_runtime::spawn_blocking(move || {
        update::download(
            &version,
            &url,
            size,
            sha256.as_deref(),
            &dir,
            UPDATE_PUBKEY,
            |p: DownloadProgress| {
                // 进度事件发失败不算错误：窗口可能刚好关掉了，下载本身该继续
                let _ = handle.emit(EVENT_UPDATE_PROGRESS, p);
            },
        )
    })
    .await
    .map_err(|e| format!("下载任务失败：{e}"))?
    .map_err(|e| e.to_string())?;

    // 更新日志在下载时一并存下来：用户选了「暂不更新」，
    // 明天再打开设置页仍要能看到「这次要更新什么」，不能只剩一个版本号。
    pending.notes = notes;
    let dir2 = data_dir_of(&state)?;
    update::save_pending(&dir2, &pending).map_err(|e| e.to_string())?;

    Ok(pending)
}

/// 启动安装器。成功返回后前端应立刻关闭窗口/退出应用。
///
/// 句柄存进 `AppState.installer_child` 而不是丢弃：前端在真正退出前还要
/// 探一次「它是不是已经被安全软件干掉了」，见下面的 `installer_alive`。
#[tauri::command]
pub async fn install_update(state: State<'_, AppState>) -> Result<(), String> {
    let dir = data_dir_of(&state)?;
    let pending = update::load_pending(&dir)
        .ok_or_else(|| "没有已下载的更新。请先下载".to_string())?;

    let child = tauri::async_runtime::spawn_blocking(move || update::install(&pending))
        .await
        .map_err(|e| format!("安装任务失败：{e}"))?
        .map_err(|e| e.to_string())?;

    if let Ok(mut slot) = state.installer_child.lock() {
        *slot = Some(child);
    }
    Ok(())
}

/// 安装器进程是否还活着。
///
/// 用途：安全软件（360、火绒等）拦截更新时的典型表现是安装器**刚被拉起
/// 就被终止**。若应用此时照常 `exit(0)`，用户看到的是「点了更新，程序
/// 忽然消失」，而硬盘上什么都没变 —— 只能去猜发生了什么。留在这里探一次，
/// 就能如实告诉他「更新被拦下了」并继续留在应用里。
///
/// 三种返回值：
/// - `Some(true)`  还在跑 → 正常，可以退出让位
/// - `Some(false)` 已经退了 → 大概率被拦或安装失败，**不要退出**
/// - `None`        没启动过 / 句柄不可用 → 无从判断，按原逻辑退出
///
/// 注意：这里只判「进程存在」，不判退出码。安装器被拦时可能是被杀
/// （退出码非 0），也可能是自己 abort（模板里 `Abort` 走的就是这条），
/// 两者对用户的含义一样：没装上。
#[tauri::command]
pub fn installer_alive(state: State<'_, AppState>) -> Option<bool> {
    let mut slot = state.installer_child.lock().ok()?;
    let child = slot.as_mut()?;
    update::installer_exit_state(child.try_wait())
}

/// 丢弃已下载的更新（用户主动清理）。
#[tauri::command]
pub fn discard_update(state: State<'_, AppState>) -> Result<(), String> {
    let dir = data_dir_of(&state)?;
    update::clear_pending(&dir).map_err(|e| e.to_string())
}

/// 退出应用，交给安装器接手。
///
/// 单独的 `exit` 而不是复用前端 `window.close()`：那个是「收进托盘」，
/// 进程还活着，安装器就没法覆盖 exe，更新会静默失败。
#[tauri::command]
pub fn quit_for_update(app: AppHandle) {
    // 退出前标记：窗口销毁时会走 CloseRequested，而那个分支的语义是
    // 「用户主动撕掉贴纸」。不标记的话，每次退应用都会清空所有贴纸记录。
    crate::EXITING.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

/// 真正退出进程。
///
/// 与 `quit_for_update` 分开，是因为两者触发时机不同：
/// 更新退出时远端已经在跑安装器，必须尽快让出 exe；而托盘「退出应用」
/// 要先等前端落盘。这里只负责「退」，前置的 flush 由前端在调用前完成
/// （见 `tray::EVENT_QUIT_REQUESTED`）。
#[tauri::command]
pub fn exit_app(app: AppHandle, state: State<'_, AppState>) {
    /* 退出前把 WAL 归零。
     *
     * 与 `hide_main_window` 同一个理由：这是"确定没有写入"的时刻
     * （前端在这一步之前已经 flush 过，见 tray::EVENT_QUIT_REQUESTED），
     * 而进程一退出，`notes.db-wal` 就会成为遗留文件 —— 下次用户想
     * 手动备份时，会对着一个 4 MB 的 -wal 与 108 KB 的主库不知所措。
     *
     * 失败忽略：已经要退出了，checkpoint 失败不该拦住退出。
     */
    if let Ok(db) = state.db.lock() {
        let _ = db.checkpoint();
    }

    // 理由同 quit_for_update：退出不是「撕掉贴纸」，记录必须留着，
    // 否则用户下次开机会发现自己贴的便笺全没了。
    crate::EXITING.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

// ---------- 批量整理 ----------

/// 批量移到回收站。
///
/// 为什么单独一条命令而不是前端循环调 `delete_note`：
///   1. 几十条时要几十次 IPC 往返，明显卡顿；
///   2. 中途失败会留下一半已删、一半没删的状态，用户不知道到底删了几条。
/// 这里一次锁、一个事务，要么全进回收站，要么一条都不动。
#[tauri::command]
pub async fn delete_notes(app: AppHandle, state: State<'_, AppState>, ids: Vec<String>) -> Result<i64, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    let moved = {
        let mut guard = state.db.lock().map_err(|e| format!("数据库锁不可用：{e}"))?;
        guard
            .trash_many(&ids)
            .map_err(|e| e.to_string())?
    };
    // 贴纸窗要跟着关掉，否则一条已进回收站的便笺还留在桌面上。
    for id in &ids {
        crate::sticker_window::hide_for_trashed_note(&app, id);
    }
    Ok(moved)
}

/// 批量改色。同样一次事务，避免「改了一半」。
#[tauri::command]
pub fn set_color_many(state: State<'_, AppState>, ids: Vec<String>, color: Option<String>) -> Result<i64, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    with_db(&state, |db| db.set_color_many(&ids, color.as_deref()))
}

// ---------- GitHub 登录与同步 ----------

/// 自动同步的最小间隔：5 分钟。
/// 太短会把每次自动保存都变成一次提交，仓库历史很快变成噪音。
const SYNC_AUTO_INTERVAL_MS: i64 = 5 * 60 * 1000;
/// 授权成功后默认绑定/新建的私有仓库名。
const DEFAULT_SYNC_REPO: &str = "notes-book-sync";
const EVENT_SYNC_DONE: &str = "sync://done";
/// 同步状态有变化（含失败、绑定仓库）时让设置页刷新一次。
const EVENT_SYNC_STATUS: &str = "sync://status";
/// 后台设备流登录的终态事件：authorized / expired / denied / error。
const EVENT_GITHUB_LOGIN: &str = "github://login";

fn db_lock_err(e: impl std::fmt::Display) -> String {
    format!("数据库锁不可用：{e}")
}

fn token_required() -> Result<String, String> {
    crate::core::secret::load_token()
        .map_err(|e| e.to_string())?
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| "还没有登录 GitHub".to_string())
}

/// 当前内存里的 pending 是否还是这一次登录（后台轮询据此判断是否已被取消/替换）。
fn is_current_pending(app: &AppHandle, device_code: &str) -> bool {
    let state = app.state::<AppState>();
    state
        .pending_auth
        .lock()
        .ok()
        .and_then(|s| s.as_ref().map(|p| p.device_code == device_code))
        .unwrap_or(false)
}

fn clear_pending(app: &AppHandle, device_code: &str) -> bool {
    let state = app.state::<AppState>();
    let Ok(mut slot) = state.pending_auth.lock() else {
        return false;
    };
    let same = slot
        .as_ref()
        .map(|p| p.device_code == device_code)
        .unwrap_or(false);
    if same {
        *slot = None;
    }
    same
}

/// 自动把设备码写进剪贴板并打开浏览器。
/// GitHub 目前不返回 verification_uri_complete，退而求其次附带 ?user_code= 做尽力预填；
/// 不支持也只是正常落在设备页，用户 Ctrl+V 即可。
fn open_login_page(pending: &crate::core::github::PendingAuth) {
    let url = match &pending.verification_uri_complete {
        Some(u) if u.starts_with("https://github.com/") => u.clone(),
        _ if !pending.verification_uri.starts_with("https://github.com/") => return,
        _ => {
            let sep = if pending.verification_uri.contains('?') {
                '&'
            } else {
                '?'
            };
            format!(
                "{}{}user_code={}",
                pending.verification_uri, sep, pending.user_code
            )
        }
    };
    let _ = open::that(url);
}

/// 开始设备流登录：申请一次性码 → 自动复制到剪贴板 → 打开浏览器 → 后台线程轮询。
/// 轮询放在 Rust 侧：即使用户关掉设置页或切走，授权完成后登录也会自动生效。
#[tauri::command]
pub async fn github_login_start(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::model::DeviceLogin, String> {
    let stored = {
        let db = state.db.lock().map_err(db_lock_err)?;
        db.sync_state().client_id
    };
    let cid = crate::core::github::client_id(stored.as_deref()).ok_or_else(|| {
        "还没有配置 GitHub OAuth App 的 client_id。请先注册 OAuth App（勾选 Enable Device Flow）并在上方填入"
            .to_string()
    })?;
    let cid2 = cid.clone();
    let dc = tauri::async_runtime::spawn_blocking(move || {
        crate::core::github::Github::new().device_code_start(&cid2)
    })
    .await
    .map_err(|e| format!("登录任务失败：{e}"))?
    .map_err(|e| e.to_string())?;

    let now = chrono::Utc::now().timestamp_millis();
    let pending = crate::core::github::PendingAuth {
        client_id: cid,
        device_code: dc.device_code.clone(),
        user_code: dc.user_code.clone(),
        verification_uri: dc.verification_uri.clone(),
        verification_uri_complete: dc.verification_uri_complete.clone(),
        interval: dc.interval.max(5),
        expires_at: now + dc.expires_in * 1000,
    };
    {
        let mut slot = state
            .pending_auth
            .lock()
            .map_err(|e| format!("登录状态锁不可用：{e}"))?;
        *slot = Some(pending.clone());
    }
    let _ = crate::core::clipboard::set_text(&pending.user_code);
    open_login_page(&pending);

    let handle = app.clone();
    let thread_pending = pending.clone();
    std::thread::spawn(move || poll_login_blocking(handle, thread_pending));

    Ok(crate::model::DeviceLogin {
        user_code: dc.user_code,
        verification_uri: dc.verification_uri,
        expires_in: dc.expires_in,
        interval: dc.interval.max(5),
    })
}

/// 后台轮询设备流，直到授权成功 / 过期 / 拒绝 / 被取消。
/// 每次 sleep 之后先确认内存里的 pending 还是自己，避免旧线程覆盖新一次登录。
fn poll_login_blocking(app: AppHandle, pending: crate::core::github::PendingAuth) {
    use crate::core::github::{Github, TokenPoll};
    let mut interval = pending.interval.max(5);
    loop {
        std::thread::sleep(std::time::Duration::from_secs(interval as u64));
        if !is_current_pending(&app, &pending.device_code) {
            return;
        }
        let now = chrono::Utc::now().timestamp_millis();
        if now > pending.expires_at {
            if clear_pending(&app, &pending.device_code) {
                let _ = app.emit(EVENT_GITHUB_LOGIN, serde_json::json!({ "status": "expired" }));
            }
            return;
        }
        match Github::new().device_token_poll(&pending.client_id, &pending.device_code) {
            Ok(TokenPoll::Pending) => {}
            Ok(TokenPoll::SlowDown(next)) => {
                interval = next.max(5);
            }
            Ok(TokenPoll::Expired) => {
                if clear_pending(&app, &pending.device_code) {
                    let _ = app.emit(EVENT_GITHUB_LOGIN, serde_json::json!({ "status": "expired" }));
                }
                return;
            }
            Ok(TokenPoll::Denied) => {
                if clear_pending(&app, &pending.device_code) {
                    let _ = app.emit(EVENT_GITHUB_LOGIN, serde_json::json!({ "status": "denied" }));
                }
                return;
            }
            Ok(TokenPoll::Error(message)) => {
                if clear_pending(&app, &pending.device_code) {
                    let _ = app.emit(
                        EVENT_GITHUB_LOGIN,
                        serde_json::json!({ "status": "error", "message": message }),
                    );
                }
                return;
            }
            Ok(TokenPoll::Authorized(token)) => {
                // 拿用户信息失败时重试两次（token 已经到手，不能因为一次网络抖动丢掉）
                let mut user_res = Github::new().get_user(&token);
                for _ in 0..2 {
                    if user_res.is_ok() {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    user_res = Github::new().get_user(&token);
                }
                match user_res {
                    Ok(user) => {
                        if let Err(e) = crate::core::secret::save_token(&token) {
                            if clear_pending(&app, &pending.device_code) {
                                let _ = app.emit(
                                    EVENT_GITHUB_LOGIN,
                                    serde_json::json!({ "status": "error", "message": e.to_string() }),
                                );
                            }
                            return;
                        }
                        {
                            let state = app.state::<AppState>();
                            if let Ok(db) = state.db.lock() {
                                let mut st = db.sync_state();
                                st.user = Some(user.clone());
                                let _ = db.save_sync_state(&st);
                            };
                        }
                        clear_pending(&app, &pending.device_code);
                        let _ = app.emit(
                            EVENT_GITHUB_LOGIN,
                            serde_json::json!({ "status": "authorized", "user": user }),
                        );
                        // 授权后自动走完剩下的路：没有仓库就绑定/新建默认私有仓库，再首次同步
                        bootstrap_after_login(&app, &token, &user.login);
                    }
                    Err(e) => {
                        if clear_pending(&app, &pending.device_code) {
                            let _ = app.emit(
                                EVENT_GITHUB_LOGIN,
                                serde_json::json!({ "status": "error", "message": e.to_string() }),
                            );
                        }
                    }
                }
                return;
            }
            Err(_network) => {
                // 网络抖动：继续等下一个周期，直到过期
            }
        }
    }
}

/// 授权成功后：没有绑定仓库时尝试绑定/新建默认私有仓库，然后立即首次同步。
/// 任何一步失败都不影响已登录状态，设置页会回到可手动选的界面。
fn bootstrap_after_login(app: &AppHandle, token: &str, login: &str) {
    let state = app.state::<AppState>();
    let need_repo = {
        let Ok(db) = state.db.lock() else {
            return;
        };
        db.sync_state().repo.is_none()
    };
    if need_repo {
        let client = crate::core::github::Github::new();
        let repo = match client.get_repo(token, login, DEFAULT_SYNC_REPO) {
            Ok(r) => Some(r),
            Err(crate::core::github::GhError::NotFound) => {
                client.create_private_repo(token, DEFAULT_SYNC_REPO).ok()
            }
            Err(_) => None,
        };
        if let Some(repo) = repo {
            if let Ok(db) = state.db.lock() {
                let mut st = db.sync_state();
                if st.repo.is_none() {
                    st.repo = Some(repo);
                    st.last_commit = None;
                    st.last_sync_at = None;
                    st.last_attempt_at = None;
                    st.last_result = None;
                    st.last_error = None;
                    let _ = db.save_sync_state(&st);
                }
            }
        }
        let _ = app.emit(EVENT_SYNC_STATUS, serde_json::json!({}));
    }
    let now = chrono::Utc::now().timestamp_millis();
    match crate::core::sync::run(&state.db, token, now) {
        Ok(out) => notify_sync_outcome(app, &out),
        Err(_) => {
            let _ = app.emit(EVENT_SYNC_STATUS, serde_json::json!({}));
        }
    }
}

/// 用户点「在浏览器中打开 / 复制代码」：重新复制并打开设备页。
#[tauri::command]
pub fn github_open_login_page(state: State<'_, AppState>) -> Result<(), String> {
    let pending = {
        let slot = state
            .pending_auth
            .lock()
            .map_err(|e| format!("登录状态锁不可用：{e}"))?;
        slot.clone()
            .ok_or_else(|| "当前没有等待中的 GitHub 登录".to_string())?
    };
    let _ = crate::core::clipboard::set_text(&pending.user_code);
    open_login_page(&pending);
    Ok(())
}

/// 取消进行中的登录（后台轮询线程会在下一次醒来时发现并退出）。
#[tauri::command]
pub fn github_login_cancel(state: State<'_, AppState>) -> Result<(), String> {
    let mut slot = state
        .pending_auth
        .lock()
        .map_err(|e| format!("登录状态锁不可用：{e}"))?;
    *slot = None;
    Ok(())
}

/// 设置页挂载时读一次：登录态、绑定仓库、上次同步结果。
#[tauri::command]
pub fn github_status(state: State<'_, AppState>) -> Result<crate::model::SyncStatus, String> {
    let db = state.db.lock().map_err(db_lock_err)?;
    let st = db.sync_state();
    let token = crate::core::secret::load_token().ok().flatten();
    let logged_in = token.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false)
        && st.user.is_some();
    let configured = crate::core::github::client_id(st.client_id.as_deref()).is_some();
    let note_count = db.app_info().map(|i| i.note_count).unwrap_or(0);
    let pending = state.pending_auth.lock().ok().and_then(|slot| {
        slot.as_ref().map(|p| crate::model::PendingLogin {
            user_code: p.user_code.clone(),
            verification_uri: p.verification_uri.clone(),
            expires_at: p.expires_at,
        })
    });
    Ok(crate::model::SyncStatus {
        configured,
        client_id_from_config: crate::core::github::has_config_client_id(),
        logged_in,
        user: if logged_in { st.user.clone() } else { None },
        repo: if logged_in { st.repo.clone() } else { None },
        auto: st.auto,
        syncing: state
            .sync_running
            .load(std::sync::atomic::Ordering::SeqCst),
        last_sync_at: st.last_sync_at,
        last_result: st.last_result.clone(),
        last_error: st.last_error.clone(),
        last_message: st.last_message.clone(),
        pending: if logged_in { None } else { pending },
        note_count,
    })
}

/// 退出登录：只删本地凭据与绑定，本地便笺一条不动。
#[tauri::command]
pub fn github_logout(state: State<'_, AppState>) -> Result<(), String> {
    crate::core::secret::delete_token().map_err(|e| e.to_string())?;
    if let Ok(mut slot) = state.pending_auth.lock() {
        *slot = None;
    }
    let db = state.db.lock().map_err(db_lock_err)?;
    let mut st = db.sync_state();
    st.user = None;
    st.repo = None;
    st.last_commit = None;
    st.last_sync_at = None;
    st.last_attempt_at = None;
    st.last_result = None;
    st.last_error = None;
    st.last_message = None;
    db.save_sync_state(&st).map_err(|e| e.to_string())?;
    Ok(())
}

/// 保存用户填写的 OAuth App client_id（client_id 不是密钥，存本地设置）。
#[tauri::command]
pub fn sync_set_client_id(
    state: State<'_, AppState>,
    client_id: Option<String>,
) -> Result<(), String> {
    let db = state.db.lock().map_err(db_lock_err)?;
    let mut st = db.sync_state();
    st.client_id = client_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    db.save_sync_state(&st).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn sync_list_repos() -> Result<Vec<crate::model::RepoRef>, String> {
    let token = token_required()?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::core::github::Github::new().list_private_repos(&token)
    })
    .await
    .map_err(|e| format!("仓库列表任务失败：{e}"))?
    .map_err(|e| e.to_string())
}

/// 新建私有仓库并直接绑定。默认名 notes-book-sync。
#[tauri::command]
pub async fn sync_create_repo(
    state: State<'_, AppState>,
    name: String,
) -> Result<crate::model::RepoRef, String> {
    let token = token_required()?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("仓库名不能为空".into());
    }
    let repo = tauri::async_runtime::spawn_blocking(move || {
        crate::core::github::Github::new().create_private_repo(&token, &name)
    })
    .await
    .map_err(|e| format!("新建仓库任务失败：{e}"))?
    .map_err(|e| e.to_string())?;
    {
        let db = state.db.lock().map_err(db_lock_err)?;
        let mut st = db.sync_state();
        st.repo = Some(repo.clone());
        st.last_commit = None;
        st.last_sync_at = None;
        st.last_attempt_at = None;
        st.last_result = None;
        st.last_error = None;
        db.save_sync_state(&st).map_err(|e| e.to_string())?;
    }
    Ok(repo)
}

/// 绑定已有仓库：先向 GitHub 核对它确实是私有的。
#[tauri::command]
pub async fn sync_bind_repo(
    state: State<'_, AppState>,
    owner: String,
    name: String,
) -> Result<crate::model::RepoRef, String> {
    let token = token_required()?;
    let owner2 = owner.clone();
    let name2 = name.clone();
    let repo = tauri::async_runtime::spawn_blocking(move || {
        crate::core::github::Github::new().get_repo(&token, &owner2, &name2)
    })
    .await
    .map_err(|e| format!("仓库校验任务失败：{e}"))?
    .map_err(|e| e.to_string())?;
    {
        let db = state.db.lock().map_err(db_lock_err)?;
        let mut st = db.sync_state();
        st.repo = Some(repo.clone());
        st.last_commit = None;
        st.last_sync_at = None;
        st.last_attempt_at = None;
        st.last_result = None;
        st.last_error = None;
        db.save_sync_state(&st).map_err(|e| e.to_string())?;
    }
    Ok(repo)
}

#[tauri::command]
pub fn sync_set_auto(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(db_lock_err)?;
    let mut st = db.sync_state();
    st.auto = on;
    db.save_sync_state(&st).map_err(|e| e.to_string())?;
    Ok(())
}

/// 列出涉及 notes-book/notes.json 的最近提交（「从云端恢复」按历史版本选）。
#[tauri::command]
pub async fn sync_list_snapshots(
    app: AppHandle,
) -> Result<Vec<crate::core::github::GhCommit>, String> {
    let token = token_required()?;
    let repo = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(db_lock_err)?;
        db.sync_state()
            .repo
            .ok_or_else(|| "还没有绑定同步仓库".to_string())?
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::core::github::Github::new().list_commits(
            &token,
            &repo.owner,
            &repo.name,
            crate::core::sync::NOTES_PATH,
            20,
        )
    })
    .await
    .map_err(|e| format!("历史版本任务失败：{e}"))?
    .map_err(|e| e.to_string())
}

/// 从云端某个历史版本恢复：先备份当前本地库，再用该快照覆盖本地，
/// 最后把恢复结果作为一个新提交推回云端（否则下一次自动同步会把恢复结果改回去）。
#[tauri::command]
pub async fn sync_restore_snapshot(
    app: AppHandle,
    sha: String,
) -> Result<crate::model::RestoreSnapshotResult, String> {
    let token = token_required()?;
    let handle = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        restore_snapshot_blocking(&handle, &token, &sha)
    })
    .await;
    match joined {
        Ok(Ok((result, out))) => {
            notify_sync_outcome(&app, &out);
            Ok(result)
        }
        Ok(Err(e)) => Err(e),
        Err(e) => Err(format!("恢复任务失败：{e}")),
    }
}

fn restore_snapshot_blocking(
    app: &AppHandle,
    token: &str,
    sha: &str,
) -> Result<(crate::model::RestoreSnapshotResult, crate::core::sync::RunOutcome), String> {
    use crate::core::github::{GhError, Github};
    use crate::core::sync;

    let state = app.state::<AppState>();
    let repo = {
        let db = state.db.lock().map_err(db_lock_err)?;
        db.sync_state()
            .repo
            .ok_or_else(|| "还没有绑定同步仓库".to_string())?
    };
    let client = Github::new();
    let snapshot = sync::fetch_at(&client, token, &repo, sha).map_err(|e| e.to_string())?;
    if snapshot.notes_text.is_none() {
        return Err("这个历史版本里没有 notes-book/notes.json".into());
    }
    let notes_file = snapshot.notes_file.clone();
    let settings_file = snapshot.settings_file.clone();
    let notes_text = sync::pretty(&notes_file).map_err(|e| e.to_string())?;
    let settings_text = sync::pretty(&settings_file).map_err(|e| e.to_string())?;

    // 1) 覆盖前先给当前本地库留一份 .nbbackup（出问题能退回去）
    let (before_ids, backup_path) = {
        let db = state.db.lock().map_err(db_lock_err)?;
        let before: Vec<String> = db
            .sync_notes()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|n| n.id)
            .collect();
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let path = db
            .data_dir()
            .join(format!("notes-before-restore-{stamp}.nbbackup"));
        db.backup(&path).map_err(|e| e.to_string())?;
        (before, path)
    };

    // 2) 用快照覆盖本地便笺 / 墓碑 / 可同步配置（本地专属字段不动）
    {
        let mut db = state.db.lock().map_err(db_lock_err)?;
        let cur = db.settings();
        let m = &settings_file.settings;
        let next_settings = crate::model::Settings {
            theme: m
                .theme
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.theme.clone()),
            font_size: m
                .font_size
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.font_size.clone()),
            font_family: m
                .font_family
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.font_family.clone()),
            sidebar_width: m
                .sidebar_width
                .as_ref()
                .map(|x| x.value)
                .unwrap_or(cur.sidebar_width),
            close_to_tray_hint_shown: cur.close_to_tray_hint_shown,
            global_shortcut: cur.global_shortcut.clone(),
        };
        let meta = sync::settings_meta_of(&settings_file);
        db.replace_with_snapshot(
            &notes_file.notes,
            &notes_file.tombstones,
            &next_settings,
            &meta,
        )
        .map_err(|e| e.to_string())?;
    }

    // 3) 把恢复结果推回云端：新提交覆盖当前最新状态；冲突时重拉当前 head 再试
    let short: String = sha.chars().take(7).collect();
    let active = notes_file
        .notes
        .iter()
        .filter(|n| n.deleted_at.is_none())
        .count();
    let mut commit: Option<String> = None;
    let mut last_err: Option<String> = None;
    for attempt in 0..3 {
        let remote = sync::fetch_remote(&client, token, &repo).map_err(|e| e.to_string())?;
        let message = format!("从历史版本恢复：{short}（{active} 条）");
        match sync::push_remote(&client, token, &repo, &remote, &notes_text, &settings_text, &message)
        {
            Ok(sha) => {
                commit = Some(sha);
                break;
            }
            Err(GhError::Conflict) if attempt < 2 => {
                last_err = Some("远端在恢复期间发生变化，正在重试".into());
                continue;
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let Some(commit) = commit else {
        return Err(last_err.unwrap_or_else(|| "恢复推送冲突，请稍后再试".into()));
    };

    let now = chrono::Utc::now().timestamp_millis();
    let message = format!("已从历史版本恢复：{active} 条便笺（{short}）");
    {
        let db = state.db.lock().map_err(db_lock_err)?;
        let mut st = db.sync_state();
        st.last_sync_at = Some(now);
        st.last_attempt_at = Some(now);
        st.last_commit = Some(commit.clone());
        st.last_result = Some("ok".into());
        st.last_error = None;
        st.last_message = Some(message.clone());
        db.save_sync_state(&st).map_err(|e| e.to_string())?;
    }

    let restored_ids: Vec<String> = notes_file.notes.iter().map(|n| n.id.clone()).collect();
    let removed: Vec<String> = before_ids
        .into_iter()
        .filter(|id| !restored_ids.contains(id))
        .collect();
    let result = crate::model::SyncResult {
        pulled: restored_ids.len(),
        pushed: true,
        total_notes: active,
        commit: Some(commit.clone()),
        message: message.clone(),
    };
    let out = crate::core::sync::RunOutcome {
        result,
        changed_note_ids: restored_ids,
        removed_note_ids: removed,
        settings_changed: true,
    };
    let restore = crate::model::RestoreSnapshotResult {
        backup_path: backup_path.display().to_string(),
        note_count: active,
        commit: Some(commit),
        message,
    };
    Ok((restore, out))
}

/// 同步完成后通知各窗口：主窗重拉列表/设置/当前便笺，贴纸窗按单条事件刷新。
async fn run_sync(
    app: AppHandle,
    token: String,
    now: i64,
) -> Result<crate::model::SyncResult, String> {
    let state = app.state::<AppState>();
    if state
        .sync_running
        .swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return Err("正在同步，请稍候".into());
    }
    let handle = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let st = handle.state::<AppState>();
        crate::core::sync::run(&st.db, &token, now)
    })
    .await;
    app.state::<AppState>()
        .sync_running
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let out = match joined {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            let _ = app.emit(EVENT_SYNC_STATUS, serde_json::json!({}));
            return Err(e.to_string());
        }
        Err(e) => {
            let _ = app.emit(EVENT_SYNC_STATUS, serde_json::json!({}));
            return Err(format!("同步任务失败：{e}"));
        }
    };
    notify_sync_outcome(&app, &out);
    Ok(out.result)
}

/// 把一次同步的结果广播给各窗口：主窗重拉列表/设置/当前便笺，贴纸窗按单条事件刷新。
fn notify_sync_outcome(app: &AppHandle, out: &crate::core::sync::RunOutcome) {
    let st = app.state::<AppState>();
    for id in &out.changed_note_ids {
        let note = {
            st.db
                .lock()
                .ok()
                .and_then(|db| db.get(id).ok().flatten())
        };
        match &note {
            Some(n) if n.deleted_at.is_some() => crate::sticker_window::hide_for_trashed_note(app, id),
            Some(_) => crate::sticker_window::reopen_after_restore(app, id),
            None => {}
        }
        let _ = app.emit(
            "note://changed",
            serde_json::json!({ "noteId": id, "source": "sync" }),
        );
    }
    for id in &out.removed_note_ids {
        crate::sticker_window::destroy(app, id);
        let _ = app.emit(
            "note://changed",
            serde_json::json!({ "noteId": id, "source": "sync" }),
        );
    }
    let _ = app.emit(
        EVENT_SYNC_DONE,
        serde_json::json!({
            "pulled": out.result.pulled,
            "pushed": out.result.pushed,
            "settingsChanged": out.settings_changed,
            "message": out.result.message,
        }),
    );
    // 贴纸窗只监听 app://appearance；同步改了外观也要通知它们，
    // 否则主窗换了主题、桌面贴纸还停在旧配色。
    if out.settings_changed {
        let s = st.db.lock().ok().map(|db| db.settings());
        if let Some(s) = s {
            let _ = app.emit(
                "app://appearance",
                serde_json::json!({
                    "theme": s.theme,
                    "fontSize": s.font_size,
                    "fontFamily": s.font_family,
                }),
            );
        }
    }
    // 设置页的「上次同步 / 上次结果」也刷新一次（同步失败时没有 sync://done 载荷）
    let _ = app.emit(EVENT_SYNC_STATUS, serde_json::json!({}));
}

/// 手动「立即同步」。调用前前端已 flushPending()。
#[tauri::command]
pub async fn sync_now(app: AppHandle) -> Result<crate::model::SyncResult, String> {
    let token = token_required()?;
    let now = chrono::Utc::now().timestamp_millis();
    run_sync(app, token, now).await
}

/// 自动同步入口：未开启 / 未绑定 / 未登录 / 未到间隔都直接返回 None。
/// 前端定时调用它，节流在 Rust 侧做（时间戳存在同步状态里，重启也有效）。
#[tauri::command]
pub async fn sync_maybe(app: AppHandle) -> Result<Option<crate::model::SyncResult>, String> {
    let now = chrono::Utc::now().timestamp_millis();
    let token = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(db_lock_err)?;
        let st = db.sync_state();
        if !st.auto || st.repo.is_none() {
            return Ok(None);
        }
        if let Some(last) = st.last_attempt_at {
            if now - last < SYNC_AUTO_INTERVAL_MS {
                return Ok(None);
            }
        }
        drop(db);
        if state
            .sync_running
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(None);
        }
        match crate::core::secret::load_token().ok().flatten() {
            Some(t) if !t.trim().is_empty() => t,
            _ => return Ok(None),
        }
    };
    run_sync(app, token, now).await.map(Some)
}
