//! 自动备份：把「用户不会主动备份」这件事替用户做掉。
//!
//! 为什么需要它：整库备份一直是**手动**的（设置 → 数据 →「立即备份」）。
//! 现实是没人会每天去点它。于是产品承诺是「记了就不会丢」，实际保障却是
//! 「只要不手滑、不重装、不换机，就不会丢」—— 一旦真出事，没有任何退路。
//!
//! 设计取舍：
//!   - **只在启动后延迟执行**，不阻塞窗口出现。备份要 VACUUM 整个库，
//!     大库上可能是几百毫秒；放在启动关键路径上会让「打开变慢」。
//!   - **失败不报错、不弹窗**，只打印一行。备份失败不该影响正常记便笺。
//!   - **保留最近 7 份**：一天一份，够覆盖「一周后才发现写坏了」这种最常见的
//!     误操作，也不至于占太多磁盘（每份约等于库体积）。
//!   - 文件名带时间戳，天然按字典序 = 时间序，不用额外读 manifest 就能排序。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Local;

use crate::core::db::Db;

/// 备份子目录（相对数据目录）。跟 `notes.db` 放一起，用户拷库时能一起带走。
pub const BACKUP_DIR: &str = "backups";

/// 保留份数。改这个值要考虑磁盘：单份 ≈ 库体积 × 压缩比。
pub const KEEP: usize = 7;

/// 两次自动备份之间的最小间隔（秒）。24 小时。
pub const INTERVAL_SECS: i64 = 24 * 60 * 60;

/// 启动后延迟多久再检查。避开首屏渲染与首次列表加载。
pub const START_DELAY: Duration = Duration::from_secs(8);

pub fn dir_of(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUP_DIR)
}

/// 现在是否该做一次自动备份。
///
/// 抽成纯函数是为了能测：`latest_ms` 为 None（一份都没有）时一定到期。
pub fn is_due(now_ms: i64, latest_ms: Option<i64>) -> bool {
    match latest_ms {
        None => true,
        Some(t) => now_ms.saturating_sub(t) >= INTERVAL_SECS * 1000,
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 目录里最新的备份（按修改时间）。
pub fn latest(dir: &Path) -> Option<(PathBuf, u64, i64)> {
    let entries = fs::read_dir(dir).ok()?;
    let mut best: Option<(PathBuf, u64, i64)> = None;
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|s| s.to_str()) != Some("nbbackup") {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if best.as_ref().map(|(_, _, t)| mtime > *t).unwrap_or(true) {
            best = Some((p, meta.len(), mtime));
        }
    }
    best
}

/// 只保留最近 `keep` 份，返回删掉的份数。
///
/// 排序用文件名（`notes-YYYYMMDD-HHmmss.nbbackup` 字典序即时间序），
/// 不用 mtime —— 拷贝/解压会改 mtime，文件名不会。
pub fn prune(dir: &Path, keep: usize) -> usize {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    let mut files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("nbbackup"))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            Some((name, e.path()))
        })
        .collect();
    if files.len() <= keep {
        return 0;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0)); // 新的在前
    let mut removed = 0;
    for (_, path) in files.into_iter().skip(keep) {
        if fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn file_name_for(now: i64) -> String {
    let dt = chrono::DateTime::from_timestamp_millis(now)
        .map(|t| t.with_timezone(&Local))
        .unwrap_or_else(Local::now);
    format!("notes-{}.nbbackup", dt.format("%Y%m%d-%H%M%S"))
}

/// 到期就备份一份并裁剪旧文件。返回一句话说明（成功或失败原因）。
///
/// 调用方应当**忽略返回值的错误性质**：这只是一行日志，不是需要用户处理的异常。
pub fn run_if_due(db: &Db) -> Option<String> {
    let dir = dir_of(db.data_dir());
    if let Err(e) = fs::create_dir_all(&dir) {
        return Some(format!("建目录失败：{e}"));
    }

    let newest = latest(&dir).map(|(_, _, t)| t);
    let now = now_ms();
    if !is_due(now, newest) {
        return None;
    }

    let dest = dir.join(file_name_for(now));
    match db.backup(&dest) {
        Ok(r) => {
            let removed = prune(&dir, KEEP);
            Some(format!(
                "已备份 {}（{} 条），清理 {} 份",
                dest.file_name().and_then(|s| s.to_str()).unwrap_or("?"),
                r.note_count,
                removed
            ))
        }
        Err(e) => {
            // 生成到一半的残缺文件要删掉，否则下次 `latest()` 会把它当有效备份
            let _ = fs::remove_file(&dest);
            Some(format!("备份失败：{e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "notesbook-ab-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::create_dir_all(&p);
        p
    }

    #[test]
    fn due_when_no_backup_exists() {
        assert!(is_due(now_ms(), None), "一份都没有时必须备份");
    }

    #[test]
    fn due_only_after_interval() {
        let now = 1_700_000_000_000i64;
        assert!(!is_due(now, Some(now - 1000)), "刚备份过不该再备份");
        assert!(!is_due(now, Some(now - (INTERVAL_SECS - 1) * 1000)));
        assert!(is_due(now, Some(now - INTERVAL_SECS * 1000)));
        assert!(is_due(now, Some(now - INTERVAL_SECS * 1000 - 1)));
    }

    #[test]
    fn prune_keeps_newest_by_name() {
        let d = tmp("prune");
        for i in 1..=10 {
            fs::write(d.join(format!("notes-202601{:02}-000000.nbbackup", i)), b"x").unwrap();
        }
        // 非备份后缀不该被删
        fs::write(d.join("keep-me.txt"), b"x").unwrap();

        let removed = prune(&d, 7);
        assert_eq!(removed, 3);

        let mut left: Vec<String> = fs::read_dir(&d)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert_eq!(left.len(), 8, "7 份备份 + 1 个无关文件");
        assert!(left.contains(&"keep-me.txt".to_string()));
        assert!(!left.contains(&"notes-20260101-000000.nbbackup".to_string()));
        assert!(left.contains(&"notes-20260110-000000.nbbackup".to_string()));

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn prune_noop_when_fewer_than_keep() {
        let d = tmp("prune-noop");
        for i in 1..=3 {
            fs::write(d.join(format!("notes-2026010{i}-000000.nbbackup")), b"x").unwrap();
        }
        assert_eq!(prune(&d, 7), 0);
        assert_eq!(fs::read_dir(&d).unwrap().count(), 3);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn latest_picks_newest_mtime() {
        let d = tmp("latest");
        fs::write(d.join("notes-20260101-000000.nbbackup"), b"a").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(d.join("notes-20260102-000000.nbbackup"), b"bb").unwrap();

        let (p, size, _) = latest(&d).expect("应能找到最新备份");
        assert!(p.to_string_lossy().contains("20260102"));
        assert_eq!(size, 2);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn latest_none_when_dir_missing() {
        assert!(latest(&std::env::temp_dir().join("notesbook-no-such-dir-xyz")).is_none());
    }

    #[test]
    fn name_is_sortable_and_has_extension() {
        let n = file_name_for(1_700_000_000_000);
        assert!(n.starts_with("notes-"));
        assert!(n.ends_with(".nbbackup"));
        // 字典序 = 时间序的前提：定长数字段
        assert_eq!(n.len(), "notes-YYYYMMDD-HHmmss.nbbackup".len());
    }
}
