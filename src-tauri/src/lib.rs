//! 便笺 · Windows 桌面便笺应用
//!
//! 分层：commands（对外命令，薄）→ core（业务逻辑）→ 状态管理。
//! 所有 Windows 系统调用收敛在 core::platform，带 cfg 保护以便移植。

mod commands;
mod core;
mod error;
mod model;
mod sticker_window;
mod tray;

/// 命令层的行为测试。放这里而不是 tests/ 目录，因为 core / error 都是
/// 私有模块，集成测试（外部 crate）访问不到。
#[cfg(test)]
mod commands_test;

use std::sync::Mutex;

use tauri::{Manager, WindowEvent};

use crate::core::db::Db;

/// 是否以 `--silent` 启动（开机自启）。
///
/// 用全局原子而不是塞进 AppState：`frontend_ready` 命令要在窗口第一次
/// 显示前读它，而那时 AppState 可能还没被 manage —— 一个 bool 不值得
/// 引入那层耦合。
pub static SILENT_START: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 进程是否正在退出。
///
/// 用来区分「用户主动关掉贴纸窗」与「应用退出时窗口被一起销毁」：
/// 前者要连数据库记录一起删（关掉就是真的不再贴了），后者必须保留记录
/// （下次启动还要贴回来）。
///
/// 不区分的话，退出应用会把所有贴纸记录清空 —— 用户下次开机会发现
/// 自己贴的便笺全没了，而且没有任何提示。
pub static EXITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 全局应用状态。数据库连接放在 Mutex 里，
/// 因为 rusqlite::Connection 不是 Sync，且写操作需要串行化。
pub struct AppState {
    pub db: Mutex<Db>,
    /// 更新安装器的子进程句柄。
    ///
    /// 前端在退出前会调 `installer_alive` 探一次：安全软件拦截更新时，
    /// 安装器常在启动的瞬间就被终止，此时若照常退出，用户只会看到
    /// 程序凭空消失。存下句柄才有办法区分「正在装」与「已经被拦」。
    ///
    /// 正常情况下这个槽位从设置到进程退出只用一次，不需要清理。
    pub installer_child: Mutex<Option<std::process::Child>>,
    /// 每个贴纸窗上次落盘位置的时间戳（毫秒）。
    ///
    /// 拖动时 `Moved` 连续触发，这里用来做节流。键是 note_id ——
    /// 一个便笺最多一个贴纸窗，用 note_id 比用 label 少一次解析。
    /// 关窗时会移除对应键，不留垃圾。
    pub sticker_flush: Mutex<std::collections::HashMap<String, i64>>,
    /// 主窗当前正在看的便笺 id。
    ///
    /// 贴纸窗用它判断自己能不能写：主窗正开着同一条时，贴纸降为只读。
    /// 这不是洁癖 —— 主窗的正文在它自己的 React state 里，贴纸若同时改同一条，
    /// 主窗下一次自动保存会用旧文本把贴纸的改动覆盖掉，而且两边都不报错。
    ///
    /// 放在内存而不是数据库：这是「此刻谁在看什么」，进程退出就该忘掉。
    pub active_note: Mutex<Option<String>>,
}

/// 单实例 + 托盘 + 关窗隐藏 + 窗口尺寸持久化。
pub fn run() {
    let mut builder = tauri::Builder::default();

    // 单实例必须最先注册：第二次启动只唤起已有窗口。
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        tray::show_main_window(app);
    }));

    builder = builder.plugin(tauri_plugin_notification::init());
    builder = builder.plugin(tauri_plugin_dialog::init());

    // 全局快捷键。handler 在插件 setup 时就装好，具体注册哪个键
    // 在下面的 setup 里按用户设置决定（此时还没读到数据库）。
    builder = builder.plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(|app, _shortcut, event| {
                if crate::core::hotkey::is_press(event.state) {
                    crate::core::hotkey::bring_to_front(app);
                }
            })
            .build(),
    );

    builder
        .setup(|app| {
            let handle = app.handle().clone();

            // 开机自启时带 --silent：登录后只驻留托盘，不弹窗抢焦点。
            // 用户刚开机，最不需要的就是一个便笺窗口盖在桌面上。
            // 其余情况（正常双击启动）照旧显示窗口。
            let silent = std::env::args().any(|a| a == "--silent");
            if silent {
                // 前端 frontend_ready 会无条件 show 窗口，这里先记一个标记，
                // 由 frontend_ready 读它决定要不要显示。
                SILENT_START.store(true, std::sync::atomic::Ordering::SeqCst);
            }

            // 数据库放在 %LOCALAPPDATA%\NotesBook\notes.db
            let db = Db::open_default().map_err(|e| {
                eprintln!("[notes-book] 数据库初始化失败：{e}");
                Box::<dyn std::error::Error>::from(e)
            })?;

            let restore = db.load_window_state().ok().flatten();
            app.manage(AppState {
                db: Mutex::new(db),
                installer_child: Mutex::new(None),
                sticker_flush: Mutex::new(std::collections::HashMap::new()),
                active_note: Mutex::new(None),
            });

            // 清掉「已经装过」的更新缓存。
            //
            // 安装器启动后本进程必须退出（要覆盖正在运行的 exe），所以 install()
            // 里没机会清理。不在这里补一刀的话，升级完成重启后设置页会一直显示
            // 「v0.1.4 已下载 · 待安装」—— 而运行的正是 v0.1.4，安装包还白占磁盘。
            //
            // 忽略错误：缓存目录读不了不该挡住启动，用户打开应用是为了写东西。
            if let Ok(dir) = crate::core::db::data_dir() {
                let v = env!("CARGO_PKG_VERSION");
                let _ = crate::core::update::cleanup_stale_pending(&dir, v);
            }

            // 首次启动的示例数据
            if let Some(state) = handle.try_state::<AppState>() {
                if let Ok(db) = state.db.lock() {
                    let _ = db.seed_if_empty();
                }
            }

            // 自动备份：延迟几秒再做，避开首屏渲染与首次列表加载。
            //
            // 放在后台线程里是因为 `backup()` 要 VACUUM 整个库 —— 大库上几百毫秒，
            // 挂在启动路径上就是"打开变慢"。锁只在真正开始备份时持有。
            // 失败只打一行日志：备份失败不该影响用户记便笺（同意 `cleanup_trash`
            // 与 `cleanup_stale_pending` 的处理方式）。
            {
                let bg = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(crate::core::autobackup::START_DELAY);
                    let Some(state) = bg.try_state::<AppState>() else { return };
                    let Ok(db) = state.db.lock() else { return };
                    if let Some(msg) = crate::core::autobackup::run_if_due(&db) {
                        eprintln!("[notes-book] 自动备份：{msg}");
                    }
                });
            }

            tray::setup_tray(&handle)?;
            tray::restore_window(&handle, restore);

            // 恢复上次贴在桌面上的便笺。
            // 放在 restore_window 之后：主窗已经就位，贴纸相对它的布局才稳定。
            // 内部会跳过软删的、清掉孤儿记录，并遵守数量上限。
            //
            // 建窗放后台：每个贴纸是独立 WebView2，串行建 8 个能把启动拖长两秒多。
            crate::sticker_window::restore_all_in_background(&handle);

            // 注册全局快捷键。放在 restore_window 之后：此时已有主窗，
            // 万一用户第一时间按下热键也能正确唤出。
            // 注册失败不挡启动 —— 热键是锦上添花，被别的软件占用也得能用应用。
            if let Err(e) = crate::core::hotkey::apply_from_store(&handle) {
                eprintln!("[notes-book] 全局快捷键未生效：{e}");
            }

            // 兜底：窗口配置为 visible:false，要等前端调 frontend_ready 才显示。
            // 若前端加载失败（资源路径错、JS 报错），窗口会永远不出现，用户只看到一个
            // 后台进程。这里延时强制显示一次，宁可白屏也要让用户看见窗口。
            //
            // 开机自启（--silent）时不做这个兜底：那条路径的"窗口不出现"
            // 是设计行为，不是故障。强行显示会把自启变成开机弹窗。
            if !silent {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    if let Some(w) = h.get_webview_window("main") {
                        // unwrap_or(false)：查询失败时按「不可见」处理，宁可多显示一次。
                        // 原来写的 true 是反的——最需要兜底的场景（窗口系统出问题、
                        // is_visible 报错）恰好被当成「已经可见」，兜底直接跳过。
                        if !w.is_visible().unwrap_or(false) {
                            eprintln!("[notes-book] 前端未上报就绪，强制显示窗口");
                            let _ = w.show();
                        }
                    }
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // 关窗策略按窗口类型分流，判断在 core::window_policy 里（有单测）：
                //   主窗 = 收起到托盘，进程继续常驻
                //   贴纸窗 = 真正销毁（hide 会白留一个 WebView2，50-80MB）
                //
                // 行为对主窗完全等价于改动前，这是有意的：多窗口引入时，
                // 旧路径必须一次也不改变。
                WindowEvent::CloseRequested { api, .. } => {
                    match crate::core::window_policy::close_action(window.label()) {
                        crate::core::window_policy::CloseAction::Hide => {
                            api.prevent_close();
                            // 走统一路径：先请前端落盘，再放开贴纸的写入权。
                            // 不能只 hide() —— 主窗藏起来后贴纸必须能写，
                            // 否则关掉窗口那一刻起，那张贴纸就永远只读了。
                            crate::tray::hide_main_window(window.app_handle());
                        }
                        crate::core::window_policy::CloseAction::Destroy => {
                            // 先补写几何（节流可能漏掉最后一次拖动），
                            // 再判断要不要连记录一起删。
                            crate::tray::flush_sticker_geometry(window.app_handle(), window.label());

                            // 退出时窗口也会走到这里，但那时**不能**删记录 ——
                            // 用户关应用的意图是「明天再开」，不是「撕掉所有贴纸」。
                            if !crate::EXITING.load(std::sync::atomic::Ordering::SeqCst) {
                                if let Some(note_id) =
                                    crate::sticker_window::note_id_from_label(window.label())
                                {
                                    crate::sticker_window::forget_without_destroy(
                                        window.app_handle(),
                                        note_id,
                                    );
                                }
                            }
                        }
                    }
                }
                // 移动/缩放后记住位置与尺寸（客户区口径，见 core::window_state）。
                // 回调给的是 &Window，持久化函数要 WebviewWindow，按 label 取回即可。
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    let label = window.label();
                    // 只有主窗写 settings['window']。贴纸窗写进去会让
                    // 「拖一下贴纸 → 下次打开主窗变成贴纸大小」。
                    if crate::core::window_policy::should_persist_window_state(label) {
                        let app = window.app_handle();
                        if let Some(w) = app.get_webview_window(label) {
                            tray::persist_window_state(app, &w);
                        }
                    } else {
                        // 贴纸走自己的表，并节流
                        crate::tray::persist_sticker_geometry_throttled(window.app_handle(), label);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_notes,
            commands::get_note,
            commands::save_note,
            commands::create_note,
            commands::delete_note,
            commands::restore_note,
            commands::purge_note,
            commands::empty_trash,
            commands::set_color,
            commands::toggle_pin,
            commands::reorder_notes,
            commands::drop_empty_drafts,
            commands::set_reminder,
            commands::clear_reminder,
            commands::due_reminders,
            commands::mark_reminder_fired,
            commands::mark_reminder_missed,
            commands::blink_tray,
            commands::list_versions,
            commands::restore_version,
            commands::list_trash,
            commands::get_settings,
            commands::update_settings,
            commands::export_all,
            commands::export_note_txt,
            commands::import_files,
            commands::backup_database,
            commands::backup_status,
            commands::restore_backup,
            commands::checkpoint_wal,
            commands::reveal_data_dir,
            // 自导入字体
            commands::list_fonts,
            commands::import_font,
            commands::read_font,
            commands::remove_font,
            commands::app_info,
            commands::frontend_ready,
            // 桌面贴纸窗
            commands::list_stickers,
            commands::open_sticker,
            commands::close_sticker,
            commands::close_all_stickers,
            commands::save_sticker_geometry,
            commands::set_sticker_pinned,
            commands::sticker_ready,
            commands::sticker_can_write,
            commands::sticker_appearance,
            commands::hide_main_window,
            commands::set_active_note,
            commands::toggle_sticker_todo,
            commands::show_note_in_main,
            // 应用更新
            commands::check_update,
            commands::pending_update,
            commands::download_update,
            commands::install_update,
            commands::installer_alive,
            commands::discard_update,
            commands::quit_for_update,
            commands::exit_app,
            commands::record_usage,
            commands::usage_stats,
            commands::clear_usage,
            commands::delete_notes,
            commands::set_color_many,
        ])
        .run(tauri::generate_context!())
        .expect("便笺启动失败");
}
