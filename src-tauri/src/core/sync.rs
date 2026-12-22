//! GitHub 同步：快照格式、合并算法与推拉编排。
//!
//! 一次同步 = 拉取远端 → 与本地合并（纯函数）→ 落本地 → 必要时推送。
//! 合并规则：每条便笺 / 每个墓碑 / 每个配置字段各有一个 (时间, 设备 id, ...) 排序键，
//! 大者胜（LWW）。规则幂等且可交换，所以两台设备不管谁先同步都会收敛到同一结果。

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::core::db::{Db, SyncApplyStats};
use crate::core::github::{GhError, Github, NewTreeEntry};
use crate::error::{AppError, AppResult};
use crate::model::{
    RepoRef, Settings, SettingsMeta, Stamp, SyncNote, SyncResult, SyncTombstone,
};

pub const FORMAT: u32 = 1;
pub const DIR: &str = "notes-book";
pub const NOTES_PATH: &str = "notes-book/notes.json";
pub const SETTINGS_PATH: &str = "notes-book/settings.json";
/// 墓碑保留 180 天，过期后清掉，否则墓碑表只增不减。
/// 代价是离线超过 180 天的设备可能把已删便笺带回来 —— 个人便笺可接受。
pub const TOMBSTONE_RETENTION_MS: i64 = 180 * 86_400_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct NotesFile {
    pub format: u32,
    pub notes: Vec<SyncNote>,
    pub tombstones: Vec<SyncTombstone>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stamped<T> {
    pub value: T,
    pub modified_at: i64,
    #[serde(default)]
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteSettings {
    pub theme: Option<Stamped<String>>,
    pub font_size: Option<Stamped<String>>,
    pub font_family: Option<Stamped<String>>,
    pub sidebar_width: Option<Stamped<i64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsFile {
    pub format: u32,
    pub settings: RemoteSettings,
}

// ---------- 本地快照 ----------

pub fn local_notes_file(db: &Db) -> AppResult<NotesFile> {
    let mut notes = db.sync_notes()?;
    notes.sort_by(|a, b| a.id.cmp(&b.id));
    let mut tombstones = db.sync_tombstones()?;
    tombstones.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(NotesFile {
        format: FORMAT,
        notes,
        tombstones,
    })
}

pub fn local_settings_file(db: &Db) -> AppResult<SettingsFile> {
    let s = db.settings();
    let meta = db.sync_state().settings_meta;
    Ok(SettingsFile {
        format: FORMAT,
        settings: RemoteSettings {
            theme: Some(Stamped {
                value: s.theme,
                modified_at: meta.theme.modified_at,
                device_id: meta.theme.device_id,
            }),
            font_size: Some(Stamped {
                value: s.font_size,
                modified_at: meta.font_size.modified_at,
                device_id: meta.font_size.device_id,
            }),
            font_family: Some(Stamped {
                value: s.font_family,
                modified_at: meta.font_family.modified_at,
                device_id: meta.font_family.device_id,
            }),
            sidebar_width: Some(Stamped {
                value: s.sidebar_width,
                modified_at: meta.sidebar_width.modified_at,
                device_id: meta.sidebar_width.device_id,
            }),
        },
    })
}

pub(crate) fn pretty<T: Serialize>(v: &T) -> AppResult<String> {
    let mut s = serde_json::to_string_pretty(v)?;
    s.push('\n');
    Ok(s)
}

// ---------- 合并 ----------

type Rank = (i64, String, u8, String);

fn note_rank(n: &SyncNote) -> Rank {
    (n.modified_at, n.device_id.clone(), 0, n.content.clone())
}

fn tomb_rank(t: &SyncTombstone) -> Rank {
    (t.purged_at, t.device_id.clone(), 1, String::new())
}

enum Winner {
    Note(SyncNote),
    Tomb(SyncTombstone),
}

impl Winner {
    fn id(&self) -> &str {
        match self {
            Winner::Note(n) => &n.id,
            Winner::Tomb(t) => &t.id,
        }
    }
    fn rank(&self) -> Rank {
        match self {
            Winner::Note(n) => note_rank(n),
            Winner::Tomb(t) => tomb_rank(t),
        }
    }
}

/// 合并便笺与墓碑。
///
/// 便笺与墓碑在同一个 id 空间里比较（墓碑也占一个 id）：
/// 时间晚者胜；同时间按设备 id、是否墓碑、正文的字典序决出唯一胜者。
/// 先决出胜者再丢弃过期墓碑 —— 反过来做会让更老的便笺复活。
pub fn merge_notes(local: &NotesFile, remote: &NotesFile, now: i64) -> NotesFile {
    let mut map: BTreeMap<String, Winner> = BTreeMap::new();
    let mut offer = |w: Winner| {
        let id = w.id().to_string();
        let replace = match map.get(&id) {
            None => true,
            Some(cur) => w.rank() > cur.rank(),
        };
        if replace {
            map.insert(id, w);
        }
    };
    for n in local.notes.iter().chain(remote.notes.iter()) {
        offer(Winner::Note(n.clone()));
    }
    for t in local.tombstones.iter().chain(remote.tombstones.iter()) {
        offer(Winner::Tomb(t.clone()));
    }
    let mut notes = Vec::new();
    let mut tombstones = Vec::new();
    for (_, w) in map {
        match w {
            Winner::Note(n) => notes.push(n),
            Winner::Tomb(t) => {
                if now - t.purged_at <= TOMBSTONE_RETENTION_MS {
                    tombstones.push(t);
                }
            }
        }
    }
    NotesFile {
        format: FORMAT,
        notes,
        tombstones,
    }
}

/// 远端数据可能被手工改过或来自未来版本：非法值直接当没有这一项，
/// 不能让一个坏主题把本地设置写成空字符串。
fn sanitize_settings(mut r: RemoteSettings) -> RemoteSettings {
    let ok = |s: &Option<Stamped<String>>, allowed: &[&str]| -> bool {
        s.as_ref()
            .map(|x| allowed.contains(&x.value.as_str()))
            .unwrap_or(true)
    };
    if !ok(&r.theme, &["system", "light", "dark"]) {
        r.theme = None;
    }
    if !ok(&r.font_size, &["sm", "md", "lg"]) {
        r.font_size = None;
    }
    if !ok(
        &r.font_family,
        &["system", "yahei", "source", "kaiti", "dengxian"],
    ) {
        r.font_family = None;
    }
    if let Some(w) = &mut r.sidebar_width {
        w.value = w.value.clamp(160, 600);
    }
    r
}

fn pick_stamped<T: Clone + Ord>(
    a: Option<&Stamped<T>>,
    b: Option<&Stamped<T>>,
) -> Option<Stamped<T>> {
    match (a, b) {
        (None, None) => None,
        (Some(x), None) => Some(x.clone()),
        (None, Some(y)) => Some(y.clone()),
        (Some(x), Some(y)) => {
            let kx = (x.modified_at, &x.device_id, &x.value);
            let ky = (y.modified_at, &y.device_id, &y.value);
            if kx >= ky {
                Some(x.clone())
            } else {
                Some(y.clone())
            }
        }
    }
}

/// 配置按字段 LWW：改主题和改字体互不覆盖。
pub fn merge_settings(local: &SettingsFile, remote: &SettingsFile) -> SettingsFile {
    let r = sanitize_settings(remote.settings.clone());
    SettingsFile {
        format: FORMAT,
        settings: RemoteSettings {
            theme: pick_stamped(local.settings.theme.as_ref(), r.theme.as_ref()),
            font_size: pick_stamped(local.settings.font_size.as_ref(), r.font_size.as_ref()),
            font_family: pick_stamped(local.settings.font_family.as_ref(), r.font_family.as_ref()),
            sidebar_width: pick_stamped(
                local.settings.sidebar_width.as_ref(),
                r.sidebar_width.as_ref(),
            ),
        },
    }
}

/// 从快照里的配置戳还原出本地 settings_meta（恢复历史版本时用）。
pub fn settings_meta_of(f: &SettingsFile) -> SettingsMeta {
    SettingsMeta {
        theme: stamp_of(f.settings.theme.as_ref()),
        font_size: stamp_of(f.settings.font_size.as_ref()),
        font_family: stamp_of(f.settings.font_family.as_ref()),
        sidebar_width: stamp_of(f.settings.sidebar_width.as_ref()),
    }
}

fn stamp_of<T>(s: Option<&Stamped<T>>) -> Stamp {
    match s {
        Some(x) => Stamp {
            modified_at: x.modified_at,
            device_id: x.device_id.clone(),
        },
        None => Stamp::default(),
    }
}

// ---------- 落本地 ----------

pub struct ApplyOutcome {
    pub stats: SyncApplyStats,
    pub settings_changed: bool,
}

pub fn apply_merge(
    db: &mut Db,
    merged_notes: &NotesFile,
    merged_settings: &SettingsFile,
) -> AppResult<ApplyOutcome> {
    let local_notes = local_notes_file(db)?;
    let notes_changed = pretty(merged_notes)? != pretty(&local_notes)?;
    let stats = if notes_changed {
        db.apply_sync_notes(&merged_notes.notes, &merged_notes.tombstones)?
    } else {
        SyncApplyStats::default()
    };

    let local_settings = local_settings_file(db)?;
    let settings_changed = pretty(merged_settings)? != pretty(&local_settings)?;
    if settings_changed {
        let cur = db.settings();
        let m = &merged_settings.settings;
        let next = Settings {
            theme: m
                .theme
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.theme.clone()),
            font_size: m
                .font_size
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.font_size.clone()),
            font_family: m
                .font_family
                .as_ref()
                .map(|x| x.value.clone())
                .unwrap_or_else(|| cur.font_family.clone()),
            sidebar_width: m
                .sidebar_width
                .as_ref()
                .map(|x| x.value)
                .unwrap_or(cur.sidebar_width),
            close_to_tray_hint_shown: cur.close_to_tray_hint_shown,
            global_shortcut: cur.global_shortcut.clone(),
        };
        db.save_settings_silent(&next)?;
        let mut st = db.sync_state();
        st.settings_meta = SettingsMeta {
            theme: stamp_of(m.theme.as_ref()),
            font_size: stamp_of(m.font_size.as_ref()),
            font_family: stamp_of(m.font_family.as_ref()),
            sidebar_width: stamp_of(m.sidebar_width.as_ref()),
        };
        db.save_sync_state(&st)?;
    }
    Ok(ApplyOutcome {
        stats,
        settings_changed,
    })
}

// ---------- 远端读写 ----------

#[derive(Debug, Clone)]
pub struct RemoteState {
    pub head: Option<String>,
    pub root_tree: Option<String>,
    pub notes_text: Option<String>,
    pub settings_text: Option<String>,
    pub notes_file: NotesFile,
    pub settings_file: SettingsFile,
}

impl RemoteState {
    fn empty() -> Self {
        Self {
            head: None,
            root_tree: None,
            notes_text: None,
            settings_text: None,
            notes_file: NotesFile {
                format: FORMAT,
                ..Default::default()
            },
            settings_file: SettingsFile {
                format: FORMAT,
                ..Default::default()
            },
        }
    }
}

fn parse_notes_file(text: &str) -> Result<NotesFile, GhError> {
    let mut f: NotesFile = serde_json::from_str(text).map_err(|e| {
        GhError::Invalid(format!(
            "仓库里的 notes-book/notes.json 无法解析：{e}"
        ))
    })?;
    if f.format > FORMAT {
        return Err(GhError::Invalid(format!(
            "仓库里的同步数据由更新版本的应用创建（format {} > {FORMAT}），请先升级应用",
            f.format
        )));
    }
    f.format = FORMAT;
    f.notes.sort_by(|a, b| a.id.cmp(&b.id));
    f.tombstones.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(f)
}

fn parse_settings_file(text: &str) -> Result<SettingsFile, GhError> {
    let mut f: SettingsFile = serde_json::from_str(text).map_err(|e| {
        GhError::Invalid(format!(
            "仓库里的 notes-book/settings.json 无法解析：{e}"
        ))
    })?;
    if f.format > FORMAT {
        return Err(GhError::Invalid(format!(
            "仓库里的同步数据由更新版本的应用创建（format {} > {FORMAT}），请先升级应用",
            f.format
        )));
    }
    f.format = FORMAT;
    Ok(f)
}

/// 拉取远端当前快照。空仓库 / 还没有 notes-book 目录都视为空快照，不是错误。
pub fn fetch_remote(client: &Github, token: &str, repo: &RepoRef) -> Result<RemoteState, GhError> {
    let Some(head) = client.get_branch_head(token, &repo.owner, &repo.name, &repo.default_branch)?
    else {
        return Ok(RemoteState::empty());
    };
    fetch_at(client, token, repo, &head)
}

/// 拉取指定 commit 的快照；「从云端恢复」按历史版本取文件也用它。
pub fn fetch_at(
    client: &Github,
    token: &str,
    repo: &RepoRef,
    head: &str,
) -> Result<RemoteState, GhError> {
    let root_tree = client.get_commit_tree(token, &repo.owner, &repo.name, head)?;
    let root_entries = client.get_tree(token, &repo.owner, &repo.name, &root_tree)?;
    let Some(dir) = root_entries
        .iter()
        .find(|e| e.path == DIR && e.kind == "tree")
    else {
        let mut empty = RemoteState::empty();
        empty.head = Some(head.to_string());
        empty.root_tree = Some(root_tree);
        return Ok(empty);
    };
    let dir_entries = client.get_tree(token, &repo.owner, &repo.name, &dir.sha)?;
    let find = |name: &str| {
        dir_entries
            .iter()
            .find(|e| e.path == name && e.kind == "blob")
            .map(|e| e.sha.clone())
    };
    let notes_sha = find("notes.json");
    let settings_sha = find("settings.json");
    let notes_text = match &notes_sha {
        Some(sha) => Some(client.get_blob_text(token, &repo.owner, &repo.name, sha)?),
        None => None,
    };
    let settings_text = match &settings_sha {
        Some(sha) => Some(client.get_blob_text(token, &repo.owner, &repo.name, sha)?),
        None => None,
    };
    let notes_file = match &notes_text {
        Some(t) => parse_notes_file(t)?,
        None => NotesFile {
            format: FORMAT,
            ..Default::default()
        },
    };
    let settings_file = match &settings_text {
        Some(t) => parse_settings_file(t)?,
        None => SettingsFile {
            format: FORMAT,
            ..Default::default()
        },
    };
    Ok(RemoteState {
        head: Some(head.to_string()),
        root_tree: Some(root_tree),
        notes_text,
        settings_text,
        notes_file,
        settings_file,
    })
}

/// 一次原子提交：两个 blob → 新 tree（base_tree 保留仓库其它文件）→ commit → 移动分支。
/// 绝不 force push：远端前进时返回 Conflict，由调用方重新拉取合并。
#[allow(clippy::too_many_arguments)]
pub fn push_remote(
    client: &Github,
    token: &str,
    repo: &RepoRef,
    remote: &RemoteState,
    notes_text: &str,
    settings_text: &str,
    message: &str,
) -> Result<String, GhError> {
    let notes_sha = client.create_blob(token, &repo.owner, &repo.name, notes_text)?;
    let settings_sha = client.create_blob(token, &repo.owner, &repo.name, settings_text)?;
    let entries = [
        NewTreeEntry::blob(NOTES_PATH, &notes_sha),
        NewTreeEntry::blob(SETTINGS_PATH, &settings_sha),
    ];
    let tree = client.create_tree(
        token,
        &repo.owner,
        &repo.name,
        remote.root_tree.as_deref(),
        &entries,
    )?;
    let parents: Vec<String> = remote.head.iter().cloned().collect();
    let commit = client.create_commit(token, &repo.owner, &repo.name, message, &tree, &parents)?;
    match &remote.head {
        Some(_) => client.update_branch(token, &repo.owner, &repo.name, &repo.default_branch, &commit)?,
        None => client.create_branch_ref(token, &repo.owner, &repo.name, &repo.default_branch, &commit)?,
    }
    Ok(commit)
}

// ---------- 编排 ----------

#[derive(Debug, Clone)]
pub struct RunOutcome {
    pub result: SyncResult,
    pub changed_note_ids: Vec<String>,
    pub removed_note_ids: Vec<String>,
    pub settings_changed: bool,
}

fn map_gh(db_lock: &Mutex<Db>, e: GhError) -> AppError {
    if matches!(e, GhError::Auth) {
        // token 失效：删掉凭据并清掉登录态，设置页会回到「登录 GitHub」。
        let _ = crate::core::secret::delete_token();
        if let Ok(db) = db_lock.lock() {
            let mut st = db.sync_state();
            st.user = None;
            let _ = db.save_sync_state(&st);
        }
    }
    AppError::from(e)
}

pub fn run(db_lock: &Mutex<Db>, token: &str, now: i64) -> AppResult<RunOutcome> {
    run_with(&Github::new(), db_lock, token, now)
}

pub fn run_with(
    client: &Github,
    db_lock: &Mutex<Db>,
    token: &str,
    now: i64,
) -> AppResult<RunOutcome> {
    let r = run_inner(client, db_lock, token, now);
    if let Err(e) = &r {
        if let Ok(db) = db_lock.lock() {
            let mut st = db.sync_state();
            st.last_attempt_at = Some(now);
            st.last_result = Some("error".into());
            st.last_error = Some(e.to_string());
            let _ = db.save_sync_state(&st);
        }
    }
    r
}

fn run_inner(
    client: &Github,
    db_lock: &Mutex<Db>,
    token: &str,
    now: i64,
) -> AppResult<RunOutcome> {
    let lock_err = |e: std::sync::PoisonError<std::sync::MutexGuard<'_, Db>>| {
        AppError::Db(format!("数据库锁不可用：{e}"))
    };
    let mut last_err: Option<AppError> = None;
    for attempt in 0..3 {
        let repo = {
            let db = db_lock.lock().map_err(lock_err)?;
            db.sync_state()
                .repo
                .ok_or_else(|| AppError::Invalid("还没有绑定同步仓库".into()))?
        };
        let remote = fetch_remote(client, token, &repo).map_err(|e| map_gh(db_lock, e))?;

        // 网络请求不持锁；合并与落库在同一把锁内用**当前**本地数据重算，
        // 这样同步途中用户继续打字，新内容也会被纳入合并，不会丢。
        let (merged_notes, merged_settings, apply) = {
            let mut db = db_lock.lock().map_err(lock_err)?;
            let local_notes = local_notes_file(&db)?;
            let local_settings = local_settings_file(&db)?;
            let merged_notes = merge_notes(&local_notes, &remote.notes_file, now);
            let merged_settings = merge_settings(&local_settings, &remote.settings_file);
            let apply = apply_merge(&mut db, &merged_notes, &merged_settings)?;
            let mut st = db.sync_state();
            st.last_attempt_at = Some(now);
            db.save_sync_state(&st)?;
            (merged_notes, merged_settings, apply)
        };

        let notes_text = pretty(&merged_notes)?;
        let settings_text = pretty(&merged_settings)?;
        let remote_changed = remote.notes_text.as_deref() != Some(notes_text.as_str())
            || remote.settings_text.as_deref() != Some(settings_text.as_str());

        let mut pushed = false;
        let mut commit = remote.head.clone();
        if remote_changed {
            let message = format!("便笺同步：{} 条", merged_notes.notes.len());
            match push_remote(
                client,
                token,
                &repo,
                &remote,
                &notes_text,
                &settings_text,
                &message,
            ) {
                Ok(sha) => {
                    commit = Some(sha);
                    pushed = true;
                }
                // 远端在同步期间前进了：重新拉取合并，最多 3 次。
                Err(GhError::Conflict) if attempt < 2 => {
                    last_err = Some(GhError::Conflict.into());
                    continue;
                }
                Err(e) => return Err(map_gh(db_lock, e)),
            }
        }

        let pulled = apply.stats.changed_note_ids.len() + apply.stats.removed_note_ids.len();
        let total_notes = merged_notes
            .notes
            .iter()
            .filter(|n| n.deleted_at.is_none())
            .count();
        let message = if pushed {
            format!("已同步：本地更新 {pulled} 条，已推送到 GitHub")
        } else if pulled > 0 {
            format!("已从 GitHub 拉取 {pulled} 条更新")
        } else {
            "已是最新".to_string()
        };
        let result = SyncResult {
            pulled,
            pushed,
            total_notes,
            commit: commit.clone(),
            message,
        };
        {
            let db = db_lock.lock().map_err(lock_err)?;
            let mut st = db.sync_state();
            st.last_sync_at = Some(now);
            st.last_attempt_at = Some(now);
            st.last_commit = commit;
            st.last_result = Some("ok".into());
            st.last_error = None;
            st.last_message = Some(result.message.clone());
            db.save_sync_state(&st)?;
        }
        return Ok(RunOutcome {
            result,
            changed_note_ids: apply.stats.changed_note_ids,
            removed_note_ids: apply.stats.removed_note_ids,
            settings_changed: apply.settings_changed,
        });
    }
    Err(last_err.unwrap_or_else(|| {
        AppError::External("同步冲突：远端在同步期间连续变化，请稍后再试".into())
    }))
}

/// 供命令层构造 `SyncState` 默认值时的辅助（测试也用）。
#[cfg(test)]
pub fn default_state_with_repo(repo: RepoRef) -> crate::model::SyncState {
    crate::model::SyncState {
        repo: Some(repo),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::github::{HttpRequest, HttpResponse, Transport};
    use crate::core::db::Db;
    use crate::model::GithubUser;
    use std::sync::Arc;

    fn note(id: &str, content: &str, modified_at: i64, device: &str) -> SyncNote {
        SyncNote {
            id: id.into(),
            content: content.into(),
            color: None,
            pinned: false,
            created_at: 1,
            updated_at: modified_at,
            deleted_at: None,
            modified_at,
            device_id: device.into(),
        }
    }

    fn tomb(id: &str, purged_at: i64, device: &str) -> SyncTombstone {
        SyncTombstone {
            id: id.into(),
            purged_at,
            device_id: device.into(),
        }
    }

    fn notes_file(notes: Vec<SyncNote>, tombstones: Vec<SyncTombstone>) -> NotesFile {
        NotesFile {
            format: FORMAT,
            notes,
            tombstones,
        }
    }

    fn tmp_db() -> (Arc<Mutex<Db>>, std::path::PathBuf) {
        let p = std::env::temp_dir().join(format!(
            "nb-sync-test-{}-{}.db",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        (Arc::new(Mutex::new(Db::open(&p).unwrap())), p)
    }

    #[test]
    fn merge_is_commutative_and_idempotent() {
        let a = notes_file(vec![note("n1", "a1", 100, "da"), note("n2", "a2", 300, "da")], vec![tomb("n3", 200, "da")]);
        let b = notes_file(vec![note("n1", "b1", 200, "db"), note("n4", "b4", 50, "db")], vec![tomb("n3", 250, "db")]);
        let ab = merge_notes(&a, &b, 1000);
        let ba = merge_notes(&b, &a, 1000);
        assert_eq!(ab, ba, "合并必须可交换");
        assert_eq!(merge_notes(&ab, &b, 1000), ab, "再合一次结果不能变");
        assert_eq!(merge_notes(&a, &ab, 1000), ab);
        let n1 = ab.notes.iter().find(|n| n.id == "n1").unwrap();
        assert_eq!(n1.content, "b1", "时间晚者胜");
        let n2 = ab.notes.iter().find(|n| n.id == "n2").unwrap();
        assert_eq!(n2.content, "a2", "只在一侧存在的保留");
        assert_eq!(ab.tombstones.len(), 1);
        assert_eq!(ab.tombstones[0].purged_at, 250);
    }

    #[test]
    fn ties_break_by_device_then_content() {
        let a = notes_file(vec![note("n1", "zzz", 100, "da")], vec![]);
        let b = notes_file(vec![note("n1", "aaa", 100, "db")], vec![]);
        let m = merge_notes(&a, &b, 1000);
        assert_eq!(m.notes[0].content, "aaa", "同时间设备 id 大者胜");
        let c = notes_file(vec![note("n1", "bbb", 100, "db")], vec![]);
        let m2 = merge_notes(&a, &c, 1000);
        assert_eq!(m2.notes[0].content, "bbb", "同设备同时间按正文确定性地取大");
        assert_eq!(merge_notes(&c, &a, 1000), m2);
    }

    #[test]
    fn tombstone_beats_older_note_and_expires_only_after_winning() {
        let local = notes_file(vec![note("n1", "old", 100, "da")], vec![]);
        let remote = notes_file(vec![], vec![tomb("n1", 200, "db")]);
        let m = merge_notes(&local, &remote, 1000);
        assert!(m.notes.is_empty(), "墓碑更晚，便笺应消失");
        assert_eq!(m.tombstones.len(), 1);
        // 180 天后：墓碑过期被清掉，但便笺不能复活
        let later = 200 + TOMBSTONE_RETENTION_MS + 1;
        let expired = merge_notes(&local, &remote, later);
        assert!(expired.notes.is_empty(), "过期墓碑不能让更老的便笺复活");
        assert!(expired.tombstones.is_empty(), "过期墓碑应被清掉");
        // 便笺比墓碑更新：便笺胜，墓碑消失
        let newer = notes_file(vec![note("n1", "new", 300, "da")], vec![]);
        let win = merge_notes(&newer, &remote, 1000);
        assert_eq!(win.notes.len(), 1);
        assert!(win.tombstones.is_empty());
    }

    fn stamped<T>(value: T, t: i64, dev: &str) -> Stamped<T> {
        Stamped {
            value,
            modified_at: t,
            device_id: dev.into(),
        }
    }

    #[test]
    fn settings_merge_is_per_field_and_sanitizes_remote() {
        let local = SettingsFile {
            format: FORMAT,
            settings: RemoteSettings {
                theme: Some(stamped("light".into(), 200, "da")),
                font_size: Some(stamped("md".into(), 100, "da")),
                font_family: Some(stamped("system".into(), 100, "da")),
                sidebar_width: Some(stamped(258, 100, "da")),
            },
        };
        let remote = SettingsFile {
            format: FORMAT,
            settings: RemoteSettings {
                theme: Some(stamped("dark".into(), 150, "db")),
                font_size: Some(stamped("lg".into(), 300, "db")),
                font_family: Some(stamped("不存在的字体".into(), 999, "db")),
                sidebar_width: Some(stamped(9999, 400, "db")),
            },
        };
        let m = merge_settings(&local, &remote);
        assert_eq!(m.settings.theme.as_ref().unwrap().value, "light", "本地主题更新");
        assert_eq!(m.settings.font_size.as_ref().unwrap().value, "lg", "远端字号更新");
        assert_eq!(m.settings.font_family.as_ref().unwrap().value, "system", "非法远端字体被忽略");
        assert_eq!(m.settings.sidebar_width.as_ref().unwrap().value, 600, "宽度被钳制");
    }

    #[test]
    fn db_snapshot_tracks_stamps_and_tombstones() {
        let (db_lock, p) = tmp_db();
        let mut db = db_lock.lock().unwrap();
        let n = db.create("原始", None, false).unwrap();
        let dev = db.device_id().to_string();
        let snap = local_notes_file(&db).unwrap();
        let first = snap.notes.iter().find(|x| x.id == n.id).unwrap();
        assert_eq!(first.device_id, dev);
        assert!(first.modified_at > 0);

        std::thread::sleep(std::time::Duration::from_millis(2));
        db.set_color(&n.id, Some("blue")).unwrap();
        let after_color = local_notes_file(&db).unwrap();
        let c = after_color.notes.iter().find(|x| x.id == n.id).unwrap();
        assert!(c.modified_at > first.modified_at, "改色也要 bump 同步戳");
        assert_eq!(c.updated_at, first.updated_at, "但不应改 updated_at（列表顺序不能跳）");

        db.purge(&n.id).unwrap();
        let after_purge = local_notes_file(&db).unwrap();
        assert!(after_purge.notes.is_empty());
        assert_eq!(after_purge.tombstones.len(), 1);
        assert_eq!(after_purge.tombstones[0].id, n.id);
        drop(db);
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn save_settings_bumps_only_changed_fields() {
        let (db_lock, p) = tmp_db();
        let db = db_lock.lock().unwrap();
        let mut s = db.settings();
        s.theme = "dark".into();
        db.save_settings(&s).unwrap();
        let m1 = db.sync_state().settings_meta;
        assert!(m1.theme.modified_at > 0);
        assert_eq!(m1.font_size.modified_at, 0, "没改的字段不该有戳");
        let mut s2 = s.clone();
        s2.global_shortcut = "Ctrl+Alt+M".into();
        db.save_settings(&s2).unwrap();
        let m2 = db.sync_state().settings_meta;
        assert_eq!(m2.theme.modified_at, m1.theme.modified_at, "改快捷键不应刷新主题戳");
        drop(db);
        let _ = std::fs::remove_file(p);
    }

    // ----- 编排测试：用假 transport 模拟 GitHub -----

    type FakeHandler = Box<dyn Fn(&HttpRequest) -> (u16, String) + Send + Sync>;

    struct Fake {
        handler: FakeHandler,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Transport for Fake {
        fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
            self.seen.lock().unwrap().push(req.clone());
            let (status, body) = (self.handler)(req);
            Ok(HttpResponse { status, body })
        }
    }

    fn b64(s: &str) -> String {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let bytes = s.as_bytes();
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
            out.push(T[(b[0] >> 2) as usize] as char);
            out.push(T[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
            out.push(if chunk.len() > 1 { T[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
            out.push(if chunk.len() > 2 { T[(b[2] & 0x3f) as usize] as char } else { '=' });
        }
        out
    }

    fn repo() -> RepoRef {
        RepoRef {
            owner: "alice".into(),
            name: "notes".into(),
            default_branch: "main".into(),
        }
    }

    #[test]
    fn run_pushes_to_empty_repo_and_records_state() {
        let (db_lock, p) = tmp_db();
        {
            let mut db = db_lock.lock().unwrap();
            db.create("本地便笺", Some("yellow"), false).unwrap();
            let mut st = default_state_with_repo(repo());
            st.user = Some(GithubUser {
                login: "alice".into(),
                id: 1,
                name: None,
            });
            db.save_sync_state(&st).unwrap();
        }
        let fake = Arc::new(Fake {
            handler: Box::new(|req| {
                let u = req.url.as_str();
                if req.method == "GET" && u.contains("/git/ref/heads/main") {
                    (409, "{\"message\":\"Git Repository is empty.\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/blobs") {
                    (201, "{\"sha\":\"blob1\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/trees") {
                    (201, "{\"sha\":\"tree1\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/commits") {
                    (201, "{\"sha\":\"commit1\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/refs") {
                    (201, "{\"ref\":\"refs/heads/main\"}".into())
                } else {
                    (500, format!("unexpected {} {}", req.method, u))
                }
            }),
            seen: Mutex::new(Vec::new()),
        });
        struct Shared(Arc<Fake>);
        impl Transport for Shared {
            fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
                self.0.send(req)
            }
        }
        let gh = Github::with_transport(Box::new(Shared(fake.clone())));
        let out = run_with(&gh, &db_lock, "tok", 1_000_000).unwrap();
        assert!(out.result.pushed);
        assert_eq!(out.result.commit.as_deref(), Some("commit1"));
        assert_eq!(out.result.total_notes, 1);
        let st = db_lock.lock().unwrap().sync_state();
        assert_eq!(st.last_result.as_deref(), Some("ok"));
        assert_eq!(st.last_commit.as_deref(), Some("commit1"));
        assert_eq!(st.last_sync_at, Some(1_000_000));
        let reqs = fake.seen.lock().unwrap();
        let blob_bodies: Vec<serde_json::Value> = reqs
            .iter()
            .filter(|r| r.method == "POST" && r.url.ends_with("/git/blobs"))
            .map(|r| serde_json::from_str(r.body.as_deref().unwrap()).unwrap())
            .collect();
        assert_eq!(blob_bodies.len(), 2, "notes.json 与 settings.json 各一个 blob");
        assert!(blob_bodies[0]["content"].as_str().unwrap().contains("本地便笺"));
        assert_eq!(blob_bodies[0]["encoding"], "utf-8");
        let tree_req = reqs
            .iter()
            .find(|r| r.method == "POST" && r.url.ends_with("/git/trees"))
            .unwrap();
        let tree_body: serde_json::Value = serde_json::from_str(tree_req.body.as_deref().unwrap()).unwrap();
        assert!(tree_body.get("base_tree").is_none(), "空仓库没有 base_tree");
        assert_eq!(tree_body["tree"][0]["path"], NOTES_PATH);
        drop(reqs);
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn run_pulls_remote_notes_and_settings_then_merges() {
        let (db_lock, p) = tmp_db();
        let local_id;
        {
            let mut db = db_lock.lock().unwrap();
            local_id = db.create("只有本地有", None, false).unwrap().id;
            let mut st = default_state_with_repo(repo());
            st.user = Some(GithubUser { login: "alice".into(), id: 1, name: None });
            db.save_sync_state(&st).unwrap();
        }
        let remote_note = note("remote1", "远端便笺", 9_000_000, "other-device");
        let remote_notes = notes_file(vec![remote_note], vec![]);
        let remote_settings = SettingsFile {
            format: FORMAT,
            settings: RemoteSettings {
                theme: Some(stamped("dark".into(), 9_000_000, "other-device")),
                font_size: None,
                font_family: None,
                sidebar_width: None,
            },
        };
        let notes_text = pretty(&remote_notes).unwrap();
        let settings_text = pretty(&remote_settings).unwrap();
        let fake = Arc::new(Fake {
            handler: Box::new(move |req| {
                let u = req.url.as_str();
                if req.method == "GET" && u.contains("/git/ref/heads/main") {
                    (200, "{\"object\":{\"sha\":\"head1\"}}".into())
                } else if req.method == "GET" && u.contains("/git/commits/head1") {
                    (200, "{\"tree\":{\"sha\":\"root1\"}}".into())
                } else if req.method == "GET" && u.ends_with("/git/trees/root1") {
                    (200, "{\"tree\":[{\"path\":\"notes-book\",\"mode\":\"040000\",\"type\":\"tree\",\"sha\":\"dir1\"}]}".into())
                } else if req.method == "GET" && u.ends_with("/git/trees/dir1") {
                    (200, "{\"tree\":[{\"path\":\"notes.json\",\"mode\":\"100644\",\"type\":\"blob\",\"sha\":\"nb1\"},{\"path\":\"settings.json\",\"mode\":\"100644\",\"type\":\"blob\",\"sha\":\"sb1\"}]}".into())
                } else if req.method == "GET" && u.ends_with("/git/blobs/nb1") {
                    (200, serde_json::json!({"content": b64(&notes_text), "encoding": "base64"}).to_string())
                } else if req.method == "GET" && u.ends_with("/git/blobs/sb1") {
                    (200, serde_json::json!({"content": b64(&settings_text), "encoding": "base64"}).to_string())
                } else if req.method == "POST" && u.ends_with("/git/blobs") {
                    (201, "{\"sha\":\"blobX\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/trees") {
                    (201, "{\"sha\":\"treeX\"}".into())
                } else if req.method == "POST" && u.ends_with("/git/commits") {
                    (201, "{\"sha\":\"commitX\"}".into())
                } else if req.method == "PATCH" && u.contains("/git/refs/heads/main") {
                    (200, "{\"object\":{\"sha\":\"commitX\"}}".into())
                } else {
                    (500, format!("unexpected {} {}", req.method, u))
                }
            }),
            seen: Mutex::new(Vec::new()),
        });
        struct Shared(Arc<Fake>);
        impl Transport for Shared {
            fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
                self.0.send(req)
            }
        }
        let gh = Github::with_transport(Box::new(Shared(fake.clone())));
        let out = run_with(&gh, &db_lock, "tok", 10_000_000).unwrap();
        assert_eq!(out.result.pulled, 1, "远端新增一条应计入 pulled");
        assert_eq!(out.result.total_notes, 2);
        assert!(out.result.pushed, "本地独有便笺需要推上去");

        let db = db_lock.lock().unwrap();
        let rn = db.get("remote1").unwrap().unwrap();
        assert_eq!(rn.content, "远端便笺");
        assert!(db.get(&local_id).unwrap().is_some());
        assert_eq!(db.settings().theme, "dark", "远端主题应合并到本地");
        let st = db.sync_state();
        assert_eq!(st.settings_meta.theme.modified_at, 9_000_000);
        assert_eq!(st.settings_meta.theme.device_id, "other-device");
        drop(db);

        // 推上去的 notes.json 里必须同时有远端那条和本地那条
        let reqs = fake.seen.lock().unwrap();
        let pushed_notes = reqs
            .iter()
            .filter(|r| r.method == "POST" && r.url.ends_with("/git/blobs"))
            .filter_map(|r| serde_json::from_str::<serde_json::Value>(r.body.as_deref().unwrap()).ok())
            .filter_map(|v| v["content"].as_str().map(str::to_string))
            .find(|c| c.contains("只有本地有"))
            .expect("应推送包含本地便笺的 notes.json");
        let pushed: NotesFile = serde_json::from_str(&pushed_notes).unwrap();
        assert_eq!(pushed.notes.len(), 2);
        drop(reqs);
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn auth_error_clears_login_state() {
        let (db_lock, p) = tmp_db();
        {
            let db = db_lock.lock().unwrap();
            let mut st = default_state_with_repo(repo());
            st.user = Some(GithubUser { login: "alice".into(), id: 1, name: None });
            db.save_sync_state(&st).unwrap();
        }
        let fake = Arc::new(Fake {
            handler: Box::new(|_| (401, "{\"message\":\"Bad credentials\"}".into())),
            seen: Mutex::new(Vec::new()),
        });
        struct Shared(Arc<Fake>);
        impl Transport for Shared {
            fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
                self.0.send(req)
            }
        }
        let gh = Github::with_transport(Box::new(Shared(fake)));
        let err = run_with(&gh, &db_lock, "tok", 5_000).unwrap_err();
        assert!(err.to_string().contains("登录已失效"), "{}", err);
        let db = db_lock.lock().unwrap();
        let st = db.sync_state();
        assert!(st.user.is_none(), "401 后应清掉登录态");
        assert_eq!(st.last_result.as_deref(), Some("error"));
        assert!(st.last_error.as_deref().unwrap().contains("登录已失效"));
        drop(db);
        let _ = std::fs::remove_file(p);
    }
}
