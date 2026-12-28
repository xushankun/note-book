fn main() {
    // 显式声明对前端产物的依赖，防止 build script 指纹沿用旧结果，
    // 导致发布产物嵌入上一轮的旧前端资源（不白屏，但界面是旧的）。
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    println!("cargo:rerun-if-changed={}/../dist", manifest_dir);
    println!("cargo:rerun-if-changed={}/../dist/assets", manifest_dir);

    // 把应用自定义命令也纳入 Tauri ACL（默认所有窗口都能调用全部自定义命令，
    // 贴纸只读只能靠约定）。列出后每条命令生成 allow-<kebab>/deny-<kebab>；
    // 哪个窗口能用由 capabilities 的白名单决定：主窗全部，贴纸只给实际需要的。
    let commands: &[&str] = &[
        "list_notes",
        "get_note",
        "save_note",
        "create_note",
        "delete_note",
        "restore_note",
        "purge_note",
        "empty_trash",
        "set_color",
        "toggle_pin",
        "reorder_notes",
        "drop_empty_drafts",
        "list_trash",
        "get_settings",
        "update_settings",
        "export_all",
        "export_note_txt",
        "import_files",
        "backup_database",
        "restore_backup",
        "checkpoint_wal",
        "reveal_data_dir",
        "app_info",
        "frontend_ready",
        "list_stickers",
        "open_sticker",
        "close_sticker",
        "close_all_stickers",
        "save_sticker_geometry",
        "set_sticker_pinned",
        "sticker_ready",
        "sticker_can_write",
        "sticker_appearance",
        "hide_main_window",
        "set_active_note",
        "toggle_sticker_todo",
        "show_note_in_main",
        "check_update",
        "pending_update",
        "download_update",
        "install_update",
        "installer_alive",
        "discard_update",
        "quit_for_update",
        "exit_app",
        "delete_notes",
        "set_color_many",
        "github_login_start",
        "github_open_login_page",
        "github_login_cancel",
        "github_status",
        "github_logout",
        "sync_list_repos",
        "sync_create_repo",
        "sync_bind_repo",
        "sync_now",
        "sync_maybe",
        "sync_list_snapshots",
        "sync_restore_snapshot",
        "sync_set_auto",
        "sync_set_client_id",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(commands)),
    )
    .expect("failed to run tauri-build");
}
