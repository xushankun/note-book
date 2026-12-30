//! GitHub 同步：快照格式、合并算法与推拉编排。
//!
//! 一次同步 = 拉取远端 → 与本地合并（纯函数）→ 落本地 → 必要时推送。
//! 合并规则：每条便笺 / 每个墓碑 / 每个配置字段各有一个 (时间, 设备 id, ...) 排序键，
//! 大者胜（LWW）。规则幂等且可交换，所以两台设备不管谁先同步都会收敛到同一结果。

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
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
/// 同步 JSON（notes.json / settings.json）单文件字节上限。
///
/// GitHub blob 读取以 base64 返回，约膨胀 4/3。旧实现只有响应读取上限、没有推送上限，
/// 结果 raw 超过约 15MiB 时 push 能成功，但之后任何设备拉取都会因为 base64 响应超限失败。
/// 12MiB 保证「base64 + JSON 外壳 + GitHub 换行」仍远低于 `github::MAX_RESPONSE_BYTES`
/// （24MiB），并给已推送的略超限旧文件留出读取余量。
pub const MAX_SYNC_JSON_BYTES: usize = 12 * 1024 * 1024;
/// 远端时间戳允许比本机快 24 小时：设备时钟可能不准，但太远的未来时间戳会在 LWW 里
/// 永久压过所有正常修改，且会让墓碑长期无法过期。
const MAX_CLOCK_SKEW_MS: i64 = 24 * 60 * 60 * 1000;
/// 设备 id 会参与 LWW tie-break 和同步文件体积；限制长度与字符集，避免脏数据/超大字段。
/// 空字符串兼容早期快照（当时还没有 deviceId 字段）。
const MAX_DEVICE_ID_LEN: usize = 128;
const ALLOWED_NOTE_COLORS: [&str; 6] = ["yellow", "blue", "green", "pink", "orange", "purple"];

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

/// 同步字段的确定性完整序列化，作为平局时的最终 tie-break。
///
/// 结构体字段顺序固定，serde_json 输出因此是确定的。必须覆盖全部同步字段：
/// 若只比正文，同毫秒同设备（备份恢复/手工修过快照后可能出现）但颜色、置顶、
/// 时间戳等不同的两条会各自保留本地版本，merge(A,B) 与 merge(B,A) 结果不同，
/// 两台设备永远收敛不到一起。
fn rank_payload<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

fn note_rank(n: &SyncNote) -> Rank {
    (n.modified_at, n.device_id.clone(), 0, rank_payload(n))
}

fn tomb_rank(t: &SyncTombstone) -> Rank {
    (t.purged_at, t.device_id.clone(), 1, rank_payload(t))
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
/// 时间晚者胜；同时间按设备 id、是否墓碑、全部同步字段的确定性序列化字典序
/// 决出唯一胜者，保证交换律。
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
                // 远端/本地手改过的极端时间戳可能让 `now - purged_at` 溢出；
                // 溢出时按「无法证明仍在保留期」处理（丢弃），绝不能让 panic 拖垮同步。
                let keep = now
                    .checked_sub(t.purged_at)
                    .is_some_and(|age| age <= TOMBSTONE_RETENTION_MS);
                if keep {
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
    parse_notes_file_at(text, chrono::Utc::now().timestamp_millis())
}

fn parse_notes_file_at(text: &str, now: i64) -> Result<NotesFile, GhError> {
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
    // 远端 JSON 是外部输入：即使仓库没被恶意改，旧版/手改也可能塞进
    // 超过保存上限的正文或带路径/控制字符的 id。id 会拼进贴纸窗口 label，
    // 超长正文会在下次本地保存时被拒，进而卡住。解析时统一拒绝。
    for n in &f.notes {
        validate_remote_note(n, now)?;
    }
    for t in &f.tombstones {
        validate_remote_tombstone(t, now)?;
    }
    f.notes.sort_by(|a, b| a.id.cmp(&b.id));
    f.tombstones.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(f)
}

/// 校验远端时间戳：非负，且不晚于当前时间 + 24 小时。
/// i64::MIN/MAX 这类极值都必须拒绝，否则 LWW 排序和墓碑保留期（now - purged_at）会失真或溢出。
fn check_timestamp(label: &str, ts: i64, now: i64) -> Result<(), GhError> {
    let max = now.saturating_add(MAX_CLOCK_SKEW_MS);
    if ts < 0 || ts > max {
        return Err(GhError::Invalid(format!(
            "{label} 时间戳非法（{ts}）：不能为负，也不能晚于当前时间 24 小时以上"
        )));
    }
    Ok(())
}

/// 空 deviceId 兼容旧快照；非空时限制长度和字符集（与同步 id 同一套安全字符）。
fn check_device_id(label: &str, id: &str) -> Result<(), GhError> {
    if id.is_empty() {
        return Ok(());
    }
    let valid = id.len() <= MAX_DEVICE_ID_LEN
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !valid {
        return Err(GhError::Invalid(format!(
            "{label} 的 deviceId 非法：最长 {MAX_DEVICE_ID_LEN} 个字符，且只能包含字母、数字、'-'、'_'、'.'"
        )));
    }
    Ok(())
}

fn validate_remote_note(n: &SyncNote, now: i64) -> Result<(), GhError> {
    if !valid_sync_id(&n.id) {
        return Err(GhError::Invalid(format!("notes.json 里有非法便笺 id：{:?}", n.id)));
    }
    if n.content.chars().count() > crate::core::db::MAX_CONTENT_CHARS {
        return Err(GhError::Invalid(format!("notes.json 里的便笺 {} 超过字符上限", n.id)));
    }
    if let Some(color) = n.color.as_deref() {
        if !ALLOWED_NOTE_COLORS.contains(&color) {
            let shown: String = color.chars().take(32).collect();
            return Err(GhError::Invalid(format!(
                "notes.json 里的便笺 {} 颜色非法：{shown:?}（只允许 yellow/blue/green/pink/orange/purple）",
                n.id
            )));
        }
    }
    // 本地 trash 会同时清掉 pinned；远端若出现「已删除且置顶」的脏状态，落库后
    // 贴纸窗/回收站展示会和本地操作语义不一致，整份拒绝而不是悄悄校正。
    if n.deleted_at.is_some() && n.pinned {
        return Err(GhError::Invalid(format!(
            "notes.json 里的便笺 {} 状态不一致：回收站里的便笺不能置顶",
            n.id
        )));
    }
    let label = format!("notes.json 里的便笺 {}", n.id);
    check_timestamp(&format!("{label} 的 createdAt"), n.created_at, now)?;
    check_timestamp(&format!("{label} 的 updatedAt"), n.updated_at, now)?;
    check_timestamp(&format!("{label} 的 modifiedAt"), n.modified_at, now)?;
    if let Some(deleted_at) = n.deleted_at {
        check_timestamp(&format!("{label} 的 deletedAt"), deleted_at, now)?;
    }
    check_device_id(&label, &n.device_id)?;
    Ok(())
}

fn validate_remote_tombstone(t: &SyncTombstone, now: i64) -> Result<(), GhError> {
    if !valid_sync_id(&t.id) {
        return Err(GhError::Invalid(format!("notes.json 里有非法墓碑 id：{:?}", t.id)));
    }
    let label = format!("notes.json 里的墓碑 {}", t.id);
    check_timestamp(&format!("{label} 的 purgedAt"), t.purged_at, now)?;
    check_device_id(&label, &t.device_id)?;
    Ok(())
}

fn valid_sync_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn parse_settings_file(text: &str) -> Result<SettingsFile, GhError> {
    parse_settings_file_at(text, chrono::Utc::now().timestamp_millis())
}

fn parse_settings_file_at(text: &str, now: i64) -> Result<SettingsFile, GhError> {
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
    let s = &f.settings;
    validate_remote_stamp("settings.json 里的 theme", s.theme.as_ref(), now)?;
    validate_remote_stamp("settings.json 里的 fontSize", s.font_size.as_ref(), now)?;
    validate_remote_stamp("settings.json 里的 fontFamily", s.font_family.as_ref(), now)?;
    validate_remote_stamp("settings.json 里的 sidebarWidth", s.sidebar_width.as_ref(), now)?;
    Ok(f)
}

fn validate_remote_stamp<T>(
    label: &str,
    stamp: Option<&Stamped<T>>,
    now: i64,
) -> Result<(), GhError> {
    let Some(stamp) = stamp else { return Ok(()) };
    check_timestamp(&format!("{label} 的 modifiedAt"), stamp.modified_at, now)?;
    check_device_id(label, &stamp.device_id)?;
    Ok(())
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
    // 所有推送路径（普通同步、登录首同步、云端恢复重推）都经过这里；在第一个
    // create_blob 之前统一拦截，保证超限时远端不会产生半截 blob / tree / commit。
    ensure_sync_payload_within_limit(notes_text, settings_text)?;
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

fn check_sync_json_size(path: &str, text: &str) -> Result<(), GhError> {
    if text.len() > MAX_SYNC_JSON_BYTES {
        let limit_mib = MAX_SYNC_JSON_BYTES / (1024 * 1024);
        return Err(GhError::Invalid(format!(
            "同步文件 {path} 过大（{} 字节，超过上限 {} 字节 / {limit_mib} MiB），已取消推送；请清理部分便笺或回收站后重试",
            text.len(),
            MAX_SYNC_JSON_BYTES
        )));
    }
    Ok(())
}

/// notes.json / settings.json 两个同步文件使用同一套体积上限。
/// 调用方：`run_inner`（推送前本地可校验处）与 `push_remote`（直接/恢复推送的兜底）。
fn ensure_sync_payload_within_limit(notes_text: &str, settings_text: &str) -> Result<(), GhError> {
    check_sync_json_size(NOTES_PATH, notes_text)?;
    check_sync_json_size(SETTINGS_PATH, settings_text)?;
    Ok(())
}

// ---------- 编排 ----------

#[derive(Debug, Clone)]
pub struct RunOutcome {
    pub result: SyncResult,
    pub changed_note_ids: Vec<String>,
    pub removed_note_ids: Vec<String>,
    pub settings_changed: bool,
}

/// 同步单飞守卫：把 `sync_running` 从 false 原子地抢到 true，Drop 时一定清零。
///
/// 手动/自动同步、云端恢复、登录后的首次同步共用这一把锁。拿到守卫的路径
/// 无论正常返回、出错提前返回还是 panic 展开，都会在离开作用域时复位标志。
/// `swap` 返回 true 说明锁原本就被别人持有 —— 此时绝不能复位，否则等于替
/// 持有者放锁，两个同步就会同时跑起来。
pub struct SyncRunGuard<'a> {
    running: &'a AtomicBool,
}

impl<'a> SyncRunGuard<'a> {
    pub fn try_acquire(running: &'a AtomicBool) -> Option<Self> {
        if running.swap(true, Ordering::SeqCst) {
            None
        } else {
            Some(Self { running })
        }
    }
}

impl Drop for SyncRunGuard<'_> {
    fn drop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
    }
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
        let (merged_notes, notes_text, settings_text, remote_changed, apply) = {
            let mut db = db_lock.lock().map_err(lock_err)?;
            let local_notes = local_notes_file(&db)?;
            let local_settings = local_settings_file(&db)?;
            let merged_notes = merge_notes(&local_notes, &remote.notes_file, now);
            let merged_settings = merge_settings(&local_settings, &remote.settings_file);
            let notes_text = pretty(&merged_notes)?;
            let settings_text = pretty(&merged_settings)?;
            let remote_changed = remote.notes_text.as_deref() != Some(notes_text.as_str())
                || remote.settings_text.as_deref() != Some(settings_text.as_str());
            // 超限时要在落本地与创建远端 blob 之前失败。远端未变化时不拦：
            // 这样旧版本推到远端的略超限文件仍能被拉取/读取，不会把用户锁在错误里。
            if remote_changed {
                ensure_sync_payload_within_limit(&notes_text, &settings_text)?;
            }
            let apply = apply_merge(&mut db, &merged_notes, &merged_settings)?;
            let mut st = db.sync_state();
            st.last_attempt_at = Some(now);
            db.save_sync_state(&st)?;
            (
                merged_notes,
                notes_text,
                settings_text,
                remote_changed,
                apply,
            )
        };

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


// ---------- 从云端历史版本恢复 ----------

/// 恢复重算后的完整载荷：所有便笺 / 墓碑 / 设置字段都重新盖成同一组 (时间, 设备)。
#[derive(Debug, Clone, PartialEq)]
pub struct RestorePayload {
    pub notes_file: NotesFile,
    pub settings_file: SettingsFile,
    pub meta: SettingsMeta,
}

/// 计算恢复盖戳时间：不早于 `now`，并严格晚于恢复快照 / 本地 / 远端里的已知最大戳。
///
/// 正常就是 `now`；冲突窗口里远端若出现不早于 now 的戳（或时钟略快），顺延到最大戳 + 1。
/// 必须严格更晚：同毫秒时 LWW 还要比 device_id，而本机 device_id 未必最大。
fn restore_stamp(
    restored: &NotesFile,
    restored_settings: &SettingsFile,
    local: &NotesFile,
    local_settings: &SettingsFile,
    remote: &NotesFile,
    remote_settings: &SettingsFile,
    now: i64,
) -> i64 {
    let mut latest = i64::MIN;
    let mut consider = |t: i64| latest = latest.max(t);
    for f in [restored, local, remote] {
        for n in &f.notes {
            consider(n.modified_at);
        }
        for t in &f.tombstones {
            consider(t.purged_at);
        }
    }
    for f in [
        &restored_settings.settings,
        &local_settings.settings,
        &remote_settings.settings,
    ] {
        for s in [&f.theme, &f.font_size, &f.font_family]
            .into_iter()
            .flatten()
        {
            consider(s.modified_at);
        }
        if let Some(w) = &f.sidebar_width {
            consider(w.modified_at);
        }
    }
    now.max(latest.saturating_add(1))
}

/// 把恢复快照重新盖上「现在 + 本机」的戳，并补齐墓碑，得到可直接推送 / 落地的载荷。
///
/// 只把快照原样写回是不行的：快照里便笺的 modified_at 往往早于其他设备的更新，
/// 下一次 LWW 合并就会被改回去；快照里没有的便笺（快照之后的远端新增）则会因为
/// 本地 / 远端都还有它而「复活」。所以：
///
/// 1. 恢复快照中的所有便笺、墓碑、设置字段，时间戳统一改成 `now`、设备改成 `device_id`；
/// 2. 当前本地 + 当前远端已知、但恢复快照里既无便笺也无墓碑的 id，补一条同戳墓碑；
/// 3. 与恢复便笺同 id 的旧墓碑一律丢掉（便笺必须赢），恢复快照里的墓碑优先于已删便笺；
/// 4. `now` 由调用方（`restore_snapshot_with` 的 `restore_stamp`）保证严格晚于已知
///    最大戳：正常就是当前时间；冲突窗口里远端若出现更晚的戳，会顺延到最大戳 + 1，
///    确保 LWW 必胜。
///
/// 设置字段在恢复快照里缺失（或值非法）时保留当前本地值，同样重盖成新戳。
pub fn build_restore_payload(
    restored: &NotesFile,
    restored_settings: &SettingsFile,
    local: &NotesFile,
    local_settings: &SettingsFile,
    remote: &NotesFile,
    now: i64,
    device_id: &str,
) -> RestorePayload {
    let restored_remote = sanitize_settings(restored_settings.settings.clone());
    let stamp = now;

    let mut note_map: BTreeMap<String, SyncNote> = BTreeMap::new();
    for n in &restored.notes {
        let mut n = n.clone();
        n.modified_at = stamp;
        n.device_id = device_id.to_string();
        note_map.insert(n.id.clone(), n);
    }
    let restored_note_ids: BTreeSet<String> = note_map.keys().cloned().collect();

    let mut tomb_map: BTreeMap<String, SyncTombstone> = BTreeMap::new();
    for t in &restored.tombstones {
        // 与恢复便笺同 id 的旧墓碑不能留下：恢复出来的便笺要赢。
        if restored_note_ids.contains(&t.id) {
            continue;
        }
        tomb_map.insert(
            t.id.clone(),
            SyncTombstone {
                id: t.id.clone(),
                purged_at: stamp,
                device_id: device_id.to_string(),
            },
        );
    }

    let known_ids: BTreeSet<&str> = local
        .notes
        .iter()
        .map(|n| n.id.as_str())
        .chain(local.tombstones.iter().map(|t| t.id.as_str()))
        .chain(remote.notes.iter().map(|n| n.id.as_str()))
        .chain(remote.tombstones.iter().map(|t| t.id.as_str()))
        .collect();
    for id in known_ids {
        if restored_note_ids.contains(id) || tomb_map.contains_key(id) {
            continue;
        }
        tomb_map.insert(
            id.to_string(),
            SyncTombstone {
                id: id.to_string(),
                purged_at: stamp,
                device_id: device_id.to_string(),
            },
        );
    }

    let ls = &local_settings.settings;
    let rs = &restored_remote;
    let settings = SettingsFile {
        format: FORMAT,
        settings: RemoteSettings {
            theme: restamp_setting(rs.theme.as_ref(), ls.theme.as_ref(), stamp, device_id),
            font_size: restamp_setting(rs.font_size.as_ref(), ls.font_size.as_ref(), stamp, device_id),
            font_family: restamp_setting(rs.font_family.as_ref(), ls.font_family.as_ref(), stamp, device_id),
            sidebar_width: restamp_setting(
                rs.sidebar_width.as_ref(),
                ls.sidebar_width.as_ref(),
                stamp,
                device_id,
            ),
        },
    };
    let meta = settings_meta_of(&settings);
    RestorePayload {
        notes_file: NotesFile {
            format: FORMAT,
            notes: note_map.into_values().collect(),
            tombstones: tomb_map.into_values().collect(),
        },
        settings_file: settings,
        meta,
    }
}

fn restamp_setting<T: Clone>(
    restored: Option<&Stamped<T>>,
    local: Option<&Stamped<T>>,
    stamp: i64,
    device_id: &str,
) -> Option<Stamped<T>> {
    let value = restored
        .map(|x| x.value.clone())
        .or_else(|| local.map(|x| x.value.clone()))?;
    Some(Stamped {
        value,
        modified_at: stamp,
        device_id: device_id.to_string(),
    })
}

/// 一次云端历史版本恢复的结果。
#[derive(Debug)]
pub struct RestoreOutcome {
    pub backup_path: PathBuf,
    pub note_count: usize,
    pub commit: Option<String>,
    pub message: String,
    pub run: RunOutcome,
}

/// 用当前本地非同步设置拼出要落库的完整 `Settings`（本地专属字段原样保留）。
fn restore_settings(payload: &SettingsFile, current: &Settings) -> Settings {
    let m = &payload.settings;
    Settings {
        theme: m
            .theme
            .as_ref()
            .map(|x| x.value.clone())
            .unwrap_or_else(|| current.theme.clone()),
        font_size: m
            .font_size
            .as_ref()
            .map(|x| x.value.clone())
            .unwrap_or_else(|| current.font_size.clone()),
        font_family: m
            .font_family
            .as_ref()
            .map(|x| x.value.clone())
            .unwrap_or_else(|| current.font_family.clone()),
        sidebar_width: m
            .sidebar_width
            .as_ref()
            .map(|x| x.value)
            .unwrap_or(current.sidebar_width),
        close_to_tray_hint_shown: current.close_to_tray_hint_shown,
        global_shortcut: current.global_shortcut.clone(),
    }
}

/// 从云端指定历史版本恢复：**先推远端、成功后才覆盖本地**。
/// 给恢复前的本地库挑一个不重名的 .nbbackup 路径（同一秒内多次恢复不能互相覆盖）。
fn next_restore_backup_path(db: &Db) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let base = format!("notes-before-restore-{stamp}");
    let mut path = db.data_dir().join(format!("{base}.nbbackup"));
    let mut seq = 2;
    while path.exists() {
        path = db.data_dir().join(format!("{base}-{seq}.nbbackup"));
        seq += 1;
    }
    path
}


///
/// 顺序（任何一步失败本地都保持原样）：
/// 1. 取快照、当前远端、当前本地，算出重盖章 + 补墓碑的载荷（见 `build_restore_payload`）；
/// 2. 先把当前本地库 `VACUUM INTO` 成 .nbbackup（在任何本地改动之前）；
/// 3. 推送载荷；冲突时重新拉取最新远端、重读本地，重算载荷后重试，最多 3 次；
/// 4. 推送成功后才覆盖本地（`replace_with_snapshot`），再写同步状态。
pub fn restore_snapshot_with(
    client: &Github,
    db_lock: &Mutex<Db>,
    token: &str,
    sha: &str,
    now: i64,
) -> AppResult<RestoreOutcome> {
    let lock_err = |e: std::sync::PoisonError<std::sync::MutexGuard<'_, Db>>| {
        AppError::Db(format!("数据库锁不可用：{e}"))
    };
    let repo = {
        let db = db_lock.lock().map_err(lock_err)?;
        db.sync_state()
            .repo
            .ok_or_else(|| AppError::External("还没有绑定同步仓库".into()))?
    };

    let restored = fetch_at(client, token, &repo, sha).map_err(|e| map_gh(db_lock, e))?;
    if restored.notes_text.is_none() {
        return Err(AppError::External(
            "这个历史版本里没有 notes-book/notes.json".into(),
        ));
    }

    // 备份必须在任何本地破坏之前完成；也放在推送之前，这样推送失败时当时的数据也还在。
    let mut backup_path = {
        let db = db_lock.lock().map_err(lock_err)?;
        let path = next_restore_backup_path(&db);
        db.backup(&path)?;
        path
    };

    let short: String = sha.chars().take(7).collect();
    // 连「算载荷时看到的本地快照」一起存：推送成功后若本地又被改过，覆盖前要再备份一次。
    let mut chosen: Option<(RestorePayload, String, usize, NotesFile, SettingsFile)> = None;
    for attempt in 0..3 {
        // 每次尝试都重新拉取「当前」远端、重读本地：冲突窗口里别的设备可能刚新增
        // 便笺 / 墓碑，只有把它们算进已知 id，恢复载荷才会补上对应墓碑，否则下次
        // 合并会把它们带回来。恢复源快照（sha）本身不变。
        let remote = fetch_remote(client, token, &repo).map_err(|e| map_gh(db_lock, e))?;
        let (local_notes, local_settings, device_id) = {
            let db = db_lock.lock().map_err(lock_err)?;
            (
                local_notes_file(&db)?,
                local_settings_file(&db)?,
                db.device_id().to_string(),
            )
        };
        let stamp = restore_stamp(
            &restored.notes_file,
            &restored.settings_file,
            &local_notes,
            &local_settings,
            &remote.notes_file,
            &remote.settings_file,
            now,
        );
        let payload = build_restore_payload(
            &restored.notes_file,
            &restored.settings_file,
            &local_notes,
            &local_settings,
            &remote.notes_file,
            stamp,
            &device_id,
        );
        let active = payload
            .notes_file
            .notes
            .iter()
            .filter(|n| n.deleted_at.is_none())
            .count();
        let message = format!("从历史版本恢复：{short}（{active} 条）");
        let notes_text = pretty(&payload.notes_file)?;
        let settings_text = pretty(&payload.settings_file)?;
        match push_remote(
            client,
            token,
            &repo,
            &remote,
            &notes_text,
            &settings_text,
            &message,
        ) {
            Ok(commit) => {
                chosen = Some((payload, commit, active, local_notes, local_settings));
                break;
            }
            Err(GhError::Conflict) => {
                if attempt < 2 {
                    continue;
                }
                return Err(AppError::External(
                    "恢复推送冲突：远端在恢复期间连续变化，请稍后再试".into(),
                ));
            }
            Err(e) => return Err(map_gh(db_lock, e)),
        }
    }
    let Some((payload, commit, active, payload_local_notes, payload_local_settings)) = chosen
    else {
        return Err(AppError::External("恢复推送冲突，请稍后再试".into()));
    };

    let restored_ids: Vec<String> = payload
        .notes_file
        .notes
        .iter()
        .map(|n| n.id.clone())
        .collect();
    let restored_set: std::collections::HashSet<&str> =
        restored_ids.iter().map(String::as_str).collect();
    let message = format!("已从历史版本恢复：{active} 条便笺（{short}）");

    // 只有推送成功了才动本地：把便笺 / 墓碑 / 配置换成刚推上去的那一份。
    let (removed_note_ids, settings_changed) = {
        let mut db = db_lock.lock().map_err(lock_err)?;
        let before = local_notes_file(&db)?;
        let before_settings = local_settings_file(&db)?;
        // 推送重试可能耗时好几秒；若这期间用户又改过本地，第一份备份里没有这些改动。
        // 覆盖前再留一份最新备份（失败就中止，不能破坏任何没备份过的数据）。
        if before != payload_local_notes || before_settings != payload_local_settings {
            let path = next_restore_backup_path(&db);
            db.backup(&path)?;
            backup_path = path;
        }
        let removed: Vec<String> = before
            .notes
            .iter()
            .filter(|n| !restored_set.contains(n.id.as_str()))
            .map(|n| n.id.clone())
            .collect();
        let settings_changed = pretty(&before_settings)? != pretty(&payload.settings_file)?;
        let next_settings = restore_settings(&payload.settings_file, &db.settings());
        db.replace_with_snapshot(
            &payload.notes_file.notes,
            &payload.notes_file.tombstones,
            &next_settings,
            &payload.meta,
        )?;
        let mut st = db.sync_state();
        st.last_sync_at = Some(now);
        st.last_attempt_at = Some(now);
        st.last_commit = Some(commit.clone());
        st.last_result = Some("ok".into());
        st.last_error = None;
        st.last_message = Some(message.clone());
        db.save_sync_state(&st)?;
        (removed, settings_changed)
    };

    let result = SyncResult {
        pulled: restored_ids.len(),
        pushed: true,
        total_notes: active,
        commit: Some(commit.clone()),
        message: message.clone(),
    };
    let run = RunOutcome {
        result,
        changed_note_ids: restored_ids,
        removed_note_ids,
        settings_changed,
    };
    Ok(RestoreOutcome {
        backup_path,
        note_count: active,
        commit: Some(commit),
        message,
        run,
    })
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
    fn parse_notes_file_rejects_oversized_or_unsafe_remote_ids() {
        let huge = format!(
            "{{\"format\":1,\"notes\":[{{\"id\":\"n1\",\"content\":\"{}\",\"createdAt\":1,\"updatedAt\":1}}],\"tombstones\":[]}}",
            "x".repeat(crate::core::db::MAX_CONTENT_CHARS + 1)
        );
        assert!(parse_notes_file(&huge).is_err(), "超过正文上限的远端便笺必须拒绝");

        let bad_id = r#"{"format":1,"notes":[{"id":"../evil","content":"x","createdAt":1,"updatedAt":1}],"tombstones":[]}"#;
        assert!(parse_notes_file(bad_id).is_err(), "带路径字符的 id 不能进入贴纸 label");

        let ok = r#"{"format":1,"notes":[{"id":"n-good_1.2","content":"x","createdAt":1,"updatedAt":1}],"tombstones":[]}"#;
        assert!(parse_notes_file(ok).is_ok());

        let bad_tomb = r#"{"format":1,"notes":[],"tombstones":[{"id":"bad id","purgedAt":1}]}"#;
        assert!(parse_notes_file(bad_tomb).is_err());
    }

    fn remote_note_json() -> serde_json::Value {
        serde_json::json!({
            "id": "n1",
            "content": "x",
            "createdAt": 100,
            "updatedAt": 100,
            "modifiedAt": 100,
            "deviceId": "dev-a"
        })
    }

    fn notes_json(note: serde_json::Value) -> String {
        serde_json::json!({"format": 1, "notes": [note], "tombstones": []}).to_string()
    }

    #[test]
    fn parse_notes_file_validates_timestamps_device_color_and_state() {
        let now = 1_800_000_000_000i64;
        let base = remote_note_json();
        assert!(parse_notes_file_at(&notes_json(base.clone()), now).is_ok());

        // 恰好 now + 24h 仍允许（时钟略快），多 1ms 就必须拒绝。
        let mut at_limit = base.clone();
        at_limit["modifiedAt"] = serde_json::json!(now + MAX_CLOCK_SKEW_MS);
        assert!(parse_notes_file_at(&notes_json(at_limit), now).is_ok());
        for (field, value) in [
            ("createdAt", now + MAX_CLOCK_SKEW_MS + 1),
            ("updatedAt", now + MAX_CLOCK_SKEW_MS + 1),
            ("modifiedAt", now + MAX_CLOCK_SKEW_MS + 1),
            ("modifiedAt", -1),
            ("createdAt", i64::MIN),
            ("updatedAt", i64::MAX),
            ("modifiedAt", i64::MAX),
        ] {
            let mut note = base.clone();
            note[field] = serde_json::json!(value);
            let err = parse_notes_file_at(&notes_json(note), now)
                .unwrap_err()
                .to_string();
            assert!(err.contains("时间戳"), "{field}={value} 应被拒绝：{err}");
        }

        // 合法颜色枚举 / null；非法颜色整份拒绝。
        for color in ALLOWED_NOTE_COLORS {
            let mut note = base.clone();
            note["color"] = serde_json::json!(color);
            assert!(parse_notes_file_at(&notes_json(note), now).is_ok(), "颜色 {color} 应合法");
        }
        let mut no_color = base.clone();
        no_color["color"] = serde_json::Value::Null;
        assert!(parse_notes_file_at(&notes_json(no_color), now).is_ok());
        for bad_color in ["red", "", "Yellow", "blue ", "unknown"] {
            let mut note = base.clone();
            note["color"] = serde_json::json!(bad_color);
            let err = parse_notes_file_at(&notes_json(note), now)
                .unwrap_err()
                .to_string();
            assert!(err.contains("颜色"), "颜色 {bad_color:?} 应被拒绝：{err}");
        }

        // deviceId：空值兼容旧数据；合法字符/长度边界允许；超长或非法字符拒绝。
        let mut empty_dev = base.clone();
        empty_dev["deviceId"] = serde_json::json!("");
        assert!(parse_notes_file_at(&notes_json(empty_dev), now).is_ok());
        let mut missing_dev = base.clone();
        missing_dev.as_object_mut().unwrap().remove("deviceId");
        assert!(parse_notes_file_at(&notes_json(missing_dev), now).is_ok());
        let mut max_dev = base.clone();
        max_dev["deviceId"] = serde_json::json!("a".repeat(MAX_DEVICE_ID_LEN));
        assert!(parse_notes_file_at(&notes_json(max_dev), now).is_ok());
        let too_long_dev = "a".repeat(MAX_DEVICE_ID_LEN + 1);
        for bad_dev in [too_long_dev.as_str(), "has space", "设备", "a/b", "a:b", "a\nb"] {
            let mut note = base.clone();
            note["deviceId"] = serde_json::json!(bad_dev);
            let err = parse_notes_file_at(&notes_json(note), now)
                .unwrap_err()
                .to_string();
            assert!(err.contains("deviceId"), "deviceId {bad_dev:?} 应被拒绝：{err}");
        }

        // 回收站里的便笺不能置顶；deletedAt 自身也必须落在时间戳范围内。
        let mut deleted = base.clone();
        deleted["deletedAt"] = serde_json::json!(200);
        assert!(parse_notes_file_at(&notes_json(deleted.clone()), now).is_ok());
        deleted["pinned"] = serde_json::json!(true);
        let err = parse_notes_file_at(&notes_json(deleted), now)
            .unwrap_err()
            .to_string();
        assert!(err.contains("状态不一致") && err.contains("置顶"), "{err}");
        for value in [now + MAX_CLOCK_SKEW_MS + 1, -1, i64::MAX, i64::MIN] {
            let mut note = base.clone();
            note["deletedAt"] = serde_json::json!(value);
            let err = parse_notes_file_at(&notes_json(note), now)
                .unwrap_err()
                .to_string();
            assert!(err.contains("时间戳"), "deletedAt={value} 应被拒绝：{err}");
        }

        // 墓碑的 purgedAt / deviceId 同样校验；完全缺省 deviceId 的旧墓碑仍可读。
        let ok_tomb = serde_json::json!({
            "format": 1, "notes": [],
            "tombstones": [{"id": "t1", "purgedAt": 0}]
        })
        .to_string();
        assert!(parse_notes_file_at(&ok_tomb, now).is_ok());
        for value in [now + MAX_CLOCK_SKEW_MS + 1, -1, i64::MAX, i64::MIN] {
            let bad_tomb = serde_json::json!({
                "format": 1, "notes": [],
                "tombstones": [{"id": "t1", "purgedAt": value, "deviceId": "d"}]
            })
            .to_string();
            let err = parse_notes_file_at(&bad_tomb, now)
                .unwrap_err()
                .to_string();
            assert!(err.contains("时间戳"), "purgedAt={value} 应被拒绝：{err}");
        }
        let bad_tomb_dev = serde_json::json!({
            "format": 1, "notes": [],
            "tombstones": [{"id": "t1", "purgedAt": 100, "deviceId": "bad id"}]
        })
        .to_string();
        let err = parse_notes_file_at(&bad_tomb_dev, now)
            .unwrap_err()
            .to_string();
        assert!(err.contains("deviceId"), "{err}");
    }

    #[test]
    fn parse_settings_file_validates_stamps_and_keeps_legacy_compatibility() {
        let now = 1_800_000_000_000i64;
        // 旧数据：deviceId 缺省/为空、modifiedAt 为 0 都应继续可读。
        let legacy = r#"{"format":1,"settings":{"theme":{"value":"dark","modifiedAt":0}}}"#;
        assert!(parse_settings_file_at(legacy, now).is_ok());
        let valid = serde_json::json!({
            "format": 1,
            "settings": {
                "theme": {"value": "dark", "modifiedAt": 100, "deviceId": "dev-a"},
                "fontSize": {"value": "lg", "modifiedAt": 200, "deviceId": ""},
                "fontFamily": {"value": "system", "modifiedAt": 0, "deviceId": "dev.b_1"},
                "sidebarWidth": {"value": 258, "modifiedAt": now + MAX_CLOCK_SKEW_MS, "deviceId": "d"}
            }
        })
        .to_string();
        assert!(parse_settings_file_at(&valid, now).is_ok());

        for field in ["theme", "fontSize", "fontFamily", "sidebarWidth"] {
            for (modified, device, expected) in [
                (now + MAX_CLOCK_SKEW_MS + 1, "d", "时间戳"),
                (-1, "d", "时间戳"),
                (i64::MAX, "d", "时间戳"),
                (i64::MIN, "d", "时间戳"),
                (100, "bad device", "deviceId"),
                (100, "设备", "deviceId"),
            ] {
                let mut stamp = serde_json::json!({"modifiedAt": modified, "deviceId": device});
                stamp["value"] = if field == "sidebarWidth" {
                    serde_json::json!(258)
                } else {
                    serde_json::json!("system")
                };
                let mut settings = serde_json::json!({"format": 1, "settings": {}});
                settings["settings"][field] = stamp;
                let err = parse_settings_file_at(&settings.to_string(), now)
                    .unwrap_err()
                    .to_string();
                assert!(
                    err.contains(expected),
                    "{field} modifiedAt={modified} deviceId={device:?}：{err}"
                );
            }
        }

        // 超长 deviceId 同样拒绝。
        let long_dev = "d".repeat(MAX_DEVICE_ID_LEN + 1);
        let over = serde_json::json!({
            "format": 1,
            "settings": {"theme": {"value": "dark", "modifiedAt": 100, "deviceId": long_dev}}
        })
        .to_string();
        let err = parse_settings_file_at(&over, now)
            .unwrap_err()
            .to_string();
        assert!(err.contains("deviceId"), "{err}");

        let err = parse_settings_file_at("{", now).unwrap_err().to_string();
        assert!(err.contains("settings.json") && err.contains("无法解析"), "{err}");
    }

    #[test]
    fn tombstone_retention_handles_extreme_timestamps_without_overflow() {
        let local = notes_file(vec![], vec![tomb("min", i64::MIN, "d")]);
        let remote = notes_file(vec![], vec![tomb("max", i64::MAX, "d")]);
        let merged = merge_notes(&local, &remote, 1000);
        let ids: BTreeSet<&str> = merged.tombstones.iter().map(|t| t.id.as_str()).collect();
        assert!(!ids.contains("min"), "i64::MIN 墓碑无法计算保留期，应视为过期而不是 panic");
        assert!(ids.contains("max"), "未来极端墓碑在合并里不能因溢出误删或 panic");
        let merged2 = merge_notes(
            &notes_file(vec![], vec![tomb("t", i64::MAX, "d")]),
            &notes_file(vec![], vec![]),
            i64::MIN,
        );
        assert!(merged2.tombstones.is_empty());

        let kept = merge_notes(
            &notes_file(vec![], vec![tomb("t", 0, "d")]),
            &notes_file(vec![], vec![]),
            TOMBSTONE_RETENTION_MS,
        );
        assert_eq!(kept.tombstones.len(), 1, "恰好 180 天的墓碑仍保留");
        let expired = merge_notes(
            &notes_file(vec![], vec![tomb("t", 0, "d")]),
            &notes_file(vec![], vec![]),
            TOMBSTONE_RETENTION_MS + 1,
        );
        assert!(expired.tombstones.is_empty(), "超过 180 天的墓碑过期");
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
    fn metadata_only_ties_are_commutative() {
        // 同毫秒、同设备、同正文，只有元数据字段不同（备份恢复/手工修快照可能
        // 造出）。tie-break 若不覆盖这些字段，merge(A,B) 保留 A 的本地版本、
        // merge(B,A) 保留 B 的，两台设备永远收敛不到一起。
        let base = note("n1", "same body", 100, "da");
        let mut variants: Vec<(&str, SyncNote)> = Vec::new();
        let mut color = base.clone();
        color.color = Some("blue".into());
        variants.push(("color", color));
        let mut pinned = base.clone();
        pinned.pinned = true;
        variants.push(("pinned", pinned));
        let mut created = base.clone();
        created.created_at = 999;
        variants.push(("created_at", created));
        let mut updated = base.clone();
        updated.updated_at = 999;
        variants.push(("updated_at", updated));
        let mut deleted = base.clone();
        deleted.deleted_at = Some(500);
        variants.push(("deleted_at", deleted));
        let mut content = base.clone();
        content.content = "other body".into();
        variants.push(("content", content));
        let mut modified = base.clone();
        modified.modified_at = 101;
        let a = notes_file(vec![base], vec![]);
        for (field, variant) in variants {
            let b = notes_file(vec![variant], vec![]);
            let ab = merge_notes(&a, &b, 1000);
            let ba = merge_notes(&b, &a, 1000);
            assert_eq!(ab, ba, "仅 {field} 不同的平局合并必须可交换");
            assert_eq!(ab.notes.len(), 1, "同一 id 只能留下一条（{field}）");
            assert_eq!(merge_notes(&ab, &b, 1000), ab, "合并结果必须幂等（{field}）");
            assert_eq!(merge_notes(&ab, &a, 1000), ab, "合并结果必须幂等（{field}）");
        }
        // 修改时间不同走正常 LWW，不受 tie-break 影响。
        let newer = notes_file(vec![modified], vec![]);
        let ab = merge_notes(&a, &newer, 1000);
        let ba = merge_notes(&newer, &a, 1000);
        assert_eq!(ab, ba);
        assert_eq!(ab.notes[0].modified_at, 101, "时间晚者胜");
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

    /// 63 条上限正文的便笺，序列化后约 12.6MB，略高于 12MiB 的同步上限：
    /// 用来同时覆盖「旧远端略超限仍可读」与「本地/恢复载荷超限必须拒绝」。
    fn oversized_notes_file() -> NotesFile {
        let notes = (0..63)
            .map(|i| {
                note(
                    &format!("big-{i}"),
                    &"x".repeat(crate::core::db::MAX_CONTENT_CHARS),
                    1000,
                    "dev-a",
                )
            })
            .collect();
        notes_file(notes, vec![])
    }

    #[test]
    fn push_remote_enforces_sync_json_size_at_boundary_without_blobs() {
        let valid_settings = pretty(&SettingsFile::default()).unwrap();

        // 恰好等于上限（12MiB）允许推送；超 1 字节必须在 create_blob 之前拒绝。
        let fake = FakeGit::new();
        let gh = Github::with_transport(Box::new(fake.clone()));
        let at_limit = "x".repeat(MAX_SYNC_JSON_BYTES);
        let sha = push_remote(
            &gh,
            "tok",
            &repo(),
            &RemoteState::empty(),
            &at_limit,
            &valid_settings,
            "msg",
        )
        .unwrap();
        assert!(!sha.is_empty());
        let blob_posts = fake
            .seen()
            .iter()
            .filter(|r| r.method == "POST" && r.url.ends_with("/git/blobs"))
            .count();
        assert_eq!(blob_posts, 2, "刚好到上限时 notes/settings 各创建一个 blob");

        let fake = FakeGit::new();
        let gh = Github::with_transport(Box::new(fake.clone()));
        let over_notes = "x".repeat(MAX_SYNC_JSON_BYTES + 1);
        let err = push_remote(
            &gh,
            "tok",
            &repo(),
            &RemoteState::empty(),
            &over_notes,
            &valid_settings,
            "msg",
        )
        .unwrap_err();
        assert!(matches!(err, GhError::Invalid(_)));
        let msg = err.to_string();
        assert!(
            msg.contains("过大") && msg.contains("notes.json") && msg.contains("上限"),
            "超限错误应明确指向 notes.json 与上限：{msg}"
        );
        assert!(fake.seen().is_empty(), "notes.json 超限不能调用 create_blob 或其它写接口");

        let fake = FakeGit::new();
        let gh = Github::with_transport(Box::new(fake.clone()));
        let over_settings = "x".repeat(MAX_SYNC_JSON_BYTES + 1);
        let err = push_remote(
            &gh,
            "tok",
            &repo(),
            &RemoteState::empty(),
            "{}",
            &over_settings,
            "msg",
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("过大") && msg.contains("settings.json") && msg.contains("上限"),
            "settings.json 超限也必须明确拒绝：{msg}"
        );
        assert!(fake.seen().is_empty(), "settings.json 超限同样不能创建任何 blob");
    }

    #[test]
    fn fetch_remote_reads_legacy_slightly_oversized_file() {
        let big = oversized_notes_file();
        let big_text = pretty(&big).unwrap();
        assert!(
            big_text.len() > MAX_SYNC_JSON_BYTES,
            "夹具必须超过新的推送上限：{}",
            big_text.len()
        );
        assert!(
            big_text.len() < MAX_SYNC_JSON_BYTES + 2 * 1024 * 1024,
            "只应略超，确保 base64 后仍在读取上限内"
        );
        let settings = settings_of("light", 100, "old-device");
        let fake = FakeGit::new();
        let head = fake.set_remote(&big, &settings);
        let gh = Github::with_transport(Box::new(fake));

        let remote = fetch_remote(&gh, "tok", &repo()).unwrap();
        assert_eq!(remote.head.as_deref(), Some(head.as_str()));
        assert_eq!(remote.notes_file.notes.len(), 63, "旧版本推上去的略超限文件仍应可读");
        assert_eq!(remote.notes_text.as_deref().map(str::len), Some(big_text.len()));
    }

    #[test]
    fn run_refuses_oversized_local_payload_without_remote_writes() {
        let (db_lock, p) = tmp_db();
        {
            let mut db = db_lock.lock().unwrap();
            let big = oversized_notes_file();
            db.apply_sync_notes(&big.notes, &big.tombstones).unwrap();
            db.save_sync_state(&default_state_with_repo(repo())).unwrap();
        }
        let serialized = {
            let db = db_lock.lock().unwrap();
            pretty(&local_notes_file(&db).unwrap()).unwrap()
        };
        assert!(serialized.len() > MAX_SYNC_JSON_BYTES);

        let fake = FakeGit::new();
        let gh = Github::with_transport(Box::new(fake.clone()));
        let err = run_with(&gh, &db_lock, "tok", 5_000).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("过大") && msg.contains("notes.json") && msg.contains("上限"),
            "普通同步（含登录首同步）超限应明确报错：{msg}"
        );
        assert!(
            !fake.seen().iter().any(|r| r.method == "POST"),
            "本地载荷超限时不能创建 blob/tree/commit，也不能移动分支"
        );
        let st = db_lock.lock().unwrap().sync_state();
        assert_eq!(st.last_result.as_deref(), Some("error"));
        assert!(st.last_error.as_deref().unwrap().contains("过大"));
        drop(db_lock);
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

    // ----- 同步单飞守卫 -----

    #[test]
    fn sync_run_guard_is_raii_and_never_clears_another_holders_lock() {
        let running = AtomicBool::new(false);
        {
            let first = SyncRunGuard::try_acquire(&running).expect("首个应拿到锁");
            assert!(running.load(Ordering::SeqCst));
            assert!(
                SyncRunGuard::try_acquire(&running).is_none(),
                "锁被占用时不能拿到"
            );
            assert!(
                running.load(Ordering::SeqCst),
                "抢锁失败的 swap 不能把别人的锁清掉"
            );
            drop(first);
            assert!(!running.load(Ordering::SeqCst), "Drop 后必须复位");
        }
        // 提前返回 / panic 展开：守卫也要随作用域释放
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = SyncRunGuard::try_acquire(&running).unwrap();
            panic!("模拟同步中途失败");
        }));
        assert!(panicked.is_err());
        assert!(!running.load(Ordering::SeqCst), "panic 后标志不能卡在 true");
        let again = SyncRunGuard::try_acquire(&running).expect("释放后应能再次获取");
        assert!(running.load(Ordering::SeqCst));
        drop(again);
        assert!(!running.load(Ordering::SeqCst));
    }

    // ----- 从云端恢复：重盖章 / 补墓碑的纯函数 -----

    fn settings_of(theme: &str, t: i64, dev: &str) -> SettingsFile {
        SettingsFile {
            format: FORMAT,
            settings: RemoteSettings {
                theme: Some(stamped(theme.into(), t, dev)),
                font_size: Some(stamped("md".into(), t, dev)),
                font_family: Some(stamped("system".into(), t, dev)),
                sidebar_width: Some(stamped(258, t, dev)),
            },
        }
    }

    /// 多设备恢复夹具：恢复快照是旧的；本地和远端都已有快照之后的修改 / 新增 / 墓碑。
    fn restore_inputs() -> (NotesFile, SettingsFile, NotesFile, SettingsFile, NotesFile) {
        let restored = notes_file(
            vec![
                note("r-live", "快照里的便笺", 100, "old-device"),
                SyncNote {
                    deleted_at: Some(120),
                    ..note("r-trash", "快照里的回收站便笺", 110, "old-device")
                },
            ],
            vec![
                tomb("t-snap", 120, "old-device"),
                // 与恢复便笺同 id 的旧墓碑必须被丢掉
                tomb("r-live", 200, "old-device"),
            ],
        );
        let restored_settings = SettingsFile {
            format: FORMAT,
            settings: RemoteSettings {
                theme: Some(stamped("dark".into(), 100, "old-device")),
                font_size: Some(stamped("lg".into(), 110, "old-device")),
                // 非法值应回退到当前本地值
                font_family: Some(stamped("不存在的字体".into(), 999, "old-device")),
                sidebar_width: Some(stamped(300, 120, "old-device")),
            },
        };
        let local = notes_file(
            vec![
                note("l-new", "本地在快照后新增", 300, "dev-b"),
                note("r-live", "本地改过的 r-live", 350, "dev-b"),
            ],
            vec![tomb("l-gone", 250, "dev-b"), tomb("r-live", 400, "dev-b")],
        );
        let remote = notes_file(
            vec![
                note("rem-new", "远端在快照后新增", 320, "dev-c"),
                note("r-live", "远端改过的 r-live", 360, "dev-c"),
                note("t-snap", "远端把已删的 t-snap 又带回来了", 370, "dev-c"),
            ],
            vec![tomb("rem-gone", 340, "dev-c")],
        );
        let local_settings = settings_of("light", 500, "dev-b");
        (restored, restored_settings, local, local_settings, remote)
    }

    #[test]
    fn build_restore_payload_restamps_everything_and_tombstones_unknown_ids() {
        let (restored, restored_settings, local, local_settings, remote) = restore_inputs();
        let payload = build_restore_payload(
            &restored,
            &restored_settings,
            &local,
            &local_settings,
            &remote,
            1000,
            "me",
        );

        let note_ids: BTreeSet<&str> = payload
            .notes_file
            .notes
            .iter()
            .map(|n| n.id.as_str())
            .collect();
        assert_eq!(
            note_ids,
            BTreeSet::from(["r-live", "r-trash"]),
            "恢复后便笺集合必须正好是快照里的那些；快照外的新便笺只能靠墓碑删除"
        );
        let by_id: BTreeMap<&str, &SyncNote> = payload
            .notes_file
            .notes
            .iter()
            .map(|n| (n.id.as_str(), n))
            .collect();
        assert_eq!(
            by_id["r-live"].content, "快照里的便笺",
            "恢复必须回到快照里的内容"
        );
        assert_eq!(
            by_id["r-trash"].deleted_at,
            Some(120),
            "回收站状态也要按快照恢复"
        );
        for n in &payload.notes_file.notes {
            assert_eq!(n.modified_at, 1000, "{} 的恢复戳必须是 now", n.id);
            assert_eq!(n.device_id, "me", "{} 要盖本机 device_id", n.id);
        }

        let tomb_ids: BTreeSet<&str> = payload
            .notes_file
            .tombstones
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(
            tomb_ids,
            BTreeSet::from(["l-gone", "l-new", "rem-gone", "rem-new", "t-snap"]),
            "本地 / 远端已知但不在恢复快照里的 id 都要补墓碑"
        );
        assert!(
            !tomb_ids.contains("r-live"),
            "与恢复便笺同 id 的旧墓碑（本地 `r-live`、快照 `r-live`）必须去掉"
        );
        assert!(!tomb_ids.contains("r-trash"), "恢复的便笺不能同时有墓碑");
        for t in &payload.notes_file.tombstones {
            assert_eq!(t.purged_at, 1000, "{} 的墓碑戳必须是 now", t.id);
            assert_eq!(t.device_id, "me", "{} 的墓碑要盖本机 device_id", t.id);
        }

        let s = &payload.settings_file.settings;
        assert_eq!(s.theme.as_ref().unwrap().value, "dark");
        assert_eq!(s.font_size.as_ref().unwrap().value, "lg");
        assert_eq!(
            s.font_family.as_ref().unwrap().value,
            "system",
            "快照里的非法字体应回退当前本地值"
        );
        assert_eq!(s.sidebar_width.as_ref().unwrap().value, 300);
        for (name, meta) in [
            ("theme", &payload.meta.theme),
            ("font_size", &payload.meta.font_size),
            ("font_family", &payload.meta.font_family),
            ("sidebar_width", &payload.meta.sidebar_width),
        ] {
            assert_eq!(meta.modified_at, 1000, "{name} 的配置戳要盖 now");
            assert_eq!(meta.device_id, "me", "{name} 的配置戳要盖本机设备");
        }
        assert_eq!(payload.meta, settings_meta_of(&payload.settings_file));
    }

    #[test]
    fn build_restore_payload_is_idempotent_and_beats_later_device_changes() {
        let (restored, restored_settings, local, local_settings, remote) = restore_inputs();
        let payload = build_restore_payload(
            &restored,
            &restored_settings,
            &local,
            &local_settings,
            &remote,
            1000,
            "me",
        );

        let same = build_restore_payload(
            &restored,
            &restored_settings,
            &local,
            &local_settings,
            &remote,
            1000,
            "me",
        );
        assert_eq!(same, payload, "同一组输入重算必须完全一致");

        // 幂等：把产物当作本地 / 远端、同一个 now 再算一遍，逐字节不变，
        // 墓碑不会越补越多、时间戳不会无限上涨。
        let again = build_restore_payload(
            &restored,
            &restored_settings,
            &payload.notes_file,
            &payload.settings_file,
            &payload.notes_file,
            1000,
            "me",
        );
        assert_eq!(again, payload, "对恢复结果再恢复一次必须稳定");

        // 多设备：其他设备在快照之后的修改 / 新增，与恢复载荷 LWW 合并后，
        // 恢复结果必须全部胜出（旧时间戳不能把它们带回来）。
        assert_eq!(
            merge_notes(&local, &payload.notes_file, 1000),
            payload.notes_file,
            "本地旧状态与恢复载荷合并后必须等于恢复载荷"
        );
        assert_eq!(
            merge_notes(&remote, &payload.notes_file, 1000),
            payload.notes_file,
            "其他设备的最新状态与恢复载荷合并后必须等于恢复载荷"
        );
        assert_eq!(
            merge_notes(&payload.notes_file, &payload.notes_file, 1000),
            payload.notes_file
        );
        assert_eq!(
            merge_settings(&local_settings, &payload.settings_file),
            payload.settings_file,
            "其他设备更新的设置也必须被恢复结果压住"
        );
    }

    #[test]
    fn restore_stamp_is_strictly_newer_than_known_timestamps() {
        let restored = notes_file(vec![note("r1", "旧快照", 100, "old")], vec![]);
        let settings = settings_of("light", 100, "old");
        let local = notes_file(vec![], vec![]);
        let remote = notes_file(
            vec![
                note("r1", "远端在 now 之后还改过", 1500, "zzz"),
                note("late", "冲突窗口新增", 1600, "zzz"),
            ],
            vec![tomb("rt", 1700, "zzz")],
        );

        let stamp = restore_stamp(
            &restored, &settings, &local, &settings, &remote, &settings, 1000,
        );
        assert_eq!(
            stamp, 1701,
            "必须严格晚于已知最大戳，否则同毫秒 / 更晚的远端修改会赢"
        );
        let payload =
            build_restore_payload(&restored, &settings, &local, &settings, &remote, stamp, "me");
        assert_eq!(
            merge_notes(&remote, &payload.notes_file, stamp),
            payload.notes_file,
            "即便远端戳晚于传入的 now，恢复结果合并后仍必须胜出"
        );
        let r1 = payload
            .notes_file
            .notes
            .iter()
            .find(|n| n.id == "r1")
            .unwrap();
        assert_eq!(r1.content, "旧快照");
        assert_eq!(r1.modified_at, 1701);
    }

    // ----- 从云端恢复：内存里的假 GitHub + 恢复编排 -----

    #[derive(Default)]
    struct GitState {
        head: Option<String>,
        commits: std::collections::HashMap<String, String>,
        trees: std::collections::HashMap<String, BTreeMap<String, String>>,
        blobs: std::collections::HashMap<String, String>,
        next: u64,
        seen: Vec<HttpRequest>,
        /// 下一次 PATCH 分支时模拟「远端已被别的设备推进」：把 HEAD 切到该提交并返回 409。
        conflict_heads: std::collections::VecDeque<String>,
        /// 非 None 时 POST /git/blobs 直接返回该状态码，用来模拟推送失败。
        fail_blob_status: Option<u16>,
    }

    #[derive(Clone)]
    struct FakeGit {
        inner: Arc<Mutex<GitState>>,
    }

    impl FakeGit {
        fn new() -> Self {
            Self {
                inner: Arc::new(Mutex::new(GitState::default())),
            }
        }

        fn new_blob(s: &mut GitState, text: &str) -> String {
            let sha = format!("blob{}", s.next);
            s.next += 1;
            s.blobs.insert(sha.clone(), text.to_string());
            sha
        }

        /// 只造根 tree + notes-book 子树两层，够 fetch_at / fetch_remote / push_remote 用。
        fn new_tree_from_blobs(
            s: &mut GitState,
            notes: Option<&str>,
            settings: Option<&str>,
        ) -> String {
            let mut root: BTreeMap<String, String> = BTreeMap::new();
            let mut dir: BTreeMap<String, String> = BTreeMap::new();
            if let Some(n) = notes {
                dir.insert("notes.json".to_string(), Self::new_blob(s, n));
            }
            if let Some(st) = settings {
                dir.insert("settings.json".to_string(), Self::new_blob(s, st));
            }
            if !dir.is_empty() {
                let dir_sha = format!("tree{}", s.next);
                s.next += 1;
                s.trees.insert(dir_sha.clone(), dir);
                root.insert("notes-book".to_string(), dir_sha);
            } else {
                let other = Self::new_blob(s, "readme");
                root.insert("README.md".to_string(), other);
            }
            let root_sha = format!("tree{}", s.next);
            s.next += 1;
            s.trees.insert(root_sha.clone(), root);
            root_sha
        }

        /// 造一个提交但不移动 HEAD（用于准备冲突窗口里远端要推进到的状态）。
        fn make_commit(&self, notes: Option<&NotesFile>, settings: Option<&SettingsFile>) -> String {
            let mut s = self.inner.lock().unwrap();
            let notes_text = notes.map(|n| pretty(n).unwrap());
            let settings_text = settings.map(|st| pretty(st).unwrap());
            let tree = Self::new_tree_from_blobs(
                &mut s,
                notes_text.as_deref(),
                settings_text.as_deref(),
            );
            let sha = format!("commit{}", s.next);
            s.next += 1;
            s.commits.insert(sha.clone(), tree);
            sha
        }

        fn set_head(&self, sha: &str) {
            self.inner.lock().unwrap().head = Some(sha.to_string());
        }

        fn head(&self) -> Option<String> {
            self.inner.lock().unwrap().head.clone()
        }

        /// 造提交并直接设成当前 HEAD。
        fn set_remote(&self, notes: &NotesFile, settings: &SettingsFile) -> String {
            let sha = self.make_commit(Some(notes), Some(settings));
            self.set_head(&sha);
            sha
        }

        fn current_file(&self, name: &str) -> Option<String> {
            let s = self.inner.lock().unwrap();
            let root = s.commits.get(s.head.as_ref()?)?;
            let dir = s.trees.get(root)?.get("notes-book")?;
            let blob = s.trees.get(dir)?.get(name)?;
            s.blobs.get(blob).cloned()
        }

        fn current_notes(&self) -> Option<NotesFile> {
            self.current_file("notes.json")
                .map(|t| serde_json::from_str(&t).expect("假远端的 notes.json 应可解析"))
        }

        fn current_settings(&self) -> Option<SettingsFile> {
            self.current_file("settings.json")
                .map(|t| serde_json::from_str(&t).expect("假远端的 settings.json 应可解析"))
        }

        fn conflict_on_next_patch(&self, new_head: String) {
            self.inner.lock().unwrap().conflict_heads.push_back(new_head);
        }

        fn fail_blobs(&self, status: u16) {
            self.inner.lock().unwrap().fail_blob_status = Some(status);
        }

        fn seen(&self) -> Vec<HttpRequest> {
            self.inner.lock().unwrap().seen.clone()
        }
    }

    impl Transport for FakeGit {
        fn send(&self, req: &HttpRequest) -> Result<HttpResponse, String> {
            let mut s = self.inner.lock().unwrap();
            s.seen.push(req.clone());
            let u = req.url.as_str();
            let m = req.method.as_str();
            let body_json = || -> serde_json::Value {
                serde_json::from_str(req.body.as_deref().unwrap_or("null"))
                    .unwrap_or(serde_json::Value::Null)
            };

            let (status, body) = if m == "GET" && u.ends_with("/git/ref/heads/main") {
                match &s.head {
                    Some(h) => (200, serde_json::json!({"object": {"sha": h}}).to_string()),
                    None => (409, "{\"message\":\"Git Repository is empty.\"}".to_string()),
                }
            } else if m == "GET" && u.contains("/git/commits/") {
                let sha = u.rsplit('/').next().unwrap_or("");
                match s.commits.get(sha) {
                    Some(tree) => {
                        (200, serde_json::json!({"tree": {"sha": tree}}).to_string())
                    }
                    None => (404, "{\"message\":\"Not Found\"}".to_string()),
                }
            } else if m == "GET" && u.contains("/git/trees/") {
                let sha = u.rsplit('/').next().unwrap_or("");
                match s.trees.get(sha) {
                    Some(entries) => {
                        let tree: Vec<serde_json::Value> = entries
                            .iter()
                            .map(|(path, sha)| {
                                let is_tree = s.trees.contains_key(sha);
                                serde_json::json!({
                                    "path": path,
                                    "mode": if is_tree { "040000" } else { "100644" },
                                    "type": if is_tree { "tree" } else { "blob" },
                                    "sha": sha,
                                })
                            })
                            .collect();
                        (200, serde_json::json!({"tree": tree}).to_string())
                    }
                    None => (404, "{\"message\":\"Not Found\"}".to_string()),
                }
            } else if m == "GET" && u.contains("/git/blobs/") {
                let sha = u.rsplit('/').next().unwrap_or("");
                match s.blobs.get(sha) {
                    Some(text) => (
                        200,
                        serde_json::json!({"content": b64(text), "encoding": "base64"})
                            .to_string(),
                    ),
                    None => (404, "{\"message\":\"Not Found\"}".to_string()),
                }
            } else if m == "POST" && u.ends_with("/git/blobs") {
                if let Some(code) = s.fail_blob_status {
                    (code, "{\"message\":\"boom\"}".to_string())
                } else {
                    let v = body_json();
                    let text = v["content"].as_str().unwrap_or("").to_string();
                    let sha = Self::new_blob(&mut s, &text);
                    (201, serde_json::json!({"sha": sha}).to_string())
                }
            } else if m == "POST" && u.ends_with("/git/trees") {
                let v = body_json();
                // 模拟 GitHub 的 base_tree：从 base 根 tree 出发，新建 notes-book 子树（不原地改旧 tree）。
                let base_root = match v.get("base_tree").and_then(|x| x.as_str()) {
                    Some(base) => s.trees.get(base).cloned().unwrap_or_default(),
                    None => BTreeMap::new(),
                };
                let mut root = base_root.clone();
                let mut dir = base_root
                    .get("notes-book")
                    .and_then(|d| s.trees.get(d))
                    .cloned()
                    .unwrap_or_default();
                let mut dir_touched = false;
                for e in v["tree"].as_array().cloned().unwrap_or_default() {
                    let path = e["path"].as_str().unwrap_or("");
                    let sha = e["sha"].as_str().unwrap_or("");
                    if let Some(name) = path.strip_prefix("notes-book/") {
                        dir.insert(name.to_string(), sha.to_string());
                        dir_touched = true;
                    } else {
                        root.insert(path.to_string(), sha.to_string());
                    }
                }
                if dir_touched {
                    let dir_sha = format!("tree{}", s.next);
                    s.next += 1;
                    s.trees.insert(dir_sha.clone(), dir);
                    root.insert("notes-book".to_string(), dir_sha);
                }
                let tree_sha = format!("tree{}", s.next);
                s.next += 1;
                s.trees.insert(tree_sha.clone(), root);
                (201, serde_json::json!({"sha": tree_sha}).to_string())
            } else if m == "POST" && u.ends_with("/git/commits") {
                let v = body_json();
                let tree = v["tree"].as_str().unwrap_or("").to_string();
                let sha = format!("commit{}", s.next);
                s.next += 1;
                s.commits.insert(sha.clone(), tree);
                (201, serde_json::json!({"sha": sha}).to_string())
            } else if m == "PATCH" && u.contains("/git/refs/heads/main") {
                let v = body_json();
                let sha = v["sha"].as_str().unwrap_or("").to_string();
                if let Some(conflict_head) = s.conflict_heads.pop_front() {
                    s.head = Some(conflict_head);
                    (409, "{\"message\":\"Update is not a fast forward\"}".to_string())
                } else {
                    s.head = Some(sha);
                    (
                        200,
                        serde_json::json!({"object": {"sha": s.head.clone().unwrap_or_default()}})
                            .to_string(),
                    )
                }
            } else if m == "POST" && u.ends_with("/git/refs") {
                let v = body_json();
                let sha = v["sha"].as_str().unwrap_or("").to_string();
                s.head = Some(sha);
                (201, "{\"ref\":\"refs/heads/main\"}".to_string())
            } else {
                (
                    500,
                    format!("unexpected {m} {u} (body: {:?})", req.body),
                )
            };
            Ok(HttpResponse { status, body })
        }
    }

    /// 恢复测试专用：每个用例一个独立的临时数据目录（.nbbackup 落在 data_dir 里，不能互相撞名）。
    fn tmp_db_dir() -> (Arc<Mutex<Db>>, std::path::PathBuf) {
        use std::sync::atomic::AtomicU64;
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "nb-sync-restore-test-{}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir.join("notes.db")).unwrap();
        (Arc::new(Mutex::new(db)), dir)
    }

    #[test]
    fn restore_snapshot_with_pushes_then_overwrites_local_and_sets_state() {
        let (db_lock, dir) = tmp_db_dir();
        let local_id;
        {
            let mut db = db_lock.lock().unwrap();
            local_id = db.create("恢复前的本地便笺", None, false).unwrap().id;
            let mut st = default_state_with_repo(repo());
            st.user = Some(GithubUser {
                login: "alice".into(),
                id: 1,
                name: None,
            });
            db.save_sync_state(&st).unwrap();
        }
        let device = db_lock.lock().unwrap().device_id().to_string();
        let now = chrono::Utc::now().timestamp_millis() + 60_000;

        let snapshot = notes_file(
            vec![note("restored-1", "快照里的便笺", 100, "old-device")],
            vec![tomb("snapshot-gone", 110, "old-device")],
        );
        let snapshot_settings = settings_of("dark", 100, "old-device");
        let current = notes_file(
            vec![
                note("restored-1", "快照后被远端改过", 500, "dev-c"),
                note("remote-new", "快照后远端新增", 510, "dev-c"),
            ],
            vec![tomb("remote-gone", 520, "dev-c")],
        );
        let current_settings = settings_of("light", 500, "dev-c");

        let fake = FakeGit::new();
        let snapshot_sha = fake.set_remote(&snapshot, &snapshot_settings);
        let current_sha = fake.make_commit(Some(&current), Some(&current_settings));
        fake.set_head(&current_sha);
        let gh = Github::with_transport(Box::new(fake.clone()));

        let out = restore_snapshot_with(&gh, &db_lock, "tok", &snapshot_sha, now).unwrap();

        assert!(out.backup_path.exists(), "恢复前必须先留下 .nbbackup");
        assert!(
            out.backup_path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("notes-before-restore-"),
            "备份文件名应保持 notes-before-restore-*.nbbackup"
        );
        assert_eq!(out.note_count, 1);
        assert_eq!(out.commit.as_deref(), fake.head().as_deref());
        assert_ne!(out.commit.as_deref(), Some(current_sha.as_str()));
        assert_eq!(out.run.result.commit, out.commit);
        assert!(out.run.result.pushed);
        assert_eq!(out.run.result.total_notes, 1);
        assert_eq!(out.run.removed_note_ids, vec![local_id.clone()]);
        assert_eq!(out.run.changed_note_ids, vec!["restored-1".to_string()]);
        assert!(out.run.settings_changed);
        assert!(out.message.contains("已从历史版本恢复"));
        assert_eq!(out.run.result.message, out.message);

        let db = db_lock.lock().unwrap();
        let local_notes = local_notes_file(&db).unwrap();
        let local_settings = local_settings_file(&db).unwrap();
        let pushed_notes = fake.current_notes().unwrap();
        let pushed_settings = fake.current_settings().unwrap();
        assert_eq!(local_notes, pushed_notes, "本地必须与推上去的 payload 完全一致");
        assert_eq!(
            local_settings, pushed_settings,
            "配置也必须与推上去的 payload 一致"
        );
        assert!(db.get(&local_id).unwrap().is_none(), "快照外的本地便笺应被清掉");

        let ids: BTreeSet<&str> = local_notes.notes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, BTreeSet::from(["restored-1"]));
        let r1 = local_notes
            .notes
            .iter()
            .find(|n| n.id == "restored-1")
            .unwrap();
        assert_eq!(r1.content, "快照里的便笺", "恢复必须回到快照内容");
        assert_eq!(r1.modified_at, now);
        assert_eq!(r1.device_id, device);
        let tomb_ids: BTreeSet<&str> = local_notes
            .tombstones
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(
            tomb_ids,
            BTreeSet::from([
                local_id.as_str(),
                "remote-gone",
                "remote-new",
                "snapshot-gone"
            ]),
            "快照里没有、但本地 / 远端已知的 id 都要补墓碑"
        );
        for t in &local_notes.tombstones {
            assert_eq!(t.purged_at, now);
            assert_eq!(t.device_id, device);
        }
        assert_eq!(
            local_settings.settings.theme.as_ref().unwrap().value,
            "dark"
        );
        assert_eq!(
            local_settings.settings.theme.as_ref().unwrap().modified_at,
            now
        );
        assert_eq!(
            local_settings.settings.theme.as_ref().unwrap().device_id,
            device
        );

        let st = db.sync_state();
        assert_eq!(st.last_sync_at, Some(now));
        assert_eq!(st.last_attempt_at, Some(now));
        assert_eq!(st.last_commit.as_deref(), fake.head().as_deref());
        assert_eq!(st.last_result.as_deref(), Some("ok"));
        assert_eq!(st.last_error, None);
        assert_eq!(st.last_message.as_deref(), Some(out.message.as_str()));
        assert_eq!(st.settings_meta, settings_meta_of(&local_settings));
        assert_eq!(st.settings_meta.theme.modified_at, now);
        assert_eq!(st.settings_meta.theme.device_id, device);
        drop(db);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_recomputes_against_latest_remote_on_conflict() {
        let (db_lock, dir) = tmp_db_dir();
        {
            let mut db = db_lock.lock().unwrap();
            db.apply_sync_notes(
                &[
                    note("local-new", "本地快照之后新增", 400, "dev-b"),
                    note("r1", "本地改过的 r1", 450, "dev-b"),
                ],
                &[],
            )
            .unwrap();
            db.save_sync_state(&default_state_with_repo(repo()))
                .unwrap();
        }
        let device = db_lock.lock().unwrap().device_id().to_string();
        let now = chrono::Utc::now().timestamp_millis() + 60_000;

        let snapshot = notes_file(vec![note("r1", "快照里的 r1", 100, "old-device")], vec![]);
        let snapshot_settings = settings_of("dark", 100, "old-device");
        let before_conflict = notes_file(
            vec![note("r1", "冲突前远端的最新 r1", 500, "dev-c")],
            vec![],
        );
        let before_settings = settings_of("light", 500, "dev-c");
        // 冲突窗口里别的设备又推了：新增 late、删了 late-gone，时间戳甚至晚于本次 now。
        let after_conflict = notes_file(
            vec![
                note("r1", "冲突前远端的最新 r1", 500, "dev-c"),
                note("late", "冲突窗口里新增的便笺", now + 50, "dev-c"),
            ],
            vec![tomb("late-gone", now + 60, "dev-c")],
        );

        let fake = FakeGit::new();
        let snapshot_sha = fake.set_remote(&snapshot, &snapshot_settings);
        let before_sha = fake.make_commit(Some(&before_conflict), Some(&before_settings));
        fake.set_head(&before_sha);
        let after_sha = fake.make_commit(Some(&after_conflict), Some(&before_settings));
        fake.conflict_on_next_patch(after_sha.clone());
        let gh = Github::with_transport(Box::new(fake.clone()));

        let out = restore_snapshot_with(&gh, &db_lock, "tok", &snapshot_sha, now).unwrap();

        let seen = fake.seen();
        assert_eq!(
            seen.iter()
                .filter(|r| r.method == "GET" && r.url.ends_with("/git/ref/heads/main"))
                .count(),
            2,
            "冲突后必须重新拉取最新远端再算"
        );
        assert_eq!(
            seen.iter().filter(|r| r.method == "PATCH").count(),
            2,
            "第一次 PATCH 冲突，第二次成功"
        );
        assert_eq!(out.commit.as_deref(), fake.head().as_deref());
        assert_ne!(out.commit.as_deref(), Some(after_sha.as_str()));

        let expected_stamp = now + 61;
        let db = db_lock.lock().unwrap();
        let local_notes = local_notes_file(&db).unwrap();
        assert_eq!(local_notes, fake.current_notes().unwrap());
        let r1 = local_notes.notes.iter().find(|n| n.id == "r1").unwrap();
        assert_eq!(r1.content, "快照里的 r1");
        assert_eq!(r1.modified_at, expected_stamp);
        assert_eq!(r1.device_id, device);
        let tomb_ids: BTreeSet<&str> = local_notes
            .tombstones
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(
            tomb_ids,
            BTreeSet::from(["late", "late-gone", "local-new"]),
            "冲突窗口里远端新增 / 删除的 id 必须被重新算进恢复载荷"
        );
        for t in &local_notes.tombstones {
            assert_eq!(
                t.purged_at, expected_stamp,
                "{} 必须严格晚于已知最大戳",
                t.id
            );
            assert_eq!(t.device_id, device);
        }
        // 另一台设备拿着冲突窗口的状态与恢复载荷合并：恢复结果必须全胜。
        assert_eq!(
            merge_notes(&after_conflict, &local_notes, expected_stamp),
            local_notes,
            "冲突窗口新增的 late 不能复活"
        );
        let st = db.sync_state();
        assert_eq!(st.last_result.as_deref(), Some("ok"));
        assert_eq!(st.last_commit.as_deref(), fake.head().as_deref());
        assert_eq!(st.last_sync_at, Some(now));
        drop(db);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn backup_count(dir: &std::path::Path) -> usize {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name.starts_with("notes-before-restore-") && name.ends_with(".nbbackup")
            })
            .count()
    }

    #[test]
    fn restore_snapshot_over_sync_limit_does_not_write_remote_or_local() {
        let (db_lock, dir) = tmp_db_dir();
        {
            let mut db = db_lock.lock().unwrap();
            db.create("恢复前的本地便笺", None, false).unwrap();
            db.save_sync_state(&default_state_with_repo(repo())).unwrap();
        }
        let before_notes = local_notes_file(&db_lock.lock().unwrap()).unwrap();
        let before_settings = local_settings_file(&db_lock.lock().unwrap()).unwrap();
        let now = chrono::Utc::now().timestamp_millis() + 60_000;

        let big_snapshot = oversized_notes_file();
        let snapshot_settings = settings_of("dark", 100, "old-device");
        let current = notes_file(vec![note("remote-1", "远端当前便笺", 500, "dev-c")], vec![]);
        let current_settings = settings_of("light", 500, "dev-c");
        let fake = FakeGit::new();
        let snapshot_sha = fake.make_commit(Some(&big_snapshot), Some(&snapshot_settings));
        let current_sha = fake.make_commit(Some(&current), Some(&current_settings));
        fake.set_head(&current_sha);
        let gh = Github::with_transport(Box::new(fake.clone()));

        let err = restore_snapshot_with(&gh, &db_lock, "tok", &snapshot_sha, now).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("过大") && msg.contains("notes.json") && msg.contains("上限"),
            "恢复载荷超限应明确报错：{msg}"
        );
        assert_eq!(
            fake.head().as_deref(),
            Some(current_sha.as_str()),
            "超限恢复不能移动远端分支"
        );
        assert!(
            !fake
                .seen()
                .iter()
                .any(|r| r.method == "POST" || r.method == "PATCH"),
            "超限恢复不能创建 blob/tree/commit 或移动分支"
        );
        assert_eq!(backup_count(&dir), 1, "推送前必须先留恢复前备份（既有语义）");
        let db = db_lock.lock().unwrap();
        assert_eq!(
            local_notes_file(&db).unwrap(),
            before_notes,
            "恢复失败本地便笺必须完全不动"
        );
        assert_eq!(
            local_settings_file(&db).unwrap(),
            before_settings,
            "恢复失败本地配置必须完全不动"
        );
        assert_eq!(db.sync_state().last_result, None);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_push_failure_leaves_local_untouched() {
        let (db_lock, dir) = tmp_db_dir();
        {
            let mut db = db_lock.lock().unwrap();
            db.create("恢复前的本地便笺", None, false).unwrap();
            db.save_sync_state(&default_state_with_repo(repo()))
                .unwrap();
        }
        let before_notes = local_notes_file(&db_lock.lock().unwrap()).unwrap();
        let before_settings = local_settings_file(&db_lock.lock().unwrap()).unwrap();
        let now = chrono::Utc::now().timestamp_millis() + 60_000;

        let snapshot = notes_file(vec![note("restored-1", "快照里的便笺", 100, "old")], vec![]);
        let snapshot_settings = settings_of("dark", 100, "old");
        let current = notes_file(vec![note("remote-1", "远端当前便笺", 500, "dev-c")], vec![]);
        let current_settings = settings_of("light", 500, "dev-c");
        let fake = FakeGit::new();
        let snapshot_sha = fake.set_remote(&snapshot, &snapshot_settings);
        let current_sha = fake.make_commit(Some(&current), Some(&current_settings));
        fake.set_head(&current_sha);
        fake.fail_blobs(500);
        let gh = Github::with_transport(Box::new(fake.clone()));

        let err = restore_snapshot_with(&gh, &db_lock, "tok", &snapshot_sha, now).unwrap_err();
        assert!(err.to_string().contains("500"), "应返回真实的推送失败：{err}");
        assert_eq!(backup_count(&dir), 1, "推送前也必须先完成备份");
        assert_eq!(
            fake.head().as_deref(),
            Some(current_sha.as_str()),
            "推送失败不能动远端 HEAD"
        );
        assert!(
            !fake.seen().iter().any(|r| r.method == "PATCH"),
            "blob 创建失败不应该再去动分支"
        );

        let db = db_lock.lock().unwrap();
        assert_eq!(
            local_notes_file(&db).unwrap(),
            before_notes,
            "推送失败本地便笺必须完全不动"
        );
        assert_eq!(
            local_settings_file(&db).unwrap(),
            before_settings,
            "推送失败本地配置必须完全不动"
        );
        let st = db.sync_state();
        assert_eq!(st.last_result, None, "失败的恢复不能把状态写成成功");
        assert_eq!(st.last_sync_at, None);
        assert_eq!(st.last_commit, None);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_conflict_exhaustion_leaves_local_untouched() {
        let (db_lock, dir) = tmp_db_dir();
        {
            let mut db = db_lock.lock().unwrap();
            db.create("恢复前的本地便笺", None, false).unwrap();
            db.save_sync_state(&default_state_with_repo(repo()))
                .unwrap();
        }
        let before_notes = local_notes_file(&db_lock.lock().unwrap()).unwrap();
        let before_settings = local_settings_file(&db_lock.lock().unwrap()).unwrap();
        let now = chrono::Utc::now().timestamp_millis() + 60_000;

        let snapshot = notes_file(vec![note("restored-1", "快照里的便笺", 100, "old")], vec![]);
        let snapshot_settings = settings_of("dark", 100, "old");
        let current = notes_file(vec![note("remote-1", "远端当前便笺", 500, "dev-c")], vec![]);
        let current_settings = settings_of("light", 500, "dev-c");
        let fake = FakeGit::new();
        let snapshot_sha = fake.set_remote(&snapshot, &snapshot_settings);
        let current_sha = fake.make_commit(Some(&current), Some(&current_settings));
        fake.set_head(&current_sha);
        // 三次 PATCH 都冲突：HEAD 每次都停在「别的设备刚推的」那个提交上。
        for _ in 0..3 {
            fake.conflict_on_next_patch(current_sha.clone());
        }
        let gh = Github::with_transport(Box::new(fake.clone()));

        let err = restore_snapshot_with(&gh, &db_lock, "tok", &snapshot_sha, now).unwrap_err();
        assert!(
            err.to_string().contains("冲突"),
            "连续冲突应返回可读的冲突错误：{err}"
        );
        assert_eq!(
            fake.seen().iter().filter(|r| r.method == "PATCH").count(),
            3,
            "共尝试 3 次推送"
        );
        assert_eq!(fake.head().as_deref(), Some(current_sha.as_str()));
        assert_eq!(backup_count(&dir), 1);
        let db = db_lock.lock().unwrap();
        assert_eq!(
            local_notes_file(&db).unwrap(),
            before_notes,
            "推送始终失败时本地便笺必须完全不动"
        );
        assert_eq!(
            local_settings_file(&db).unwrap(),
            before_settings,
            "推送始终失败时本地配置必须完全不动"
        );
        assert_eq!(db.sync_state().last_result, None);
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端回归：6 条示例便笺 + 远端一条新便笺，真正走 run_with → apply_sync_notes。
    /// 修复前 apply_sync_notes 的清理名单来自全表，会把 6 条示例便笺一起删掉。
    #[test]
    fn run_keeps_seeded_example_notes_when_remote_adds_a_note() {
        let (db_lock, p) = tmp_db();
        let seed_ids: Vec<String>;
        {
            let db = db_lock.lock().unwrap();
            assert!(db.seed_if_empty().unwrap());
            seed_ids = db
                .list("", None, false)
                .unwrap()
                .into_iter()
                .map(|n| n.id)
                .collect();
            assert_eq!(seed_ids.len(), 6);
            db.save_sync_state(&default_state_with_repo(repo()))
                .unwrap();
        }

        let remote = notes_file(vec![note("remote-1", "远端新便笺", 200, "dev-c")], vec![]);
        let remote_settings = settings_of("light", 200, "dev-c");
        let fake = FakeGit::new();
        let head = fake.set_remote(&remote, &remote_settings);
        let gh = Github::with_transport(Box::new(fake.clone()));

        let out = run_with(&gh, &db_lock, "tok", 5_000).unwrap();
        assert_eq!(out.result.pulled, 1, "远端新增一条应计入 pulled");
        assert!(out.removed_note_ids.is_empty(), "示例便笺不能被当成被删的便笺");
        assert_eq!(out.result.total_notes, 1);
        assert_eq!(out.result.commit.as_deref(), Some(head.as_str()));

        let db = db_lock.lock().unwrap();
        assert_eq!(
            db.list("", None, false).unwrap().len(),
            7,
            "6 条示例 + 1 条远端新便笺都应在"
        );
        for id in &seed_ids {
            assert!(db.get(id).unwrap().is_some(), "示例便笺 {id} 被同步误删");
        }
        assert!(db.get("remote-1").unwrap().is_some());
        assert_eq!(db.sync_notes().unwrap().len(), 1);
        let pushed = fake.current_notes().unwrap();
        assert_eq!(pushed.notes.len(), 1, "推上去的快照里不能混进示例便笺");
        assert_eq!(pushed.notes[0].id, "remote-1");
        drop(db);
        let _ = std::fs::remove_file(p);
    }
    /// 真实 GitHub 往返：显式提供一次性私有仓库与 token 才会运行，普通测试/CI 不联网。
    /// 用法：
    ///   NOTESBOOK_SYNC_TEST_TOKEN=<token> NOTESBOOK_SYNC_TEST_REPO=<repo> cargo test --lib live_github_sync_roundtrip -- --ignored
    /// 仓库会自动初始化，测试结束后由调用方删除（测试本身不创建/删除仓库，避免误删）。
    #[test]
    #[ignore = "需要真实 GitHub：设 NOTESBOOK_SYNC_TEST_TOKEN / NOTESBOOK_SYNC_TEST_REPO 后加 --ignored"]
    fn live_github_sync_roundtrip() {
        let token = match std::env::var("NOTESBOOK_SYNC_TEST_TOKEN") {
            Ok(t) if !t.trim().is_empty() => t,
            _ => { eprintln!("跳过：未设置 NOTESBOOK_SYNC_TEST_TOKEN"); return; }
        };
        let repo_name = match std::env::var("NOTESBOOK_SYNC_TEST_REPO") {
            Ok(r) if !r.trim().is_empty() => r,
            _ => { eprintln!("跳过：未设置 NOTESBOOK_SYNC_TEST_REPO"); return; }
        };
        let client = crate::core::github::Github::new();
        let repo = client.get_repo(&token, "xushankun", &repo_name).expect("获取测试仓库");

        let (a_lock, a_path) = tmp_db();
        let a_id = {
            let mut db = a_lock.lock().unwrap();
            let n = db.create("来自设备 A 的真实便笺", None, false).unwrap();
            let mut st = db.sync_state();
            st.repo = Some(repo.clone());
            db.save_sync_state(&st).unwrap();
            n.id
        };
        let out_a = run_with(&client, &a_lock, &token, chrono::Utc::now().timestamp_millis()).expect("设备 A 首次同步");
        assert!(out_a.result.pushed, "首次同步应把本地便笺推到 GitHub");

        let (b_lock, b_path) = tmp_db();
        {
            let db = b_lock.lock().unwrap();
            let mut st = db.sync_state();
            st.repo = Some(repo.clone());
            db.save_sync_state(&st).unwrap();
        }
        let out_b = run_with(&client, &b_lock, &token, chrono::Utc::now().timestamp_millis()).expect("设备 B 首次拉取");
        assert_eq!(out_b.result.total_notes, 1);
        {
            let db = b_lock.lock().unwrap();
            let got = db.get(&a_id).unwrap().unwrap();
            assert_eq!(got.content, "来自设备 A 的真实便笺");
        }
        {
            let mut db = b_lock.lock().unwrap();
            db.save(&a_id, "来自设备 B 的真实编辑").unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
        run_with(&client, &b_lock, &token, chrono::Utc::now().timestamp_millis()).expect("设备 B 推送编辑");

        let out_a2 = run_with(&client, &a_lock, &token, chrono::Utc::now().timestamp_millis()).expect("设备 A 拉取编辑");
        assert!(out_a2.result.pulled >= 1, "设备 A 应拉到 B 的编辑");
        let a_content = a_lock.lock().unwrap().get(&a_id).unwrap().unwrap().content;
        assert_eq!(a_content, "来自设备 B 的真实编辑");

        let commits = client
            .list_commits(&token, &repo.owner, &repo.name, "notes-book/notes.json", 20)
            .expect("真实历史提交");
        assert!(commits.len() >= 2, "真实仓库应至少有两次同步提交，实际 {}", commits.len());

        let _ = std::fs::remove_file(a_path);
        let _ = std::fs::remove_file(b_path);
    }
}
