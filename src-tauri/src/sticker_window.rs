//! 桌面贴纸窗：创建、恢复、关闭。
//!
//! 为什么建窗放在 Rust 而不是前端：Tauri v2 里前端建窗要
//! `core:webview:allow-create-webview-window` 权限，那等于把「随便开窗」
//! 的能力交给页面。而 label、尺寸、位置、置顶本来就全由后端决定，
//! 逻辑留在一处更好审。
//!
//! 坐标口径与主窗一致：库里存**物理像素**，窗口 builder 收的是逻辑坐标，
//! 所以创建时先用默认值，建成后再按保存值 `set_size` / `set_position`。
//! 混着用会在 125% 缩放的屏幕上把窗口放到屏幕外 —— 这个坑主窗已经踩过。

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::core::window_policy::{note_id_of_label, sticker_label};
use crate::AppState;

/// 默认尺寸（逻辑像素，仅用于首次创建；之后一律按库里存的物理像素还原）
const DEFAULT_W: f64 = 260.0;
const DEFAULT_H: f64 = 300.0;
const MIN_W: f64 = 180.0;
const MIN_H: f64 = 140.0;

struct Saved {
    x: Option<i64>,
    y: Option<i64>,
    width: i64,
    height: i64,
    always_on_top: bool,
}

fn saved_geometry(app: &AppHandle, note_id: &str) -> Option<Saved> {
    let state = app.try_state::<AppState>()?;
    let rows = {
        let db = state.db.lock().ok()?;
        db.list_stickers().ok()?
    };
    rows.into_iter()
        .find(|r| r.note_id == note_id)
        .map(|r| Saved {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            always_on_top: r.always_on_top,
        })
}

/// 只数真正存在的贴纸窗 label（纯函数，便于单测钉住口径）。
fn count_sticker_labels<'a>(labels: impl IntoIterator<Item = &'a str>) -> i64 {
    labels
        .into_iter()
        .filter(|label| crate::core::window_policy::is_sticker_label(label))
        .count() as i64
}

/// 贴纸窗已有的数量，用来决定新窗口错开多少。
///
/// 必须按实际窗口数算，不能用 DB 的 `count_stickers()`：库里可能留着
/// 回收站便笺的贴纸记录（窗口已关），也可能恢复途中建窗失败、或只是
/// 记录存在而窗口尚未建出来。按库计数会让新贴纸的落点与屏幕上真实
/// 叠放的窗口撞在一起或跳号。
fn sticker_count(app: &AppHandle) -> i64 {
    count_sticker_labels(app.webview_windows().keys().map(String::as_str))
}

/// 纯计算：在给定的显示器逻辑矩形里，算第 `index` 张贴纸的落点。
///
/// 抽出来是为了能测：带 AppHandle 的版本拿不到显示器就没法断言。
/// `bounds` 是 (x, y, w, h)，逻辑像素，与窗口 builder 同一口径。
fn place_in(bounds: (f64, f64, f64, f64), index: i64) -> (f64, f64) {
    let (bx, by, bw, bh) = bounds;
    let x = bx + (bw - DEFAULT_W - 48.0).max(0.0);
    // 错开的下限留出窗口高度，避免第 8 个贴纸已经跑到屏幕下方之外
    let y = by + (72.0 + index as f64 * 40.0).min((bh - DEFAULT_H - 24.0).max(72.0));
    (x, y)
}

/// 首个贴纸的落点：**主窗所在显示器**的右侧靠上，之后每个往下错开 40。
///
/// 原来固定用 `primary_monitor()`：多屏机器上把主窗放在副屏，一贴却出现在
/// 主屏，用户第一反应是「贴错地方了」。只有拿不到主窗（或它不在任何显示器上）
/// 时才退回主屏。
fn default_position(app: &AppHandle, index: i64) -> (f64, f64) {
    let bounds = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .map(|m| {
            let s = m.scale_factor();
            (
                m.position().x as f64 / s,
                m.position().y as f64 / s,
                m.size().width as f64 / s,
                m.size().height as f64 / s,
            )
        })
        // 拿不到显示器信息就用保守值，别让窗口落在 (0,0) 盖住左上角
        .unwrap_or((0.0, 0.0, 1280.0, 800.0));

    place_in(bounds, index)
}

/// 打开（或聚焦）某条便笺的贴纸窗。
pub fn open(app: &AppHandle, note_id: &str) -> Result<(), String> {
    let label = sticker_label(note_id);

    // 已经贴着了就只是提到前面，不重建 —— 重建会丢掉它当前的滚动位置
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }

    let saved = saved_geometry(app, note_id);
    let (w0, h0) = saved
        .as_ref()
        .map(|s| (s.width as f64, s.height as f64))
        .unwrap_or((DEFAULT_W, DEFAULT_H));

    let index = sticker_count(app);
    let (x0, y0) = default_position(app, index);

    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("sticker.html".into()))
        .title("便笺")
        .inner_size(w0, h0)
        .position(x0, y0)
        .min_inner_size(MIN_W, MIN_H)
        .decorations(false)
        .resizable(true)
        // 透明：圆角靠 CSS 的 border-radius 切出来（body 与 .sticker 都配合好了）。
        // 不开这个开关，窗口底色是实心的，radius 会被填成直角。
        // 阴影交给 CSS（WebView2 的窗口合成不给无边框窗加阴影）。
        .transparent(true)
        .always_on_top(saved.as_ref().map(|s| s.always_on_top).unwrap_or(true))
        // 不占任务栏、不进 Alt+Tab —— 贴纸是「贴在桌面上」的，不是一个应用窗口
        .skip_taskbar(true)
        // 创建时不抢焦点：连贴几个贴纸不该把用户正在写的东西打断
        .focused(false)
        // 先不可见，等页面 ready 再 show。主窗用同一套逻辑防白屏。
        .visible(false);

    // 必须复用主窗的浏览器参数。
    //
    // WebView2 要求同一应用的所有 webview 共用同一套环境参数，否则建窗
    // 直接失败，错误是 `0x8007139F ERROR_INVALID_STATE`（"组或资源的状态
    // 不是执行请求操作的正确状态"）——这句话完全没提参数，很容易往别处查。
    // 实测：去掉这段就必然报这个错。
    //
    // e2e 构建下这还顺带保证了 CDP 端口被继承，
    // 否则贴纸窗不会出现在 `/json/list` 里，多窗口断言全部失效。
    let builder = if let Some(args) = app
        .config()
        .app
        .windows
        .first()
        .and_then(|w| w.additional_browser_args.clone())
    {
        builder.additional_browser_args(&args)
    } else {
        builder
    };

    let window = builder.build().map_err(|e| format!("创建贴纸窗失败：{e}"))?;

    // 按保存的物理像素还原位置与尺寸，并做与主窗同一套校验
    if let Some(s) = saved {
        let width = s.width.max(MIN_W as i64).min(3840) as u32;
        let height = s.height.max(MIN_H as i64).min(2160) as u32;
        let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        if let (Some(x), Some(y)) = (s.x, s.y) {
            if crate::tray::is_position_on_screen(&window, x as i32, y as i32) {
                let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
            }
        }
    }

    // 兜底：前端加载失败时窗口会永远不出现，用户只看到「点了没反应」。
    // 与主窗的 2.5s 兜底同一个理由，宁可白一下也要让用户看见。
    {
        let h = app.clone();
        let lbl = label.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(2500));
            if let Some(w) = h.get_webview_window(&lbl) {
                if !w.is_visible().unwrap_or(false) {
                    eprintln!("[notes-book] 贴纸窗前端未上报就绪，强制显示");
                    let _ = w.show();
                }
            }
        });
    }

    Ok(())
}

/// 启动时恢复所有贴纸窗。
///
/// 只恢复「便笺还在」的：软删的跳过（记录留着，从回收站恢复后会自动回来），
/// 孤儿记录顺手清掉。
///
/// **必须放到后台线程**：每个贴纸窗是一个独立 WebView2，建一个要几百毫秒，
/// 8 个串行挂在启动路径上就是两三秒 —— 主窗早就画好了，桌面上的贴纸却
/// 一张一张慢慢冒出来。挪到后台后主窗照常显示，贴纸在零点几秒内陆续贴回，
/// 用户感知是「一起出现」。
///
/// 不在工作线程里持锁：`open()` 内部要建窗、会回调主线程，全程握着
/// `Mutex<Db>` 会把主窗的首屏查询一起堵住。
pub fn restore_all_in_background(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || {
        // 让主窗先完成首帧再开始建窗：建 WebView2 是重活，
        // 和首屏渲染抢 CPU 会让「打开变慢」变得肉眼可见。
        std::thread::sleep(std::time::Duration::from_millis(400));
        restore_all(&handle);
    });
}

/// 恢复贴纸窗的实际工作。假定调用方已在后台线程。
pub fn restore_all(app: &AppHandle) {
    let list = {
        let Some(state) = app.try_state::<AppState>() else { return };
        let db = match state.db.lock() {
            Ok(d) => d,
            Err(_) => return,
        };
        let _ = db.prune_orphan_stickers();
        match db.list_stickers() {
            Ok(rows) => rows,
            Err(_) => return,
        }
    };

    let mut opened = 0;
    for row in list {
        if row.deleted_at.is_some() {
            continue;
        }
        if opened >= crate::core::db::Db::MAX_STICKERS {
            eprintln!("[notes-book] 贴纸数量超过上限，其余未恢复");
            break;
        }
        if let Err(e) = open(app, &row.note_id) {
            eprintln!("[notes-book] 恢复贴纸 {} 失败：{e}", row.note_id);
            continue;
        }
        opened += 1;
    }
}

/// 销毁贴纸窗，**不动数据库**。
///
/// 用 `destroy()` 而不是 `close()`：close 会走 CloseRequested，
/// 而那个分支的语义是「用户主动关掉 → 连记录一起删」。像
/// 「便笺进了回收站」这种情况要关窗但保记录，只能走 destroy。
pub fn destroy(app: &AppHandle, note_id: &str) {
    if let Some(w) = app.get_webview_window(&sticker_label(note_id)) {
        let _ = w.destroy();
    }
}

/// 只删数据库记录，窗口交给默认的关闭流程销毁。
///
/// `CloseRequested` 回调里用这个：那里不能主动 destroy（正处在关闭流程中），
/// 但要表达「用户关掉 = 撕掉这张贴纸」的意图。
pub fn forget_without_destroy(app: &AppHandle, note_id: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(db) = state.db.lock() {
            let _ = db.remove_sticker(note_id);
        }
    }
}

/// 用户主动关闭贴纸窗：删记录 + 销毁。
pub fn forget(app: &AppHandle, note_id: &str) {
    forget_without_destroy(app, note_id);
    destroy(app, note_id);
}

/// 托盘「关闭全部贴纸」。
pub fn close_all(app: &AppHandle) {
    let ids: Vec<String> = {
        let Some(state) = app.try_state::<AppState>() else { return };
        let Ok(db) = state.db.lock() else { return };
        db.list_stickers()
            .map(|rows| rows.into_iter().map(|r| r.note_id).collect())
            .unwrap_or_default()
    };
    for id in ids {
        forget(app, &id);
    }
}

/// 便笺进回收站：关窗但保留记录。
pub fn hide_for_trashed_note(app: &AppHandle, note_id: &str) {
    destroy(app, note_id);
}

/// 便笺从回收站恢复：如果它有贴纸记录，重新贴回来。
pub fn reopen_after_restore(app: &AppHandle, note_id: &str) {
    let has = {
        let Some(state) = app.try_state::<AppState>() else { return };
        let Ok(db) = state.db.lock() else { return };
        db.list_stickers()
            .map(|rows| rows.iter().any(|r| r.note_id == note_id))
            .unwrap_or(false)
    };
    if has {
        let _ = open(app, note_id);
    }
}

/// 整库从备份恢复后，旧贴纸窗还显示旧库内容 —— 销毁后按恢复后的库重开。
/// 不能只改内存状态：恢复替换了整张 stickers 表，旧窗口的 note_id 可能已经不在。
pub fn reset_after_restore(app: &AppHandle) {
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| note_id_of_label(label).is_some())
        .cloned()
        .collect();
    for label in labels {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.destroy();
        }
    }
    restore_all(app);
}

/// 从窗口 label 反推 note_id（关窗事件里用）。
pub fn note_id_from_label(label: &str) -> Option<&str> {
    note_id_of_label(label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_sticker_sits_at_top_right_of_its_monitor() {
        // 1280×800：右边缘留 48，顶部从 72 起
        assert_eq!(place_in((0.0, 0.0, 1280.0, 800.0), 0), (972.0, 72.0));
    }

    #[test]
    fn stickers_follow_the_monitor_origin() {
        // 副屏在主屏右侧（逻辑 x 从 1920 起），落点必须跟着偏移 ——
        // 偏移丢了就是「贴纸跑到主屏上」，正是固定用 primary_monitor 的症状。
        assert_eq!(place_in((1920.0, 0.0, 1920.0, 1080.0), 0), (3532.0, 72.0));
    }

    #[test]
    fn stacking_stops_before_running_off_screen() {
        // 小屏 800×600：y 上限是 600-300-24=276，第 8 张也还在屏内
        let (_, y) = place_in((0.0, 0.0, 800.0, 600.0), 7);
        assert!(y <= 276.0, "第 8 张贴纸不能跑出屏幕：{y}");
    }

    #[test]
    fn tiny_monitor_never_goes_negative() {
        // 比贴纸还窄的屏：x 夹到显示器左边缘，不产生负偏移
        assert_eq!(place_in((0.0, 0.0, 200.0, 200.0), 0).0, 0.0);
    }

    #[test]
    fn sticker_index_counts_only_open_sticker_windows() {
        // 索引必须等于「此刻真实开着的贴纸窗数」：主窗、残缺 label、
        // 其它前缀的窗口都不算；DB 里回收站便笺的记录也不能算进来。
        let open = ["main", "sticker-", "sticker-n1", "sticker-n2", "stickerx-9"];
        assert_eq!(count_sticker_labels(open), 2);
        assert_eq!(count_sticker_labels(std::iter::empty()), 0);
    }
}
