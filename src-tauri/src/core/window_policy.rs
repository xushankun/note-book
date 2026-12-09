//! 窗口策略。
//!
//! 这里只放**纯判断**，不碰 Tauri 的窗口句柄。原因很直接：
//! `on_window_event` 的回调没法在单测里触发，把 `if` 写在回调里
//! 就等于这段逻辑永远只能靠真机验。抽成纯函数后，每个分支都能被断言。
//!
//! 多窗口引入后，原先「只有一个窗口」的假设散在三处：
//! 关窗一律隐藏、位移一律落盘、就绪一律弹主窗。每一条都是
//! **静默失败**——不报错，只是行为不对。这类东西最需要单测。

/// 窗口关闭时该做什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// 隐藏到托盘，进程继续常驻（主窗的既有行为）。
    Hide,
    /// 真正销毁（贴纸窗：留着只是白占内存）。
    Destroy,
}

/// 贴纸窗 label 前缀。用前缀而不是「非 main 即贴纸」，
/// 将来若加第三个窗口类型（比如对比窗），不会被误当成贴纸。
pub const STICKER_PREFIX: &str = "sticker-";

/// 由便笺 id 生成贴纸窗 label。
///
/// 一条便笺最多一个贴纸窗 —— label 直接由 note_id 决定，
/// 既保证幂等（重复贴同一条就是聚焦已有窗口），也让
/// 「从 label 反推 note_id」成为可能（关窗回调里需要）。
pub fn sticker_label(note_id: &str) -> String {
    format!("{STICKER_PREFIX}{note_id}")
}

/// 从 label 反推便笺 id。不是贴纸窗就返回 None。
pub fn note_id_of_label(label: &str) -> Option<&str> {
    let rest = label.strip_prefix(STICKER_PREFIX)?;
    // 空 id 的 label（"sticker-"）不是合法贴纸窗，别让它一路传下去
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

pub fn is_sticker_label(label: &str) -> bool {
    note_id_of_label(label).is_some()
}

/// 关窗策略：主窗隐藏到托盘，贴纸窗真正关闭。
///
/// 漏掉这条的后果是贴纸窗「点了 × 没反应」——它被 hide 了，
/// 而进程还在，于是每个关掉的贴纸都在后台留一个 WebView2（50-80MB）。
pub fn close_action(label: &str) -> CloseAction {
    if is_sticker_label(label) {
        CloseAction::Destroy
    } else {
        CloseAction::Hide
    }
}

/// 这个窗口的位移该不该写进主窗的几何记录。
///
/// 主窗的位置/尺寸存在 `settings['window']` 这一个键里。贴纸窗若也写，
/// 拖一下贴纸，下次打开主窗就变成贴纸大小 —— 而用户完全不知道
/// 是自己刚才拖贴纸造成的。
pub fn should_persist_window_state(label: &str) -> bool {
    !is_sticker_label(label)
}

/// 贴纸窗位置落盘的最小间隔（毫秒）。
///
/// 拖动时 `Moved` 是连续事件，一次拖拽能触发几十次。每次都进数据库
/// 意味着几十次加锁 + UPSERT。400ms 这个数看着随意，但它是
/// 「拖完立刻松手也要落一次」与「拖动过程不写库」之间的平衡点：
/// 人手拖动通常持续数百毫秒，节流后一次拖拽只写 1~3 次。
pub const GEOMETRY_FLUSH_INTERVAL_MS: i64 = 400;

/// 距离上次落盘是否已经够久。
///
/// 传 `None` 表示「这一轮还没写过」，必须写。
/// 时间用「上次写完之后过了多久」判断，而不是「上次写的时间戳取整」——
/// 后者会让间隔取决于挂钟对齐（本项目踩过一次同类坑，见 v0.3.3 发布说明）。
pub fn should_flush_now(now_ms: i64, last_ms: Option<i64>) -> bool {
    match last_ms {
        None => true,
        Some(last) => {
            // 时钟回拨（系统时间被改、夏令时）时 last > now，差值会是负的。
            // 此时应当放行而不是永远等：宁可多写一次，也不能让位置再也不落盘。
            now_ms.saturating_sub(last) >= GEOMETRY_FLUSH_INTERVAL_MS || now_ms < last
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_roundtrip() {
        let l = sticker_label("n18ef");
        assert_eq!(l, "sticker-n18ef");
        assert_eq!(note_id_of_label(&l), Some("n18ef"));
    }

    #[test]
    fn main_label_is_not_sticker() {
        assert_eq!(note_id_of_label("main"), None);
        assert!(!is_sticker_label("main"));
    }

    #[test]
    fn empty_sticker_id_is_rejected() {
        // "sticker-" 是残缺 label，不能当成一条 id 为空的贴纸窗
        assert_eq!(note_id_of_label("sticker-"), None);
        assert!(!is_sticker_label("sticker-"));
    }

    #[test]
    fn prefix_must_be_exact() {
        // 只匹配完整前缀。"stickerx-1" 不该被认成贴纸窗
        assert_eq!(note_id_of_label("stickerx-1"), None);
        assert_eq!(note_id_of_label("anchor-sticker-1"), None);
    }

    #[test]
    fn close_policy_splits_by_label() {
        assert_eq!(close_action("main"), CloseAction::Hide);
        assert_eq!(close_action("sticker-n1"), CloseAction::Destroy);
    }

    #[test]
    fn only_main_persists_window_state() {
        assert!(should_persist_window_state("main"));
        assert!(!should_persist_window_state("sticker-n1"));
    }

    #[test]
    fn first_flush_always_allowed() {
        assert!(should_flush_now(1_000, None));
    }

    #[test]
    fn flush_throttled_within_interval() {
        assert!(!should_flush_now(1_000, Some(900)));
        assert!(!should_flush_now(1_399, Some(1_000)));
    }

    #[test]
    fn flush_allowed_at_and_after_interval() {
        assert!(should_flush_now(1_400, Some(1_000)));
        assert!(should_flush_now(9_000, Some(1_000)));
    }

    #[test]
    fn clock_skew_does_not_block_forever() {
        // 系统时间被往回拨：now < last。必须放行，否则位置永远不再落盘。
        assert!(should_flush_now(500, Some(10_000)));
    }
}
