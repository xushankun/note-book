//! 托盘常驻、窗口显隐、窗口状态持久化。
//!
//! 关窗不退出是本产品的基本体验：便笺要随时待命，但不能占任务栏。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::model::WindowState;
use crate::AppState;

const MENU_CAPTURE: &str = "capture";
const MENU_SHOW: &str = "show";
const MENU_QUIT: &str = "quit";

pub const EVENT_CAPTURE: &str = "tray://capture";

/// 主窗被藏起来了（点托盘、按热键、点 × ）。载荷为空。
///
/// 为什么由后端发而不是前端自己监听 `visibilitychange`：
/// **实测 WebView2 在 `hide()` 之后 `document.visibilityState` 仍然是 `visible`，
/// 也不会触发 `visibilitychange`。** 前端根本无从得知自己已经不在屏幕上。
/// 这条路走错过一次，症状是「主窗收进托盘了，那张贴纸却一直显示
/// 主窗正在编辑、此处只读」—— 用户面对一张锁死的贴纸，而主窗里什么都没在写。
pub const EVENT_MAIN_HIDDEN: &str = "app://main-hidden";

/// 托盘点了「退出应用」。
///
/// 后端不直接 `exit`，而是先请前端把防抖队列冲出去（`autosave.flush()`），
/// 由前端调 `exit_app` 真正退出。原因见 `quit_flush_timeout` 的注释。
pub const EVENT_QUIT_REQUESTED: &str = "tray://quit-requested";

/// 等前端回应退出的最长时限。超时就自己退。
///
/// 为什么必须有兜底：前端可能卡死、或还没挂上监听（启动瞬间就点退出）。
/// 没有这个时限，用户会遇到「点了退出，进程赖着不走」—— 那比丢最后几百毫秒
/// 更让人火大，而且只能靠任务管理器。
pub const QUIT_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// 显示并聚焦主窗。托盘单击、单实例二次启动都走这里。
/// 显示主窗并聚焦。托盘菜单「打开主窗」「记一条」用这个。
pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_focus();
        // 不在这里 emit「已显示」：唤出主窗的路径太多（托盘、热键、单实例、
        // Alt+Tab、点任务栏图标），后端只覆盖得到自己处理的那几条 ——
        // 点任务栏图标根本不过 Rust。前端改用窗口焦点变化判断，
        // 那是所有路径的共同终点。见 useActiveNoteSync。
    }
}

/// 把主窗藏起来，并**先**请前端落盘、**再**放开贴纸的写入权。
///
/// 顺序是这个函数存在的全部理由。反过来（先放开、后落盘）就等于新开一个
/// 覆盖窗口：贴纸勾一下，主窗那条迟到的保存把改动盖回去，两边都不报错 ——
/// 正是这个功能一开始要防的事。
///
/// 为什么握手走事件而不是在这里直接清 `active_note`：
/// 落盘是**前端**的事（正文在它的 React state 里，后端手上只有库里那份旧文本）。
/// 后端能做的只是「请它落盘」。所以前端收到 EVENT_MAIN_HIDDEN 后
/// `await flush()`，再调 `set_active_note(null)`。
/// 兜底：前端若卡死没回应，2 秒后强制释放 —— 一张锁死的贴纸比一次
/// 极低概率的覆盖更让人难受，而且真卡死时主窗本来也存不进东西。
pub fn hide_main_window(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let _ = w.hide();
    let _ = app.emit(EVENT_MAIN_HIDDEN, ());

    checkpoint_quietly(app);

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(2));
        // 前端已经处理过的话这里什么都不会变（set_active_note_inner 会提前 return）
        if let Some(state) = handle.try_state::<AppState>() {
            crate::commands::set_active_note_inner(&handle, &state, None);
        }
    });
}

/// 做一次 WAL checkpoint（TRUNCATE），把 `notes.db-wal` 归零。
///
/// **为什么挑「主窗藏起来」这个时刻**：
///
/// 1. 这是唯一**确定没有写入**的时点 —— 用户关了窗，前端 autosave 已 flush，
///    贴纸窗是只读态。`wal_checkpoint(TRUNCATE)` 需要排他锁，此时不会去等
///    任何写事务，代价接近零。反过来一边编辑一边做，等于让每次按键都排队。
/// 2. 不做的话 WAL 会停在 `wal_autocheckpoint` 的阈值上（1000 页 ≈ 4 MB）：
///    实测 `notes.db` 108 KB 时 `notes.db-wal` 有 4 MB、1009 帧。这**不丢数据**
///    （SQLite 读 WAL 是正确行为），但**用户手动复制 `notes.db` 会漏掉最后
///    上千笔改动**。README 里「不要直接复制 notes.db」警告的就是这件事 ——
///    与其只警告，不如让它在最常见的节奏（用完关窗）里自动归零。
/// 3. **失败一律忽略**。checkpoint 是优化、不是功能：拿不到锁、文件只读、
///    磁盘满，都不该让「关窗」这个动作失败。
fn checkpoint_quietly(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut db) = state.db.lock() {
            let _ = db.checkpoint();
        }
    }
}

/// 全局快捷键专用：窗口可见且在前台时隐藏，否则显示并提到前面。
///
/// 为什么要分三种情况而不是「可见就隐藏」：
///   - 最小化时 `is_visible()` 仍返回 true（窗口没被隐藏，只是收进任务栏），
///     直接 hide 会得到一个「按钮在任务栏上亮着、窗口却不见了」的怪状态；
///   - 窗口可见但被其他程序盖住时，用户按快捷键的本意是「把它叫到前面」。
///     这时如果直接隐藏，用户会以为快捷键失灵了——他要的东西明明就在那儿。
///
/// 所以判定顺序是：最小化 → 还原并聚焦；可见且是前台 → 隐藏；
/// 其余（隐藏 / 被遮挡）→ 显示并聚焦。
pub fn toggle_main_window(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };

    if w.is_minimized().unwrap_or(false) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }

    // 隐藏态：is_visible() 为 false，直接走「显示」分支
    let visible = w.is_visible().unwrap_or(false);
    if visible && w.is_focused().unwrap_or(false) {
        // 走统一的隐藏路径：它会先让前端落盘、再放开贴纸的写入权。
        // 直接 w.hide() 会留下「贴纸永远只读」的坑（见 hide_main_window）。
        hide_main_window(app);
        return;
    }

    let _ = w.show();
    let _ = w.set_focus();
}

/// 提醒闪烁是否正在进行。
///
/// 同一时刻只允许一次：两个提醒接连到点时，后一个不该把前一个的闪烁截断，
/// 否则看起来像「闪了一下就没了」。
static BLINKING: AtomicBool = AtomicBool::new(false);

/// 提醒用的高亮图标：红底白圈、透明背景，32×32。
///
/// 为什么现画而不是再放一张 png：只有一个用途、只有一个尺寸，加一张图就要
/// 多维护一份图标生成脚本和打包清单。算法十行，还能被单测钉住。
fn alert_icon(size: u32) -> Vec<u8> {
    let mut rgba = vec![0u8; (size * size * 4) as usize];
    let c = (size as f32 - 1.0) / 2.0;
    let outer = size as f32 / 2.0;
    let ring_inner = outer - size as f32 * 0.12;
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - c;
            let dy = y as f32 - c;
            let d = (dx * dx + dy * dy).sqrt();
            let i = ((y * size + x) * 4) as usize;
            if d <= ring_inner {
                rgba[i] = 220;
                rgba[i + 1] = 38;
                rgba[i + 2] = 38;
                rgba[i + 3] = 255;
            } else if d <= outer {
                rgba[i] = 255;
                rgba[i + 1] = 255;
                rgba[i + 2] = 255;
                rgba[i + 3] = 255;
            }
        }
    }
    rgba
}

/// 让托盘图标闪几下（约 5 秒）后恢复原图标。
///
/// 放后台线程：命令本身必须立刻返回，否则前端那次 IPC 会被 sleep 住 5 秒。
/// 每帧都用 `tray_by_id` 重新取图标，而不是把 TrayIcon 移进闭包 ——
/// 它不保证 Send，而 AppHandle 是。
pub fn blink(app: &AppHandle) {
    if BLINKING.swap(true, Ordering::SeqCst) {
        return;
    }
    // 必须复制成自有字节：default_window_icon() 返回的是借用数据，
    // 直接 clon 进线程会因为生命周期逃逸编译不过（E0521）。
    let Some(base) = app
        .default_window_icon()
        .map(|i| (i.rgba().to_vec(), i.width(), i.height()))
    else {
        BLINKING.store(false, Ordering::SeqCst);
        return;
    };
    // move：把字节所有 move 进闭包，否则闭包借的是局部变量，进不了线程（E0373）
    let restore = move || Image::new_owned(base.0.clone(), base.1, base.2);

    let handle = app.clone();
    std::thread::spawn(move || {
        const PERIOD: Duration = Duration::from_millis(400);
        const FRAMES: usize = 6; // 亮 6 次 × 400ms，总时长约 4.8 秒
        for _ in 0..FRAMES {
            if let Some(t) = handle.tray_by_id("main-tray") {
                let _ = t.set_icon(Some(Image::new_owned(alert_icon(32), 32, 32)));
            }
            std::thread::sleep(PERIOD);
            if let Some(t) = handle.tray_by_id("main-tray") {
                let _ = t.set_icon(Some(restore()));
            }
            std::thread::sleep(PERIOD);
        }
        // 兜底恢复：中间某次 set_icon 失败也不该把图标留在红色上
        if let Some(t) = handle.tray_by_id("main-tray") {
            let _ = t.set_icon(Some(restore()));
        }
        BLINKING.store(false, Ordering::SeqCst);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 4 字节/像素，尺寸必须与托盘图标一致（32×32）。
    #[test]
    fn alert_icon_has_expected_shape() {
        let rgba = alert_icon(32);
        assert_eq!(rgba.len(), 32 * 32 * 4);
    }

    /// 中心是实心红：这就是"看得见"的部分，透明或浅色会让闪烁不明显。
    #[test]
    fn alert_icon_center_is_opaque_red() {
        let rgba = alert_icon(32);
        let i = ((16 * 32 + 16) * 4) as usize;
        assert_eq!(&rgba[i..i + 4], &[220, 38, 38, 255]);
    }

    /// 外圈是白色描边：深色任务栏上红点才不至于糊成一团。
    #[test]
    fn alert_icon_has_white_ring() {
        let rgba = alert_icon(32);
        let i = ((1 * 32 + 16) * 4) as usize; // 上边缘内侧
        assert_eq!(&rgba[i..i + 4], &[255, 255, 255, 255]);
    }

    /// 四角必须透明，否则托盘上会出现一个方块。
    #[test]
    fn alert_icon_corners_are_transparent() {
        let rgba = alert_icon(32);
        for (x, y) in [(0u32, 0u32), (31, 0), (0, 31), (31, 31)] {
            let i = ((y * 32 + x) * 4) as usize;
            assert_eq!(rgba[i + 3], 0, "角 ({x},{y}) 必须透明");
        }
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
                // 不直接 exit：先让前端把未落盘的内容写进库（见 EVENT_QUIT_REQUESTED）。
                // 前端处理完会调 exit_app；这里同时起一个兜底，避免它卡死时退不出去。
                let _ = app.emit(EVENT_QUIT_REQUESTED, ());
                let handle = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(QUIT_FLUSH_TIMEOUT);
                    handle.exit(0);
                });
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
                        hide_main_window(app);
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
        // 小于最小尺寸的值一律视为脏数据。
        //
        // 曾遇到 width=144 / height=19 的记录：窗口当时还是 hidden 状态就被
        // persist 写进了库，恢复后窗口只有一条缝，用户以为「没打开」。
        // 下限用 tauri.conf.json 的 minWidth/minHeight，比 0 判断可靠得多。
        if width >= MIN_WIDTH && height >= MIN_HEIGHT {
            let width = width.min(3840);
            let height = height.min(2160);
            let _ = w.set_size(tauri::PhysicalSize::new(width, height));
        }
    }

    // 坐标校验：必须落在某块显示器上，否则不恢复。
    //
    // -32000 是 Windows 表示「窗口已隐藏」的哨兵值。窗口 visible:false 时被
    // 写进库，下次启动就恢复到屏幕外——任务栏有图标、Alt+Tab 看得到，
    // 但整块窗口都在可视区域之外，表现为「点了没反应」。
    // 拔掉外接显示器后旧坐标同样会落到屏幕外，这里一并兜住。
    if let (Some(x), Some(y)) = (st.x, st.y) {
        if is_position_on_screen(&w, x, y) {
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }

    if st.maximized {
        let _ = w.maximize();
    }
}

/// 恢复窗口时的尺寸下限，与 tauri.conf.json 的 minWidth/minHeight 保持一致。
const MIN_WIDTH: u32 = 640;
const MIN_HEIGHT: u32 = 420;

/// Windows 隐藏窗口时使用的哨兵坐标，小于此值一律视为「不可见位置」。
const HIDDEN_COORD_SENTINEL: i32 = -30000;

/// 判断保存的坐标是否真的落在某块显示器内。
///
/// 拿窗口当前的显示器列表逐个比对，而不是只信主显示器：双屏用户把窗口放在
/// 副屏是常见用法，只校验主屏会把他精心摆的位置每次都重置掉。
pub(crate) fn is_position_on_screen(w: &WebviewWindow, x: i32, y: i32) -> bool {
    // 哨兵值直接否决，省一次显示器枚举
    if x <= HIDDEN_COORD_SENTINEL || y <= HIDDEN_COORD_SENTINEL {
        return false;
    }

    let monitors = match w.available_monitors() {
        Ok(m) => m,
        // 拿不到显示器信息时不阻拦：宁可恢复到一个可能不对的位置，
        // 也好过每次都把用户的窗口位置丢掉。
        Err(_) => return true,
    };

    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let right = pos.x.saturating_add(size.width as i32);
        let bottom = pos.y.saturating_add(size.height as i32);
        // 只要窗口左上角落在显示器范围内就接受。不做「必须完整可见」的严格判断：
        // 窗口比屏幕大时（小屏笔记本）会永远不满足，反而变成不恢复。
        x >= pos.x && x < right && y >= pos.y && y < bottom
    })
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

    // 隐藏状态下不落盘。
    //
    // 窗口配置为 visible:false，等前端就绪才 show。若在 show 之前触发了
    // Resized/Moved（含启动时 restore 自己的 set_size），此时 inner_size 和
    // outer_position 都不可信：实测会记下 width=144 / height=19 与
    // (-32000,-32000)，下次启动就恢复成屏幕外的一条缝。
    // 这是「装完点了没反应」的直接成因，比坐标校验更靠前，必须在这里拦住。
    if !window.is_visible().unwrap_or(true) {
        return;
    }

    // 尺寸与位置双重校验，与 restore_window 的口径一致
    if inner.width < MIN_WIDTH || inner.height < MIN_HEIGHT {
        return;
    }
    if pos.x <= HIDDEN_COORD_SENTINEL || pos.y <= HIDDEN_COORD_SENTINEL {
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

// ---------- 贴纸窗几何 ----------

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 读一个窗口的几何，做与主窗同一套校验，不合法就返回 None。
///
/// 复用的理由：贴纸窗同样会遇到「隐藏时 inner_size 为 0」「坐标是 -32000 哨兵」
/// 「拔掉副屏后坐标落在屏幕外」这三种脏数据。抄一份判断迟早会漏掉其中一条。
fn read_valid_geometry(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    let inner = window.inner_size().ok()?;
    let pos = window.outer_position().ok()?;

    if inner.width == 0 || inner.height == 0 {
        return None;
    }
    // 贴纸窗的最小尺寸比主窗小得多，不能套 MIN_WIDTH/MIN_HEIGHT
    if inner.width < STICKER_MIN_WIDTH || inner.height < STICKER_MIN_HEIGHT {
        return None;
    }
    if pos.x <= HIDDEN_COORD_SENTINEL || pos.y <= HIDDEN_COORD_SENTINEL {
        return None;
    }
    if !is_position_on_screen(window, pos.x, pos.y) {
        return None;
    }
    Some((pos.x, pos.y, inner.width, inner.height))
}

/// 贴纸窗的最小尺寸。比主窗（640×420）小得多 —— 它本来就只放一条便笺。
const STICKER_MIN_WIDTH: u32 = 180;
const STICKER_MIN_HEIGHT: u32 = 140;

/// 贴纸窗移动时的落盘（节流）。
///
/// 拖动一次会触发几十次 `Moved`，每次都进数据库是几十次加锁 + UPSERT。
/// 间隔判断在 `core::window_policy::should_flush_now` 里，有单测。
pub fn persist_sticker_geometry_throttled(app: &AppHandle, label: &str) {
    let Some(note_id) = crate::core::window_policy::note_id_of_label(label) else {
        return;
    };
    let Some(w) = app.get_webview_window(label) else { return };
    let Some(state) = app.try_state::<AppState>() else { return };

    let now = now_ms();
    // 用显式 match 绑定而不是 `if let Ok(guard)`：
    // 后者的 Result 临时值会活到函数末尾，而 `state` 在那之前就 drop，
    // 会撞 E0597。这是 MutexGuard + State 组合的固定写法要求。
    match state.sticker_flush.lock() {
        Ok(mut last) => {
            if !crate::core::window_policy::should_flush_now(now, last.get(note_id).copied()) {
                return;
            }
            last.insert(note_id.to_string(), now);
        }
        Err(_) => return,
    }

    let Some((x, y, width, height)) = read_valid_geometry(&w) else { return };
    if let Ok(db) = state.db.lock() {
        let _ = db.save_sticker_geometry(note_id, x as i64, y as i64, width as i64, height as i64);
    };
}

/// 关闭贴纸窗前补一次落盘。
///
/// 节流有个必然的副作用：最后一次拖动可能落在节流窗口内，被跳过。
/// 关窗这一刻必须无条件写一次，否则「拖到新位置立刻关掉」会丢掉这次移动。
pub fn flush_sticker_geometry(app: &AppHandle, label: &str) {
    let Some(note_id) = crate::core::window_policy::note_id_of_label(label) else {
        return;
    };
    let Some(w) = app.get_webview_window(label) else { return };
    let Some(state) = app.try_state::<AppState>() else { return };
    let Some((x, y, width, height)) = read_valid_geometry(&w) else { return };

    if let Ok(db) = state.db.lock() {
        let _ = db.save_sticker_geometry(note_id, x as i64, y as i64, width as i64, height as i64);
    };
    // 锁坏了不影响已经写进库的几何；这里只是清理节流状态。
    // 末尾这个分号不能省：`if let` 作末句时 Result 临时值活到函数结尾，
    // 而 `state` 会比它先 drop，撞 E0597。同上面第 358 行注释是同一回事。
    if let Ok(mut last) = state.sticker_flush.lock() {
        last.remove(note_id);
    };
}
