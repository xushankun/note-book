//! 托盘常驻、窗口显隐、窗口状态持久化。
//!
//! 关窗不退出是本产品的基本体验：便笺要随时待命，但不能占任务栏。

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::model::WindowState;
use crate::AppState;

const MENU_CAPTURE: &str = "capture";
const MENU_SHOW: &str = "show";
const MENU_QUIT: &str = "quit";

pub const EVENT_CAPTURE: &str = "tray://capture";

/// 显示并聚焦主窗。托盘单击、单实例二次启动都走这里。
pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let capture = MenuItem::with_id(app, MENU_CAPTURE, "记一条", true, None::<&str>)?;
    let show = MenuItem::with_id(app, MENU_SHOW, "打开主窗", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "退出应用", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&capture, &show, &quit])?;

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| tauri::Error::AssetNotFound("缺少应用图标".into()))?;

    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("便笺")
        .menu(&menu)
        // 左键单击只切显隐，不弹菜单（Windows 习惯）
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_CAPTURE => {
                show_main_window(app);
                let _ = app.emit(EVENT_CAPTURE, ());
            }
            MENU_SHOW => show_main_window(app),
            MENU_QUIT => {
                persist_window_now(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let visible = w.is_visible().unwrap_or(false);
                    let focused = w.is_focused().unwrap_or(false);
                    if visible && focused {
                        let _ = w.hide();
                    } else {
                        show_main_window(app);
                    }
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// 恢复上次的窗口位置与尺寸。
///
/// 口径必须统一：保存用 `inner_size()`（客户区），恢复用 `set_size`（也是客户区）。
/// 混用 outer_size + set_size 会导致每次开关窗口累积一圈边框。
pub fn restore_window(app: &AppHandle, state: Option<WindowState>) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    let Some(st) = state else {
        return;
    };

    if let (Some(width), Some(height)) = (st.width, st.height) {
        // 0 值与超限值视为脏数据，不恢复
        if width > 0 && height > 0 {
            let width = width.min(3840);
            let height = height.min(2160);
            let _ = w.set_size(tauri::PhysicalSize::new(width, height));
        }
    }

    if let (Some(x), Some(y)) = (st.x, st.y) {
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    }

    if st.maximized {
        let _ = w.maximize();
    }
}

/// 窗口移动/缩放时把状态写库。
///
/// `on_window_event` 回调给的是 `&Window`，而尺寸 API 在 `WebviewWindow` 上更完整，
/// 所以调用处统一先取回 webview 句柄再进来，避免两套句柄互相转换。
pub fn persist_window_state(app: &AppHandle, window: &WebviewWindow) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok(db) = state.db.lock() else { return };

    let Ok(inner) = window.inner_size() else { return };
    let Ok(pos) = window.outer_position() else { return };

    // 最小化时 inner_size 会返回 0，此时不要覆盖已保存的有效值
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let ws = WindowState {
        x: Some(pos.x),
        y: Some(pos.y),
        width: Some(inner.width),
        height: Some(inner.height),
        maximized: window.is_maximized().unwrap_or(false),
    };
    let _ = db.save_window_state(&ws);
}

/// 退出前同步落盘一次窗口状态（Moved/Resized 可能是异步的，最后一步要补）。
pub fn persist_window_now(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        persist_window_state(app, &w);
    }
}
