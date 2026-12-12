//! 本地使用统计：让 M-06（找回成功率）与 M-07（周留存）有数据可算。
//!
//! **为什么必须有这个模块**：PRD 6.1 定义了 7 个成功指标，其中 5 个能靠
//! 手动测量或埋点计时得到，只有 M-06 与 M-07 必须依赖长期累计的本地数据。
//! 没有它，产品永远无法回答「便笺到底有没有被用起来」—— 而这正是
//! 「不联网、无遥测」这个定位必须自己承担的代价。
//!
//! **隐私边界（PRD NFR-11 的承诺）**：
//!   - 只存**聚合计数**与「哪一天用过」，不存正文、不存标题、不存搜索词；
//!   - 只落 `%LOCALAPPDATA%\NotesBook\usage.json`，不联网、不上报；
//!   - 设置里可关闭，关闭后**不再写入**（存量数据保留，供用户查看）。
//!
//! 存储选 JSON 而不是加数据库表：统计与便笺数据是两件不同生命周期的事，
//! 混在一张库里会让「备份便笺」时把统计也带走、也让 schema 迁移多一步。
//! 这份文件坏了也不该影响产品使用，所以读写全程不 panic、失败即回落默认。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};

use crate::error::AppResult;

/// 只保留最近这么多天的活跃日。
///
/// 120 天足够算周留存（只需要前两周），又不至于让文件无限增长。
/// 更久的历史对产品决策没有价值，留着反而像在偷偷攒数据。
const KEEP_DAYS: i64 = 120;

const FILE_NAME: &str = "usage.json";

/// 串行化所有对 usage.json 的读改写。
///
/// Tauri 命令是并发的：用户连着搜索两次、又碰巧打开一条便笺，三个命令可能
/// 同时进来。没有这把锁，后写的会把先写的计数覆盖掉 —— 丢的是计数，
/// 不致命，但会让指标偏低且无法解释。
static USAGE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    /// 首次使用的日期（YYYY-MM-DD）。M-07 的「首周」以它为起点。
    /// 用 Option 而不是空串：文件被清空/新建时语义更清楚。
    #[serde(default)]
    pub first_use_date: Option<String>,
    /// 搜索次数（输入关键词触发列表重查的次数，已按前端防抖后计）。
    #[serde(default)]
    pub search_count: u64,
    /// 搜索结果出现后 30 秒内、打开了「当次结果里」「某条便笺」的次数。
    /// M-06 = 这个值 ÷ search_count。
    #[serde(default)]
    pub search_followed_open_count: u64,
    /// 有记录活动的日期集合（新建 / 编辑落盘 / 搜索）。
    #[serde(default)]
    pub active_days: BTreeSet<String>,
    /// 新建便笺的累计次数（不含示例便笺）。
    #[serde(default)]
    pub records_created: u64,
}

/// 给前端看的视图：原始计数 + 推导出的两个指标。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub stats: UsageStats,
    /// M-06 找回成功率：搜索结果内打开的比例，0~1。样本为 0 时给 null。
    pub recall_rate: Option<f64>,
    /// M-07 周留存：首周有活动、第 2 周仍有活动。数据不足以判断时给 null。
    pub week2_retained: Option<bool>,
    /// 最近 7 天里有活动的天数，用来直观判断「还在用吗」。
    pub active_days_last_7: usize,
    /// 数据从哪天开始记的（= first_use_date）。
    pub since: Option<String>,
}

fn today() -> String {
    Utc::now().format("%Y-%m-%d").to_string()
}

fn path_of(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

/// 读统计。文件不存在、读不出、JSON 坏了都返回默认值 —— 统计坏了不该影响记事。
fn load(dir: &Path) -> UsageStats {
    let p = path_of(dir);
    let raw = match std::fs::read_to_string(&p) {
        Ok(s) => s,
        Err(_) => return UsageStats::default(),
    };
    serde_json::from_str::<UsageStats>(&raw).unwrap_or_default()
}

/// 原子写：先写临时文件再 rename。
///
/// 直接覆盖原文件的风险是「写到一半断电」→ 文件被截断 → 下次读到空 JSON
/// 一切清零。统计虽不致命，但清零后指标会突然归零，比没有数据更容易误导。
fn store(dir: &Path, s: &UsageStats) -> AppResult<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join("usage.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(s)?)?;
    std::fs::rename(&tmp, path_of(dir))?;
    Ok(())
}

/// 裁掉过老的活跃日，避免文件无限增长。
fn prune(s: &mut UsageStats) {
    let cutoff = Utc::now()
        .date_naive()
        - Duration::days(KEEP_DAYS);
    s.active_days
        .retain(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").map(|x| x >= cutoff).unwrap_or(false));
}

/// 记一次事件。
///
/// `enabled` 由调用方从 settings 读来传进 —— 关掉开关后这里直接返回，
/// **不读也不写**，连「用户今天开过应用」都不留痕。
pub fn record(dir: &Path, enabled: bool, kind: Event) -> AppResult<()> {
    if !enabled {
        return Ok(());
    }
    let _guard = USAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let mut s = load(dir);
    let d = today();
    if s.first_use_date.is_none() {
        s.first_use_date = Some(d.clone());
    }
    // 搜索也算活跃：用户打开应用只为找一条旧便笺，那同样是"在用"。
    s.active_days.insert(d);

    match kind {
        Event::Search => s.search_count = s.search_count.saturating_add(1),
        Event::SearchFollowedOpen => {
            s.search_followed_open_count = s.search_followed_open_count.saturating_add(1)
        }
        Event::RecordCreated => s.records_created = s.records_created.saturating_add(1),
    }

    prune(&mut s);
    store(dir, &s)
}

#[derive(Debug, Clone, Copy)]
pub enum Event {
    Search,
    SearchFollowedOpen,
    RecordCreated,
}

impl Event {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "search" => Some(Self::Search),
            "searchFollowedOpen" => Some(Self::SearchFollowedOpen),
            "recordCreated" => Some(Self::RecordCreated),
            _ => None,
        }
    }
}

/// M-07 的判定。
///
/// 口径（按 PRD 6.1 M-07 的单机化改写）：
///   - 第 1 周 = 首次使用日起 7 天（含首日）
///   - 第 2 周 = 第 8~14 天
///   - 第 2 周内任意一天有活动 → 留存成功
///
/// 返回 None 的两种情况，不能混成 false：
///   1. 还没到第 2 周的结束日 —— 现在下结论等于把「还没到时候」算成「没留住」；
///   2. 没有 first_use_date（从没记过任何东西）。
fn week2_retained(s: &UsageStats) -> Option<bool> {
    let first = NaiveDate::parse_from_str(s.first_use_date.as_deref()?, "%Y-%m-%d").ok()?;
    let w2_start = first + Duration::days(7);
    let w2_end = first + Duration::days(13);
    let now = Utc::now().date_naive();
    if now < w2_end {
        return None;
    }
    let hit = s.active_days.iter().any(|d| {
        NaiveDate::parse_from_str(d, "%Y-%m-%d")
            .map(|x| x >= w2_start && x <= w2_end)
            .unwrap_or(false)
    });
    Some(hit)
}

fn recall_rate(s: &UsageStats) -> Option<f64> {
    if s.search_count == 0 {
        return None;
    }
    Some(s.search_followed_open_count as f64 / s.search_count as f64)
}

fn active_days_last_7(s: &UsageStats) -> usize {
    let cutoff = Utc::now().date_naive() - Duration::days(6);
    s.active_days
        .iter()
        .filter(|d| {
            NaiveDate::parse_from_str(d, "%Y-%m-%d")
                .map(|x| x >= cutoff)
                .unwrap_or(false)
        })
        .count()
}

/// 读统计视图。
///
/// **不看开关**：关掉开关只是「不再写入」，用户仍然有权查看自己已经产生的数据。
/// 关掉后连自己都看不了，那不叫隐私保护，叫数据扣留。
pub fn summary(dir: &Path) -> AppResult<UsageSummary> {
    let _guard = USAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let s = load(dir);
    Ok(UsageSummary {
        recall_rate: recall_rate(&s),
        week2_retained: week2_retained(&s),
        active_days_last_7: active_days_last_7(&s),
        since: s.first_use_date.clone(),
        stats: s,
    })
}

/// 清空统计。用户行使「删除我的数据」的权利，不必解释。
pub fn clear(dir: &Path) -> AppResult<()> {
    let _guard = USAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let p = path_of(dir);
    if p.exists() {
        std::fs::remove_file(&p)?;
    }
    let tmp = dir.join("usage.json.tmp");
    if tmp.exists() {
        let _ = std::fs::remove_file(tmp);
    }
    Ok(())
}

/// 让 M-07 的内部口径可被单测直接验证（不经过文件）。
#[cfg(test)]
pub fn week2_retained_of(first: &str, now: NaiveDate, days: &[&str]) -> Option<bool> {
    let s = UsageStats {
        first_use_date: Some(first.to_string()),
        active_days: days.iter().map(|d| d.to_string()).collect(),
        ..Default::default()
    };
    let _ = now;
    week2_retained(&s)
}

/// 供断言「活跃日裁剪不会把今天剪掉」。
#[cfg(test)]
pub fn prune_of(days: &[&str]) -> UsageStats {
    let mut s = UsageStats {
        active_days: days.iter().map(|d| d.to_string()).collect(),
        ..Default::default()
    };
    prune(&mut s);
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recall_rate_none_when_no_search() {
        let s = UsageStats::default();
        assert_eq!(recall_rate(&s), None, "没搜过不该给 0%，那是「全失败」的误导");
    }

    #[test]
    fn recall_rate_is_ratio() {
        let s = UsageStats {
            search_count: 4,
            search_followed_open_count: 3,
            ..Default::default()
        };
        assert_eq!(recall_rate(&s), Some(0.75));
    }

    #[test]
    fn week2_retained_none_before_window_closes() {
        // 首次使用是今天 → 第 2 周末还没到，不能判「没留住」
        let today = Utc::now().date_naive().to_string();
        assert_eq!(week2_retained_of(&today, Utc::now().date_naive(), &[&today]), None);
    }

    #[test]
    fn week2_retained_true_when_active_in_second_week() {
        // 40 天前开始用，第 2 周（第 8~14 天）有活动
        let start = Utc::now().date_naive() - Duration::days(40);
        let d1 = start.format("%Y-%m-%d").to_string();
        let d9 = (start + Duration::days(8)).format("%Y-%m-%d").to_string();
        assert_eq!(
            week2_retained_of(&d1, Utc::now().date_naive(), &[&d1, &d9]),
            Some(true)
        );
    }

    #[test]
    fn week2_retained_false_when_only_first_week() {
        let start = Utc::now().date_naive() - Duration::days(40);
        let d1 = start.format("%Y-%m-%d").to_string();
        let d3 = (start + Duration::days(2)).format("%Y-%m-%d").to_string();
        assert_eq!(
            week2_retained_of(&d1, Utc::now().date_naive(), &[&d1, &d3]),
            Some(false)
        );
    }

    #[test]
    fn prune_drops_old_keeps_recent() {
        let today = Utc::now().date_naive();
        let old = (today - Duration::days(KEEP_DAYS + 10)).format("%Y-%m-%d").to_string();
        let fresh = today.format("%Y-%m-%d").to_string();
        let s = prune_of(&[&old, &fresh]);
        assert!(!s.active_days.contains(&old), "超过保留期的应被裁掉");
        assert!(s.active_days.contains(&fresh), "今天不能被裁掉");
    }

    #[test]
    fn bad_json_falls_back_to_default() {
        let dir = std::env::temp_dir().join(format!("nb-usage-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), "{ this is not json").unwrap();
        let s = load(&dir);
        assert_eq!(s.search_count, 0, "坏文件要静默回落，不能 panic");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disabled_writes_nothing() {
        let dir = std::env::temp_dir().join(format!("nb-usage-off-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        record(&dir, false, Event::Search).unwrap();
        assert!(
            !dir.join(FILE_NAME).exists(),
            "关掉开关后连文件都不该创建"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn record_accumulates_and_sets_first_use() {
        let dir = std::env::temp_dir().join(format!("nb-usage-acc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        record(&dir, true, Event::Search).unwrap();
        record(&dir, true, Event::Search).unwrap();
        record(&dir, true, Event::SearchFollowedOpen).unwrap();
        record(&dir, true, Event::RecordCreated).unwrap();

        let s = load(&dir);
        assert_eq!(s.search_count, 2);
        assert_eq!(s.search_followed_open_count, 1);
        assert_eq!(s.records_created, 1);
        assert_eq!(s.first_use_date, Some(today()), "首次写入要定下起点");
        assert_eq!(s.active_days.len(), 1, "同一天多次活动只算一天");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn event_parse_rejects_unknown() {
        assert!(Event::parse("search").is_some());
        assert!(Event::parse("whatever").is_none());
        assert!(Event::parse("").is_none());
    }
}
