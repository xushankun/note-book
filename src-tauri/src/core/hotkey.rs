//! 全局快捷键：在任何界面下按一次就把主窗唤到前台。
//!
//! 为什么单独一层而不是直接写在 lib.rs：
//!   - 「注册成功」和「注册失败」都要能回传前端（组合键可能被别的软件占了，
//!     比如 QQ/微信/网易云都有全局热键），失败时必须让用户知道而不是静默。
//!   - 设置里改了键要能热更新：先注销旧的再注册新的。
//!   - 字符串规范化是纯逻辑，抽出来可以脱机测试，不必起一个真实窗口。

use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::tray;

/// 把用户输入/配置里的组合键规范成插件认识的写法。
///
/// 只做三件事，全部是有原因的：
///   1. 空串 → None（表示「用户关掉了全局快捷键」）
///   2. 大小写与别名归一：`ctrl+option+n` 与 `Ctrl+Alt+N` 等价。
///      不归一的话，用户手输一次就得猜我们的解析器爱吃哪种写法。
///   3. 拒绝单键：全局热键是全系统抢占，注册 `F1` 会让别的程序用不了它。
pub fn normalize(accel: &str) -> Option<String> {
    let s = accel.trim();
    if s.is_empty() {
        return None;
    }

    let parts: Vec<String> = s
        .split('+')
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(|p| {
            let lower = p.to_ascii_lowercase();
            match lower.as_str() {
                "ctrl" | "control" => "Ctrl".to_string(),
                "alt" | "option" => "Alt".to_string(),
                "shift" => "Shift".to_string(),
                "super" | "win" | "meta" | "cmd" | "command" => "Super".to_string(),
                _ => {
                    // 主键统一大写首字母：a → A、f1 → F1、space → Space
                    let mut chars = p.chars();
                    match chars.next() {
                        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                        None => String::new(),
                    }
                }
            }
        })
        .filter(|p| !p.is_empty())
        .collect();

    // 至少「一个修饰键 + 一个主键」
    if parts.len() < 2 {
        return None;
    }
    let modifier_count = parts
        .iter()
        .filter(|p| matches!(p.as_str(), "Ctrl" | "Alt" | "Shift" | "Super"))
        .count();
    if modifier_count == 0 {
        return None;
    }
    // 「Ctrl+Alt」这种只有修饰键、没有主键的组合不能注册：
    // 系统层面它不是一个具体的按键，解析器会拒，但更早拒掉能给出更准的提示。
    if modifier_count == parts.len() {
        return None;
    }

    Some(parts.join("+"))
}

/// 注册（或重注册）全局快捷键。
///
/// 返回 `Ok(None)` 表示配置是「关闭」，不需要注册也不报错。
/// 返回 `Err` 时调用方要把文案透给用户 —— 「按了没反应」是最难自查的
/// 故障，必须说清是"被别的软件占了"还是"写法不认识"。
pub fn apply(app: &AppHandle, accel: &str) -> Result<Option<String>, String> {
    let gs = app.global_shortcut();

    // 先全注销：改键时旧键还留着的话两个键会同时生效，
    // 用户以为改掉了、其实旧键仍能唤出窗口。
    let _ = gs.unregister_all();

    if accel.trim().is_empty() {
        return Ok(None);
    }

    let Some(normalized) = normalize(accel) else {
        return Err(format!(
            "「{accel}」不是合法的组合键。需要至少一个修饰键（Ctrl / Alt / Shift / Win）加一个主键，例如 Ctrl+Alt+N"
        ));
    };

    // register 接受 &str，内部走 ShortcutWrapper::try_from(&str) 解析
    gs.register(normalized.as_str())
        .map_err(|e| format!("「{normalized}」注册失败，可能已被其他软件占用：{e}"))?;

    Ok(Some(normalized))
}

/// 读存储里的配置并注册。启动时调用一次。
///
/// 失败不挡启动：全局快捷键是锦上添花，注册不上也要能正常用应用。
pub fn apply_from_store(app: &AppHandle) -> Result<Option<String>, String> {
    // 先把值读出来再放锁：`try_state` 借的是 app 的生命周期，
    // 若把整个 state 变量留着，锁 guard 会跟着活到函数末尾，
    // 而 `apply()` 里又要访问 app 的全局快捷键服务 —— 借用关系对不上。
    let accel = crate::core::hotkey::stored_accel(app)?;
    apply(app, &accel)
}

/// 读设置里的全局快捷键。读不到就给默认值，不让调用方处理 Option 套 Option。
fn stored_accel(app: &AppHandle) -> Result<String, String> {
    let Some(state) = app.try_state::<crate::AppState>() else {
        return Ok(crate::model::Settings::default().global_shortcut);
    };
    let db = state
        .db
        .lock()
        .map_err(|e| format!("数据库锁不可用：{e}"))?;
    Ok(db.settings().global_shortcut)
}

/// 快捷键的按下判定。
///
/// 只认 `Pressed`：Windows 上一次按键会同时产生 Pressed 与 Released，
/// 两个都处理等于每按一次唤两次，第二次会把刚显示的窗口再抖一下。
pub fn is_press(state: ShortcutState) -> bool {
    state == ShortcutState::Pressed
}

/// 真正响应全局快捷键：显隐切换。
///
/// 不是「只唤出」——同一个键按第二下时用户期望它收起来。
/// 三种状态的分支见 `tray::toggle_main_window` 的注释。
pub fn bring_to_front(app: &AppHandle) {
    tray::toggle_main_window(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_common_spellings() {
        assert_eq!(normalize("Ctrl+Alt+N").as_deref(), Some("Ctrl+Alt+N"));
        assert_eq!(normalize("ctrl+alt+n").as_deref(), Some("Ctrl+Alt+N"));
        assert_eq!(normalize("  CONTROL + OPTION + f1  ").as_deref(), Some("Ctrl+Alt+F1"));
        assert_eq!(normalize("win+shift+space").as_deref(), Some("Super+Shift+Space"));
    }

    /// 空串是「用户关掉了全局快捷键」，不是错误。
    #[test]
    fn normalize_blank_means_disabled() {
        assert_eq!(normalize(""), None);
        assert_eq!(normalize("   "), None);
    }

    /// 单键必须拒绝：全局热键是全系统抢占，注册 F1 会让别的程序用不了它。
    #[test]
    fn normalize_rejects_bare_keys() {
        assert_eq!(normalize("F1"), None, "单键不该被接受");
        assert_eq!(normalize("N"), None);
        // 只有修饰键没有主键也不行
        assert_eq!(normalize("Ctrl"), None);
        assert_eq!(normalize("Ctrl+Alt"), None);
    }

    /// 只认按下，不认松开 —— 两个都响应等于按一次唤两次。
    #[test]
    fn only_press_triggers() {
        assert!(is_press(ShortcutState::Pressed));
        assert!(!is_press(ShortcutState::Released));
    }
}
