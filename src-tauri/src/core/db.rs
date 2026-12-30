//! 数据层：SQLite 单库，WAL 模式，事务写入。
//!
//! 关键约束（来自 PRD FR-05 / FR-12 / NFR-10）：
//! - 所有写入走事务，不产生半条内容
//! - 备份必须用 `VACUUM INTO` 生成一致快照，禁止直接拷贝 notes.db
//! - 每次落盘前把上一版写进历史版本表，最多保留 5 版

use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use crate::core::text;
use crate::error::{AppError, AppResult};
use crate::model::{
    AppInfo, BackupResult, Note, NoteSummary, RestoreResult, Settings, SettingsMeta, Stamp,
    StickerRow, SyncNote, SyncState, SyncTombstone, WindowState,
};

/// 6 = notes 增加派生列 title / open_todos：列表刷新与搜索片段不再每次
/// 读整列正文现算，旧库在 migrate 时一次性回填。所有写 content 的路径
/// 都必须同步维护这两列，否则列表会显示旧标题/旧待办数。
const SCHEMA_VERSION: i64 = 6;

pub(crate) const MAX_CONTENT_CHARS: usize = 200_000;

pub struct Db {
    conn: Connection,
    data_dir: PathBuf,
    /// 本机设备 id：只生成一次，写进 settings 表 key='device_id'。
    /// 同步合并时作为同一毫秒冲突的确定性 tie-break。
    device_id: String,
}

/// RAII 临时目录：`%TEMP%` 下的解包/打包中间产物，离开作用域自动删除。
///
/// 之前 backup/restore 在出错路径上手工 cleanup，但中途任何一个 `?` 提前
/// 返回都会漏掉那一次 —— 失败几次就在用户临时目录里攒一堆解包出来的
/// notes.db 目录。用 Drop 兜住所有返回路径，新增错误分支也不会再泄漏。
struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> AppResult<Self> {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", new_id()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// RAII 临时文件：备份先写同目录临时文件，失败时由 Drop 清掉；
/// 成功 rename 后文件已不在原地，Drop 的 remove_file 得到 NotFound 并忽略。
struct TempFileGuard(PathBuf);

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self(path)
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// 备份 zip 唯一允许的两个条目。旧实现直接 `ZipArchive::extract`，既会接受额外条目/
/// 路径穿越，也没有大小与压缩比上限，恶意 zip 可以在任何校验之前写满磁盘或耗尽内存。
const BACKUP_ALLOWED_ENTRIES: [&str; 2] = ["manifest.json", "notes.db"];
/// 先限制中央目录条目数，避免遍历成千上万个条目的 zip 再逐个报错。
/// 白名单本身只允许 2 个不重复条目，这里仍显式设一个小上限作为第一道闸。
const MAX_BACKUP_ENTRIES: usize = 8;
/// manifest 只是几百字节的元数据；限制 1MiB 防止恶意 zip 用超大 manifest 撑爆内存。
const MAX_BACKUP_MANIFEST_BYTES: u64 = 1024 * 1024;
/// notes.db 解压后的字节上限。正常便笺库远小于 512MiB，这里主要给恶意压缩包一个
/// 硬上限，避免解压写满磁盘。
const MAX_BACKUP_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
// 两个条目解压后的总字节上限。
const MAX_BACKUP_TOTAL_BYTES: u64 = MAX_BACKUP_ENTRY_BYTES + MAX_BACKUP_MANIFEST_BYTES;
/// 压缩比上限：正常 SQLite 库即使正文高度重复，页头/索引也会把整体压缩比压到
/// 几百倍以内；典型 zip bomb 则轻松超过千倍。
const MAX_BACKUP_COMPRESSION_RATIO: u64 = 500;
/// 小条目不做压缩比检查，避免误伤合法的小文件；字节上限仍然生效。
/// 正常的 manifest.json 只有几百字节、notes.db 至少约 20KiB 且压缩比仅几十倍，
/// 4KiB 以上才做压缩比检查不会误伤正常备份，又能尽早拦住小体积的压缩炸弹。
const BACKUP_RATIO_CHECK_MIN_BYTES: u64 = 4 * 1024;
const BACKUP_IO_CHUNK_BYTES: usize = 64 * 1024;

/// 解压限制集中成一个结构，生产用上面的常量；测试用很小的阈值即可覆盖
/// 单文件/总字节/条目数的边界，不必真的造几百 MiB 的压缩包。
#[derive(Debug, Clone, Copy)]
struct BackupLimits {
    max_entries: usize,
    max_manifest_bytes: u64,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    max_ratio: u64,
    ratio_check_min_bytes: u64,
}

impl Default for BackupLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_BACKUP_ENTRIES,
            max_manifest_bytes: MAX_BACKUP_MANIFEST_BYTES,
            max_entry_bytes: MAX_BACKUP_ENTRY_BYTES,
            max_total_bytes: MAX_BACKUP_TOTAL_BYTES,
            max_ratio: MAX_BACKUP_COMPRESSION_RATIO,
            ratio_check_min_bytes: BACKUP_RATIO_CHECK_MIN_BYTES,
        }
    }
}

fn check_backup_ratio(
    name: &str,
    uncompressed: u64,
    compressed: u64,
    limits: &BackupLimits,
) -> AppResult<()> {
    if uncompressed < limits.ratio_check_min_bytes {
        return Ok(());
    }
    if compressed == 0 || uncompressed > compressed.saturating_mul(limits.max_ratio) {
        return Err(AppError::Invalid(format!(
            "备份条目 {name} 压缩比异常（解压后 {uncompressed} 字节，压缩后 {compressed} 字节），疑似压缩炸弹，已拒绝"
        )));
    }
    Ok(())
}

/// 按白名单逐条流式解压 `.nbbackup`，边写边计数。
///
/// 不调用 `ZipArchive::extract`：它会把所有条目按归档内路径写盘，且不做任何
/// 大小/压缩比限制。这里只允许 manifest.json 与 notes.db，拒绝重复条目、目录、
/// 符号链接、加密条目与路径穿越；先看声明大小做快速拒绝，再在流式写出时按实际
/// 字节数复查上限与压缩比（声明大小可以伪造）。失败时临时目录由 TempDirGuard 清理。
fn extract_backup_archive<R: std::io::Read + std::io::Seek>(
    zipr: &mut zip::ZipArchive<R>,
    dest_dir: &Path,
    limits: &BackupLimits,
) -> AppResult<()> {
    use std::io::{Read, Write};

    // zip crate 读取时按文件名去重（后写覆盖先写），所以重复条目不会出现在 by_index 遍历里，
    // 必须显式检查；否则同名条目只留下后一份，与前方的白名单/一致性假设不符。
    if zipr.has_duplicate_names() {
        return Err(AppError::Invalid(
            "备份文件包含重复条目（同一文件名出现多次），已拒绝".into(),
        ));
    }
    if zipr.len() > limits.max_entries {
        return Err(AppError::Invalid(format!(
            "备份文件条目过多（{} 个，最多允许 {} 个）",
            zipr.len(),
            limits.max_entries
        )));
    }
    let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut total_declared = 0u64;
    let mut plan: Vec<(usize, String, u64, u64)> = Vec::new();
    for i in 0..zipr.len() {
        let entry = zipr.by_index(i)?;
        let name = entry.name()?.into_owned();
        if !BACKUP_ALLOWED_ENTRIES.contains(&name.as_str()) {
            return Err(AppError::Invalid(format!(
                "备份文件包含不允许的条目：{name}（只接受 manifest.json 与 notes.db，拒绝额外文件与路径穿越）"
            )));
        }
        if !seen.insert(name.clone()) {
            return Err(AppError::Invalid(format!("备份文件包含重复条目：{name}")));
        }
        if !entry.is_file() {
            return Err(AppError::Invalid(format!(
                "备份条目 {name} 不是普通文件，已拒绝"
            )));
        }
        if entry.encrypted() {
            return Err(AppError::Invalid(format!(
                "备份条目 {name} 已加密，无法恢复"
            )));
        }
        let size = entry.size();
        let compressed = entry.compressed_size();
        let cap = if name == "manifest.json" {
            limits.max_manifest_bytes.min(limits.max_entry_bytes)
        } else {
            limits.max_entry_bytes
        };
        if size > cap {
            return Err(AppError::Invalid(format!(
                "备份条目 {name} 过大（{size} 字节，上限 {cap} 字节），已拒绝"
            )));
        }
        total_declared = total_declared.checked_add(size).ok_or_else(|| {
            AppError::Invalid("备份文件解压后大小溢出，已拒绝".into())
        })?;
        if total_declared > limits.max_total_bytes {
            return Err(AppError::Invalid(format!(
                "备份文件解压后总大小超过上限（{total_declared} 字节，上限 {} 字节），已拒绝",
                limits.max_total_bytes
            )));
        }
        check_backup_ratio(&name, size, compressed, limits)?;
        plan.push((i, name, size, compressed));
    }
    if !seen.contains("manifest.json") {
        return Err(AppError::Invalid("备份文件缺少 manifest.json".into()));
    }
    if !seen.contains("notes.db") {
        return Err(AppError::Invalid("备份文件缺少 notes.db".into()));
    }

    let mut total_written = 0u64;
    let mut buf = vec![0u8; BACKUP_IO_CHUNK_BYTES];
    for (idx, name, declared_size, compressed) in plan {
        let mut entry = zipr.by_index(idx)?;
        let cap = if name == "manifest.json" {
            limits.max_manifest_bytes.min(limits.max_entry_bytes)
        } else {
            limits.max_entry_bytes
        };
        let out_path = dest_dir.join(&name);
        let mut out = fs::File::create(&out_path)?;
        let mut written = 0u64;
        loop {
            let n = entry.read(&mut buf)?;
            if n == 0 {
                break;
            }
            written = written.checked_add(n as u64).ok_or_else(|| {
                AppError::Invalid(format!("备份条目 {name} 解压大小溢出，已拒绝"))
            })?;
            if written > cap {
                return Err(AppError::Invalid(format!(
                    "备份条目 {name} 解压后超过大小上限（{written} 字节，上限 {cap} 字节），已拒绝"
                )));
            }
            total_written = total_written.checked_add(n as u64).ok_or_else(|| {
                AppError::Invalid("备份文件解压后总大小溢出，已拒绝".into())
            })?;
            if total_written > limits.max_total_bytes {
                return Err(AppError::Invalid(format!(
                    "备份文件解压后总大小超过上限（{total_written} 字节，上限 {} 字节），已拒绝",
                    limits.max_total_bytes
                )));
            }
            // 声明大小可能被伪造；按实际流出的字节继续检查压缩比。
            check_backup_ratio(&name, written, compressed, limits)?;
            out.write_all(&buf[..n])?;
        }
        if written != declared_size {
            return Err(AppError::Invalid(format!(
                "备份条目 {name} 解压大小与声明不一致（声明 {declared_size} 字节，实际 {written} 字节），已拒绝"
            )));
        }
    }
    Ok(())
}

/// 只给测试用：restore 的临时目录名固定前缀，扫描 %TEMP% 断言不泄漏时
/// 需要把并发跑的其它恢复用例串行化，避免把别人正在用的目录当成泄漏。
#[cfg(test)]
pub(crate) static RESTORE_TMP_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl Db {
    /// 打开默认位置的数据库：`%LOCALAPPDATA%\NotesBook\notes.db`
    pub fn open_default() -> AppResult<Self> {
        let data_dir = data_dir()?;
        fs::create_dir_all(&data_dir)?;
        let db_path = data_dir.join("notes.db");
        Self::open(&db_path)
    }

    pub fn open(db_path: &Path) -> AppResult<Self> {
        let conn = Connection::open(db_path)?;

        // WAL 让读写不互相阻塞，且崩溃后可恢复到最后一次事务。
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        let mut db = Self {
            conn,
            data_dir: db_path
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| PathBuf::from(".")),
            device_id: String::new(),
        };
        db.migrate()?;
        db.device_id = db.ensure_device_id()?;

        // 回收站 30 天自动清理。放在启动时做一次：
        //
        // 这个函数原本就写好了，注释也写着「启动时调一次」，但**从来没有人调用**
        // —— 等于一条只增不减的回收站，而 PRD 的「30 天保留」成了空话。
        // 2026-12-07 核对文档时才发现。
        //
        // 刻意用 `let _ =` 忽略结果：清理失败（磁盘只读、库损坏）不能挡住启动，
        // 用户打开应用是为了写东西，不是为了看删除历史过期。
        let _ = db.cleanup_trash();

        Ok(db)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("notes.db")
    }

    fn migrate(&mut self) -> AppResult<()> {
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS meta (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS notes (
                id           TEXT PRIMARY KEY,
                content      TEXT NOT NULL DEFAULT '',
                title        TEXT NOT NULL DEFAULT '',
                open_todos   INTEGER NOT NULL DEFAULT 0,
                color        TEXT,
                pinned       INTEGER NOT NULL DEFAULT 0,
                remind_at    INTEGER,
                remind_state TEXT NOT NULL DEFAULT 'none',
                created_at   INTEGER NOT NULL,
                updated_at   INTEGER NOT NULL,
                deleted_at   INTEGER,
                sort_order   INTEGER
            );

            CREATE TABLE IF NOT EXISTS versions (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                note_id    TEXT NOT NULL,
                content    TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_notes_order
                ON notes(pinned DESC, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_notes_deleted
                ON notes(deleted_at);
            CREATE INDEX IF NOT EXISTS idx_notes_remind
                ON notes(remind_state, remind_at);
            CREATE INDEX IF NOT EXISTS idx_versions_note
                ON versions(note_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS settings (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            /* 桌面贴纸窗。
             *
             * note_id 做主键 —— 一条便笺最多贴一个贴纸窗。这比另给一个
             * 自增 id 再查重更省事，而且让「重复贴同一条」天然变成
             * 幂等操作（INSERT OR IGNORE + 聚焦已有窗口）。
             *
             * 位置允许为 NULL：第一次贴出来时由后端挑一个位置，
             * 用户没拖过就没有「用户指定的位置」。
             *
             * 宽高存绝对值（物理像素），和 settings['window'] 同一口径。 */
            CREATE TABLE IF NOT EXISTS stickers (
                note_id       TEXT PRIMARY KEY,
                x             INTEGER,
                y             INTEGER,
                width         INTEGER NOT NULL DEFAULT 260,
                height        INTEGER NOT NULL DEFAULT 300,
                always_on_top INTEGER NOT NULL DEFAULT 1,
                created_at    INTEGER NOT NULL
            );

            /* 已彻底删除便笺的墓碑。
             *
             * 没有它，离线设备下次同步会把已删便笺重新带回来（它只知道这条还在）。
             * 墓碑只增不减地留着会让表慢慢变大，所以合并时清掉 180 天前的条目。 */
            CREATE TABLE IF NOT EXISTS tombstones (
                note_id   TEXT PRIMARY KEY,
                purged_at INTEGER NOT NULL,
                device_id TEXT NOT NULL DEFAULT ''
            );
            "#,
        )?;

        let cur: Option<String> = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get(0)
            })
            .optional()?;

        let cur_ver = cur
            .as_deref()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);

        // v1 → v2：加手动排序字段。
        //
        // `sort_order` 为 NULL 表示「没有手动挪过」，排序退回更新时间；
        // 一旦用户拖过一次，整张列表会被写入具体序号（见 `reorder`），
        // 之后列表就按序号稳定排列。这样老库里已有的便笺不需要回填数据，
        // 也不会因为加了这个字段就突然乱序。
        if cur_ver < 2 {
            // ALTER TABLE 加列在 SQLite 里是幂等的替代品：先查有没有，没有才加。
            // （`ADD COLUMN IF NOT EXISTS` SQLite 不支持，只能查 pragma。）
            let has_col = self
                .conn
                .prepare("SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'sort_order'")?
                .query_row([], |r| r.get::<_, i64>(0))?
                > 0;
            if !has_col {
                self.conn
                    .execute("ALTER TABLE notes ADD COLUMN sort_order INTEGER", [])?;
            }
        }

        // v3 → v4：同步字段。
        //
        // 老行没有 modified_at：读取快照时用 max(updated_at, deleted_at, created_at) 兜底
        // （见 sync_notes），这里不批量回填 —— 回填会改动整库，且旧值的语义与
        // 「哪台设备最后改的」无关，留 NULL 更诚实。
        if cur_ver < 4 {
            for col in ["modified_at INTEGER", "device_id TEXT"] {
                let name = col.split(' ').next().unwrap_or("");
                let has = self
                    .conn
                    .prepare("SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = ?1")?
                    .query_row([name], |r| r.get::<_, i64>(0))?
                    > 0;
                if !has {
                    self.conn
                        .execute(&format!("ALTER TABLE notes ADD COLUMN {col}"), [])?;
                }
            }
        }

        // v4 → v5：示例便笺标记为仅本地（sync_exclude=1），不参与同步。
        // 用户在便笺上做任何修改（保存/改色/置顶）都会把标记清回 0，从此正常同步。
        if cur_ver < 5 {
            let has = self
                .conn
                .prepare("SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'sync_exclude'")?
                .query_row([], |r| r.get::<_, i64>(0))?
                > 0;
            if !has {
                self.conn.execute(
                    "ALTER TABLE notes ADD COLUMN sync_exclude INTEGER NOT NULL DEFAULT 0",
                    [],
                )?;
            }
        }

        // v5 → v6：把列表需要的标题与未完成待办数存成派生列。
        //
        // 之前 list 每次都把 content 整列读出来，再在 Rust 里逐条调用
        // extract_title / count_open_todos；几千条便笺时刷新一次列表要读并
        // 解析数 MB 正文。存成派生列后，无搜索词的 list 只读小字段；有搜索
        // 词时 content 仍只用于 LIKE 过滤与 snippet 生成。
        //
        // 新库的 CREATE TABLE 已直接带这两列；老库先 ALTER 再整表回填。
        // 回填必须调用 text 模块的同一套函数，保证与旧实现逐字符一致。
        // 回填写进事务：中途崩溃时 schema_version 仍是 5，下次打开会重新
        // 回填（幂等），不会出现版本已升到 6 但部分行仍是默认空值的状态。
        if cur_ver < 6 {
            for col in [
                "title TEXT NOT NULL DEFAULT ''",
                "open_todos INTEGER NOT NULL DEFAULT 0",
            ] {
                let name = col.split(' ').next().unwrap_or("");
                let has = self
                    .conn
                    .prepare("SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = ?1")?
                    .query_row([name], |r| r.get::<_, i64>(0))?
                    > 0;
                if !has {
                    self.conn
                        .execute(&format!("ALTER TABLE notes ADD COLUMN {col}"), [])?;
                }
            }
            let rows: Vec<(String, String)> = {
                let mut stmt = self.conn.prepare("SELECT id, content FROM notes")?;
                let mapped = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                let mut v = Vec::new();
                for row in mapped {
                    v.push(row?);
                }
                v
            };
            if !rows.is_empty() {
                let tx = self.conn.transaction()?;
                {
                    let mut update =
                        tx.prepare("UPDATE notes SET title = ?1, open_todos = ?2 WHERE id = ?3")?;
                    for (id, content) in &rows {
                        let (title, open_todos) = derived_fields(content);
                        update.execute(params![title, open_todos, id.as_str()])?;
                    }
                }
                tx.commit()?;
            }
        }

        if cur.is_none() {
            self.conn.execute(
                "INSERT INTO meta(key, value) VALUES('schema_version', ?1)",
                params![SCHEMA_VERSION.to_string()],
            )?;
        } else if cur_ver < SCHEMA_VERSION {
            self.conn.execute(
                "UPDATE meta SET value = ?1 WHERE key = 'schema_version'",
                params![SCHEMA_VERSION.to_string()],
            )?;
        }
        Ok(())
    }

    // ---------- 便笺读写 ----------

    pub fn list(&self, query: &str, color: Option<&str>, include_trash: bool) -> AppResult<Vec<NoteSummary>> {
        // 搜索词先 trim：前端清空搜索框时可能残留空格，若按「非空即筛选」
        // 处理，用户会看到列表突然全空 —— 那是 bug 不是功能。
        let query = query.trim();
        let searching = !query.is_empty();

        // 无搜索词时不 SELECT content：列表只需要派生好的标题、待办数与几个
        // 小字段，正文可能很大，全量读出来再解析会让刷新随库体积线性变慢。
        // 有搜索词时才把 content 取出来生成 snippet；title/open_todos 仍取
        // 派生列，保证两条路径返回口径一致。
        let mut sql = String::from(
            "SELECT id, title, open_todos, color, pinned, updated_at, deleted_at",
        );
        if searching {
            sql.push_str(", content");
        }
        sql.push_str(" FROM notes WHERE 1=1");
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

        if include_trash {
            sql.push_str(" AND deleted_at IS NOT NULL");
        } else {
            sql.push_str(" AND deleted_at IS NULL");
        }

        if searching {
            // `ESCAPE '\'` 不是可选的装饰。
            //
            // escape_like() 把 `_` 改写成 `\_`、`%` 改写成 `\%`，但 SQLite 默认
            // 没有转义字符 —— 没有 ESCAPE 声明时，`\_` 会被理解为「一个反斜杠
            // 后跟任意单字符」，而正文里并不存在反斜杠，于是搜 `a_b` 永远
            // 命中 0 条。也就是说缺了它，转义函数做的功全部反向。
            //
            // 实测（Python sqlite3，正文 a_b / 100%）：
            //   有 ESCAPE  → 搜 a_b 命中，搜 100% 命中
            //   无 ESCAPE  → 两者都 0 条，与「搜不到自己」的现象一致
            sql.push_str(" AND content LIKE ? ESCAPE '\\'");
            args.push(Box::new(format!("%{}%", escape_like(query))));
        }

        if let Some(c) = color {
            if c == "none" {
                sql.push_str(" AND (color IS NULL OR color = '')");
            } else {
                sql.push_str(" AND color = ?");
                args.push(Box::new(c.to_string()));
            }
        }

        if include_trash {
            sql.push_str(" ORDER BY deleted_at DESC");
        } else {
            // 排序优先级：置顶 > 手动序号 > 更新时间。
            //
            // `sort_order` 为 NULL 的便笺（从没拖过）排在已排序的后面，
            // 内部再按 updated_at 倒序 —— 这样"没动过的老列表"看起来和
            // v0.1.6 完全一样，不会因为加了这个字段就突然乱序。
            //
            // 为什么手动序号要压过 updated_at：用户拖动就是在说
            // 「顺序由我定」，写一次字就把条目顶到最上面会把意图推翻。
            sql.push_str(
                " ORDER BY pinned DESC,
                          CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
                          sort_order ASC,
                          updated_at DESC",
            );
        }

        let refs: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(refs.as_slice(), |r| {
            let title: String = r.get(1)?;
            let open_todos: i64 = r.get(2)?;
            let snippet = if searching {
                // 搜索分支在 SELECT 末尾追加了 content；这里按位置 7 取。
                let content: String = r.get(7)?;
                text::make_snippet(&content, query)
            } else {
                None
            };
            Ok(NoteSummary {
                id: r.get(0)?,
                title,
                color: r.get(3)?,
                pinned: r.get::<_, i64>(4)? != 0,
                updated_at: r.get(5)?,
                deleted_at: r.get(6)?,
                snippet,
                open_todos,
            })
        })?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get(&self, id: &str) -> AppResult<Option<Note>> {
        let note = self
            .conn
            .query_row(
                "SELECT id, content, color, pinned,
                        created_at, updated_at, deleted_at
                 FROM notes WHERE id = ?1",
                params![id],
                |r| {
                    let content: String = r.get(1)?;
                    Ok(Note {
                        id: r.get(0)?,
                        title: text::extract_title(&content),
                        content,
                        color: r.get(2)?,
                        pinned: r.get::<_, i64>(3)? != 0,
                        created_at: r.get(4)?,
                        updated_at: r.get(5)?,
                        deleted_at: r.get(6)?,
                    })
                },
            )
            .optional()?;
        Ok(note)
    }

    /// 保存内容。清空正文只是一次普通编辑：不自动把便笺移入回收站。
    ///
    /// 以前这里把空内容当成删除（trash 后返回 false），前端不知道「已保存」
    /// 其实是「被删除」，列表不刷新；停顿超过 600ms 后再输入会先写进回收站里的
    /// 旧行、随后列表刷新把当前便笺切走。空白便笺由切走时的 drop_empty_drafts
    /// 处理；进回收站只由显式删除/移动来触发。
    /// 回收站里的行不能通过 save 写回（先在回收站恢复它）。
    /// 返回是否实际写入。
    pub fn save(&mut self, id: &str, content: &str) -> AppResult<bool> {
        if content.chars().count() > MAX_CONTENT_CHARS {
            return Err(AppError::Invalid(format!(
                "单条便笺不能超过 {MAX_CONTENT_CHARS} 字符"
            )));
        }

        let now = Utc::now().timestamp_millis();
        let old = self.get(id)?;
        let old = match old {
            Some(n) => n,
            None => return Err(AppError::NotFound(format!("便笺 {id}"))),
        };

        if old.deleted_at.is_some() {
            return Err(AppError::NotFound(format!("便笺 {id} 在回收站里，不能保存")));
        }

        if old.content == content {
            return Ok(false);
        }

        // 保存**不写历史版本**。
        //
        // v0.6.0 移除历史面板后，save 仍在每次落盘前双写一份没人读的副本；
        // v0.7.0 停掉了双写，v0.7.1 把整条版本链（push/prune/versions/
        // restore + 分层档位常量，约 450 行）一并删除 —— 前端早已无入口，
        // 留着就是死代码，而覆盖率会把它算进分母。
        //
        // `versions` 表与存量数据仍不动：删表要重建 SQLite 结构，为一个
        // 已死功能动用户数据不值得。旧版本记录继续躺在库里，需要时可用
        // 任意 SQLite 客户端直接读，不必由应用背这条命令。
        let (title, open_todos) = derived_fields(content);
        self.conn.execute(
            "UPDATE notes SET content = ?1, title = ?2, open_todos = ?3, updated_at = ?4, modified_at = ?4, device_id = ?6, sync_exclude = 0 WHERE id = ?5",
            params![content, title, open_todos, now, id, self.device_id],
        )?;
        Ok(true)
    }

    /// 新建便笺。
    ///
    /// `allow_empty` 决定空内容是否放行，这个参数是必须的 —— 两条调用路径
    /// 对空内容的期待正好相反：
    ///
    ///   - 「快速记录」浮层（CaptureOverlay）：空内容按 Enter 必须什么都不产生，
    ///     否则用户误按一下就多一条空便笺。传 false。
    ///   - 「新建一条」按钮 / Ctrl+N：用户要的就是一条空白便笺，随后在里面写。
    ///     此时数据库里必须先有这条记录（id、时间戳都要有），否则没有地方可写。
    ///     传 true。
    ///
    /// 之前只有一种行为（一律拒绝空内容），导致「新建」按钮和 Ctrl+N
    /// 从上线起就是坏的 —— 点了就弹「内容为空，不创建便笺」。
    /// 加这个参数是为了让两种意图都能表达，而不是把校验整个删掉。
    pub fn create(&mut self, content: &str, color: Option<&str>, allow_empty: bool) -> AppResult<Note> {
        if !allow_empty && content.trim().is_empty() {
            return Err(AppError::Invalid("内容为空，不创建便笺".into()));
        }
        if content.chars().count() > MAX_CONTENT_CHARS {
            return Err(AppError::Invalid(format!(
                "单条便笺不能超过 {MAX_CONTENT_CHARS} 字符"
            )));
        }

        let now = Utc::now().timestamp_millis();
        let id = new_id();
        // 若列表已被手动排序过，新便笺要显式插到最前；否则留 NULL，
        // 由 updated_at DESC 自然顶上去（与旧版本行为一致）。
        let top = self.next_top_order(false)?;
        let (title, open_todos) = derived_fields(content);
        self.conn.execute(
            "INSERT INTO notes(id, content, title, open_todos, color, pinned, created_at, updated_at, sort_order, modified_at, device_id)
             VALUES(?1, ?2, ?3, ?4, ?5, 0, ?6, ?6, ?7, ?6, ?8)",
            params![id, content, title, open_todos, color, now, top, self.device_id],
        )?;
        self.get(&id)?
            .ok_or_else(|| AppError::Db("新建后读取失败".into()))
    }

    pub fn trash(&mut self, id: &str) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let n = self.conn.execute(
            "UPDATE notes SET deleted_at = ?1, pinned = 0, modified_at = ?1, device_id = ?3
             WHERE id = ?2 AND deleted_at IS NULL",
            params![now, id, self.device_id],
        )?;
        if n == 0 {
            return Err(AppError::NotFound(format!("便笺 {id}")));
        }
        Ok(())
    }

    /// 批量移到回收站，返回实际被移动的条数。
    ///
    /// 与逐条调 `trash` 的区别不只是性能：
    ///   - 单事务：要么全进回收站，要么一条都不动。逐条调用时若第 7 条失败，
    ///     前 6 条已经删了、用户却只看到「操作失败」，不知道到底删了几条；
    ///   - 只动 `deleted_at IS NULL` 的行：已在回收站里的不重复处理，
    ///     否则会把它的 deleted_at 刷新，30 天保留期被无限续上。
    ///
    /// 找不到的 id 静默跳过（返回的条数会小于传入数量）——批量操作里
    /// 「有一条已经被别的窗口删了」是常态，不该让整批失败。
    pub fn trash_many(&mut self, ids: &[String]) -> AppResult<i64> {
        if ids.is_empty() {
            return Ok(0);
        }
        let now = Utc::now().timestamp_millis();
        let placeholders = std::iter::repeat("?")
            .take(ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE notes SET deleted_at = ?1, pinned = 0, modified_at = ?1, device_id = ?2
             WHERE deleted_at IS NULL AND id IN ({placeholders})"
        );

        let tx = self.conn.transaction()?;
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> =
            vec![Box::new(now), Box::new(self.device_id.clone())];
        for id in ids {
            params_vec.push(Box::new(id.clone()));
        }
        let refs: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|b| b.as_ref()).collect();
        let n = tx.execute(&sql, refs.as_slice())? as i64;
        tx.commit()?;
        Ok(n)
    }

    /// 批量改色，返回受影响条数。
    ///
    /// 同样只动未删除的便笺：给回收站里的条目改色没有意义，
    /// 也会让「共 N 条」之外的视图出现意料之外的颜色。
    ///
    /// **不动 `updated_at`**。列表按 `updated_at DESC` 排序，而改色不是
    /// 内容变更 —— 改一下颜色就把便笺顶到列表最前面，等于把「最近改过什么」
    /// 这条信息冲掉了。用户改色的动机通常是「给它做个标记」，
    /// 恰恰不希望它因此跳位。
    pub fn set_color_many(&mut self, ids: &[String], color: Option<&str>) -> AppResult<i64> {
        if ids.is_empty() {
            return Ok(0);
        }
        let placeholders = std::iter::repeat("?")
            .take(ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE notes SET color = ?1, modified_at = ?2, device_id = ?3, sync_exclude = 0
             WHERE deleted_at IS NULL AND id IN ({placeholders})"
        );

        let tx = self.conn.transaction()?;
        let now = Utc::now().timestamp_millis();
        // 参数顺序：color / now / device_id 在最前，与 SQL 里的 ?1..?3 对应
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![
            Box::new(color.map(|c| c.to_string())),
            Box::new(now),
            Box::new(self.device_id.clone()),
        ];
        for id in ids {
            params_vec.push(Box::new(id.clone()));
        }
        let refs: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|b| b.as_ref()).collect();
        let n = tx.execute(&sql, refs.as_slice())? as i64;
        tx.commit()?;
        Ok(n)
    }

    pub fn restore(&mut self, id: &str) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let n = self.conn.execute(
            "UPDATE notes SET deleted_at = NULL, updated_at = ?1, modified_at = ?1, device_id = ?3 WHERE id = ?2",
            params![now, id, self.device_id],
        )?;
        if n == 0 {
            return Err(AppError::NotFound(format!("便笺 {id}")));
        }
        Ok(())
    }

    pub fn purge(&mut self, id: &str) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let tx = self.conn.transaction()?;
        // 只有真的存在这条便笺才写墓碑：重复 purge 不该把删除时间刷新。
        tx.execute(
            "INSERT OR REPLACE INTO tombstones(note_id, purged_at, device_id)
             SELECT id, ?2, ?3 FROM notes WHERE id = ?1 AND COALESCE(sync_exclude, 0) = 0",
            params![id, now, self.device_id],
        )?;
        tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
        // 贴纸记录一起删：留下的孤儿行会让下次启动去开一个不存在的便笺窗口
        tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
        tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn empty_trash(&mut self) -> AppResult<i64> {
        let now = Utc::now().timestamp_millis();
        let tx = self.conn.transaction()?;
        let ids: Vec<String> = {
            let mut stmt = tx.prepare("SELECT id FROM notes WHERE deleted_at IS NOT NULL")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for r in rows {
                v.push(r?);
            }
            v
        };
        for id in &ids {
            tx.execute(
                "INSERT OR REPLACE INTO tombstones(note_id, purged_at, device_id)
                 SELECT id, ?2, ?3 FROM notes WHERE id = ?1 AND COALESCE(sync_exclude, 0) = 0",
                params![id, now, self.device_id],
            )?;
            tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
            tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
        }
        tx.execute("DELETE FROM notes WHERE deleted_at IS NOT NULL", [])?;
        tx.commit()?;
        Ok(ids.len() as i64)
    }

    /// 回收站超过 30 天的自动彻底删除。启动时调一次。
    pub fn cleanup_trash(&mut self) -> AppResult<i64> {
        let cutoff = Utc::now().timestamp_millis() - 30 * 86_400_000;
        let now = Utc::now().timestamp_millis();
        let tx = self.conn.transaction()?;
        let ids: Vec<String> = {
            let mut stmt =
                tx.prepare("SELECT id FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1")?;
            let rows = stmt.query_map(params![cutoff], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for r in rows {
                v.push(r?);
            }
            v
        };
        for id in &ids {
            tx.execute(
                "INSERT OR REPLACE INTO tombstones(note_id, purged_at, device_id)
                 SELECT id, ?2, ?3 FROM notes WHERE id = ?1 AND COALESCE(sync_exclude, 0) = 0",
                params![id, now, self.device_id],
            )?;
            tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
            tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
        }
        let n = tx.execute(
            "DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
            params![cutoff],
        )?;
        tx.commit()?;
        let _ = n;
        Ok(ids.len() as i64)
    }

    /// 单条改色。与 `set_color_many` 一致：**不动 `updated_at`**，
    /// 否则改色会让便笺在「按最近编辑」排序的列表里跳到最前。
    pub fn set_color(&mut self, id: &str, color: Option<&str>) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let n = self.conn.execute(
            "UPDATE notes SET color = ?1, modified_at = ?2, device_id = ?3, sync_exclude = 0 WHERE id = ?4 AND deleted_at IS NULL",
            params![color, now, self.device_id, id],
        )?;
        if n == 0 {
            return Err(AppError::NotFound(format!("活动便笺 {id}")));
        }
        Ok(())
    }

    pub fn toggle_pin(&mut self, id: &str) -> AppResult<bool> {
        let cur: Option<i64> = self
            .conn
            .query_row(
                "SELECT pinned FROM notes WHERE id = ?1 AND deleted_at IS NULL",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let cur = cur.ok_or_else(|| AppError::NotFound(format!("活动便笺 {id}")))?;
        let next = if cur == 0 { 1 } else { 0 };
        let now = Utc::now().timestamp_millis();
        self.conn.execute(
            "UPDATE notes SET pinned = ?1, modified_at = ?2, device_id = ?3, sync_exclude = 0 WHERE id = ?4",
            params![next, now, self.device_id, id],
        )?;
        Ok(next != 0)
    }

    /// 按给定顺序重排（拖动排序的落点）。
    ///
    /// `visible` 是**拖动结束后这一屏从上到下的完整顺序**，不是「只动了两条」。
    /// 传完整列表是有意的：
    ///   - 中途失败/程序被杀，库里的顺序也不会变成"一半新一半旧"
    ///   - 不用维护"两个条目之间的缝隙序号"这类脆弱状态
    ///
    /// 关键点：搜索/颜色筛选下拖动时，`visible` 只是全部便笺的一个子集。
    /// 做法是**把新顺序"缝合"回全量顺序**：全量列表里凡是出现在 `visible`
    /// 中的位置，按新秩序依次填入；其余位置原地不动。
    ///
    /// 为什么不能"只给 visible 里的条目重新编号 0..n"：筛选态下那些序号
    /// 会和没显示出来的便笺撞车，退出筛选后整张列表顺序全乱。
    ///
    /// 置顶分组不用在这里特殊处理：`ORDER BY` 的第一项就是 `pinned DESC`，
    /// 序号只在同组内有意义。跨组拖动会被上层拦住，即使没拦住，
    /// 结果也只是"序号排了但被 pinned 覆盖"，不会出现置顶项掉到下面。
    ///
    /// 顺带把 NULL 序号一次性实体化：缝完之后每条都有具体序号，
    /// 之后列表完全按序号稳定排列，不再依赖 updated_at 兜底。
    pub fn reorder(&mut self, visible: &[String]) -> AppResult<()> {
        if visible.is_empty() {
            return Ok(());
        }

        // 当前全量顺序（与 list 的排序口径保持一致）
        let all: Vec<String> = {
            let mut stmt = self.conn.prepare(
                "SELECT id FROM notes WHERE deleted_at IS NULL
                 ORDER BY pinned DESC,
                          CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
                          sort_order ASC,
                          updated_at DESC",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for r in rows {
                v.push(r?);
            }
            v
        };

        let wanted: std::collections::HashSet<&str> = visible.iter().map(|s| s.as_str()).collect();
        let mut next_visible = 0usize;
        let mut plan: Vec<(i64, String)> = Vec::with_capacity(all.len());

        for (idx, id) in all.iter().enumerate() {
            if wanted.contains(id.as_str()) {
                // 这个位置原本属于某个可见条目 —— 换成新顺序里的下一个。
                // 新顺序里的 id 一定在全量列表里（拖动只对已加载的行发起）。
                if let Some(replacement) = visible.get(next_visible) {
                    plan.push((idx as i64, replacement.clone()));
                    next_visible += 1;
                    continue;
                }
            }
            plan.push((idx as i64, id.clone()));
        }

        let tx = self.conn.transaction()?;
        for (order, id) in plan {
            tx.execute(
                "UPDATE notes SET sort_order = ?1 WHERE id = ?2",
                params![order, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 新便笺排到最前（同置顶组内的第 0 位）。
    ///
    /// 如果这张列表从没手动排过（全为 NULL），就不写序号 —— 让
    /// `updated_at DESC` 自然把它顶到最前，跟旧版本行为一致。
    /// 一旦列表已实体化序号，新条目必须显式插到最小序号之前，
    /// 否则它会是 NULL，被排到所有已排序项后面（新便笺跑到列表底部）。
    fn next_top_order(&self, pinned: bool) -> AppResult<Option<i64>> {
        let min: Option<i64> = self.conn.query_row(
            "SELECT MIN(sort_order) FROM notes
             WHERE deleted_at IS NULL AND pinned = ?1 AND sort_order IS NOT NULL",
            params![pinned as i64],
            |r| r.get(0),
        )?;
        Ok(min.map(|m| m - 1))
    }

    /// 丢掉内容为空的便笺（彻底删除，不进回收站）。
    ///
    /// 用于把「Ctrl+N 开了一张白纸，但一个字都没写就切走」的草稿清理掉。
    /// 为什么直接 purge 而不是 trash：这种便笺从没承载过任何内容，
    /// 进回收站只会给用户增加噪音（"我到底删了什么？"）。
    ///
    /// `keep` 是要豁免的 id —— 必须传当前正在编辑的那条，否则
    /// 「刚新建就刷新列表」会立刻把它自己删掉，用户看到的是
    /// 一张还没开始写就消失的白纸。
    ///
    /// 返回真正被清掉的条数，供调用方决定要不要刷新列表。
    pub fn drop_empty_drafts(&mut self, keep: Option<&str>) -> AppResult<i64> {
        let ids: Vec<String> = {
            // 注意 TRIM 的第二个参数：SQLite 默认只去**空格**，不认 \n \t \r，
            // 而 Rust 侧 `content.trim()` 会去掉全部空白。不显式列出这些字符的话，
            // 一条只打了几个空行的便笺在 Rust 眼里是空的、在 SQL 眼里不是 ——
            // 于是它永远清不掉，而且查起来毫无头绪。
            let mut stmt = self.conn.prepare(
                "SELECT id FROM notes
                 WHERE deleted_at IS NULL
                   AND TRIM(COALESCE(content, ''), ' ' || char(9) || char(10) || char(13)) = ''",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for r in rows {
                v.push(r?);
            }
            v
        };
        // 豁免当前正在编辑的那条
        let ids: Vec<String> = ids
            .into_iter()
            .filter(|id| Some(id.as_str()) != keep)
            .collect();
        if ids.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.transaction()?;
        for id in &ids {
            tx.execute(
                "INSERT OR REPLACE INTO tombstones(note_id, purged_at, device_id)
                 SELECT id, ?2, ?3 FROM notes WHERE id = ?1 AND COALESCE(sync_exclude, 0) = 0",
                params![id, Utc::now().timestamp_millis(), self.device_id],
            )?;
            tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
            tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
            // 与 purge/empty_trash 保持一致：空白草稿若曾开过贴纸窗，记录也要一起走，
            // 不然它会在配额里占位直到下次启动的孤儿清理。
            tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(ids.len() as i64)
    }

    // ---------- 设置 ----------

    pub fn settings(&self) -> Settings {
        let raw: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| r.get(0))
            .optional()
            .ok()
            .flatten();

        // 解析失败回落默认值，不崩溃（settings.json 可能被外部工具写入坏内容）
        raw.and_then(|s| serde_json::from_str::<Settings>(&s).ok())
            .unwrap_or_default()
    }

    /// 保存设置。四个可同步字段里谁变了，就把谁的修改戳 bump 成 (now, 本机设备 id)。
    ///
    /// 只 bump 变化过的字段：否则改快捷键会把主题的修改时间也刷新，
    /// 下次同步就会用没变过的主题去覆盖另一台设备上刚改的主题。
    pub fn save_settings(&self, s: &Settings) -> AppResult<()> {
        let old = self.settings();
        let now = Utc::now().timestamp_millis();
        let mut st = self.sync_state();
        let mut touched = false;
        let mut stamp = |changed: bool, slot: &mut Stamp| {
            if changed {
                *slot = Stamp {
                    modified_at: now,
                    device_id: self.device_id.clone(),
                };
                touched = true;
            }
        };
        stamp(old.theme != s.theme, &mut st.settings_meta.theme);
        stamp(old.font_size != s.font_size, &mut st.settings_meta.font_size);
        stamp(old.font_family != s.font_family, &mut st.settings_meta.font_family);
        stamp(
            old.sidebar_width != s.sidebar_width,
            &mut st.settings_meta.sidebar_width,
        );
        self.write_settings(s)?;
        if touched {
            self.save_sync_state(&st)?;
        }
        Ok(())
    }

    /// 写入设置但不碰修改戳。同步应用远端结果时用：戳由合并决定，
    /// 不能再被这里变成本机「刚刚改的」。
    pub fn save_settings_silent(&self, s: &Settings) -> AppResult<()> {
        self.write_settings(s)
    }

    fn write_settings(&self, s: &Settings) -> AppResult<()> {
        let json = serde_json::to_string(s)?;
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES('app', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )?;
        Ok(())
    }

    // ---------- 同步状态与快照 ----------

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    fn ensure_device_id(&self) -> AppResult<String> {
        let raw: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'device_id'", [], |r| r.get(0))
            .optional()?;
        if let Some(v) = raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(v.to_string());
        }
        let id = format!("d{}", new_id());
        self.write_device_id(&id)?;
        Ok(id)
    }

    fn write_device_id(&self, id: &str) -> AppResult<()> {
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES('device_id', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![id],
        )?;
        Ok(())
    }

    /// 本机同步状态（settings 表 key='sync'）。解析失败退回默认值：
    /// 状态坏了顶多需要重新绑定仓库，不该让应用起不来。
    pub fn sync_state(&self) -> SyncState {
        let raw: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'sync'", [], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| serde_json::from_str::<SyncState>(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_sync_state(&self, st: &SyncState) -> AppResult<()> {
        let json = serde_json::to_string(st)?;
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES('sync', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )?;
        Ok(())
    }

    /// 全量便笺快照（含回收站）。
    ///
    /// 老行没有 modified_at / device_id 时在这里兜底成
    /// `max(updated_at, deleted_at, created_at)` 与空设备 id —— 不回填数据库，
    /// 因为「哪台设备最后改的」对老数据本来就不存在。
    pub fn sync_notes(&self) -> AppResult<Vec<SyncNote>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, content, color, pinned, created_at, updated_at, deleted_at,
                    COALESCE(modified_at, MAX(updated_at, COALESCE(deleted_at, 0), created_at)),
                    COALESCE(device_id, '')
             FROM notes
             WHERE COALESCE(sync_exclude, 0) = 0
             ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SyncNote {
                id: r.get(0)?,
                content: r.get(1)?,
                color: r.get(2)?,
                pinned: r.get::<_, i64>(3)? != 0,
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
                deleted_at: r.get(6)?,
                modified_at: r.get(7)?,
                device_id: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn sync_tombstones(&self) -> AppResult<Vec<SyncTombstone>> {
        let mut stmt = self
            .conn
            .prepare("SELECT note_id, purged_at, device_id FROM tombstones ORDER BY note_id")?;
        let rows = stmt.query_map([], |r| {
            Ok(SyncTombstone {
                id: r.get(0)?,
                purged_at: r.get(1)?,
                device_id: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// 把合并结果落进本地：**不 bump 修改戳**（戳是合并时选出来的）。
    ///
    /// `notes` 是合并后的完整集合：本地有但不在其中的（被远端墓碑赢了）会被删掉。
    pub fn apply_sync_notes(
        &mut self,
        notes: &[SyncNote],
        tombstones: &[SyncTombstone],
    ) -> AppResult<SyncApplyStats> {
        let tx = self.conn.transaction()?;
        let mut changed = Vec::new();
        let mut removed = Vec::new();
        let wanted: std::collections::HashSet<&str> = notes.iter().map(|n| n.id.as_str()).collect();

        // 1) 本地**可同步**的便笺里、合并结果没有的 → 远端墓碑胜出，删掉（版本与贴纸一起）。
        //    必须与 sync_notes 同一口径排除 sync_exclude=1：示例便笺从不参与合并，
        //    合并结果里自然没有它们；若不排除，任何一次远端新增 / 墓碑都会把示例
        //    便笺连同贴纸、历史版本一起误删。
        let existing: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM notes WHERE COALESCE(sync_exclude, 0) = 0",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for row in rows {
                v.push(row?);
            }
            v
        };
        for id in existing {
            if !wanted.contains(id.as_str()) {
                tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
                tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
                tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
                removed.push(id);
            }
        }

        // 2) 写入合并后的便笺：字段完全一样就不写，避免无意义刷新
        for n in notes {
            let cur: Option<StoredNoteFields> = tx
                .query_row(
                    "SELECT content, color, pinned, created_at, updated_at, deleted_at,
                            COALESCE(modified_at, 0), COALESCE(device_id, '')
                     FROM notes WHERE id = ?1",
                    params![n.id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    },
                )
                .optional()?;
            let same = match &cur {
                Some((content, color, pinned, created_at, updated_at, deleted_at, modified_at, device_id)) => {
                    content == &n.content
                        && color == &n.color
                        && *pinned == n.pinned as i64
                        && *created_at == n.created_at
                        && *updated_at == n.updated_at
                        && *deleted_at == n.deleted_at
                        && *modified_at == n.modified_at
                        && device_id == &n.device_id
                }
                None => false,
            };
            if same {
                continue;
            }
            let (title, open_todos) = derived_fields(&n.content);
            tx.execute(
                "INSERT INTO notes(id, content, title, open_todos, color, pinned, created_at, updated_at, deleted_at, modified_at, device_id)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    content = excluded.content,
                    title = excluded.title,
                    open_todos = excluded.open_todos,
                    color = excluded.color,
                    pinned = excluded.pinned,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at,
                    deleted_at = excluded.deleted_at,
                    modified_at = excluded.modified_at,
                    device_id = excluded.device_id,
                    sync_exclude = 0",
                params![
                    n.id, n.content, title, open_todos, n.color, n.pinned as i64, n.created_at,
                    n.updated_at, n.deleted_at, n.modified_at, n.device_id
                ],
            )?;
            changed.push(n.id.clone());
        }

        // 3) 墓碑表以合并结果为准：输给新便笺的旧墓碑在这里被清掉
        tx.execute("DELETE FROM tombstones", [])?;
        for t in tombstones {
            tx.execute(
                "INSERT INTO tombstones(note_id, purged_at, device_id) VALUES(?1, ?2, ?3)",
                params![t.id, t.purged_at, t.device_id],
            )?;
        }
        tx.commit()?;
        Ok(SyncApplyStats {
            changed_note_ids: changed,
            removed_note_ids: removed,
        })
    }

    /// 用云端历史快照覆盖本地便笺 / 墓碑 / 配置（不做合并）。
    ///
    /// 调用方负责先用 `backup()` 给当前数据留一份；这里在事务里替换便笺与墓碑，
    /// 再写设置与配置戳。恢复出来的便笺一律视为正式便笺（sync_exclude = 0）。
    pub fn replace_with_snapshot(
        &mut self,
        notes: &[SyncNote],
        tombstones: &[SyncTombstone],
        settings: &Settings,
        meta: &SettingsMeta,
    ) -> AppResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM notes", [])?;
        tx.execute("DELETE FROM tombstones", [])?;
        for n in notes {
            let (title, open_todos) = derived_fields(&n.content);
            tx.execute(
                "INSERT INTO notes(id, content, title, open_todos, color, pinned, created_at, updated_at, deleted_at, modified_at, device_id, sync_exclude)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0)",
                params![
                    n.id, n.content, title, open_todos, n.color, n.pinned as i64, n.created_at,
                    n.updated_at, n.deleted_at, n.modified_at, n.device_id
                ],
            )?;
        }
        for t in tombstones {
            tx.execute(
                "INSERT INTO tombstones(note_id, purged_at, device_id) VALUES(?1, ?2, ?3)",
                params![t.id, t.purged_at, t.device_id],
            )?;
        }
        // 清掉指向已不存在便笺的贴纸与历史版本行，避免孤儿记录
        tx.execute(
            "DELETE FROM stickers WHERE note_id NOT IN (SELECT id FROM notes)",
            [],
        )?;
        tx.execute(
            "DELETE FROM versions WHERE note_id NOT IN (SELECT id FROM notes)",
            [],
        )?;
        tx.commit()?;
        self.save_settings_silent(settings)?;
        let mut st = self.sync_state();
        st.settings_meta = meta.clone();
        self.save_sync_state(&st)?;
        Ok(())
    }

    pub fn window_state(&self) -> Option<WindowState> {
        let raw: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key = 'window'", [], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        raw.and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
    }

    pub fn load_window_state(&self) -> AppResult<Option<WindowState>> {
        Ok(self.window_state())
    }

    pub fn save_window_state(&self, w: &WindowState) -> AppResult<()> {
        let json = serde_json::to_string(w)?;
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES('window', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )?;
        Ok(())
    }

    // ---------- 桌面贴纸窗 ----------

    /// 最多同时存在几个贴纸窗。
    ///
    /// 不是一个随便定的数：每个贴纸窗是一个独立 WebView2 进程（约 50-80MB）。
    /// 8 个已经是 400-600MB 的额外占用。上限存在的意义是让「贴太多」
    /// 变成一句明确的提示，而不是让应用慢慢吃掉用户的物理内存。
    pub const MAX_STICKERS: i64 = 8;

    /// 桌面**上**实际贴着几张（给上限判断用）。
    ///
    /// 必须排除「便笺已在回收站」的记录：软删时贴纸行是**故意**保留的
    /// （恢复后能自动贴回来），窗口却已经关掉。若把这类行也算进配额，
    /// 用户会遇到一句自相矛盾的提示：桌面上明明一张贴纸都没有，
    /// 再贴却报「最多同时贴 8 个，先关掉几个」—— 而他找不到任何可关的东西。
    ///
    /// 用 EXISTS 而不是 JOIN + COUNT(*) 的写法差别只在可读性；这里选 JOIN，
    /// 因为贴在桌面上的定义就是「便笺还在」。
    pub fn count_stickers(&self) -> AppResult<i64> {
        let n = self.conn.query_row(
            "SELECT COUNT(*) FROM stickers s JOIN notes n ON n.id = s.note_id
             WHERE n.deleted_at IS NULL",
            [],
            |r| r.get::<_, i64>(0),
        )?;
        Ok(n)
    }

    /// 列出所有贴纸。
    ///
    /// 用 INNER JOIN notes，顺手把「便笺已被彻底删除但贴纸行还在」的
    /// 僵尸记录过滤掉 —— 这类记录不该让应用去开一个不存在的便笺窗口。
    /// 返回 deleted_at 让调用方自己决定：软删的便笺不开窗（但保留记录，
    /// 恢复时还能自动贴回来）。
    pub fn list_stickers(&self) -> AppResult<Vec<StickerRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT s.note_id, n.content, s.x, s.y, s.width, s.height, s.always_on_top, n.deleted_at
             FROM stickers s JOIN notes n ON n.id = s.note_id
             ORDER BY s.created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let content: String = r.get(1)?;
            Ok(StickerRow {
                note_id: r.get(0)?,
                title: text::extract_title(&content),
                x: r.get(2)?,
                y: r.get(3)?,
                width: r.get::<_, i64>(4)?,
                height: r.get::<_, i64>(5)?,
                always_on_top: r.get::<_, i64>(6)? != 0,
                deleted_at: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// 新增一条贴纸记录。已存在则不覆盖（幂等）。
    ///
    /// 用 INSERT OR IGNORE 而不是 REPLACE：重复贴同一条便笺时，
    /// 用户已经调好的位置和尺寸必须保留，不能被重置成默认值。
    /// `x`/`y` 传 None 表示「还没定位」——首次贴出来时由建窗逻辑挑落点，
    /// 存成 NULL 让下次启动也知道「这一张没被用户挪过」。
    pub fn add_sticker(
        &self,
        note_id: &str,
        x: Option<i64>,
        y: Option<i64>,
        width: i64,
        height: i64,
    ) -> AppResult<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO stickers(note_id, x, y, width, height, always_on_top, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, 1, ?6)",
            params![
                note_id,
                x,
                y,
                width,
                height,
                Utc::now().timestamp_millis()
            ],
        )?;
        Ok(())
    }

    /// 只更新位置与尺寸。置顶、创建时间不动。
    pub fn save_sticker_geometry(
        &self,
        note_id: &str,
        x: i64,
        y: i64,
        width: i64,
        height: i64,
    ) -> AppResult<()> {
        self.conn.execute(
            "UPDATE stickers SET x = ?2, y = ?3, width = ?4, height = ?5 WHERE note_id = ?1",
            params![note_id, x, y, width, height],
        )?;
        Ok(())
    }

    pub fn set_sticker_pinned(&self, note_id: &str, on: bool) -> AppResult<()> {
        self.conn.execute(
            "UPDATE stickers SET always_on_top = ?2 WHERE note_id = ?1",
            params![note_id, if on { 1 } else { 0 }],
        )?;
        Ok(())
    }

    pub fn remove_sticker(&self, note_id: &str) -> AppResult<()> {
        self.conn
            .execute("DELETE FROM stickers WHERE note_id = ?1", params![note_id])?;
        Ok(())
    }

    /// 清掉「便笺已经不在了」的贴纸记录。
    ///
    /// 正常的删除路径会显式 remove_sticker，这里是兜底：
    /// 备份恢复、导入覆盖、或某些异常退出都可能留下孤儿行。
    pub fn prune_orphan_stickers(&self) -> AppResult<usize> {
        let n = self.conn.execute(
            "DELETE FROM stickers WHERE note_id NOT IN (SELECT id FROM notes)",
            [],
        )?;
        Ok(n)
    }

    // ---------- 统计与信息 ----------

    pub fn app_info(&self) -> AppResult<AppInfo> {
        let note_count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL", [], |r| r.get(0))?;
        let trash_count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NOT NULL", [], |r| {
                r.get(0)
            })?;

        Ok(AppInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            data_dir: self.data_dir.display().to_string(),
            db_path: self.db_path().display().to_string(),
            note_count,
            trash_count,
        })
    }

    /// 首次启动灌入示例数据，让用户一打开就有东西可看。
    pub fn seed_if_empty(&self) -> AppResult<bool> {
        let seeded: Option<String> = self
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'seeded'", [], |r| r.get(0))
            .optional()?;
        if seeded.is_some() {
            return Ok(false);
        }

        let count: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))?;
        if count > 0 {
            self.conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('seeded', '1')",
                [],
            )?;
            return Ok(false);
        }

        let now = Utc::now().timestamp_millis();
        let seeds: [(&str, Option<&str>, i64, i64); 6] = [
            (
                "周三下班买牛奶\n牛奶 2 升，顺便看有无鸡蛋\n楼下那家比超市便宜 3 块",
                Some("yellow"),
                1,
                18 * 60_000,
            ),
            (
                "PPT 大纲：只写三段\n- [x] 现状与问题\n- [ ] 我们的方案\n- [ ] 需要什么支持\n\n不写背景，老板只关心结论。",
                Some("blue"),
                0,
                5 * 3_600_000,
            ),
            (
                "会议纪要 12/03\n1. 周四前确认预算口径\n2. 供应商名单让小林补\n3. 下周一同步一次进度",
                Some("green"),
                0,
                22 * 3_600_000,
            ),
            (
                "WiFi 密码 / 库路径\n家里 WiFi：见路由器背面贴纸\n公司访客网络：问前台\nnotes.db：%LOCALAPPDATA%\\NotesBook\\notes.db",
                None,
                0,
                26 * 3_600_000,
            ),
            (
                "客户地址\n浦东新区金桥路 825 号 3 号楼 6 层\n地铁 9 号线金桥路站 2 号口出，走 8 分钟\n前台姓周",
                Some("orange"),
                0,
                48 * 3_600_000,
            ),
            (
                "报销要贴的发票\n- [ ] 打车（12/01）\n- [ ] 午餐（12/02）\n月底前交财务，过期不候",
                Some("pink"),
                0,
                72 * 3_600_000,
            ),
        ];

        let tx = self.conn.unchecked_transaction()?;
        for (content, color, pinned, ago) in seeds {
            let ts = now - ago;
            let (title, open_todos) = derived_fields(content);
            tx.execute(
                "INSERT INTO notes(id, content, title, open_todos, color, pinned, created_at, updated_at, modified_at, device_id, sync_exclude)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?7, ?8, 1)",
                params![
                    new_id(),
                    content,
                    title,
                    open_todos,
                    color,
                    pinned,
                    ts,
                    self.device_id
                ],
            )?;
        }
        tx.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('seeded', '1')", [])?;
        tx.commit()?;
        Ok(true)
    }

    // ---------- 备份与导出 ----------

    /// 用 VACUUM INTO 生成一致快照。这是唯一安全的备份方式：
    /// WAL 模式下直接拷 notes.db 会丢掉最近未合并的写入。
    pub fn vacuum_into(&self, dest: &Path) -> AppResult<()> {
        if dest.exists() {
            fs::remove_file(dest)?;
        }
        // VACUUM INTO 的目标路径若含单引号需转义；这里统一用参数化不支持 DDL，
        // 采用字符串转义（路径由系统生成，不含用户任意输入）。
        let p = dest.display().to_string().replace('\'', "''");
        self.conn.execute_batch(&format!("VACUUM INTO '{p}'"))?;
        Ok(())
    }

    /// 对任意 db 文件做完整性检查。
    pub fn integrity_check(path: &Path) -> AppResult<bool> {
        let c = Connection::open(path)?;
        let r: String = c.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        Ok(r.eq_ignore_ascii_case("ok"))
    }

    /// 合并 WAL 到主库，之后 notes.db 可被安全复制。
    pub fn checkpoint(&self) -> AppResult<()> {
        self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        Ok(())
    }

    /// 从 .nbbackup 恢复。
    ///
    /// 安全顺序（任何一步失败都不能损坏现有数据）：
    /// 1. 解包到临时目录，校验 manifest 与 integrity_check
    /// 2. 把当前库 VACUUM 成一份 auto 备份放在同目录
    /// 3. 合并 WAL、关闭连接，替换 notes.db
    /// 4. 重新打开并跑一次 migrate（低版本备份自动升级）
    ///
    /// 之所以必须关连接：Windows 上被占用的文件无法替换，
    /// 而 SQLite 连接持有 notes.db 句柄，不关就 rename 不了。
    pub fn restore_backup(&mut self, src: &Path) -> AppResult<RestoreResult> {
        // 恢复会把整库换成备份里的内容（含旧设备 id）。本机设备 id 必须保留：
        // 两台设备恢复同一份备份后若共享 id，同毫秒冲突的 tie-break 会失效。
        let my_device = self.device_id.clone();
        // GitHub 同步状态是本机绑定与凭据的映射，不跟备份走：旧备份里的
        // repo/last_commit 可能指向另一个仓库或另一个 token。保留当前绑定，
        // 但清空上一次的结果/游标（本地数据已整体换过）。
        let my_sync = self.sync_state();
        // 先验证 zip 外壳再建临时目录：src 不存在或根本不是 zip 时连目录都不建。
        let file = fs::File::open(src)?;
        let mut zipr = zip::ZipArchive::new(file)?;
        // RAII guard：下面任意 `?` 提前返回都会删掉这个临时目录，不再手工 cleanup。
        let tmp_dir = TempDirGuard::new("notesbook-rs")?;

        // ---- 1. 按白名单流式解包并限制条目数/大小/压缩比 ----
        extract_backup_archive(&mut zipr, tmp_dir.path(), &BackupLimits::default())?;
        drop(zipr);

        let manifest_path = tmp_dir.path().join("manifest.json");
        if !manifest_path.exists() {
            return Err(AppError::Invalid("备份文件缺少 manifest.json".into()));
        }
        let manifest: serde_json::Value = serde_json::from_slice(&fs::read(&manifest_path)?)?;

        let incoming = tmp_dir.path().join("notes.db");
        if !incoming.exists() {
            return Err(AppError::Invalid("备份文件缺少 notes.db".into()));
        }

        // 版本校验：高版本备份在旧应用上恢复会导致 schema 不认识
        let schema = manifest
            .get("schemaVersion")
            .and_then(|v| v.as_i64())
            .unwrap_or(1);
        if schema > SCHEMA_VERSION {
            return Err(AppError::Invalid(format!(
                "备份由更新版本的应用创建（schema {schema} > {SCHEMA_VERSION}），请先升级应用"
            )));
        }

        // ---- 2. 校验备份本体 ----
        if !Self::integrity_check(&incoming)? {
            return Err(AppError::Invalid("备份文件损坏，完整性校验未通过".into()));
        }

        let incoming_count: i64 = {
            let c = Connection::open(&incoming)?;
            c.query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL", [], |r| {
                r.get(0)
            })?
        };

        // ---- 3. 先给当前数据留一份自动备份 ----
        let now = Utc::now();
        let stamp = format!(
            "{}-{:03}",
            now.format("%Y%m%d-%H%M%S"),
            now.timestamp_subsec_millis()
        );
        let auto = unique_backup_path(&self.data_dir, &format!("notes-auto-{stamp}"));
        self.backup(&auto)?;

        // ---- 4. 关连接，替换文件 ----
        self.checkpoint()?;

        // 用 SQLite 自己的备份接口把 incoming 写回当前库，
        // 比直接 copy 文件更安全（不依赖文件句柄是否可替换）。
        let result = (|| -> AppResult<()> {
            let from = Connection::open(&incoming)?;
            let backup_api = rusqlite::backup::Backup::new(&from, &mut self.conn)?;
            backup_api.run_to_completion(5, std::time::Duration::from_millis(50), None)?;
            drop(backup_api);
            Ok(())
        })();

        // 临时目录里只有解包副本；结果已拿到，立刻清掉再跑 migrate/保存。
        drop(tmp_dir);

        match result {
            Ok(()) => {
                // 低版本备份补齐新表/索引
                self.migrate()?;
                self.write_device_id(&my_device)?;
                self.device_id = my_device;
                let mut keep_sync = my_sync;
                // 备份里的 settings 戳仍与恢复后的设置匹配，保留它。
                keep_sync.settings_meta = self.sync_state().settings_meta;
                keep_sync.last_sync_at = None;
                keep_sync.last_attempt_at = None;
                keep_sync.last_commit = None;
                keep_sync.last_result = None;
                keep_sync.last_error = None;
                keep_sync.last_message = None;
                self.save_sync_state(&keep_sync)?;
                let info = self.app_info()?;
                Ok(RestoreResult {
                    note_count: info.note_count,
                    auto_backup: auto.display().to_string(),
                    source_count: incoming_count,
                })
            }
            Err(e) => Err(AppError::Db(format!(
                "恢复失败，原数据未改动（已留备份 {}）：{e}",
                auto.display()
            ))),
        }
    }

    /// 生成 .nbbackup（zip：notes.db + manifest.json）。
    pub fn backup(&self, dest: &Path) -> AppResult<BackupResult> {
        let tmp_dir = TempDirGuard::new("notesbook-bk")?;
        let snap = tmp_dir.path().join("notes.db");

        self.vacuum_into(&snap)?;

        let integrity_ok = Self::integrity_check(&snap)?;
        let info = self.app_info()?;

        let manifest = serde_json::json!({
            "app": "notesbook",
            "appVersion": env!("CARGO_PKG_VERSION"),
            "schemaVersion": SCHEMA_VERSION,
            "createdAt": Utc::now().timestamp_millis(),
            "noteCount": info.note_count,
            "trashCount": info.trash_count,
            "integrity": if integrity_ok { "ok" } else { "failed" },
        });
        let manifest_path = tmp_dir.path().join("manifest.json");
        fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest)?)?;

        // 先写同目录临时文件再整体替换：
        // - 直接往 dest 写，写到一半失败（磁盘满/崩溃）会把用户原有的备份截断；
        // - 先删旧 dest 再 rename，rename 一旦失败就两头空（旧备份也没了）。
        // 同目录保证同卷；Windows 上 std::fs::rename 会原子替换已存在的 dest，
        // 失败时旧 dest 原样保留，临时文件由 guard 清理。
        let parent = dest
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let file_name = dest
            .file_name()
            .ok_or_else(|| AppError::Invalid("备份路径缺少文件名".into()))?;
        let mut tmp_name = std::ffi::OsString::from(".");
        tmp_name.push(file_name);
        tmp_name.push(format!(".{}.tmp", new_id()));
        let tmp_path = parent.join(tmp_name);
        let _tmp_guard = TempFileGuard::new(tmp_path.clone());

        {
            let file = fs::File::create(&tmp_path)?;
            let mut zipw = zip::ZipWriter::new(file);
            let opts: zip::write::FileOptions<'_, '_, ()> =
                zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

            zipw.start_file("notes.db", opts)?;
            {
                // 流式复制：notes.db 可能很大，fs::read 会把整库读进内存再写进 zip，
                // 备份时额外占用一份整库大小的内存。
                let mut src = fs::File::open(&snap)?;
                std::io::copy(&mut src, &mut zipw)?;
            }
            zipw.start_file("manifest.json", opts)?;
            {
                let mut src = fs::File::open(&manifest_path)?;
                std::io::copy(&mut src, &mut zipw)?;
            }
            zipw.finish()?;
        }

        // rename 前先取大小：rename 成功后再 stat dest 若失败，会误报备份失败。
        let size = fs::metadata(&tmp_path)?.len();
        fs::rename(&tmp_path, dest)?;

        Ok(BackupResult {
            path: dest.display().to_string(),
            note_count: info.note_count,
            size_bytes: size,
            integrity_ok,
        })
    }

    /// 导出全部便笺到指定目录，一条一个 .md 文件。
    ///
    /// 之前这里错误地把目录当文件 `fs::write`，必然失败；改成逐条落文件。
    /// 文件名带日期前缀，避免同名覆盖，也便于按时间排序浏览。
    pub fn export_all_markdown(&self, dir: &Path) -> AppResult<usize> {
        fs::create_dir_all(dir)?;
        let notes = self.list("", None, false)?;
        let mut written = 0usize;
        // 本次导出已经占用的文件名（小写比较：Windows 文件系统不区分大小写，
        // "A.md" 与 "a.md" 会互相覆盖）。跨次导出也可能撞名，所以还要查磁盘。
        let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();

        for n in &notes {
            let Some(full) = self.get(&n.id)? else { continue };

            // 精确到秒而不是分钟：同一分钟内更新过的两条同名便笺，
            // 按分钟取戳会得到一模一样的文件名，后写的静默覆盖前一条 ——
            // 用户导出备份，结果少了一条，且没有任何提示。
            let stamp = chrono::DateTime::from_timestamp_millis(n.updated_at)
                .map(|d| d.format("%Y%m%d-%H%M%S").to_string())
                .unwrap_or_else(|| "00000000-000000".into());
            let base = if n.title.trim().is_empty() {
                "未命名".to_string()
            } else {
                n.title.clone()
            };
            let stem = format!("{}-{}", stamp, Self::safe_file_name(&base));

            // 去重：先按内存里的集合判，再落盘前查一次磁盘。
            // `-2`、`-3` 后缀只在真的撞名时出现，正常情况下文件名保持原样。
            let mut name = format!("{stem}.md");
            let mut seq = 2;
            while used.contains(&name.to_lowercase()) || dir.join(&name).exists() {
                name = format!("{stem}-{seq}.md");
                seq += 1;
            }
            used.insert(name.to_lowercase());

            let path = dir.join(name);

            let mut body = String::new();
            body.push_str(&format!("# {}\n\n", base));
            body.push_str(&format!(
                "- 更新时间：{}\n",
                chrono::DateTime::from_timestamp_millis(n.updated_at)
                    .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                    .unwrap_or_default()
            ));
            if let Some(c) = &n.color {
                body.push_str(&format!("- 标签颜色：{c}\n"));
            }
            if n.pinned {
                body.push_str("- 已置顶\n");
            }
            body.push_str(&format!("\n---\n\n{}\n", full.content));

            fs::write(path, body)?;
            written += 1;
        }

        Ok(written)
    }

    /// Windows 文件名清洗：去掉非法字符并限长。
    fn safe_file_name(s: &str) -> String {
        let cleaned: String = s
            .chars()
            .map(|c| match c {
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' | '\t' => '_',
                c => c,
            })
            .collect();
        let trimmed = cleaned.trim().trim_matches('.').to_string();
        if trimmed.is_empty() {
            "未命名".into()
        } else {
            trimmed.chars().take(60).collect()
        }
    }
}

/// 转义 LIKE 通配符，避免用户搜 `%` 时命中全部。
fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// 由正文算出列表与搜索都要用的派生值。
///
/// 只在这里算、由所有写 content 的路径一并落库：如果每个入口各写一遍，
/// 新增一个写路径时很容易漏掉派生列，导致列表标题/待办数与正文不一致。
fn derived_fields(content: &str) -> (String, i64) {
    (text::extract_title(content), text::count_open_todos(content))
}

/// 自动备份的唯一路径：时间戳带毫秒，已存在同名文件时再追加 `-2`、`-3`。
///
/// 之前只用秒级时间戳：同一秒内连续两次 restore 会得到同一个文件名，
/// 第二次的自动备份直接把第一次的覆盖掉 —— 用户以为留了两份退路，实际
/// 只剩一份。毫秒降低碰撞概率，冲突后缀兜住同一毫秒或时钟回拨。
fn unique_backup_path(dir: &Path, base: &str) -> PathBuf {
    let mut path = dir.join(format!("{base}.nbbackup"));
    let mut seq = 2;
    while path.exists() {
        path = dir.join(format!("{base}-{seq}.nbbackup"));
        seq += 1;
    }
    path
}

/// apply_sync_notes 里逐条比较用的本地行字段（content..device_id）。
type StoredNoteFields = (String, Option<String>, i64, i64, i64, Option<i64>, i64, String);

/// apply_sync_notes 的结果：哪些便笺变了、哪些被删了（供命令层刷新窗口与贴纸）。
#[derive(Debug, Clone, Default)]
pub struct SyncApplyStats {
    pub changed_note_ids: Vec<String>,
    pub removed_note_ids: Vec<String>,
}

/// 生成短 id：时间戳 + 随机后缀，可读性优于 UUID 且足够唯一。
fn new_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("n{:x}{:04x}", ns, rand_u16())
}

fn rand_u16() -> u16 {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut h = RandomState::new().build_hasher();
    h.write_u8(42);
    (h.finish() & 0xffff) as u16
}

/// 数据目录：`%LOCALAPPDATA%\NotesBook`
///
/// `NOTESBOOK_DATA_DIR` 可以整体覆盖这个位置，只给自动化测试用。
/// 为什么必须有这个开关：端到端脚本启动前会清空数据目录以保证用例从干净状态开始。
/// 没有覆盖能力时，那个「清空」删的是真实用户的便笺 —— README 还教人直接
/// `node .shots/e2e.mjs`，等于给了个一键删数据的命令。
///
/// 用环境变量而不是 cfg(test)：端到端跑的是真实 exe，不是测试构建。
pub fn data_dir() -> AppResult<PathBuf> {
    if let Ok(dir) = std::env::var("NOTESBOOK_DATA_DIR") {
        if !dir.trim().is_empty() {
            return Ok(PathBuf::from(dir));
        }
    }
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("APPDATA").map(PathBuf::from))
        .map_err(|_| AppError::Io("无法定位 LOCALAPPDATA 目录".into()))?;
    Ok(base.join("NotesBook"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_db() -> Db {
        let p = std::env::temp_dir().join(format!("nb-test-{}.db", new_id()));
        Db::open(&p).unwrap()
    }

    /* ---------- 导出 ---------- */
    //
    // 这个函数长期零测试覆盖（grep 在测试区没有任何命中）。它不难，
    // 但错误方式是「静默丢数据」：同名 + 同一时间戳 → 后写的覆盖前一条，
    // 用户以为备份成功了，其实少了一条。所以这几条断的是文件名唯一性。

    fn tmp_dir() -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("nb-export-{}", new_id()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn export_writes_one_file_per_note() {
        let mut db = tmp_db();
        db.create("第一条", None, false).unwrap();
        db.create("第二条", None, false).unwrap();

        let dir = tmp_dir();
        let n = db.export_all_markdown(&dir).unwrap();
        assert_eq!(n, 2);
        let files: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".md"))
            .collect();
        assert_eq!(files.len(), 2, "两条便笺应对应两个文件");
    }

    #[test]
    fn export_does_not_overwrite_same_title_in_same_minute() {
        let mut db = tmp_db();
        // 两条同名便笺，创建后立刻导出 —— 秒级时间戳都可能相同，
        // 这是最坏情况：必须靠序号后缀区分，而不是互相覆盖。
        db.create("重名标题", None, false).unwrap();
        db.create("重名标题", None, false).unwrap();

        let dir = tmp_dir();
        let n = db.export_all_markdown(&dir).unwrap();
        assert_eq!(n, 2);

        let count = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".md"))
            .count();
        assert_eq!(count, 2, "同名便笺必须落成两个文件，而不是覆盖成一个");
    }

    #[test]
    fn export_twice_into_same_dir_keeps_both_rounds() {
        let mut db = tmp_db();
        db.create("会重复导出的", None, false).unwrap();

        let dir = tmp_dir();
        db.export_all_markdown(&dir).unwrap();
        // 第二次导到同一目录：不能把第一次的文件覆盖掉
        db.export_all_markdown(&dir).unwrap();

        let count = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".md"))
            .count();
        assert_eq!(count, 2, "重复导出到同一目录应保留两轮文件");
    }

    #[test]
    fn export_sanitizes_illegal_filename_chars() {
        let mut db = tmp_db();
        // Windows 下这些字符不能进文件名，必须被替换而不是让写入失败
        db.create("a/b\\c:d*e?f\"g<h>i|j", None, false).unwrap();

        let dir = tmp_dir();
        assert_eq!(db.export_all_markdown(&dir).unwrap(), 1);
        let files: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(files.len(), 1);
        let name = &files[0];
        for bad in ['/', '\\', ':', '*', '?', '"', '<', '>', '|'] {
            assert!(!name.contains(bad), "文件名不该含非法字符 {bad}：{name}");
        }
    }

    /// 直接数某条便笺的版本行数。
    ///
    /// 版本链（versions/restore_version/prune_versions）在 v0.7.1 已整条删除，
    /// 但 `versions` **表**和存量数据保留着。剩下这几条断言关心的是
    /// 「表被清空了没有」（purge、迁移、空正文不落盘），所以直接查表，
    /// 不为了测试再把那个已死的方法加回来。
    fn version_rows(db: &Db, note_id: &str) -> i64 {
        db.conn
            .query_row(
                "SELECT COUNT(*) FROM versions WHERE note_id = ?1",
                params![note_id],
                |r| r.get(0),
            )
            .unwrap()
    }

    #[test]
    fn create_and_list() {
        let mut db = tmp_db();
        db.create("第一条便笺", None, false).unwrap();
        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "第一条便笺");
    }

    #[test]
    fn empty_content_not_saved() {
        let mut db = tmp_db();
        assert!(db.create("   ", None, false).is_err());
    }

    /// 「新建一条」/ Ctrl+N 走的就是这条路径：用户要一张白纸，
    /// 先有记录才能写。`empty_content_not_saved` 只测了 `false` 分支，
    /// 而真正出过事的是 `true` 分支 —— 曾经根本没有这个参数，
    /// 一律拒绝空内容，导致新建按钮和快捷键从上线起就是坏的。
    #[test]
    fn empty_content_allowed_when_asked() {
        let mut db = tmp_db();
        let n = db.create("", None, true).unwrap();
        assert_eq!(n.content, "");
        assert_eq!(db.list("", None, false).unwrap().len(), 1);
        // 空白字符同理 —— 不是「看起来空」，是真的要留白
        assert!(db.create("   \n\t ", None, true).is_ok());
    }

    /// 清空正文后停顿、再继续输入不能被当成删除：这是编辑中的常见动作。
    #[test]
    fn clearing_content_keeps_note_active_and_editable() {
        let mut db = tmp_db();
        let n = db.create("原文", None, false).unwrap();

        assert!(db.save(&n.id, "").unwrap());
        let emptied = db.get(&n.id).unwrap().unwrap();
        assert_eq!(emptied.content, "");
        assert!(emptied.deleted_at.is_none(), "清空正文不能自动进回收站");
        assert_eq!(db.list("", None, false).unwrap().len(), 1);

        assert!(db.save(&n.id, "重写后的字").unwrap());
        let rewritten = db.get(&n.id).unwrap().unwrap();
        assert_eq!(rewritten.content, "重写后的字");
        assert!(rewritten.deleted_at.is_none());
    }

    /// 回收站里的旧行不能从过期界面/旧窗口继续写进来。
    #[test]
    fn save_rejects_note_in_trash() {
        let mut db = tmp_db();
        let n = db.create("原文", None, false).unwrap();
        db.trash(&n.id).unwrap();

        assert!(db.save(&n.id, "不能写").is_err());
        assert_eq!(db.get(&n.id).unwrap().unwrap().content, "原文");
    }

    /// 保存不再产生历史版本。
    ///
    /// 这条钉的是「删干净了没有」：v0.6.0 移除了历史面板，但 save 仍在
    /// 每次落盘前双写一份永远没人读的副本。现在保存任意多次，版本表
    /// 必须一条都不新增 —— 否则这次减法就只是把界面藏起来。
    #[test]
    fn save_writes_no_version() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();
        for i in 2..=6 {
            db.save(&n.id, &format!("v{i}")).unwrap();
        }
        assert!(
            version_rows(&db, &n.id) == 0,
            "保存不该再写历史版本"
        );
    }

    /// 分层裁剪：近期密、远期疏。
    ///
    /// 直接用精确时间戳造数据，而不是靠保存动作：后者会把**所有**版本
    /// 一起往前推，得到的分布并不均匀，断言"跨度至少多少"会变成测
    /// 测试桩本身的行为。这里要验的是剪裁规则，时间轴就得是可控的。

    #[test]
    fn trash_and_restore() {
        let mut db = tmp_db();
        let n = db.create("要删的", None, false).unwrap();
        db.trash(&n.id).unwrap();
        assert_eq!(db.list("", None, false).unwrap().len(), 0);
        assert_eq!(db.list("", None, true).unwrap().len(), 1);
        db.restore(&n.id).unwrap();
        assert_eq!(db.list("", None, false).unwrap().len(), 1);
    }

    #[test]
    fn trashed_note_rejects_color_and_pin_changes() {
        let mut db = tmp_db();
        let n = db.create("要删的", None, false).unwrap();
        db.trash(&n.id).unwrap();
        assert!(db.set_color(&n.id, Some("blue")).is_err(), "回收站里的便笺不能被单条改色");
        assert!(db.toggle_pin(&n.id).is_err(), "回收站里的便笺不能被置顶");
        let got = db.get(&n.id).unwrap().unwrap();
        assert_eq!(got.color, None);
        assert!(!got.pinned);
    }

    #[test]
    fn trash_many_is_all_or_nothing_and_skips_unknown() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        let c = db.create("C", None, false).unwrap();

        // 混一个不存在的 id：不该让整批失败，只是它不算数
        let ids = vec![a.id.clone(), b.id.clone(), "nope-not-exist".to_string()];
        let moved = db.trash_many(&ids).unwrap();
        assert_eq!(moved, 2, "只应移动真实存在的两条");
        assert_eq!(db.list("", None, false).unwrap().len(), 1, "剩下 C");
        assert_eq!(db.list("", None, true).unwrap().len(), 2, "两条进了回收站");
        assert!(db.get(&c.id).unwrap().is_some());
    }

    /// 已经在回收站里的条目不应被再次「移动」——
    /// 重复处理会刷新 deleted_at，把 30 天保留期无限续上。
    #[test]
    fn trash_many_does_not_refresh_existing_trash() {
        let mut db = tmp_db();
        let n = db.create("已删过", None, false).unwrap();
        db.trash(&n.id).unwrap();

        let first_deleted_at: i64 = db
            .conn
            .query_row("SELECT deleted_at FROM notes WHERE id = ?1", params![n.id], |r| r.get(0))
            .unwrap();

        std::thread::sleep(std::time::Duration::from_millis(12));
        let moved = db.trash_many(std::slice::from_ref(&n.id)).unwrap();
        assert_eq!(moved, 0, "已在回收站的应被 WHERE 条件排除");

        let after: i64 = db
            .conn
            .query_row("SELECT deleted_at FROM notes WHERE id = ?1", params![n.id], |r| r.get(0))
            .unwrap();
        assert_eq!(after, first_deleted_at, "删除时间不能被刷新");
    }

    #[test]
    fn set_color_many_only_touches_live_notes() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        let dead = db.create("已删", None, false).unwrap();
        db.trash(&dead.id).unwrap();

        let n = db
            .set_color_many(&[a.id.clone(), b.id.clone(), dead.id.clone()], Some("blue"))
            .unwrap();
        assert_eq!(n, 2, "回收站里的不参与改色");

        assert_eq!(db.get(&a.id).unwrap().unwrap().color.as_deref(), Some("blue"));
        assert_eq!(db.get(&b.id).unwrap().unwrap().color.as_deref(), Some("blue"));
        assert_eq!(db.get(&dead.id).unwrap().unwrap().color, None, "已删除的保持原样");
    }

    #[test]
    fn set_color_many_can_clear_color() {
        let mut db = tmp_db();
        let a = db.create("A", Some("pink"), false).unwrap();
        let n = db.set_color_many(std::slice::from_ref(&a.id), None).unwrap();
        assert_eq!(n, 1);
        assert_eq!(db.get(&a.id).unwrap().unwrap().color, None, "传 None 表示清空颜色");
    }

    /// 改色**不能**动 `updated_at`。
    ///
    /// 列表按 `updated_at DESC` 排序。若改色刷新时间，用户「给便笺做个标记」
    /// 会让它跳到列表最前面，等于把「最近编辑过什么」这条信息冲掉。
    /// 这个 bug 不报错、不崩溃，只是列表顺序莫名其妙地变了。
    #[test]
    fn setting_color_keeps_updated_at() {
        let mut db = tmp_db();
        let a = db.create("不该跳位的", None, false).unwrap();
        // 手动把时间推早，制造一个明显可比的基准
        let old = a.updated_at - 60_000;
        db.conn
            .execute("UPDATE notes SET updated_at = ?1 WHERE id = ?2", params![old, a.id])
            .unwrap();

        db.set_color(&a.id, Some("blue")).unwrap();
        assert_eq!(
            db.get(&a.id).unwrap().unwrap().updated_at,
            old,
            "单条改色不该刷新 updated_at"
        );

        db.set_color_many(std::slice::from_ref(&a.id), Some("pink")).unwrap();
        assert_eq!(
            db.get(&a.id).unwrap().unwrap().updated_at,
            old,
            "批量改色不该刷新 updated_at"
        );
    }

    #[test]
    fn trash_many_empty_input_is_noop() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        assert_eq!(db.trash_many(&[]).unwrap(), 0);
        assert_eq!(db.set_color_many(&[], Some("blue")).unwrap(), 0);
        assert!(db.get(&a.id).unwrap().is_some(), "空列表不该动任何数据");
    }

    #[test]
    fn purge_removes_versions() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();
        db.save(&n.id, "v2").unwrap();
        db.purge(&n.id).unwrap();
        assert!(version_rows(&db, &n.id) == 0);
        assert!(db.get(&n.id).unwrap().is_none());
    }

    /// 回收站 30 天自动清理。
    ///
    /// 这个函数原本是**死代码** —— 写好了、注释也写着「启动时调一次」，
    /// 但 `Db::open()` 里没有调用，全仓也搜不到第二个引用。
    /// 结果回收站只增不减，而 PRD 承诺的「30 天保留」是空话。
    ///
    /// 直接改 deleted_at 到 31 天前，避免测试里等时间。
    #[test]
    fn cleanup_trash_purges_older_than_30_days() {
        let mut db = tmp_db();

        let old = db.create("31 天前删的", None, false).unwrap();
        db.trash(&old.id).unwrap();
        // 31 天前
        let old_ts = Utc::now().timestamp_millis() - 31 * 86_400_000;
        db.conn
            .execute(
                "UPDATE notes SET deleted_at = ?1 WHERE id = ?2",
                params![old_ts, old.id],
            )
            .unwrap();

        let recent = db.create("刚删的", None, false).unwrap();
        db.trash(&recent.id).unwrap();

        let alive = db.create("还在的", None, false).unwrap();

        let removed = db.cleanup_trash().unwrap();
        assert_eq!(removed, 1, "只该清掉那条 31 天前的");

        // 过期的那条连历史版本一起没了
        assert!(db.get(&old.id).unwrap().is_none());
        assert!(version_rows(&db, &old.id) == 0);

        // 刚删的仍在回收站，可以恢复
        assert!(db.get(&recent.id).unwrap().is_some());
        assert_eq!(db.list("", None, true).unwrap().len(), 1);

        // 正常便笺不受影响
        assert!(db.get(&alive.id).unwrap().is_some());
    }

    /// **这条才是真正能抓住「忘记调用」的测试。**
    ///
    /// 上面那条直接调 `cleanup_trash()`，只能证明函数本身正确 ——
    /// 把 `Db::open()` 里那行注释掉，它照样绿。实测确认过：反向验证时
    /// 前一条不掉红，正是因为它绕过了「有没有被调用」这个关键环节。
    ///
    /// 所以这里必须走 `open()`：写库 → 关闭 → 把 deleted_at 改成 31 天前
    /// → 重新 `open()` → 断言那条已被清掉。忘接调用，这条立刻红。
    #[test]
    fn open_runs_cleanup_trash() {
        let p = std::env::temp_dir().join(format!("nb-test-cleanup-{}.db", new_id()));

        // 第一次打开：造一条已删除的便笺
        let id = {
            let mut db = Db::open(&p).unwrap();
            let n = db.create("会被清掉的", None, false).unwrap();
            db.trash(&n.id).unwrap();
            n.id
        };

        // 直接改磁盘上的 deleted_at 到 31 天前（绕过 API，免得要等一个月）
        {
            let conn = rusqlite::Connection::open(&p).unwrap();
            let ts = Utc::now().timestamp_millis() - 31 * 86_400_000;
            conn.execute(
                "UPDATE notes SET deleted_at = ?1 WHERE id = ?2",
                params![ts, id],
            )
            .unwrap();
        }

        // 第二次打开：open() 内部应当已经跑过 cleanup
        let db = Db::open(&p).unwrap();
        assert!(
            db.get(&id).unwrap().is_none(),
            "Db::open 没有执行 cleanup_trash —— 回收站的 30 天保留是空话"
        );
    }

    /// 清理失败不能挡住启动。这里用一个只读的库模拟「删不掉」，
    /// 确认 `open_default` 那条路径不会因为 cleanup 出错而 panic。
    ///
    /// 直接测 `cleanup_trash` 在只读库上返回 Err 即可 —— `Db::open` 里
    /// 用的是 `let _ =`，只要有 Err 就被吞掉。
    #[test]
    fn cleanup_trash_error_is_tolerated_not_fatal() {
        let mut db = tmp_db();
        let n = db.create("删掉的", None, false).unwrap();
        db.trash(&n.id).unwrap();
        let old_ts = Utc::now().timestamp_millis() - 31 * 86_400_000;
        db.conn
            .execute(
                "UPDATE notes SET deleted_at = ?1 WHERE id = ?2",
                params![old_ts, n.id],
            )
            .unwrap();

        // 只读连接上的 DELETE 会失败
        db.conn.pragma_update(None, "query_only", true).unwrap();
        let r = db.cleanup_trash();
        assert!(r.is_err(), "只读库上清理应当报错");

        // 关键断言：报错之后库仍然可用，数据没有被半途改坏
        db.conn.pragma_update(None, "query_only", false).unwrap();
        assert!(db.get(&n.id).unwrap().is_some(), "失败时不该删掉任何东西");
    }

    #[test]
    fn search_hits_body_not_only_title() {
        let mut db = tmp_db();
        db.create("标题在这里\n正文提到金桥路 825 号", None, false).unwrap();
        let hit = db.list("金桥", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert!(hit[0].snippet.as_ref().unwrap().contains("金桥"));
    }

    #[test]
    fn search_is_case_insensitive() {
        let mut db = tmp_db();
        db.create("ABC 测试", None, false).unwrap();
        assert_eq!(db.list("abc", None, false).unwrap().len(), 1);
    }

    /* ---------- LIKE 通配符转义 ---------- */
    //
    // 这三条守的是同一个 bug：escape_like() 会把 `_` 与 `%` 改写成带反斜杠的
    // 形式，而 SQL 若没有 ESCAPE 声明，SQLite 不认这个反斜杠 —— 于是用户
    // 搜自己写的下划线/百分号内容，一条都搜不到。
    //
    // 之前只测了普通中文与大小写，恰好绕过了这条路径：中文不触发转义。

    #[test]
    fn search_finds_literal_underscore() {
        let mut db = tmp_db();
        db.create("字段 user_id 与 snake_case", None, false).unwrap();
        db.create("别的便笺", None, false).unwrap();

        let hit = db.list("user_id", None, false).unwrap();
        assert_eq!(hit.len(), 1, "下划线是普通字符，应当能搜到");

        // 下划线不能当通配符用：`user_id` 不该命中 `userXid`
        db.create("userXid", None, false).unwrap();
        assert_eq!(db.list("user_id", None, false).unwrap().len(), 1);
    }

    #[test]
    fn search_finds_literal_percent() {
        let mut db = tmp_db();
        db.create("完成度 100% 了", None, false).unwrap();
        db.create("另一条", None, false).unwrap();

        let hit = db.list("100%", None, false).unwrap();
        assert_eq!(hit.len(), 1, "百分号是普通字符，应当能搜到");
    }

    #[test]
    fn search_treats_wildcards_as_literal() {
        let mut db = tmp_db();
        db.create("正常内容", None, false).unwrap();
        db.create("带 % 号", None, false).unwrap();

        // 单搜 `%`：只该命中真的含有 `%` 的那条，而不是全部。
        // 这正是 escape_like() 存在的理由 —— 少了 ESCAPE 它反而变成「命中 0 条」，
        // 两种错法都离谱，所以两条都要断言。
        let hit = db.list("%", None, false).unwrap();
        assert_eq!(hit.len(), 1, "单个 % 不应被当成通配符命中全部");
        assert!(hit[0].title.contains('%') || hit[0].snippet.as_deref().is_some_and(|s| s.contains('%')));

        let underscore = db.list("_", None, false).unwrap();
        assert_eq!(underscore.len(), 0, "没有任何正文含下划线时不该有命中");
    }

    #[test]
    fn search_finds_literal_backslash() {
        let mut db = tmp_db();
        // 反斜杠是 ESCAPE 字符本身，最容易被转义逻辑吃掉
        db.create(r"路径 C:\Users\demo", None, false).unwrap();

        let hit = db.list(r"C:\Users", None, false).unwrap();
        assert_eq!(hit.len(), 1, "反斜杠应当能按字面搜到");
    }

    #[test]
    fn pinned_sorts_first() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        db.create("B", None, false).unwrap();
        db.toggle_pin(&a.id).unwrap();
        let list = db.list("", None, false).unwrap();
        assert_eq!(list[0].title, "A");
    }

    /* ---------- 手动拖动排序 ---------- */

    fn titles(db: &Db) -> Vec<String> {
        db.list("", None, false)
            .unwrap()
            .into_iter()
            .map(|n| n.title)
            .collect()
    }

    /// 拖动后顺序必须按用户眼睛看到的结果落库。
    #[test]
    fn reorder_persists_user_order() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        let c = db.create("C", None, false).unwrap();
        // 建完之后 updated_at 相同，用显式赋值把初始顺序固定成 A B C
        db.reorder(&[a.id.clone(), b.id.clone(), c.id.clone()]).unwrap();
        assert_eq!(titles(&db), vec!["A", "B", "C"]);

        // 把 C 拖到最前
        db.reorder(&[c.id.clone(), a.id.clone(), b.id.clone()]).unwrap();
        assert_eq!(titles(&db), vec!["C", "A", "B"]);

        // 再拖回去，验证可以反复改而不会累积错位
        db.reorder(&[a.id.clone(), b.id.clone(), c.id.clone()]).unwrap();
        assert_eq!(titles(&db), vec!["A", "B", "C"]);
    }

    /// 手动顺序必须压过「刚写过字就跳到最前」。
    ///
    /// 这是拖动排序最容易翻车的地方：用户排好了顺序，然后改了其中一条的
    /// 内容，如果 `updated_at DESC` 还排在 `sort_order` 前面，那条会立刻
    /// 跳到列表顶部，用户会认为"拖动没生效"。
    #[test]
    fn reorder_survives_content_edit() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        db.reorder(&[a.id.clone(), b.id.clone()]).unwrap();
        assert_eq!(titles(&db), vec!["A", "B"]);

        // 改 B 的内容：updated_at 变新，但顺序不该变
        db.save(&b.id, "B 改过了").unwrap();
        assert_eq!(
            titles(&db),
            vec!["A", "B 改过了"],
            "编辑正文后手动顺序被 updated_at 推翻了"
        );
    }

    /// 筛选态下拖动：只重排看得见的那几条，没显示出来的保持原位。
    ///
    /// 反面做法是「把 visible 里的条目重新编号 0..n」—— 那些序号会和
    /// 未显示条目撞车，退出筛选后整张列表乱掉。
    #[test]
    fn reorder_under_filter_keeps_hidden_notes_in_place() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        let c = db.create("C", None, false).unwrap();
        db.reorder(&[a.id.clone(), b.id.clone(), c.id.clone()]).unwrap();

        // 模拟"只看 B 和 C"（颜色筛选后列表里只有这两条），把 C 拖到 B 前
        db.reorder(&[c.id.clone(), b.id.clone()]).unwrap();

        // A 应仍在第一位，B/C 交换
        assert_eq!(titles(&db), vec!["A", "C", "B"]);
    }

    /// 置顶项不会被拖动顺序顶到普通项下面。
    #[test]
    fn reorder_never_breaks_pinned_group() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        db.toggle_pin(&a.id).unwrap();
        db.reorder(&[b.id.clone(), a.id.clone()]).unwrap();
        // 即便传进来的顺序把 B 放前面，置顶的 A 仍要在最上
        assert_eq!(titles(&db), vec!["A", "B"]);
    }

    /// 排序过的列表里新建便笺，要出现在最前面（而不是掉到最下面）。
    ///
    /// 新条目若不写 sort_order 就是 NULL，而 NULL 排在所有具体序号之后 ——
    /// 表现就是"按了 Ctrl+N，新便笺跑到列表底部去了"。
    #[test]
    fn new_note_goes_to_top_after_reorder() {
        let mut db = tmp_db();
        let a = db.create("A", None, false).unwrap();
        let b = db.create("B", None, false).unwrap();
        db.reorder(&[a.id.clone(), b.id.clone()]).unwrap();

        db.create("新的", None, true).unwrap();
        assert_eq!(titles(&db)[0], "新的");
    }

    /* ---------- 空白草稿清理 ---------- */

    /// 没写过一个字的空白便笺要被清掉，有内容的不能碰。
    #[test]
    fn drop_empty_drafts_removes_only_blank_ones() {
        let mut db = tmp_db();
        db.create("", None, true).unwrap();
        db.create("   \n\t ", None, true).unwrap();
        db.create("有内容", None, false).unwrap();

        let n = db.drop_empty_drafts(None).unwrap();
        assert_eq!(n, 2);
        assert_eq!(titles(&db), vec!["有内容"]);
    }

    /// 正在编辑的那条必须豁免。
    ///
    /// 不豁免的话，「新建 → 列表刷新」会立刻把新便笺自己删掉：
    /// 用户看到的是一张还没开始写就消失的白纸。
    #[test]
    fn drop_empty_drafts_keeps_current() {
        let mut db = tmp_db();
        let blank = db.create("", None, true).unwrap();
        db.create("", None, true).unwrap();

        let n = db.drop_empty_drafts(Some(&blank.id)).unwrap();
        assert_eq!(n, 1);
        // 留下来的那条是空白，所以标题就是空串（"未命名"是前端的兜底文案，
        // 后端只负责如实返回 extract_title 的结果）
        assert_eq!(titles(&db), vec![""]);
    }

    /// 空白草稿是彻底删除，不该进回收站（它们从没承载过内容）。
    #[test]
    fn dropped_drafts_do_not_enter_trash() {
        let mut db = tmp_db();
        let n = db.create("", None, true).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();
        db.drop_empty_drafts(None).unwrap();
        assert!(
            db.list("", None, true).unwrap().is_empty(),
            "空白草稿不该出现在回收站里"
        );
        assert!(
            db.list_stickers().unwrap().is_empty(),
            "空白草稿清掉时贴纸记录也要一起清，不能继续占配额"
        );
    }

    /// 老库升级：v1 的 notes 表没有 sort_order，打开后要自动补上，
    /// 且已有便笺的顺序不变。
    #[test]
    fn migrate_adds_sort_order_without_disturbing_order() {
        let p = std::env::temp_dir().join(format!("nb-migrate-{}.db", new_id()));
        {
            // 手工造一个 v1 表结构
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE notes (
                     id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', color TEXT,
                     pinned INTEGER NOT NULL DEFAULT 0, remind_at INTEGER,
                     remind_state TEXT NOT NULL DEFAULT 'none',
                     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
                 );
                 CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL,
                     content TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES('schema_version', '1');
                 INSERT INTO notes(id, content, pinned, remind_state, created_at, updated_at)
                     VALUES('old1', '老便笺一', 0, 'none', 1, 1),
                           ('old2', '老便笺二', 0, 'none', 2, 2);",
            )
            .unwrap();
        }

        let db = Db::open(&p).unwrap();
        assert_eq!(titles(&db), vec!["老便笺二", "老便笺一"], "升级后顺序变了");
        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION.to_string(), "schema_version 没跟着升上去");
        let _ = fs::remove_file(&p);
    }

    /// v1 老库的「全量数据」升级：不止便笺，回收站、提醒、历史版本、设置都要活下来。
    ///
    /// 上面那条 v1 测试只放了两条正常便笺，验的是「顺序不变」。而真实老用户的
    /// 库里还有：进过回收站的、设过提醒的、有历史版本的、改过主题的。迁移里
    /// 写错一句 DDL 就可能把它们一起清掉，而**丢数据不会报错** —— 用户下次
    /// 打开只会看到「列表少了一半」，没有任何提示。
    ///
    /// 这也是升级路径唯一的真实保险：测试里的库都是新建的，只有从这里开始
    /// 才是「一份别人的库」。
    #[test]
    fn migrate_v1_full_library_survives() {
        let p = std::env::temp_dir().join(format!("nb-mig-full-{}.db", new_id()));
        let now = Utc::now().timestamp_millis();
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(&format!(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE notes (
                     id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', color TEXT,
                     pinned INTEGER NOT NULL DEFAULT 0, remind_at INTEGER,
                     remind_state TEXT NOT NULL DEFAULT 'none',
                     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
                 );
                 CREATE TABLE versions (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL,
                     content TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES('schema_version', '1');

                 INSERT INTO notes(id, content, color, pinned, remind_at, remind_state,
                                   created_at, updated_at, deleted_at) VALUES
                     ('n-normal', '普通便笺的正文', 'yellow', 0, NULL, 'none', 100, {now}, NULL),
                     ('n-pinned', '被置顶的那条', NULL, 1, NULL, 'none', 200, {now}, NULL),
                     ('n-trash',  '已经删掉的那条', NULL, 0, NULL, 'none', 300, {now}, {trash}),
                     ('n-remind', '要提醒的一条', NULL, 0, {due}, 'pending', 400, {now}, NULL);

                 INSERT INTO versions(note_id, content, created_at) VALUES
                     ('n-normal', '普通便笺的第一版', 100),
                     ('n-normal', '普通便笺的第二版', 200);

                 INSERT INTO settings(key, value) VALUES
                     ('app', '{{\"theme\":\"light\",\"fontSize\":\"large\",\"sidebarWidth\":300,\"usageStatsEnabled\":true}}');",
                now = now,
                due = now - 1_000,
                trash = now,
            ))
            .unwrap();
        }

        let db = Db::open(&p).unwrap();

        // 1) 版本号升到当前 —— 否则下次启动还会重跑一遍迁移
        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION.to_string(), "schema_version 没跟着升上去");

        // 2) 正常列表：3 条（回收站那条不算），置顶排最前
        let live = db.list("", None, false).unwrap();
        let ids: Vec<&str> = live.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(live.len(), 3, "正常便笺数量变了：{:?}", ids);
        assert_eq!(ids[0], "n-pinned", "置顶的那条没有排最前：{:?}", ids);
        assert!(!ids.contains(&"n-trash"), "回收站里的便笺混进了正常列表");
        let normal = live.iter().find(|n| n.id == "n-normal").expect("普通便笺丢了");
        assert_eq!(normal.title, "普通便笺的正文");
        assert_eq!(normal.color.as_deref(), Some("yellow"), "颜色标签丢了");

        // 3) 回收站还在，且能恢复
        let trash = db.list("", None, true).unwrap();
        assert_eq!(trash.len(), 1, "回收站内容丢了");
        assert_eq!(trash[0].id, "n-trash");
        assert!(trash[0].deleted_at.is_some(), "回收站里的 deleted_at 被清掉了");

        // 4) 老库里的 remind_at / remind_state 还留着（提醒功能已删，列不迁移）。
        //    关键在于这条数据不会让读取炸掉 —— 删功能不删列，就是为了这一天。
        let kept = live.iter().find(|n| n.id == "n-remind").expect("带旧提醒数据的便笺丢了");
        assert_eq!(kept.title, "要提醒的一条");

        // 5) 历史版本还在，条数不变
        assert_eq!(version_rows(&db, "n-normal"), 2, "历史版本被清掉了");

        // 6) 设置在：老 JSON 缺字段（fontFamily / globalShortcut / 首启引导标记），
        //    必须靠 serde default 兜住，而不是整份回落到默认值；
        //    同时它还带着 v0.7.0 已删的 usageStatsEnabled —— 未知字段被忽略，
        //    不能让整份解析失败（那会把主题、字号、侧栏宽一起悄悄重置）。
        let s = db.settings();
        assert_eq!(s.theme, "light", "主题被重置成默认值了");
        assert_eq!(s.font_size, "large");
        assert_eq!(s.sidebar_width, 300);
        assert!(!s.font_family.is_empty(), "老配置缺 fontFamily，应回落到默认字体而不是空串");

        // 7) 迁移完还能正常写：新增 + 保存 + 贴纸表可用
        let mut db = db;
        let fresh = db.create("迁移之后新写的一条", None, false).unwrap();
        db.save(&fresh.id, "迁移之后改过的正文").unwrap();
        assert_eq!(db.list("", None, false).unwrap().len(), 4);
        db.add_sticker(&fresh.id, Some(10), Some(20), 260, 300).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 1, "v1 库升级后贴纸表不可用");

        drop(db);
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn vacuum_backup_is_consistent_and_integrity_ok() {
        let mut db = tmp_db();
        db.create("备份前写入的一条", None, false).unwrap();
        let dest = std::env::temp_dir().join(format!("nb-test-{}.nbbackup", new_id()));
        let r = db.backup(&dest).unwrap();
        assert!(r.integrity_ok);
        assert_eq!(r.note_count, 1);
        assert!(dest.exists());
        let _ = fs::remove_file(dest);
    }

    #[test]
    fn temp_dir_guard_removes_directory_on_early_return() {
        // 备份/恢复里任何 `?` 提前返回都不再手工 cleanup；靠 guard 的 Drop 兜底。
        let path = {
            let guard = TempDirGuard::new("nb-guard-test").unwrap();
            let p = guard.path().to_path_buf();
            fs::write(p.join("junk.db"), b"partial").unwrap();
            assert!(p.exists());
            p
        };
        assert!(!path.exists(), "RAII guard 必须在提前返回时清理临时目录");
    }

    #[test]
    fn backup_atomically_replaces_existing_dest_and_leaves_no_temp_files() {
        let mut db = tmp_db();
        db.create("新备份里的便笺", None, false).unwrap();
        let dir = tmp_dir();
        let dest = dir.join("manual.nbbackup");
        fs::write(&dest, b"old backup content").unwrap();

        let r = db.backup(&dest).unwrap();
        assert!(r.integrity_ok);
        assert!(dest.exists());
        // 替换后必须是完整可读的新 zip，而不是残留的旧文件或半个文件
        let f = fs::File::open(&dest).unwrap();
        let mut z = zip::ZipArchive::new(f).unwrap();
        assert!(z.by_name("manifest.json").is_ok());
        assert!(z.by_name("notes.db").is_ok());
        // 同目录临时文件必须已被 rename 或清理，不能留在用户的备份目录里
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec!["manual.nbbackup".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_backup_keeps_old_dest_and_cleans_temp_file() {
        let mut db = tmp_db();
        db.create("要备份的", None, false).unwrap();
        let dir = tmp_dir();
        // 用同名的已存在目录让最后的 rename 失败：临时文件已经写完，
        // 正好验证失败路径保留旧 dest、且同目录不留 .tmp。
        let dest = dir.join("blocked.nbbackup");
        fs::create_dir_all(dest.join("marker")).unwrap();

        assert!(db.backup(&dest).is_err(), "dest 被占用时备份应报错");
        assert!(dest.join("marker").exists(), "失败时不能破坏旧 dest");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec!["blocked.nbbackup".to_string()], "失败后不能留下同目录临时文件");
        let _ = fs::remove_dir_all(&dir);
    }

    fn restore_temp_dirs() -> std::collections::BTreeSet<String> {
        fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().is_dir())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with("notesbook-rs-"))
            .collect()
    }

    fn write_backup_zip(path: &Path, entries: &[(&str, &[u8])]) {
        use std::io::Write;
        let f = fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let opts: zip::write::FileOptions<'_, '_, ()> = zip::write::FileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            z.start_file(*name, opts).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
    }

    /// zip crate 的写入器会拒绝重复文件名；手工拼一个 stored（不压缩）zip，
    /// 专门覆盖「归档里出现两个同名条目」这一读取侧攻击面。
    fn write_duplicate_backup_zip(path: &Path, entries: &[(&str, &[u8])]) {
        fn u16le(out: &mut Vec<u8>, v: u16) {
            out.extend_from_slice(&v.to_le_bytes());
        }
        fn u32le(out: &mut Vec<u8>, v: u32) {
            out.extend_from_slice(&v.to_le_bytes());
        }
        let mut local = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let offset = local.len() as u32;
            let name_bytes = name.as_bytes();
            let size = data.len() as u32;
            u32le(&mut local, 0x0403_4b50);
            u16le(&mut local, 20);
            u16le(&mut local, 0); // flags
            u16le(&mut local, 0); // stored
            u16le(&mut local, 0); // time
            u16le(&mut local, 0); // date
            u32le(&mut local, 0); // crc（本用例会在读取内容前因重复条目被拒）
            u32le(&mut local, size);
            u32le(&mut local, size);
            u16le(&mut local, name_bytes.len() as u16);
            u16le(&mut local, 0);
            local.extend_from_slice(name_bytes);
            local.extend_from_slice(data);

            u32le(&mut central, 0x0201_4b50);
            u16le(&mut central, 20); // version made by
            u16le(&mut central, 20); // version needed
            u16le(&mut central, 0); // flags
            u16le(&mut central, 0); // stored
            u16le(&mut central, 0); // time
            u16le(&mut central, 0); // date
            u32le(&mut central, 0); // crc
            u32le(&mut central, size);
            u32le(&mut central, size);
            u16le(&mut central, name_bytes.len() as u16);
            u16le(&mut central, 0); // extra
            u16le(&mut central, 0); // comment
            u16le(&mut central, 0); // disk
            u16le(&mut central, 0); // internal attrs
            u32le(&mut central, 0); // external attrs
            u32le(&mut central, offset);
            central.extend_from_slice(name_bytes);
        }
        let central_offset = local.len() as u32;
        let central_size = central.len() as u32;
        local.extend_from_slice(&central);
        u32le(&mut local, 0x0605_4b50);
        u16le(&mut local, 0);
        u16le(&mut local, 0);
        u16le(&mut local, entries.len() as u16);
        u16le(&mut local, entries.len() as u16);
        u32le(&mut local, central_size);
        u32le(&mut local, central_offset);
        u16le(&mut local, 0);
        fs::write(path, &local).unwrap();
    }

    fn bad_backup_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("nb-restore-{tag}-{}.nbbackup", new_id()))
    }

    #[test]
    fn restore_backup_rejects_extra_entries_and_path_traversal() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        db.create("现有数据", None, false).unwrap();
        let before_tmp = restore_temp_dirs();

        let extra = bad_backup_path("extra");
        write_backup_zip(
            &extra,
            &[
                ("manifest.json", b"{}"),
                ("notes.db", b"not a database"),
                ("evil.txt", b"extra"),
            ],
        );
        let err = db.restore_backup(&extra).unwrap_err().to_string();
        assert!(err.contains("不允许"), "额外条目应被拒绝：{err}");
        assert!(err.contains("evil.txt"), "错误里应指出非法条目：{err}");
        assert_eq!(db.list("", None, false).unwrap().len(), 1, "拒绝后现有数据不变");

        let traversal = bad_backup_path("traversal");
        write_backup_zip(
            &traversal,
            &[("manifest.json", b"{}"), ("../notes.db", b"not a database")],
        );
        let err = db.restore_backup(&traversal).unwrap_err().to_string();
        assert!(err.contains("不允许"), "路径穿越条目应被拒绝：{err}");
        assert!(err.contains("../notes.db"), "错误里应指出非法条目：{err}");

        assert_eq!(restore_temp_dirs(), before_tmp, "拒绝后不能留下解包临时目录");
        let _ = fs::remove_file(&extra);
        let _ = fs::remove_file(&traversal);
    }

    #[test]
    fn restore_backup_rejects_duplicate_and_excessive_entries() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        db.create("现有数据", None, false).unwrap();

        let dup = bad_backup_path("dup");
        write_duplicate_backup_zip(
            &dup,
            &[
                ("manifest.json", b"{}"),
                ("notes.db", b"first"),
                ("notes.db", b"second"),
            ],
        );
        let err = db.restore_backup(&dup).unwrap_err().to_string();
        assert!(err.contains("重复条目"), "重复条目应被拒绝：{err}");
        assert_eq!(db.list("", None, false).unwrap().len(), 1);

        let many = bad_backup_path("many");
        write_backup_zip(
            &many,
            &[
                ("manifest.json", b"{}"),
                ("notes.db", b""),
                ("m1", b""),
                ("m2", b""),
                ("m3", b""),
                ("m4", b""),
                ("m5", b""),
                ("m6", b""),
                ("m7", b""),
            ],
        );
        let err = db.restore_backup(&many).unwrap_err().to_string();
        assert!(err.contains("条目过多"), "超过条目数上限应被拒绝：{err}");
        let _ = fs::remove_file(&dup);
        let _ = fs::remove_file(&many);
    }

    #[test]
    fn restore_backup_rejects_zip_bomb_and_oversized_entries() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        db.create("现有数据", None, false).unwrap();

        // 512KiB 重复字节压缩后只有几百字节，压缩比远超上限，必须在解压前/流式早期拒绝。
        let bomb = bad_backup_path("bomb");
        let payload = vec![b'A'; 512 * 1024];
        write_backup_zip(
            &bomb,
            &[("manifest.json", b"{}"), ("notes.db", payload.as_slice())],
        );
        let err = db.restore_backup(&bomb).unwrap_err().to_string();
        assert!(err.contains("压缩比"), "高压缩比 zip bomb 应被拒绝：{err}");
        assert_eq!(db.list("", None, false).unwrap().len(), 1, "拒绝后现有数据不变");

        // 小阈值覆盖单文件、总字节与 manifest 上限；真实常量下测试不必造几百 MiB 文件。
        let limits = BackupLimits {
            max_entries: 8,
            max_manifest_bytes: 100,
            max_entry_bytes: 100,
            max_total_bytes: 150,
            max_ratio: 500,
            ratio_check_min_bytes: 64 * 1024,
        };
        let dir = tmp_dir();
        let dest = dir.join("out");
        fs::create_dir_all(&dest).unwrap();

        let over_entry = dir.join("over-entry.nbbackup");
        let big = vec![b'x'; 101];
        write_backup_zip(
            &over_entry,
            &[("manifest.json", b"{}"), ("notes.db", big.as_slice())],
        );
        let mut zipr = zip::ZipArchive::new(fs::File::open(&over_entry).unwrap()).unwrap();
        let err = extract_backup_archive(&mut zipr, &dest, &limits)
            .unwrap_err()
            .to_string();
        assert!(err.contains("过大") && err.contains("notes.db"), "{err}");

        let over_total = dir.join("over-total.nbbackup");
        let eighty = vec![b'y'; 80];
        write_backup_zip(
            &over_total,
            &[("manifest.json", eighty.as_slice()), ("notes.db", eighty.as_slice())],
        );
        let mut zipr = zip::ZipArchive::new(fs::File::open(&over_total).unwrap()).unwrap();
        let err = extract_backup_archive(&mut zipr, &dest, &limits)
            .unwrap_err()
            .to_string();
        assert!(err.contains("总大小") && err.contains("上限"), "{err}");

        let over_manifest = dir.join("over-manifest.nbbackup");
        let huge_manifest = vec![b'z'; 101];
        write_backup_zip(
            &over_manifest,
            &[("manifest.json", huge_manifest.as_slice()), ("notes.db", b"ok")],
        );
        let mut zipr = zip::ZipArchive::new(fs::File::open(&over_manifest).unwrap()).unwrap();
        let err = extract_backup_archive(&mut zipr, &dest, &limits)
            .unwrap_err()
            .to_string();
        assert!(err.contains("过大") && err.contains("manifest.json"), "{err}");

        let _ = fs::remove_file(&bomb);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_and_restore_roundtrip_still_works() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        let kept = db.create("备份里的便笺", Some("blue"), false).unwrap();
        let dir = tmp_dir();
        let dest = dir.join("roundtrip.nbbackup");
        let backup = db.backup(&dest).unwrap();
        assert!(backup.integrity_ok);

        db.create("备份后新增的便笺", None, false).unwrap();
        assert_eq!(db.list("", None, false).unwrap().len(), 2);

        let restored = db.restore_backup(&dest).unwrap();
        assert_eq!(restored.note_count, 1);
        assert_eq!(restored.source_count, 1);
        assert!(Path::new(&restored.auto_backup).exists(), "恢复前应先留自动备份");
        let notes = db.list("", None, false).unwrap();
        assert_eq!(notes.len(), 1, "恢复应把备份之后新增的便笺替换掉");
        assert_eq!(notes[0].id, kept.id);
        assert_eq!(notes[0].color.as_deref(), Some("blue"));
        let got = db.get(&kept.id).unwrap().unwrap();
        assert_eq!(got.content, "备份里的便笺");

        let _ = fs::remove_file(&restored.auto_backup);
        let _ = fs::remove_file(&dest);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_failure_cleans_temp_dir() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        db.create("现有数据", None, false).unwrap();

        // 合法 zip 但缺 manifest：解包已经发生，属于 restore 中途 `?` 提前返回
        // 的路径；RAII guard 必须把 %TEMP% 下的解包目录清掉。
        let src = std::env::temp_dir().join(format!("nb-restore-bad-{}.nbbackup", new_id()));
        {
            use std::io::Write;
            let f = fs::File::create(&src).unwrap();
            let mut z = zip::ZipWriter::new(f);
            let opts: zip::write::FileOptions<'_, '_, ()> = zip::write::FileOptions::default();
            z.start_file("notes.db", opts).unwrap();
            z.write_all(b"not a database").unwrap();
            z.finish().unwrap();
        }

        let before = restore_temp_dirs();
        assert!(db.restore_backup(&src).is_err(), "缺少 manifest 的备份必须被拒绝");
        let after = restore_temp_dirs();
        assert_eq!(after, before, "restore 中途失败不能把解包目录留在 %TEMP%");
        assert_eq!(db.list("", None, false).unwrap().len(), 1, "拒绝备份后现有数据不变");
        let _ = fs::remove_file(src);
    }

    #[test]
    fn wal_content_included_in_backup() {
        // 刚保存就备份，WAL 里还有未合并的写入；备份必须包含它
        let mut db = tmp_db();
        let n = db.create("初始", None, false).unwrap();
        db.save(&n.id, "刚刚保存的最新内容 XYZ").unwrap();
        let dest = std::env::temp_dir().join(format!("nb-test-{}.nbbackup", new_id()));
        db.backup(&dest).unwrap();

        // 解出 zip 里的 notes.db 校验内容
        let f = fs::File::open(&dest).unwrap();
        let mut z = zip::ZipArchive::new(f).unwrap();
        let mut entry = z.by_name("notes.db").unwrap();
        let out = std::env::temp_dir().join(format!("nb-restore-{}.db", new_id()));
        let mut w = fs::File::create(&out).unwrap();
        std::io::copy(&mut entry, &mut w).unwrap();
        drop(w);

        let db2 = Db::open(&out).unwrap();
        let got = db2.get(&n.id).unwrap().unwrap();
        assert!(got.content.contains("XYZ"), "备份丢失了最近写入：{}", got.content);
        let _ = fs::remove_file(dest);
        let _ = fs::remove_file(out);
    }

    /// 整库恢复不能把旧备份里的 GitHub 绑定和上次同步游标带回来：
    /// 本机的仓库绑定与凭据管理器里的 token 才是一套。
    #[test]
    fn restore_backup_keeps_device_local_sync_binding() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut db = tmp_db();
        db.create("备份里的便笺", None, false).unwrap();
        let mut old = db.sync_state();
        old.repo = Some(crate::model::RepoRef {
            owner: "old".into(), name: "old-repo".into(), default_branch: "main".into(),
        });
        old.last_commit = Some("oldcommit".into());
        old.last_sync_at = Some(111);
        db.save_sync_state(&old).unwrap();
        let dest = std::env::temp_dir().join(format!("nb-sync-restore-{}.nbbackup", new_id()));
        db.backup(&dest).unwrap();

        let mut current = db.sync_state();
        current.repo = Some(crate::model::RepoRef {
            owner: "me".into(), name: "current".into(), default_branch: "main".into(),
        });
        current.last_commit = Some("currentcommit".into());
        current.last_result = Some("ok".into());
        db.save_sync_state(&current).unwrap();

        db.restore_backup(&dest).unwrap();
        let got = db.sync_state();
        assert_eq!(got.repo.unwrap().name, "current", "恢复后不能改绑到备份里的旧仓库");
        assert!(got.last_commit.is_none(), "整库换过以后旧同步游标必须失效");
        assert!(got.last_sync_at.is_none());
        assert!(got.last_result.is_none());
        let _ = fs::remove_file(dest);
    }

    #[test]
    fn settings_fallback_on_bad_json() {
        let db = tmp_db();
        db.conn
            .execute(
                "INSERT OR REPLACE INTO settings(key, value) VALUES('app', 'not json')",
                [],
            )
            .unwrap();
        let s = db.settings();
        assert_eq!(s.theme, "system");
    }

    /* ---------- 数据目录覆盖 ----------
     *
     * 这几条测试改的是进程级环境变量，而 cargo test 默认多线程并行。
     * 两个测试同时 set_var 会互相踩，所以统一拿这把锁串行化。
     * 项目里其它测试不读 data_dir()，因此锁只需要覆盖这三条。
     */
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn data_dir_honors_env_override() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let target = std::env::temp_dir().join("nb-override-honored");
        std::env::set_var("NOTESBOOK_DATA_DIR", &target);
        let got = data_dir().unwrap();
        std::env::remove_var("NOTESBOOK_DATA_DIR");
        assert_eq!(got, target);
    }

    #[test]
    fn data_dir_ignores_blank_override() {
        // 空白值必须当作「没设」，否则会把数据写到当前目录下
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("NOTESBOOK_DATA_DIR", "   ");
        let got = data_dir().unwrap();
        std::env::remove_var("NOTESBOOK_DATA_DIR");
        assert!(got.ends_with("NotesBook"), "空白覆盖没有回退：{}", got.display());
    }

    #[test]
    fn open_default_writes_into_override_dir() {
        // 端到端脚本真正依赖的行为：exe 起来后数据库落在被覆盖的目录里
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("nb-override-{}", new_id()));
        std::env::set_var("NOTESBOOK_DATA_DIR", &dir);
        let result = (|| -> AppResult<()> {
            let mut db = Db::open_default()?;
            db.create("覆盖目录里的第一条", None, false)?;
            assert_eq!(db.db_path(), dir.join("notes.db"));
            assert!(dir.join("notes.db").exists());
            Ok(())
        })();
        std::env::remove_var("NOTESBOOK_DATA_DIR");
        let _ = fs::remove_dir_all(&dir);
        result.unwrap();
    }

    // ---------- 桌面贴纸窗 ----------

    #[test]
    fn sticker_geometry_roundtrip() {
        let mut db = tmp_db();
        let n = db.create("要贴到桌面的一条", None, false).unwrap();
        db.add_sticker(&n.id, Some(100), Some(200), 260, 300).unwrap();

        let rows = db.list_stickers().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].note_id, n.id);
        assert_eq!(rows[0].x, Some(100));
        assert_eq!(rows[0].width, 260);
        // 新贴出来的默认置顶
        assert!(rows[0].always_on_top);
        assert_eq!(rows[0].deleted_at, None);

        db.save_sticker_geometry(&n.id, 300, 400, 320, 380)
            .unwrap();
        let rows = db.list_stickers().unwrap();
        assert_eq!(rows[0].x, Some(300));
        assert_eq!(rows[0].y, Some(400));
        assert_eq!(rows[0].width, 320);
        assert_eq!(rows[0].height, 380);
    }

    /// 重复贴同一条便笺必须保留用户已调好的位置。
    ///
    /// `INSERT OR REPLACE` 会把它重置成默认值 —— 用户拖好的位置白丢了，
    /// 而且没有任何提示。这条断言就是钉住这个选择。
    #[test]
    fn add_sticker_is_idempotent_and_keeps_geometry() {
        let mut db = tmp_db();
        let n = db.create("重复贴的一条", None, false).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();
        db.save_sticker_geometry(&n.id, 500, 600, 280, 320)
            .unwrap();
        // 再贴一次
        db.add_sticker(&n.id, Some(1), Some(2), 260, 300).unwrap();

        let rows = db.list_stickers().unwrap();
        assert_eq!(rows.len(), 1, "一条便笺只能有一个贴纸记录");
        assert_eq!(rows[0].x, Some(500), "重复贴不该重置用户摆好的位置");
        assert_eq!(rows[0].width, 280);
    }

    #[test]
    fn sticker_pin_can_be_toggled() {
        let mut db = tmp_db();
        let n = db.create("置顶开关", None, false).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();
        assert!(db.list_stickers().unwrap()[0].always_on_top);

        db.set_sticker_pinned(&n.id, false).unwrap();
        assert!(!db.list_stickers().unwrap()[0].always_on_top);

        db.set_sticker_pinned(&n.id, true).unwrap();
        assert!(db.list_stickers().unwrap()[0].always_on_top);
    }

    #[test]
    fn count_and_remove_sticker() {
        let mut db = tmp_db();
        let a = db.create("甲", None, false).unwrap();
        let b = db.create("乙", None, false).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 0);

        db.add_sticker(&a.id, Some(0), Some(0), 260, 300).unwrap();
        db.add_sticker(&b.id, Some(0), Some(0), 260, 300).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 2);

        db.remove_sticker(&a.id).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 1);
        // 重复删除不报错（关闭窗口的路径可能被触发两次）
        db.remove_sticker(&a.id).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 1);
    }

    /// 配额只数「桌面上真贴着的那几张」。
    ///
    /// 软删的便笺会保留贴纸行（等恢复后自动贴回来），窗口却是关着的。
    /// 那些行若也算进配额，用户会遇到一句自相矛盾的提示：桌面上明明
    /// 一张贴纸都没有，再贴却报「最多同时贴 8 个，先关掉几个」——
    /// 而他能看到的窗口里没有任何东西可关。
    #[test]
    fn trashed_notes_do_not_occupy_sticker_quota() {
        let mut db = tmp_db();
        let live = db.create("还开着的一条", None, false).unwrap();
        let gone = db.create("要进回收站的一条", None, false).unwrap();
        db.add_sticker(&live.id, Some(0), Some(0), 260, 300).unwrap();
        db.add_sticker(&gone.id, Some(0), Some(0), 260, 300).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 2);

        db.trash(&gone.id).unwrap();

        // 记录还在（恢复后要贴回来），但不该占配额
        assert_eq!(
            db.list_stickers().unwrap().len(),
            2,
            "记录本身必须保留，否则恢复后不会自动贴回来"
        );
        assert_eq!(db.count_stickers().unwrap(), 1, "回收站里的不该占配额");

        db.restore(&gone.id).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 2, "恢复后又回到桌面上，重新占配额");
    }

    /// 软删除的便笺要保留贴纸记录，但把 `deleted_at` 透出来。
    ///
    /// 窗口该关（贴一条回收站里的便笺没意义），记录不能删 ——
    /// 用户从回收站恢复后，贴纸应当自动回来，而不是让他重新贴一遍。
    #[test]
    fn trashed_note_keeps_sticker_row_but_marks_deleted() {
        let mut db = tmp_db();
        let n = db.create("会被扔进回收站的一条", None, false).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();

        db.trash(&n.id).unwrap();

        let rows = db.list_stickers().unwrap();
        assert_eq!(rows.len(), 1, "软删不该删掉贴纸记录");
        assert!(rows[0].deleted_at.is_some(), "要能让调用方知道该关窗");

        db.restore(&n.id).unwrap();
        let rows = db.list_stickers().unwrap();
        assert_eq!(rows[0].deleted_at, None, "恢复后贴纸应当能自动回来");
    }

    #[test]
    fn purge_removes_sticker_row() {
        let mut db = tmp_db();
        let n = db.create("会被彻底删掉的一条", None, false).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();
        db.trash(&n.id).unwrap();

        db.purge(&n.id).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 0, "彻底删除必须连带清掉贴纸");
        assert!(db.list_stickers().unwrap().is_empty());
    }

    #[test]
    fn empty_trash_removes_sticker_rows() {
        let mut db = tmp_db();
        let n = db.create("清空回收站", None, false).unwrap();
        db.add_sticker(&n.id, Some(10), Some(20), 260, 300).unwrap();
        db.trash(&n.id).unwrap();

        let n_gone = db.empty_trash().unwrap();
        assert_eq!(n_gone, 1);
        assert_eq!(db.count_stickers().unwrap(), 0);
    }

    #[test]
    fn prune_orphan_stickers() {
        let mut db = tmp_db();
        let n = db.create("留着的一条", None, false).unwrap();
        let gone = db.create("马上消失的一条", None, false).unwrap();
        db.add_sticker(&n.id, Some(0), Some(0), 260, 300).unwrap();
        db.add_sticker(&gone.id, Some(0), Some(0), 260, 300).unwrap();

        // 绕过 purge 直接删 notes，制造孤儿记录（模拟备份恢复等路径）
        db.conn
            .execute("DELETE FROM notes WHERE id = ?1", params![gone.id])
            .unwrap();

        let removed = db.prune_orphan_stickers().unwrap();
        assert_eq!(removed, 1);
        let rows = db.list_stickers().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].note_id, n.id);
    }

    /// v2 库升到 v3 必须不丢数据。
    ///
    /// 这是整个 schema 改动里唯一真正有风险的地方：用户装着的库里已经有
    /// 几十条便笺。迁移只加一张新表，但「只加表」这件事也得验 ——
    /// 曾经有过在 CREATE 批次里写错一句就把整段迁移搞挂的情况。
    #[test]
    fn migrate_v2_to_v3_keeps_notes_and_adds_stickers() {
        let p = std::env::temp_dir().join(format!("nb-mig-{}.db", new_id()));
        let keep_id;
        {
            let mut db = Db::open(&p).unwrap();
            let n = db.create("迁移前就有的便笺", None, false).unwrap();
            keep_id = n.id;
            // 伪装成 v2：删掉 stickers 表、把版本号改回 2
            db.conn
                .execute_batch(
                    "DROP TABLE stickers;
                     UPDATE meta SET value = '2' WHERE key = 'schema_version';",
                )
                .unwrap();
        }

        let db = Db::open(&p).unwrap();

        // 便笺还在，内容没被动过
        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "迁移前就有的便笺");
        assert_eq!(list[0].id, keep_id);

        // stickers 表被重建，且能正常写入
        assert_eq!(db.count_stickers().unwrap(), 0);
        db.add_sticker(&keep_id, Some(10), Some(20), 260, 300).unwrap();
        assert_eq!(db.count_stickers().unwrap(), 1);

        // 版本号确实升上去了
        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION.to_string());

        let _ = fs::remove_file(&p);
    }

    #[test]
    fn seeded_notes_stay_local_until_touched() {
        let mut db = tmp_db();
        assert!(db.seed_if_empty().unwrap());
        assert!(
            db.sync_notes().unwrap().is_empty(),
            "示例便笺不该进入同步快照"
        );
        let ids: Vec<String> = db
            .list("", None, false)
            .unwrap()
            .into_iter()
            .map(|n| n.id)
            .collect();
        // 改了内容：变成正式便笺，从此参与同步
        db.save(&ids[0], "改过的示例").unwrap();
        let synced = db.sync_notes().unwrap();
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].id, ids[0]);
        // 改色也算「用户碰过」
        db.set_color(&ids[1], Some("blue")).unwrap();
        assert_eq!(db.sync_notes().unwrap().len(), 2);
        // 没动过的示例被彻底删除时不写墓碑（它从没上过云端）
        db.purge(&ids[2]).unwrap();
        assert!(db.sync_tombstones().unwrap().is_empty());
    }

    /// 回归：sync_notes 不含未编辑的示例便笺，合并结果里自然也没有它们；
    /// apply_sync_notes 的清理名单必须同样排除 sync_exclude=1，否则远端一有新增 / 墓碑，
    /// 6 条示例便笺就连同贴纸、历史版本被一起误删。
    #[test]
    fn apply_sync_notes_keeps_sync_excluded_seed_notes() {
        let mut db = tmp_db();
        assert!(db.seed_if_empty().unwrap());
        let seeds = db.list("", None, false).unwrap();
        assert_eq!(seeds.len(), 6, "应灌入 6 条示例便笺");
        let seed_with_children = &seeds[0].id;
        db.add_sticker(seed_with_children, Some(10), Some(20), 260, 300)
            .unwrap();
        db.conn
            .execute(
                "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
                params![seed_with_children, "示例便笺的旧版本", 1],
            )
            .unwrap();

        let remote = SyncNote {
            id: "remote-new".into(),
            content: "远端新增便笺".into(),
            color: Some("blue".into()),
            pinned: false,
            created_at: 100,
            updated_at: 200,
            deleted_at: None,
            modified_at: 200,
            device_id: "other-device".into(),
        };
        let stats = db.apply_sync_notes(&[remote], &[]).unwrap();

        assert!(stats.removed_note_ids.is_empty(), "示例便笺不能被算作已删除");
        assert_eq!(stats.changed_note_ids, vec!["remote-new".to_string()]);
        assert_eq!(db.list("", None, false).unwrap().len(), 7);
        for s in &seeds {
            assert!(db.get(&s.id).unwrap().is_some(), "示例便笺 {} 被同步误删", s.id);
        }
        assert_eq!(db.count_stickers().unwrap(), 1, "示例便笺的贴纸不能被连带清掉");
        let versions: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM versions WHERE note_id = ?1",
                params![seed_with_children],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(versions, 1, "示例便笺的历史版本不能被连带清掉");
        assert_eq!(db.sync_notes().unwrap().len(), 1, "同步快照里仍只有正式便笺");
    }

    /// 相邻防线：真正被合并结果删掉的同步便笺，贴纸与历史版本必须连坐清掉；
    /// 但同在库里的未编辑示例便笺不能受影响。
    #[test]
    fn apply_sync_notes_cleans_children_only_for_really_removed_notes() {
        let mut db = tmp_db();
        assert!(db.seed_if_empty().unwrap());
        let mk = |id: &str| SyncNote {
            id: id.into(),
            content: "可同步便笺".into(),
            color: None,
            pinned: false,
            created_at: 1,
            updated_at: 10,
            deleted_at: None,
            modified_at: 10,
            device_id: "other".into(),
        };
        db.apply_sync_notes(&[mk("sync-alive"), mk("sync-gone")], &[])
            .unwrap();
        db.add_sticker("sync-gone", Some(0), Some(0), 260, 300)
            .unwrap();
        db.conn
            .execute(
                "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
                params!["sync-gone", "旧版本", 1],
            )
            .unwrap();

        let stats = db
            .apply_sync_notes(
                &[mk("sync-alive")],
                &[SyncTombstone {
                    id: "sync-gone".into(),
                    purged_at: 500,
                    device_id: "other".into(),
                }],
            )
            .unwrap();
        assert_eq!(stats.removed_note_ids, vec!["sync-gone".to_string()]);
        assert!(db.get("sync-gone").unwrap().is_none());
        assert!(db.get("sync-alive").unwrap().is_some());
        let sticker_rows: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM stickers WHERE note_id = 'sync-gone'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sticker_rows, 0, "真正删除的便笺要清掉贴纸");
        let version_rows: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM versions WHERE note_id = 'sync-gone'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(version_rows, 0, "真正删除的便笺要清掉历史版本");
        assert_eq!(db.list("", None, false).unwrap().len(), 7, "6 条示例 + 1 条存活");
    }

    #[test]
    fn replace_with_snapshot_overwrites_local_and_tombstones() {
        let mut db = tmp_db();
        let old = db.create("恢复前的本地便笺", None, false).unwrap();
        let snapshot_notes = vec![SyncNote {
            id: "restored1".into(),
            content: "从历史版本恢复".into(),
            color: Some("yellow".into()),
            pinned: false,
            created_at: 10,
            updated_at: 20,
            deleted_at: None,
            modified_at: 20,
            device_id: "old-device".into(),
        }];
        let snapshot_tombs = vec![SyncTombstone {
            id: "gone".into(),
            purged_at: 30,
            device_id: "old-device".into(),
        }];
        let settings = Settings {
            theme: "dark".into(),
            font_size: "lg".into(),
            font_family: "kaiti".into(),
            sidebar_width: 300,
            close_to_tray_hint_shown: false,
            global_shortcut: "Ctrl+Alt+M".into(),
        };
        let meta = SettingsMeta::default();
        db.replace_with_snapshot(&snapshot_notes, &snapshot_tombs, &settings, &meta)
            .unwrap();
        assert!(db.get(&old.id).unwrap().is_none(), "恢复覆盖后旧便笺应消失");
        let restored = db.get("restored1").unwrap().unwrap();
        assert_eq!(restored.content, "从历史版本恢复");
        let synced = db.sync_notes().unwrap();
        assert_eq!(synced.len(), 1, "恢复的便笺应参与后续同步");
        assert_eq!(db.sync_tombstones().unwrap().len(), 1);
        let s = db.settings();
        assert_eq!(s.theme, "dark");
        assert_eq!(s.global_shortcut, "Ctrl+Alt+M");
    }

    #[test]
    fn migrate_v4_to_v5_adds_sync_exclude_and_keeps_notes() {
        let p = std::env::temp_dir().join(format!("nb-mig-v5-{}.db", new_id()));
        let keep_id;
        {
            let mut db = Db::open(&p).unwrap();
            let n = db.create("v4 就有的便笺", None, false).unwrap();
            keep_id = n.id;
            db.conn
                .execute_batch(
                    "ALTER TABLE notes DROP COLUMN sync_exclude;
                     UPDATE meta SET value = '4' WHERE key = 'schema_version';",
                )
                .unwrap();
        }
        let db = Db::open(&p).unwrap();
        assert!(db.get(&keep_id).unwrap().is_some(), "v5 迁移不能丢便笺");
        let has: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = 'sync_exclude'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has, 1);
        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION.to_string());
        // 迁移后老便笺默认可同步
        assert_eq!(db.sync_notes().unwrap().len(), 1);
        let _ = fs::remove_file(&p);
    }

    /* ---------- 派生列（title / open_todos）与自动备份命名 ---------- */

    fn raw_derived(db: &Db, id: &str) -> (String, i64) {
        db.conn
            .query_row(
                "SELECT title, open_todos FROM notes WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
    }

    fn sync_note(id: &str, content: &str) -> SyncNote {
        SyncNote {
            id: id.into(),
            content: content.into(),
            color: None,
            pinned: false,
            created_at: 1,
            updated_at: 10,
            deleted_at: None,
            modified_at: 10,
            device_id: "remote-device".into(),
        }
    }

    /// 造一个 v5 结构的库：notes 还没有 title / open_todos，schema_version=5。
    /// 只建 meta 与 notes；其它表由 migrate 的 CREATE TABLE IF NOT EXISTS 补齐。
    fn write_v5_db(path: &Path, rows: &[(&str, &str, Option<i64>, Option<&str>)]) {
        let c = Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE notes (
                 id TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', color TEXT,
                 pinned INTEGER NOT NULL DEFAULT 0, remind_at INTEGER,
                 remind_state TEXT NOT NULL DEFAULT 'none',
                 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER,
                 sort_order INTEGER, modified_at INTEGER, device_id TEXT,
                 sync_exclude INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO meta(key, value) VALUES('schema_version', '5');",
        )
        .unwrap();
        for (i, (id, content, deleted_at, color)) in rows.iter().enumerate() {
            let ts = 1_000 + i as i64;
            c.execute(
                "INSERT INTO notes(id, content, color, pinned, created_at, updated_at, deleted_at, modified_at, device_id)
                 VALUES(?1, ?2, ?3, 0, ?4, ?4, ?5, ?4, 'legacy-device')",
                params![id, content, color, ts, deleted_at],
            )
            .unwrap();
        }
    }

    #[test]
    fn derived_columns_track_create_save_and_clear() {
        let mut db = tmp_db();
        let content = "## 购物清单\n- [x] 已买\n- [ ] 牛奶\n  - [ ] 鸡蛋\n普通行";
        let n = db.create(content, None, false).unwrap();
        assert_eq!(n.title, "购物清单");
        assert_eq!(raw_derived(&db, &n.id), ("购物清单".to_string(), 2));
        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "购物清单");
        assert_eq!(list[0].open_todos, 2);
        assert!(list[0].snippet.is_none(), "无搜索词时不应生成 snippet");

        // save 改内容：标题与待办数必须随正文一起更新
        assert!(db.save(&n.id, "- [ ] 唯一待办\n第二行").unwrap());
        assert_eq!(raw_derived(&db, &n.id), ("唯一待办".to_string(), 1));
        let list = db.list("", None, false).unwrap();
        assert_eq!((list[0].title.as_str(), list[0].open_todos), ("唯一待办", 1));

        // 搜索时 snippet 来自正文，title/open_todos 仍来自派生列
        let hit = db.list("第二行", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].title, "唯一待办");
        assert_eq!(hit[0].open_todos, 1);
        assert!(hit[0].snippet.as_deref().unwrap().contains("第二行"));

        // 清空正文后派生列不能残留旧值
        assert!(db.save(&n.id, "").unwrap());
        assert_eq!(raw_derived(&db, &n.id), (String::new(), 0));
        let list = db.list("", None, false).unwrap();
        assert_eq!((list[0].title.as_str(), list[0].open_todos), ("", 0));
    }

    #[test]
    fn derived_columns_match_text_helpers_on_edge_cases() {
        let mut db = tmp_db();
        let long_title = "- [ ] ".to_string() + &"超长标题".repeat(40);
        let cases = vec![
            String::new(),
            "   \n\t\n".to_string(),
            "\n\n# 多行标题\n第二行".to_string(),
            "   - [ ] 缩进待办\n\t- [ ] tab 待办\n- [x] 完成".to_string(),
            long_title,
            "CRLF 行\r\n- [ ] 带 CR 的待办\r\n- [ ] 第二条".to_string(),
            "100% 完成_a_b 路径 C:\\Users".to_string(),
        ];

        for content in &cases {
            let n = db.create(content, None, true).unwrap();
            let expected = (text::extract_title(content), text::count_open_todos(content));
            assert_eq!(raw_derived(&db, &n.id), expected, "content={content:?}");
        }

        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), cases.len());
        for summary in &list {
            let content = db.get(&summary.id).unwrap().unwrap().content;
            assert_eq!(summary.title, text::extract_title(&content));
            assert_eq!(summary.open_todos, text::count_open_todos(&content));
            assert!(summary.snippet.is_none());
        }

        // 超长标题截断到 100 字符（与 text::extract_title 一致）
        let long = db.list("超长", None, false).unwrap();
        assert_eq!(long.len(), 1);
        assert_eq!(long[0].title.chars().count(), 100);
        assert_eq!(long[0].open_todos, 1);

        // LIKE 下划线 / 百分号 / 反斜杠仍按字面匹配
        assert_eq!(db.list("100%", None, false).unwrap().len(), 1);
        assert_eq!(db.list("a_b", None, false).unwrap().len(), 1);
        assert_eq!(db.list("%", None, false).unwrap().len(), 1);
        assert_eq!(db.list("_", None, false).unwrap().len(), 1);
        assert_eq!(db.list(r"C:\Users", None, false).unwrap().len(), 1);
    }

    /// 证明无搜索词的 list 确实只读派生列：故意把两列改成与正文不同，
    /// 若 list 还从 content 重算，这里会立刻看到旧标题/旧计数。
    #[test]
    fn list_uses_stored_derived_columns_instead_of_reparsing_content() {
        let mut db = tmp_db();
        let n = db
            .create("正文里的标题\n- [ ] 正文里的待办", None, false)
            .unwrap();
        db.conn
            .execute(
                "UPDATE notes SET title = '派生标题', open_todos = 7 WHERE id = ?1",
                params![n.id],
            )
            .unwrap();

        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "派生标题");
        assert_eq!(list[0].open_todos, 7);
        assert!(list[0].snippet.is_none());

        let hit = db.list("正文里的待办", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].title, "派生标题");
        assert_eq!(hit[0].open_todos, 7);
        assert!(hit[0].snippet.as_deref().unwrap().contains("正文里的待办"));
    }

    fn legacy_list(
        db: &Db,
        query: &str,
        color: Option<&str>,
        include_trash: bool,
    ) -> Vec<NoteSummary> {
        let mut sql = String::from(
            "SELECT id, content, color, pinned, updated_at, deleted_at
             FROM notes WHERE 1=1",
        );
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
        if include_trash {
            sql.push_str(" AND deleted_at IS NOT NULL");
        } else {
            sql.push_str(" AND deleted_at IS NULL");
        }
        let query = query.trim();
        if !query.is_empty() {
            sql.push_str(" AND content LIKE ? ESCAPE '\\'");
            args.push(Box::new(format!("%{}%", escape_like(query))));
        }
        if let Some(c) = color {
            if c == "none" {
                sql.push_str(" AND (color IS NULL OR color = '')");
            } else {
                sql.push_str(" AND color = ?");
                args.push(Box::new(c.to_string()));
            }
        }
        if include_trash {
            sql.push_str(" ORDER BY deleted_at DESC");
        } else {
            sql.push_str(
                " ORDER BY pinned DESC,
                          CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END,
                          sort_order ASC,
                          updated_at DESC",
            );
        }
        let refs: Vec<&dyn rusqlite::ToSql> = args.iter().map(|b| b.as_ref()).collect();
        let mut stmt = db.conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(refs.as_slice(), |r| {
                let content: String = r.get(1)?;
                let q: String = query.to_string();
                Ok(NoteSummary {
                    id: r.get(0)?,
                    title: text::extract_title(&content),
                    color: r.get(2)?,
                    pinned: r.get::<_, i64>(3)? != 0,
                    updated_at: r.get(4)?,
                    deleted_at: r.get(5)?,
                    snippet: if q.is_empty() {
                        None
                    } else {
                        text::make_snippet(&content, &q)
                    },
                    open_todos: text::count_open_todos(&content),
                })
            })
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    /// 比较旧/新 list 输出用的全部字段（NoteSummary 没有 PartialEq）。
    type SummaryKey = (
        String,
        String,
        Option<String>,
        bool,
        i64,
        Option<i64>,
        Option<String>,
        i64,
    );

    fn summary_key(n: &NoteSummary) -> SummaryKey {
        (
            n.id.clone(),
            n.title.clone(),
            n.color.clone(),
            n.pinned,
            n.updated_at,
            n.deleted_at,
            n.snippet.clone(),
            n.open_todos,
        )
    }

    /// 把新 list 与旧实现（SELECT content 后在 Rust 里现算）在所有筛选维度上
    /// 逐字段对比，确保派生列改造没有改变任何可见行为。
    #[test]
    fn list_matches_legacy_reference_across_queries_filters_and_trash() {
        let mut db = tmp_db();
        let specs: [(&str, Option<&str>, bool); 8] = [
            (
                "标题一\n正文提到 金桥路 825 号\n- [ ] 甲\n- [ ] 乙",
                Some("blue"),
                true,
            ),
            ("# 超长标题\n- [x] 完成\n- [ ] 未完成", Some("yellow"), false),
            (
                "带 100% 与 user_id 和路径 C:\\Users\\demo",
                Some("none"),
                false,
            ),
            ("ABC 测试\n- [ ] 大小写", Some("pink"), false),
            ("   \n\t\n", None, false),
            (
                "\n\n  多行标题\n- [ ] 一\n  - [ ] 二\n- [x] 三",
                Some("blue"),
                false,
            ),
            ("回收站 金桥\n- [ ] 已删待办", Some("blue"), false),
            ("CRLF 内容\r\n- [ ] CRLF 待办", Some("none"), false),
        ];
        let mut ids = Vec::new();
        for (content, color, pinned) in specs {
            let n = db.create(content, color, true).unwrap();
            if pinned {
                db.toggle_pin(&n.id).unwrap();
            }
            ids.push(n.id);
        }
        // 固定更新时间，避免同一毫秒创建时列表顺序不稳定
        for (i, id) in ids.iter().enumerate() {
            db.conn
                .execute(
                    "UPDATE notes SET updated_at = ?1 WHERE id = ?2",
                    params![1_000 + i as i64, id],
                )
                .unwrap();
        }
        db.trash(&ids[6]).unwrap();

        let queries = [
            "",
            "   ",
            "金桥",
            "金桥路",
            "abc",
            "ABC",
            "100%",
            "user_id",
            "%",
            "_",
            "\\",
            "不存在",
            "待办",
            "超长",
            "多行标题",
            "标题一",
        ];
        let colors = [None, Some("blue"), Some("none"), Some("pink")];
        for include_trash in [false, true] {
            for color in colors {
                for q in queries {
                    let got = db.list(q, color, include_trash).unwrap();
                    let want = legacy_list(&db, q, color, include_trash);
                    assert_eq!(
                        got.len(),
                        want.len(),
                        "条数不一致 query={q:?} color={color:?} trash={include_trash}"
                    );
                    for (g, w) in got.iter().zip(want.iter()) {
                        assert_eq!(
                            summary_key(g),
                            summary_key(w),
                            "列表结果不一致 query={q:?} color={color:?} trash={include_trash}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn migrate_v5_to_v6_adds_and_backfills_derived_columns() {
        let p = std::env::temp_dir().join(format!("nb-mig-v6-{}.db", new_id()));
        // 回收站时间要落在 30 天内：Db::open 会跑 cleanup_trash，太老的会被清掉。
        let recent_trash = Utc::now().timestamp_millis() - 1_000;
        let long_title = format!("# {}", "很长".repeat(60));
        let rows = [
            ("n-normal", "普通标题\n正文 100% 与 a_b", None, Some("blue")),
            (
                "n-todo",
                "待办标题\n- [ ] 甲\n- [x] 乙\n- [ ] 丙",
                None,
                Some("yellow"),
            ),
            ("n-blank", "   \n\t", None, None),
            ("n-long", long_title.as_str(), None, None),
            ("n-trash", "回收站标题\n- [ ] 待办", Some(recent_trash), None),
        ];
        write_v5_db(&p, &rows);

        let db = Db::open(&p).unwrap();
        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, "6", "v5 库应升到 schema 6");
        for name in ["title", "open_todos"] {
            let has: i64 = db
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = ?1",
                    params![name],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(has, 1, "缺少派生列 {name}");
        }

        // 所有行（含回收站）都必须按 text 模块规则回填
        let stored: Vec<(String, String)> = {
            let mut stmt = db.conn.prepare("SELECT id, content FROM notes").unwrap();
            let mapped = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            mapped.map(|r| r.unwrap()).collect()
        };
        assert_eq!(stored.len(), rows.len());
        for (id, content) in &stored {
            assert_eq!(
                raw_derived(&db, id),
                (text::extract_title(content), text::count_open_todos(content)),
                "id={id} 回填不一致"
            );
        }

        let live = db.list("", None, false).unwrap();
        assert_eq!(live.len(), 4);
        let todo = live.iter().find(|n| n.id == "n-todo").unwrap();
        assert_eq!(todo.title, "待办标题");
        assert_eq!(todo.open_todos, 2);
        let long = live.iter().find(|n| n.id == "n-long").unwrap();
        assert_eq!(long.title.chars().count(), 100);
        let blank = live.iter().find(|n| n.id == "n-blank").unwrap();
        assert_eq!((blank.title.as_str(), blank.open_todos), ("", 0));

        let trash = db.list("", None, true).unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].title, "回收站标题");
        assert_eq!(trash[0].open_todos, 1);

        // 迁移后的搜索仍按正文 LIKE，且 snippet 正常
        let hit = db.list("a_b", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].id, "n-normal");
        assert!(hit[0].snippet.as_deref().unwrap().contains("a_b"));
        assert_eq!(db.list("100%", None, false).unwrap().len(), 1);

        // 迁移之后的新写入继续维护派生列
        let mut db = db;
        db.save("n-normal", "改过的标题\n- [ ] 新待办").unwrap();
        assert_eq!(raw_derived(&db, "n-normal"), ("改过的标题".to_string(), 1));
        drop(db);
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn backup_manifest_reports_schema_6() {
        let mut db = tmp_db();
        db.create("manifest 检查", None, false).unwrap();
        let dir = tmp_dir();
        let dest = dir.join("manifest.nbbackup");
        db.backup(&dest).unwrap();

        use std::io::Read;
        let f = fs::File::open(&dest).unwrap();
        let mut z = zip::ZipArchive::new(f).unwrap();
        let mut manifest = String::new();
        {
            let mut entry = z.by_name("manifest.json").unwrap();
            entry.read_to_string(&mut manifest).unwrap();
        }
        let v: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(v["schemaVersion"].as_i64(), Some(6));
        assert_eq!(v["schemaVersion"].as_i64(), Some(SCHEMA_VERSION));
        drop(z);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_v5_backup_migrates_and_backfills_derived_columns() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp_dir();
        let recent_trash = Utc::now().timestamp_millis() - 1_000;
        let legacy_db = dir.join("legacy-v5.db");
        write_v5_db(
            &legacy_db,
            &[
                (
                    "legacy-1",
                    "旧库标题\n正文 100% 与 a_b\n- [ ] 待办一\n- [x] 完成\n- [ ] 待办二",
                    None,
                    Some("blue"),
                ),
                ("legacy-blank", "  \n\t", None, None),
                (
                    "legacy-trash",
                    "回收站 旧标题\n- [ ] 待办",
                    Some(recent_trash),
                    None,
                ),
            ],
        );
        let legacy_bytes = fs::read(&legacy_db).unwrap();
        let dest = dir.join("v5.nbbackup");
        write_backup_zip(
            &dest,
            &[
                ("manifest.json", br#"{"schemaVersion":5,"appVersion":"0.8.6"}"#),
                ("notes.db", legacy_bytes.as_slice()),
            ],
        );

        let mut db = Db::open(&dir.join("notes.db")).unwrap();
        db.create("恢复前的本地便笺", None, false).unwrap();
        let restored = db.restore_backup(&dest).unwrap();
        assert!(Path::new(&restored.auto_backup).exists());
        assert_eq!(restored.source_count, 2, "回收站里的不算活跃条数");

        let v: String = db
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, "6", "恢复旧备份后应自动迁到 schema 6");
        for name in ["title", "open_todos"] {
            let has: i64 = db
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('notes') WHERE name = ?1",
                    params![name],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(has, 1, "恢复后缺少派生列 {name}");
        }

        assert_eq!(
            raw_derived(&db, "legacy-1"),
            ("旧库标题".to_string(), 2)
        );
        assert_eq!(raw_derived(&db, "legacy-blank"), (String::new(), 0));
        assert_eq!(
            raw_derived(&db, "legacy-trash"),
            ("回收站 旧标题".to_string(), 1)
        );

        let live = db.list("", None, false).unwrap();
        assert_eq!(live.len(), 2);
        let hit = db.list("a_b", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].id, "legacy-1");
        assert_eq!(hit[0].title, "旧库标题");
        assert_eq!(hit[0].open_todos, 2);
        assert!(hit[0].snippet.as_deref().unwrap().contains("a_b"));
        assert_eq!(db.list("100%", None, false).unwrap().len(), 1);
        let trash = db.list("", None, true).unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].open_todos, 1);

        // 恢复后的新写入也不能漏派生列
        let fresh = db.create("恢复后新建\n- [ ] 待办", None, false).unwrap();
        assert_eq!(raw_derived(&db, &fresh.id), ("恢复后新建".to_string(), 1));

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 同一秒内连续两次恢复，自动备份必须落到两个不同文件；否则第二次
    /// 会覆盖第一次，用户以为留下了两份退路却只剩一份。
    #[test]
    fn restore_backup_auto_backups_are_unique_within_same_second() {
        let _lock = RESTORE_TMP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp_dir();
        let mut db = Db::open(&dir.join("notes.db")).unwrap();
        db.create("本地 A", None, false).unwrap();
        let source = dir.join("source.nbbackup");
        db.backup(&source).unwrap();
        db.create("本地 B", None, false).unwrap();

        let r1 = db.restore_backup(&source).unwrap();
        db.create("本地 C", None, false).unwrap();
        let r2 = db.restore_backup(&source).unwrap();

        assert_ne!(
            r1.auto_backup, r2.auto_backup,
            "同秒两次恢复复用了同一个自动备份名"
        );
        let p1 = PathBuf::from(&r1.auto_backup);
        let p2 = PathBuf::from(&r2.auto_backup);
        assert!(p1.exists(), "第一份自动备份不存在：{}", p1.display());
        assert!(p2.exists(), "第二份自动备份不存在：{}", p2.display());
        for p in [&p1, &p2] {
            let name = p.file_name().unwrap().to_string_lossy();
            assert!(
                name.starts_with("notes-auto-") && name.ends_with(".nbbackup"),
                "自动备份命名不符合预期：{name}"
            );
        }

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_backup_path_appends_suffix_on_collision() {
        let dir = tmp_dir();
        let p1 = unique_backup_path(&dir, "notes-auto-fixed");
        assert_eq!(
            p1.file_name().unwrap().to_string_lossy(),
            "notes-auto-fixed.nbbackup"
        );
        fs::write(&p1, b"first").unwrap();
        let p2 = unique_backup_path(&dir, "notes-auto-fixed");
        assert_eq!(
            p2.file_name().unwrap().to_string_lossy(),
            "notes-auto-fixed-2.nbbackup"
        );
        fs::write(&p2, b"second").unwrap();
        let p3 = unique_backup_path(&dir, "notes-auto-fixed");
        assert_eq!(
            p3.file_name().unwrap().to_string_lossy(),
            "notes-auto-fixed-3.nbbackup"
        );
        assert_eq!(fs::read(&p1).unwrap(), b"first", "原备份内容不能被覆盖");
        assert_eq!(fs::read(&p2).unwrap(), b"second");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn seed_notes_populate_derived_columns() {
        let db = tmp_db();
        assert!(db.seed_if_empty().unwrap());
        let seeded = db.list("", None, false).unwrap();
        assert_eq!(seeded.len(), 6);
        for s in &seeded {
            let got = db.get(&s.id).unwrap().unwrap();
            assert_eq!(s.title, text::extract_title(&got.content));
            assert_eq!(s.open_todos, text::count_open_todos(&got.content));
            assert_eq!(raw_derived(&db, &s.id), (s.title.clone(), s.open_todos));
        }
        assert!(
            seeded.iter().any(|s| s.open_todos > 0),
            "示例数据必须包含带未完成待办的条目，否则计数没被真正覆盖"
        );

        let hit = db.list("牛奶", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].title, "周三下班买牛奶");
        assert_eq!(hit[0].open_todos, 0);
        assert!(hit[0].snippet.as_deref().unwrap().contains("牛奶"));

        let hit = db.list("报销", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].open_todos, 2);
    }

    #[test]
    fn apply_sync_notes_maintains_derived_columns_on_insert_and_update() {
        let mut db = tmp_db();
        let local = db.create("本地旧内容\n- [ ] 旧待办", None, false).unwrap();

        // 本地已有 id 被远端内容覆盖：ON CONFLICT 更新必须一起改派生列
        let remote = sync_note(
            &local.id,
            "# 远端标题\n- [ ] 甲\n- [x] 乙\n- [ ] 丙",
        );
        db.apply_sync_notes(&[remote], &[]).unwrap();
        assert_eq!(
            raw_derived(&db, &local.id),
            ("远端标题".to_string(), 2)
        );
        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].title.as_str(), list[0].open_todos), ("远端标题", 2));

        // 再次合并改成新内容：标题与待办数随 ON CONFLICT 更新
        let updated = sync_note(
            &local.id,
            "## 新标题\n- [ ] 只剩一个\n- [x] 完成",
        );
        db.apply_sync_notes(&[updated], &[]).unwrap();
        assert_eq!(
            raw_derived(&db, &local.id),
            ("新标题".to_string(), 1)
        );
        assert!(
            db.list("远端标题", None, false).unwrap().is_empty(),
            "旧正文已被替换，不应再被搜索命中"
        );
        let hit = db.list("只剩一个", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].title, "新标题");
        assert_eq!(hit[0].open_todos, 1);
        assert!(hit[0].snippet.as_deref().unwrap().contains("只剩一个"));

        // 远端新增一条（纯 INSERT 分支）
        let inserted = sync_note("remote-new", "远端新增\n- [ ] 新待办");
        db.apply_sync_notes(&[sync_note(&local.id, "## 新标题\n- [ ] 只剩一个\n- [x] 完成"), inserted], &[])
            .unwrap();
        assert_eq!(
            raw_derived(&db, "remote-new"),
            ("远端新增".to_string(), 1)
        );
    }

    #[test]
    fn replace_with_snapshot_maintains_derived_columns() {
        let mut db = tmp_db();
        db.create("会被覆盖的本地便笺", None, false).unwrap();
        let notes = vec![
            sync_note("snap-1", "快照标题\n- [ ] 一\n- [ ] 二"),
            sync_note("snap-2", "   "),
        ];
        db.replace_with_snapshot(
            &notes,
            &[],
            &Settings::default(),
            &SettingsMeta::default(),
        )
        .unwrap();

        assert_eq!(
            raw_derived(&db, "snap-1"),
            ("快照标题".to_string(), 2)
        );
        assert_eq!(raw_derived(&db, "snap-2"), (String::new(), 0));

        let list = db.list("", None, false).unwrap();
        assert_eq!(list.len(), 2);
        let s1 = list.iter().find(|n| n.id == "snap-1").unwrap();
        assert_eq!(s1.title, "快照标题");
        assert_eq!(s1.open_todos, 2);
        let s2 = list.iter().find(|n| n.id == "snap-2").unwrap();
        assert_eq!((s2.title.as_str(), s2.open_todos), ("", 0));

        let hit = db.list("快照", None, false).unwrap();
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].open_todos, 2);
        assert!(hit[0].snippet.as_deref().unwrap().contains("快照"));
    }
}
