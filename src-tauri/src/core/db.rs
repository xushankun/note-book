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
    AppInfo, BackupResult, Note, NoteSummary, RemindState, RestoreResult, Settings, StickerRow,
    VersionItem, WindowState,
};

/// 3 = 增加 `stickers` 表（桌面贴纸窗）。
const SCHEMA_VERSION: i64 = 3;

/// 历史版本的分层保留档位（由近及远）。**顺序即优先级**。
///
/// 原来是「只留最近 5 版」，配合 3 分钟合并窗口，最多覆盖约 15 分钟 ——
/// 用户想找回「一小时前那段完整的话」时，5 版早已被后续编辑挤光。
/// 单纯把上限调大不行：那样一晚上能堆几百版，磁盘和查询都跟着涨，
/// 而且最近的粒度反而不如分层设计。
///
/// 现在的策略是**越近越密、越远越疏**：
///   10 分钟内 全留（刚改完想立刻反悔）
///   1 小时内  每 5 分钟一版（找回"刚才那段"）
///   12 小时内 每 30 分钟一版（找回"上午/下午写的"）
///   7 天内    每 4 小时一版（找回"前天那版"）
///   30 天内   每天一版（找回"上周那版"）
///   更久远的删掉（再往前的属于归档需求，不该由便笺承担）
///
/// 每档只保留**该桶里最新的一条**，所以总条数有上界：
/// 10 分钟档受合并窗口约束（十几条）+ 50 + 22 + 42 + 30 ≈ 150 条，
/// 实际远小于此（不会一整天每 30 分钟都在编辑同一条便笺），
/// 且 MAX_VERSIONS 再兜一道硬顶。
const VERSION_TIERS: &[(i64, i64)] = &[
    // (窗口毫秒, 该窗口内的时间桶宽度)
    //
    // 桶宽要 >= 3 分钟的合并窗口（VERSION_MIN_GAP_MS）：否则一次编辑
    // 产生的两个相邻版本（间隔恰好 3 分钟多）会落进不同桶，留着冗余；
    // 桶宽 < 合并窗口时还会出现「同一段思考被拆成两条」。
    (10 * 60 * 1000, 0),              // 10 分钟内：全留（刚改完想立刻反悔）
    (60 * 60 * 1000, 5 * 60 * 1000),  // 1 小时内：每 5 分钟一版
    (12 * 60 * 60 * 1000, 30 * 60 * 1000), // 12 小时内：每 30 分钟一版
    (7 * 24 * 60 * 60 * 1000, 4 * 60 * 60 * 1000), // 7 天内：每 4 小时一版
    (30 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000), // 30 天内：每天一版
];

/// 版本表的总条数上限。分层窗口已经让条数有界，这里再加一道硬顶：
/// 极端的"一直在编辑同一条便笺"场景下，10 分钟全留档也会累积；
/// 硬顶保证任何情况下查询与磁盘都不会失控。
const MAX_VERSIONS: i64 = 150;

/// 两次版本快照之间的最小间隔。
///
/// 为什么要这个：原来每次 `save()` 都往 `versions` 里塞一条，只按条数保留 5 版。
/// 于是「一边打字一边想」的时候，5 个版本可能只差几个字 —— 每条都是
/// 上一次敲键盘的中间态，历史面板里看不出任何一次有意义的改动，
/// 想找回「十分钟前那段完整的话」反而找不着。
///
/// 取 3 分钟的依据：自动保存是停手 600ms 落盘，正常连续输入一分钟能存几十次；
/// 而人写一段话通常以「分钟」为单位停顿。3 分钟把「同一次思考」内的碎片
/// 合成一版，又不至于让「上午写的」和「刚才改的」中间断档。
///
/// 这条只对**普通保存**生效；`restore_version` 另有自己的处理（见其注释），
/// 用户主动恢复是明确意图，不该被时间窗口吞掉。
const VERSION_MIN_GAP_MS: i64 = 3 * 60 * 1000;
pub(crate) const MAX_CONTENT_CHARS: usize = 200_000;

pub struct Db {
    conn: Connection,
    data_dir: PathBuf,
}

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
        };
        db.migrate()?;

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
        let mut sql = String::from(
            "SELECT id, content, color, pinned, remind_at, remind_state, updated_at, deleted_at
             FROM notes WHERE 1=1",
        );
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

        if include_trash {
            sql.push_str(" AND deleted_at IS NOT NULL");
        } else {
            sql.push_str(" AND deleted_at IS NULL");
        }

        // 搜索词先 trim：前端清空搜索框时可能残留空格，若按「非空即筛选」
        // 处理，用户会看到列表突然全空 —— 那是 bug 不是功能。
        let query = query.trim();
        if !query.is_empty() {
            sql.push_str(" AND content LIKE ?");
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
            let content: String = r.get(1)?;
            let q: String = query.to_string();
            Ok(NoteSummary {
                id: r.get(0)?,
                title: text::extract_title(&content),
                color: r.get(2)?,
                pinned: r.get::<_, i64>(3)? != 0,
                remind_at: r.get(4)?,
                remind_state: RemindState::parse(&r.get::<_, String>(5)?),
                updated_at: r.get(6)?,
                deleted_at: r.get(7)?,
                snippet: if q.is_empty() {
                    None
                } else {
                    text::make_snippet(&content, &q)
                },
                open_todos: text::count_open_todos(&content),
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
                "SELECT id, content, color, pinned, remind_at, remind_state,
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
                        remind_at: r.get(4)?,
                        remind_state: RemindState::parse(&r.get::<_, String>(5)?),
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                        deleted_at: r.get(8)?,
                    })
                },
            )
            .optional()?;
        Ok(note)
    }

    /// 保存内容。空内容（去空白后）不落盘；已存在的便笺空内容则视为清空 → 进回收站。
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

        if content.trim().is_empty() {
            // 清空即删除（进回收站），但保留可恢复性
            self.trash(id)?;
            return Ok(false);
        }

        if old.content == content {
            return Ok(false);
        }

        let tx = self.conn.transaction()?;
        // 落盘前把上一版存为历史版本。走时间窗口合并 ——
        // 自动保存 600ms 一次，不合并的话一屏历史全是几个字的差别。
        Self::push_version(&tx, id, &old.content, now, true)?;

        tx.execute(
            "UPDATE notes SET content = ?1, updated_at = ?2 WHERE id = ?3",
            params![content, now, id],
        )?;
        tx.commit()?;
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
        self.conn.execute(
            "INSERT INTO notes(id, content, color, pinned, remind_state, created_at, updated_at, sort_order)
             VALUES(?1, ?2, ?3, 0, 'none', ?4, ?4, ?5)",
            params![id, content, color, now, top],
        )?;
        self.get(&id)?
            .ok_or_else(|| AppError::Db("新建后读取失败".into()))
    }

    pub fn trash(&mut self, id: &str) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let n = self.conn.execute(
            "UPDATE notes SET deleted_at = ?1, remind_at = NULL, remind_state = 'none',
                              pinned = 0
             WHERE id = ?2 AND deleted_at IS NULL",
            params![now, id],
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
            "UPDATE notes SET deleted_at = ?1, remind_at = NULL, remind_state = 'none', pinned = 0
             WHERE deleted_at IS NULL AND id IN ({placeholders})"
        );

        let tx = self.conn.transaction()?;
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(now)];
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
    pub fn set_color_many(&mut self, ids: &[String], color: Option<&str>) -> AppResult<i64> {
        if ids.is_empty() {
            return Ok(0);
        }
        let now = Utc::now().timestamp_millis();
        let placeholders = std::iter::repeat("?")
            .take(ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE notes SET color = ?1, updated_at = ?2
             WHERE deleted_at IS NULL AND id IN ({placeholders})"
        );

        let tx = self.conn.transaction()?;
        // 参数顺序：color 在最前、updated_at 其次，与 SQL 里的 ?1/?2 对应
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![
            Box::new(color.map(|c| c.to_string())),
            Box::new(now),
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
            "UPDATE notes SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        if n == 0 {
            return Err(AppError::NotFound(format!("便笺 {id}")));
        }
        Ok(())
    }

    pub fn purge(&mut self, id: &str) -> AppResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
        // 贴纸记录一起删：留下的孤儿行会让下次启动去开一个不存在的便笺窗口
        tx.execute("DELETE FROM stickers WHERE note_id = ?1", params![id])?;
        tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn empty_trash(&mut self) -> AppResult<i64> {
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
            tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
        }
        let n = tx.execute(
            "DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
            params![cutoff],
        )?;
        tx.commit()?;
        let _ = n;
        Ok(ids.len() as i64)
    }

    pub fn set_color(&mut self, id: &str, color: Option<&str>) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        self.conn.execute(
            "UPDATE notes SET color = ?1, updated_at = ?2 WHERE id = ?3",
            params![color, now, id],
        )?;
        Ok(())
    }

    pub fn toggle_pin(&mut self, id: &str) -> AppResult<bool> {
        let cur: Option<i64> = self
            .conn
            .query_row("SELECT pinned FROM notes WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?;
        let cur = cur.ok_or_else(|| AppError::NotFound(format!("便笺 {id}")))?;
        let next = if cur == 0 { 1 } else { 0 };
        self.conn.execute(
            "UPDATE notes SET pinned = ?1 WHERE id = ?2",
            params![next, id],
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
                   AND TRIM(COALESCE(content, ''), ' ' || char(9) || char(10) || char(13)) = ''
                   AND remind_at IS NULL",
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
            tx.execute("DELETE FROM versions WHERE note_id = ?1", params![id])?;
            tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(ids.len() as i64)
    }

    pub fn set_reminder(&mut self, id: &str, at: i64) -> AppResult<()> {
        if at <= Utc::now().timestamp_millis() + 30_000 {
            return Err(AppError::Invalid("提醒时间需晚于当前时间 1 分钟".into()));
        }
        self.conn.execute(
            "UPDATE notes SET remind_at = ?1, remind_state = 'pending' WHERE id = ?2",
            params![at, id],
        )?;
        Ok(())
    }

    pub fn clear_reminder(&mut self, id: &str) -> AppResult<()> {
        self.conn.execute(
            "UPDATE notes SET remind_at = NULL, remind_state = 'none' WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    /// 到点且仍 pending 的提醒。用于启动时与周期轮询。
    pub fn due_reminders(&self, now: i64) -> AppResult<Vec<Note>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, content, color, pinned, remind_at, remind_state,
                    created_at, updated_at, deleted_at
             FROM notes
             WHERE deleted_at IS NULL AND remind_state = 'pending'
               AND remind_at IS NOT NULL AND remind_at <= ?1",
        )?;
        let rows = stmt.query_map(params![now], |r| {
            let content: String = r.get(1)?;
            Ok(Note {
                id: r.get(0)?,
                title: text::extract_title(&content),
                content,
                color: r.get(2)?,
                pinned: r.get::<_, i64>(3)? != 0,
                remind_at: r.get(4)?,
                remind_state: RemindState::parse(&r.get::<_, String>(5)?),
                created_at: r.get(6)?,
                updated_at: r.get(7)?,
                deleted_at: r.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn mark_reminder(&mut self, id: &str, state: RemindState) -> AppResult<()> {
        self.conn.execute(
            "UPDATE notes SET remind_state = ?1, remind_at = NULL WHERE id = ?2",
            params![state.as_str(), id],
        )?;
        Ok(())
    }

    // ---------- 历史版本 ----------

    /// 往版本表里塞一条旧内容，并把超额的旧版本裁掉。
    ///
    /// 抽出来是因为有两条写入路径：`save()` 落盘前存旧版，
    /// `restore_version()` 覆盖前存当前版。当初只有 `save()` 里写了裁剪，
    /// `restore_version()` 那份是另抄一遍的，抄丢了 DELETE —— 于是
    /// 「反复恢复旧版本」会让版本表一直长（`versions()` 查询自带 LIMIT 5，
    /// 界面上完全看不出来）。两处共用这一份，就不会再各写各的。
    ///
    /// 空白内容直接跳过：历史面板里堆一串空白条目没有意义。
    ///
    /// `respect_gap` 决定是否套用 `VERSION_MIN_GAP_MS` 时间窗口：
    /// - `save()` 传 true —— 连续敲键盘产生的碎片合并成一版
    /// - `restore_version()` 传 false —— 恢复是用户的明确动作，每次都要留痕，
    ///   否则「恢复 A → 恢复 B → 想回 A」就找不到 A 了
    fn push_version(
        conn: &Connection,
        note_id: &str,
        content: &str,
        now: i64,
        respect_gap: bool,
    ) -> AppResult<()> {
        if content.trim().is_empty() {
            return Ok(());
        }

        // 时间窗口：距上一版太近就不新增，但**把上一版的内容更新掉**。
        //
        // 更新而不是跳过，是为了让这一版代表「这段时间里最后的样子」。
        // 若只是跳过，快照会永远停在窗口开始时的样子，用户找回的是
        // 一个他从未真正停留过的中间态。
        //
        // 定位用 `id` 而不是 `created_at`：`restore_version` 不套窗口，
        // 同一毫秒内连续恢复会插入两条时间戳相同的版本，按时间戳 UPDATE
        // 会一次改掉两条。
        if respect_gap {
            let last: Option<(i64, i64, String)> = conn
                .query_row(
                    "SELECT id, created_at, content FROM versions
                     WHERE note_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1",
                    params![note_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .ok();

            if let Some((last_id, last_at, last_content)) = last {
                if now - last_at < VERSION_MIN_GAP_MS {
                    // 内容没变就不动，避免无意义的写盘
                    if last_content != content {
                        conn.execute(
                            "UPDATE versions SET content = ?1 WHERE id = ?2",
                            params![content, last_id],
                        )?;
                    }
                    return Ok(());
                }
            }
        }

        conn.execute(
            "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
            params![note_id, content, now],
        )?;
        Self::prune_versions(conn, note_id)?;
        Ok(())
    }

    /// 按分层档位裁剪版本。
    ///
    /// 时间基准取**最新那一版**而不是"现在"：如果用户半小时没编辑，
    /// "现在"会比所有版本都新很多，按它算窗口会把每一条都划进很老的档位，
    /// 于是刚留下的一版也会被当成年纪很大的旧版删掉。
    /// 以最新版为锚点，窗口的含义才是「相对最近一次编辑」——
    /// 这也正是用户说「一小时前那版」时脑子里的距离。
    fn prune_versions(conn: &Connection, note_id: &str) -> AppResult<()> {
        // 把这条便笺的所有版本按时间倒序取出来（只取 id 与时间，不取正文：
        // 正文可能几十 KB，裁剪用不上，白读一遍是浪费）。
        let mut stmt = conn.prepare(
            "SELECT id, created_at FROM versions
             WHERE note_id = ?1 ORDER BY created_at DESC, id DESC",
        )?;
        let all: Vec<(i64, i64)> = stmt
            .query_map(params![note_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);

        if all.is_empty() {
            return Ok(());
        }

        // 逐条判定「留还是删」。
        //
        // 判定方式：对每一条，找出它落在哪个档位（按**相对最新版的年龄**），
        // 再看它是不是该档位、该时间桶里**最新**的那一条。是则留，否则删。
        //
        // 两个关键设计：
        //
        // 1. **桶按绝对时间算，不按年龄算**。若用 `age / interval`，
        //    每插入一版锚点就往前移，所有桶号跟着漂 —— 上一次判定为
        //    "桶里最新"的那条，这一次可能落到别的桶里，而它原本所在的桶
        //    又冒出一个"最新"。反复裁几次，保留集会被切得七零八落，
        //    时间跨度比固定 5 版还短（实测 6 分钟间隔存 40 次只剩 60 分钟）。
        //    改用 `created_at / interval`，桶边界钉死在挂钟上，
        //    同一版每次判定的桶号都一样，裁剪才是稳定的。
        //
        // 2. **遍历按时间倒序，第一次遇到的即该桶最新**，所以只需记住
        //    桶号、不需要比较年龄，更不需要回过头删掉先前放进来的那条。
        //    早期版本用 `age / interval` 又要比较、又要回删，
        //    复杂度上去了反而错得更隐蔽。
        //
        // 档位窗口仍按「相对最新版」的年龄算：用户说"一小时前那版"时，
        // 指的就是相对最近一次编辑的距离，不是某个绝对时刻。
        let anchor = all[0].1;
        let mut keep: Vec<(i64, i64)> = Vec::new();
        let mut seen_bucket: std::collections::HashSet<(usize, i64)> =
            std::collections::HashSet::new();

        for (id, created_at) in &all {
            // 比锚点还新（同一毫秒插入的并列项）按 0 距离算
            let age = (anchor - created_at).max(0);

            // 找第一个装得下它的档位
            let Some((tier_idx, (_, interval))) = VERSION_TIERS
                .iter()
                .enumerate()
                .find(|(_, (window, _))| age < *window)
            else {
                continue; // 超出最外档 → 删
            };

            // 全留档（interval == 0）：这个窗口里每一条都要
            if *interval == 0 {
                keep.push((*id, *created_at));
                continue;
            }

            // 其余档位按绝对时间桶去重
            let bucket = (tier_idx, created_at.div_euclid(*interval));
            if seen_bucket.insert(bucket) {
                keep.push((*id, *created_at));
            }
        }

        // 硬顶：极端情况下（长时间不间断编辑）桶数仍可能超限，
        // 按时间从新到旧截断。
        keep.sort_by(|a, b| b.1.cmp(&a.1).then(b.0.cmp(&a.0)));
        keep.truncate(MAX_VERSIONS as usize);

        // 一条都不用删就别写这次事务
        if keep.len() == all.len() {
            return Ok(());
        }

        // 批量删除：NOT IN 一次搞定，避免逐条 DELETE 的往返开销
        let placeholders = std::iter::repeat("?")
            .take(keep.len().max(1))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("DELETE FROM versions WHERE note_id = ?1 AND id NOT IN ({placeholders})");
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(note_id.to_string())];
        for (id, _) in &keep {
            params_vec.push(Box::new(*id));
        }
        let refs: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|b| b.as_ref()).collect();
        conn.execute(&sql, refs.as_slice())?;
        Ok(())
    }

    pub fn versions(&self, note_id: &str) -> AppResult<Vec<VersionItem>> {
        // 不再套 LIMIT：分层裁剪已经把条数约束在 MAX_VERSIONS 以内，
        // 再套一层 LIMIT 会让「分层留下 30 天档那几条」在界面上看不见 ——
        // 那正是这次改造要解决的问题（用户找不到一小时前的版本）。
        // MAX_VERSIONS 作为硬顶仍在 prune_versions 里生效。
        let mut stmt = self.conn.prepare(
            "SELECT content, created_at FROM versions
             WHERE note_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![note_id, MAX_VERSIONS], |r| {
            Ok(VersionItem {
                content: r.get(0)?,
                created_at: r.get(1)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 恢复到某个历史版本：当前内容先存为新版本，再覆盖。
    pub fn restore_version(&mut self, note_id: &str, content: &str) -> AppResult<()> {
        let now = Utc::now().timestamp_millis();
        let cur = self.get(note_id)?;
        let cur = cur.ok_or_else(|| AppError::NotFound(format!("便笺 {note_id}")))?;

        let tx = self.conn.transaction()?;
        // 先把当前内容存成一条版本，恢复才可反悔。
        // 不套时间窗口：恢复是明确动作，每次都要留痕。
        Self::push_version(&tx, note_id, &cur.content, now, false)?;
        tx.execute(
            "UPDATE notes SET content = ?1, updated_at = ?2 WHERE id = ?3",
            params![content, now, note_id],
        )?;
        tx.commit()?;
        Ok(())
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

    pub fn save_settings(&self, s: &Settings) -> AppResult<()> {
        let json = serde_json::to_string(s)?;
        self.conn.execute(
            "INSERT INTO settings(key, value) VALUES('app', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )?;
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
            tx.execute(
                "INSERT INTO notes(id, content, color, pinned, remind_state, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, 'none', ?5, ?5)",
                params![new_id(), content, color, pinned, ts],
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
        let tmp_dir = std::env::temp_dir().join(format!("notesbook-rs-{}", new_id()));
        fs::create_dir_all(&tmp_dir)?;

        let cleanup = |dir: &Path| {
            let _ = fs::remove_dir_all(dir);
        };

        // ---- 1. 解包 ----
        let unpacked = (|| -> AppResult<(PathBuf, serde_json::Value)> {
            let file = fs::File::open(src)?;
            let mut zipr = zip::ZipArchive::new(file)?;
            zipr.extract(&tmp_dir)?;
            drop(zipr);

            let manifest_path = tmp_dir.join("manifest.json");
            if !manifest_path.exists() {
                return Err(AppError::Invalid("备份文件缺少 manifest.json".into()));
            }
            let manifest: serde_json::Value =
                serde_json::from_slice(&fs::read(&manifest_path)?)?;

            let db_in_zip = tmp_dir.join("notes.db");
            if !db_in_zip.exists() {
                return Err(AppError::Invalid("备份文件缺少 notes.db".into()));
            }
            Ok((db_in_zip, manifest))
        })();

        let (incoming, manifest) = match unpacked {
            Ok(v) => v,
            Err(e) => {
                cleanup(&tmp_dir);
                return Err(e);
            }
        };

        // 版本校验：高版本备份在旧应用上恢复会导致 schema 不认识
        let schema = manifest
            .get("schemaVersion")
            .and_then(|v| v.as_i64())
            .unwrap_or(1);
        if schema > SCHEMA_VERSION {
            cleanup(&tmp_dir);
            return Err(AppError::Invalid(format!(
                "备份由更新版本的应用创建（schema {schema} > {SCHEMA_VERSION}），请先升级应用"
            )));
        }

        // ---- 2. 校验备份本体 ----
        if !Self::integrity_check(&incoming)? {
            cleanup(&tmp_dir);
            return Err(AppError::Invalid("备份文件损坏，完整性校验未通过".into()));
        }

        let incoming_count: i64 = {
            let c = Connection::open(&incoming)?;
            c.query_row("SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL", [], |r| {
                r.get(0)
            })?
        };

        // ---- 3. 先给当前数据留一份自动备份 ----
        let stamp = Utc::now().format("%Y%m%d-%H%M%S");
        let auto = self
            .data_dir
            .join(format!("notes-auto-{stamp}.nbbackup"));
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

        cleanup(&tmp_dir);

        match result {
            Ok(()) => {
                // 低版本备份补齐新表/索引
                self.migrate()?;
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
        let tmp_dir = std::env::temp_dir().join(format!("notesbook-bk-{}", new_id()));
        fs::create_dir_all(&tmp_dir)?;
        let snap = tmp_dir.join("notes.db");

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
        let manifest_path = tmp_dir.join("manifest.json");
        fs::write(&manifest_path, serde_json::to_vec_pretty(&manifest)?)?;

        if dest.exists() {
            fs::remove_file(dest)?;
        }
        let file = fs::File::create(dest)?;
        let mut zipw = zip::ZipWriter::new(file);
        let opts: zip::write::FileOptions<'_, ()> =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

        zipw.start_file("notes.db", opts)?;
        {
            use std::io::Write;
            let bytes = fs::read(&snap)?;
            zipw.write_all(&bytes)?;
        }
        zipw.start_file("manifest.json", opts)?;
        {
            use std::io::Write;
            zipw.write_all(&fs::read(&manifest_path)?)?;
        }
        zipw.finish()?;

        let size = fs::metadata(dest)?.len();
        let _ = fs::remove_dir_all(&tmp_dir);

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

        for n in &notes {
            let Some(full) = self.get(&n.id)? else { continue };

            let stamp = chrono::DateTime::from_timestamp_millis(n.updated_at)
                .map(|d| d.format("%Y%m%d-%H%M").to_string())
                .unwrap_or_else(|| "00000000-0000".into());
            let base = if n.title.trim().is_empty() {
                "未命名".to_string()
            } else {
                n.title.clone()
            };
            let name = format!("{}-{}.md", stamp, Self::safe_file_name(&base));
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

    /// 把版本表里所有记录的时间往前挪，模拟「过了一段时间」。
    ///
    /// 版本时间戳是 `Utc::now()` 直接取的，测试没法注入时钟；
    /// 而 `VERSION_MIN_GAP_MS` 是 3 分钟，连续调 `save()` 必然落在
    /// 同一个窗口里被合并。想测「窗口外会新增」，只能手动把时间改旧。
    fn age_versions(db: &Db, note_id: &str, delta_ms: i64) {
        db.conn
            .execute(
                "UPDATE versions SET created_at = created_at - ?1 WHERE note_id = ?2",
                params![delta_ms, note_id],
            )
            .unwrap();
    }

    /// 连续保存（间隔小于 `VERSION_MIN_GAP_MS`）只留一条版本，
    /// 且那条版本的内容是**最后**的样子。
    ///
    /// 这是「一边打字一边想，5 个版本只差几个字」的直接对症：
    /// 自动保存 600ms 一次，一分钟能存几十条。若每条都留，
    /// 历史面板里翻五页全是同一个句子的中间态，等于没有历史。
    ///
    /// 关键是**更新而不是跳过** —— 跳过的话窗口内那一条会永远
    /// 停在窗口开始时的样子，用户找回的是他从未停留过的中间态。
    #[test]
    fn save_merges_within_gap_window() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();
        for i in 2..=7 {
            db.save(&n.id, &format!("v{i}")).unwrap();
        }
        let vs = db.versions(&n.id).unwrap();
        assert_eq!(vs.len(), 1, "窗口内应合并成一条，实际 {}", vs.len());
        assert_eq!(vs[0].content, "v6", "合并后的版本应是最后一次保存前的样子");
    }

    /// 跨越时间窗口后每次保存各自成版，且**条数不会无限增长**。
    ///
    /// `save_merges_within_gap_window` 测的是合并，这个测的是合并之外那道防线。
    /// v0.3.3 起上限不再是"固定 5 版"而是分层裁剪，所以断言改为：
    /// 连续存 11 次后条数应该**明显多于 5** ——
    /// 这正是这次改造的目标（5 版只覆盖 15 分钟，找不到一小时前的版本）。
    ///
    /// **步长必须大于桶宽**，这一条是踩出来的。最初这里每步只推
    /// `VERSION_MIN_GAP_MS + 1s` = 181 秒，刚够跨过合并窗口，于是测试
    /// 时而通过时而失败（单跑通、全量跑挂，报「实际 5 条」）。
    /// 原因在于：这些版本都落在第二档（10 分钟~1 小时，5 分钟一桶），
    /// 而 181 秒 < 300 秒，相邻两版**是否同桶取决于运行那一刻的挂钟对齐**——
    /// 大约六成概率同桶，被去重掉一条，只剩 5 条。
    /// 那次去重是**设计如此**（这一档本来就每 5 分钟留一版），不是缺陷；
    /// 错的是测试把条数断言压在了一个随时刻漂移的量上。
    /// 步长取 6 分钟 > 5 分钟桶宽，由 `div_euclid` 的性质可知相邻两版
    /// 必然落在不同桶，条数就与挂钟无关了。
    #[test]
    fn save_keeps_versions_beyond_five() {
        // 6 分钟：大于第二档 5 分钟的桶宽（见 VERSION_TIERS），
        // 保证每一步都换桶；同时大于 3 分钟的合并窗口，保证真的新增一版。
        const STEP_MS: i64 = 6 * 60 * 1000;
        assert!(STEP_MS > VERSION_MIN_GAP_MS);
        assert!(STEP_MS > 300_000, "步长必须大于第二档桶宽 5 分钟");

        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();
        for i in 2..=12 {
            // 每存一版就把已有的版本时间往前推，让下一次 save 落在窗口外
            db.save(&n.id, &format!("v{i}")).unwrap();
            age_versions(&db, &n.id, STEP_MS);
        }
        let vs = db.versions(&n.id).unwrap();
        assert!(
            vs.len() > 5,
            "分层保留应留下 5 版以上（覆盖更久），实际 {} 条",
            vs.len()
        );
        assert!(
            vs.len() <= MAX_VERSIONS as usize,
            "无论如何不该超过硬顶 {MAX_VERSIONS}，实际 {}",
            vs.len()
        );
    }

    /// 分层裁剪：近期密、远期疏。
    ///
    /// 直接用精确时间戳造数据，而不是靠 `save()` + `age_versions()`：
    /// 后者会把**所有**版本一起往前推，得到的分布并不均匀，
    /// 断言"跨度至少多少"会变成测测试桩本身的行为。
    /// 这里要验的是剪裁规则，时间轴就得是可控的。
    #[test]
    fn prune_keeps_wide_time_span() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();

        // 造 120 版，间隔 6 分钟（跨度约 12 小时）
        let now = chrono::Utc::now().timestamp_millis();
        for i in 0..120 {
            let at = now - (120 - i) * 6 * 60 * 1000;
            db.conn
                .execute(
                    "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
                    params![n.id, format!("第 {i} 版"), at],
                )
                .unwrap();
        }
        Db::prune_versions(&db.conn, &n.id).unwrap();

        let vs = db.versions(&n.id).unwrap();
        assert!(!vs.is_empty());

        let newest = vs.iter().map(|v| v.created_at).max().unwrap();
        let oldest = vs.iter().map(|v| v.created_at).min().unwrap();
        let span_min = (newest - oldest) / 1000 / 60;

        // 旧实现（5 版 × 3 分钟合并窗口）最多覆盖 15 分钟。
        // 这里要求至少 10 小时，即基本保住 12 小时的编辑历史。
        assert!(
            span_min >= 600,
            "版本时间跨度只有 {span_min} 分钟，覆盖不到 10 小时（共 {} 条）",
            vs.len()
        );
        assert!(vs.len() <= MAX_VERSIONS as usize, "不该突破硬顶");
        // 越近越密：最近 10 分钟内的应比最远 10 分钟内的密
        let recent = vs.iter().filter(|v| newest - v.created_at < 10 * 60 * 1000).count();
        let ancient = vs
            .iter()
            .filter(|v| newest - v.created_at > 11 * 3600 * 1000)
            .count();
        assert!(
            recent >= ancient,
            "近期应不比远期稀疏：近 {recent} 条 vs 远 {ancient} 条"
        );
    }

    /// 超出最外档（30 天）的版本会被清掉。
    ///
    /// 没有这条，分层就成了"只加不删"：用户几个月前的一堆版本永远堆在表里。
    #[test]
    fn prune_drops_versions_older_than_last_tier() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();

        let now = chrono::Utc::now().timestamp_millis();
        // 三条：60 天前（该删）、1 天前（该留）、刚刚（该留）
        for (content, age_days) in [("很久以前", 60i64), ("昨天", 1), ("刚刚", 0)] {
            db.conn
                .execute(
                    "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
                    params![n.id, content, now - age_days * 24 * 60 * 60 * 1000],
                )
                .unwrap();
        }
        Db::prune_versions(&db.conn, &n.id).unwrap();

        let vs = db.versions(&n.id).unwrap();
        let kept: Vec<&str> = vs.iter().map(|v| v.content.as_str()).collect();
        assert!(
            !kept.contains(&"很久以前"),
            "60 天前的版本应被清掉，实际还在：{kept:?}"
        );
        assert!(kept.contains(&"昨天"), "1 天前的版本应保留，实际：{kept:?}");
        assert!(kept.contains(&"刚刚"), "最新版必须保留，实际：{kept:?}");
    }

    /// 少量版本（都在最内档内）一条都不该被删。
    ///
    /// 这是最容易被写坏的边界：分层逻辑若把"10 分钟内全留"写成
    /// "10 分钟内只留一条"，用户刚改完想反悔一步会发现历史是空的。
    #[test]
    fn prune_keeps_all_within_innermost_tier() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();

        let now = chrono::Utc::now().timestamp_millis();
        // 4 版都在最内档（10 分钟）内
        for i in 0..4 {
            db.conn
                .execute(
                    "INSERT INTO versions(note_id, content, created_at) VALUES(?1, ?2, ?3)",
                    params![n.id, format!("第 {i} 版"), now - i * 60 * 1000],
                )
                .unwrap();
        }
        Db::prune_versions(&db.conn, &n.id).unwrap();

        let vs = db.versions(&n.id).unwrap();
        assert_eq!(
            vs.len(),
            4,
            "最内档内的版本应全部保留，实际只留了 {} 条",
            vs.len()
        );
    }

    /// 恢复后版本表也必须被裁剪。
    ///
    /// `save()` 插入后走 `push_version` → 裁剪，`restore_version()` 是另一条
    /// 独立的写入路径，当初就漏过这一步。因为 `versions()` 曾经自带
    /// `LIMIT 5`，界面上永远只看到 5 条，**从 UI 完全看不出异常** ——
    /// 只有直接数表里的行才会暴露：反复「恢复旧版本」会让这张表一直长。
    ///
    /// 现在 `versions()` 不再截断（分层已经约束了条数），所以这条更关键：
    /// 一旦裁剪漏了，界面会直接显示几百条。
    #[test]
    fn restore_version_keeps_versions() {
        let mut db = tmp_db();
        let n = db.create("v1", None, false).unwrap();
        for i in 2..=7 {
            db.save(&n.id, &format!("v{i}")).unwrap();
        }
        // 反复恢复到最早的那一版，每恢复一次就多插一条版本记录
        for _ in 0..40 {
            db.restore_version(&n.id, "v1").unwrap();
        }

        let rows: i64 = db
            .conn
            .query_row(
                "SELECT COUNT(*) FROM versions WHERE note_id = ?1",
                params![n.id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            rows <= MAX_VERSIONS,
            "版本表涨到 {rows} 条，超过硬顶 {MAX_VERSIONS}，restore_version 没有裁剪"
        );
    }

    /// 恢复不受时间窗口约束：每次恢复都要留痕。
    ///
    /// 否则「恢复 A → 恢复 B → 想回 A」里 A 会被合并掉，
    /// 用户点两下就把退路走没了。
    #[test]
    fn restore_bypasses_gap_window() {
        let mut db = tmp_db();
        let n = db.create("原始", None, false).unwrap();
        // 先造一条版本，再在同一毫秒量级内反复恢复
        db.save(&n.id, "改了一版").unwrap();
        let before = db.versions(&n.id).unwrap().len();
        db.restore_version(&n.id, "原始").unwrap();
        let after = db.versions(&n.id).unwrap().len();
        assert!(
            after > before,
            "连续恢复应新增版本，实际 {before} → {after}（被窗口合并了）"
        );
    }

    /// 恢复语义：当前内容先入库，正文才被覆盖。
    ///
    /// 也就是「改错了能反悔」这件事必须双向 —— 恢复本身也要可反悔，
    /// 否则点一下「恢复此版本」就把刚写的东西永久弄丢了。
    #[test]
    fn restore_version_saves_current_first() {
        let mut db = tmp_db();
        let n = db.create("原始", None, false).unwrap();
        db.save(&n.id, "第二版").unwrap();

        db.restore_version(&n.id, "原始").unwrap();

        assert_eq!(db.get(&n.id).unwrap().unwrap().content, "原始");
        let vs = db.versions(&n.id).unwrap();
        assert!(
            vs.iter().any(|v| v.content == "第二版"),
            "被覆盖掉的「第二版」应留在历史里，实际版本表：{:?}",
            vs.iter().map(|v| &v.content).collect::<Vec<_>>()
        );
    }

    /// 空正文不写版本记录 —— 免得历史面板里堆一串空白条目。
    #[test]
    fn restore_version_skips_empty_current() {
        let mut db = tmp_db();
        let n = db.create("原始", None, false).unwrap();
        db.restore_version(&n.id, "改过的").unwrap();

        // 恢复完之后当前内容非空，但假设用户把它清空再恢复一次
        db.save(&n.id, "   ").unwrap();
        let before = db.versions(&n.id).unwrap().len();
        db.restore_version(&n.id, "原始").unwrap();
        // 只该多出「改过的」那条，空白的「   」不占版本
        let after = db.versions(&n.id).unwrap();
        assert_eq!(after.len(), before + 1);
        assert!(after.iter().all(|v| !v.content.trim().is_empty()));
    }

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
        let moved = db.trash_many(&[n.id.clone()]).unwrap();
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
        let n = db.set_color_many(&[a.id.clone()], None).unwrap();
        assert_eq!(n, 1);
        assert_eq!(db.get(&a.id).unwrap().unwrap().color, None, "传 None 表示清空颜色");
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
        assert!(db.versions(&n.id).unwrap().is_empty());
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
        assert!(db.versions(&old.id).unwrap().is_empty());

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

    /// 空白但设了提醒的便笺不清 —— 那可能是"先占位再填"，删了提醒就没了。
    #[test]
    fn drop_empty_drafts_keeps_reminder_notes() {
        let mut db = tmp_db();
        let n = db.create("", None, true).unwrap();
        let at = Utc::now().timestamp_millis() + 3_600_000;
        db.set_reminder(&n.id, at).unwrap();

        assert_eq!(db.drop_empty_drafts(None).unwrap(), 0);
        assert_eq!(titles(&db).len(), 1);
    }

    /// 空白草稿是彻底删除，不该进回收站（它们从没承载过内容）。
    #[test]
    fn dropped_drafts_do_not_enter_trash() {
        let mut db = tmp_db();
        db.create("", None, true).unwrap();
        db.drop_empty_drafts(None).unwrap();
        assert!(
            db.list("", None, true).unwrap().is_empty(),
            "空白草稿不该出现在回收站里"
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
                     ('app', '{{\"theme\":\"light\",\"fontSize\":\"large\",\"sidebarWidth\":300}}');",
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

        // 4) 提醒没被清：到点能被取出来（提醒的"错过补偿"全靠这个查询）
        let due = db.due_reminders(now).unwrap();
        assert_eq!(due.len(), 1, "老库里的提醒丢了");
        assert_eq!(due[0].id, "n-remind");

        // 5) 历史版本还在，条数不变
        assert_eq!(db.versions("n-normal").unwrap().len(), 2, "历史版本被清掉了");

        // 6) 设置在：老 JSON 缺字段（fontFamily / globalShortcut / 首启引导标记），
        //    必须靠 serde default 兜住，而不是整份回落到默认值。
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
        assert_eq!(v, "3");

        let _ = fs::remove_file(&p);
    }
}
