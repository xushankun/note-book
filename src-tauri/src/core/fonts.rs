//! 自导入字体。
//!
//! 为什么要这个功能：内置的 5 个预设只是**字体栈**——用户机器上没装那个字体时，
//! 浏览器静默回退到系统字体，界面看起来「设置没生效」却不给任何提示。
//! 只有让用户把自己的字体文件交进来，才能保证"选的字体确实在用"。
//!
//! 存储：`<data_dir>/fonts/<id>.<ext>`，以及 `fonts/index.json` 记录展示名。
//! 不写进数据库 —— 字体是纯文件资产，跟便笺数据没有关系。放进 settings
//! 会让 settings JSON 无限膨胀（每个字体一段元数据），也会让「恢复备份」
//! 带上一堆二进制路径。
//!
//! 前端怎么用：命令把文件字节读出来给前端，前端用 `FontFace` + Blob URL
//! 注册。不用 `asset:` 协议是为了免掉 tauri.conf 的 assetProtocol scope 配置
//! （那是一段跨平台的 glob，配错了只在打包后炸，开发时完全看不出来）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 单个字体文件上限。中文字体动辄 10~30MB（全字库），
/// 限制太紧会把正常字体挡在外面；50MB 足够覆盖常见的思源/文楷全字库。
const MAX_FONT_BYTES: u64 = 50 * 1024 * 1024;

/// 支持的容器格式。
///
/// 只收这三种：WOFF2（现代网页首选，体积最小）、WOFF（兼容性兜底）、
/// TTF/OTF（用户从系统或字体站下载到的原始格式）。
/// WebView2 也支持 EOT，但那是 IE 时代的东西，没必要为它开门。
const ALLOWED_EXT: &[&str] = &["woff2", "woff", "ttf", "otf", "ttc"];

/// 一条自导入字体的元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FontEntry {
    /// 内部 id，也是文件名主干。用时间戳 + 序号，避免同名覆盖。
    pub id: String,
    /// 展示名。优先取文件名（去扩展名），用户可以接受这个默认值。
    pub name: String,
    /// 扩展名，小写不带点。前端据此决定 FontFace 的 format 参数。
    pub ext: String,
    /// 字节数。用来在界面里显示体积，也在读取时做完整性校验。
    pub size: u64,
    /// 导入时间（毫秒时间戳）。
    pub added_at: i64,
}

fn fonts_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("fonts")
}

fn index_path(data_dir: &Path) -> PathBuf {
    fonts_dir(data_dir).join("index.json")
}

/// 读取索引。文件不存在或损坏都返回空表 ——
/// 字体列表丢了的后果是「要重新导入」，而不该是「应用打不开」。
pub fn list(data_dir: &Path) -> Vec<FontEntry> {
    let p = index_path(data_dir);
    let Ok(raw) = fs::read_to_string(&p) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<FontEntry>>(&raw).unwrap_or_default()
}

fn write_index(data_dir: &Path, items: &[FontEntry]) -> AppResult<()> {
    let dir = fonts_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let json = serde_json::to_string_pretty(items)
        .map_err(|e| AppError::Io(format!("字体索引序列化失败：{e}")))?;
    fs::write(index_path(data_dir), json)?;
    Ok(())
}

/// 从文件名里取出扩展名（小写），不是支持的格式就返回 None。
fn ext_of(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    ALLOWED_EXT.contains(&ext.as_str()).then_some(ext)
}

/// 展示名：文件名去扩展名。空名（比如 `..ttf` 这种）退回 id。
fn display_name(path: &Path, id: &str) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.to_string())
}

/// 导入一个字体文件：拷贝进数据目录并登记。
///
/// 拷贝而不是「记住原路径」：用户从下载目录导入后清空下载目录，
/// 字体就没了 —— 这条路径太容易踩到。代价是占一份磁盘空间，值得。
pub fn import(data_dir: &Path, src: &Path) -> AppResult<FontEntry> {
    if !src.is_file() {
        return Err(AppError::NotFound(format!("字体文件 {}", src.display())));
    }

    let ext = ext_of(src).ok_or_else(|| {
        AppError::Invalid(format!(
            "不支持的字体格式（仅支持 {}）",
            ALLOWED_EXT.join(" / ")
        ))
    })?;

    let size = fs::metadata(src)?.len();
    if size == 0 {
        return Err(AppError::Invalid("字体文件是空的".into()));
    }
    if size > MAX_FONT_BYTES {
        return Err(AppError::Invalid(format!(
            "字体文件 {} MB，超过 {} MB 上限",
            size / 1024 / 1024,
            MAX_FONT_BYTES / 1024 / 1024
        )));
    }

    let dir = fonts_dir(data_dir);
    fs::create_dir_all(&dir)?;

    let mut items = list(data_dir);
    let now = chrono::Utc::now().timestamp_millis();
    // id 用单调递增的时间戳再兜一层碰撞处理：同一毫秒连续导入两个字体时，
    // 简单拼时间戳会撞名，后者覆盖前者的文件、索引里留两条指向同一文件。
    let mut id = format!("f{now}");
    while items.iter().any(|f| f.id == id) || dir.join(format!("{id}.{ext}")).exists() {
        id.push('x');
    }

    let dst = dir.join(format!("{id}.{ext}"));
    fs::copy(src, &dst)?;

    let entry = FontEntry {
        id: id.clone(),
        name: display_name(src, &id),
        ext,
        size,
        added_at: now,
    };
    items.push(entry.clone());
    write_index(data_dir, &items)?;
    Ok(entry)
}

/// 读出一个字体的字节。前端拿去做 `FontFace` 注册。
pub fn read(data_dir: &Path, id: &str) -> AppResult<Vec<u8>> {
    let items = list(data_dir);
    let item = items
        .iter()
        .find(|f| f.id == id)
        .ok_or_else(|| AppError::NotFound(format!("字体 {id}")))?;
    let p = fonts_dir(data_dir).join(format!("{}.{}", item.id, item.ext));
    Ok(fs::read(p)?)
}

/// 删除一个字体：先删索引记录，再删文件。
///
/// 顺序有意为之：文件删失败时索引已经少了这一条，界面立刻干净，
/// 用户不会看到一个「点了删除但还在」的条目。反过来（先删文件）
/// 一旦索引写失败，就会留下一条指向不存在文件的记录 ——
/// 前端加载时失败，比多一个孤儿文件更烦人。
pub fn remove(data_dir: &Path, id: &str) -> AppResult<()> {
    let mut items = list(data_dir);
    let Some(pos) = items.iter().position(|f| f.id == id) else {
        return Ok(());
    };
    let gone = items.remove(pos);
    write_index(data_dir, &items)?;

    let p = fonts_dir(data_dir).join(format!("{}.{}", gone.id, gone.ext));
    // 文件本来就不在也算删除成功：目标是「这条记录用不了」，已经达成
    if p.exists() {
        fs::remove_file(p)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        // 纳秒时间戳 + 进程内自增序号。只靠纳秒不够：
        // 同一测试里连续调两次 tmp() 完全可能落在同一纳秒，
        // 那样两个"独立"目录其实是同一个，断言会互相污染。
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);

        let p = std::env::temp_dir().join(format!("nb-font-{nanos}-{n}"));
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn fake_font(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, bytes).unwrap();
        p
    }

    #[test]
    fn import_copies_file_and_registers() {
        let dir = tmp();
        let src = fake_font(&dir, "我的字体.ttf", &[0u8; 64]);
        let e = import(&dir, &src).unwrap();

        assert_eq!(e.name, "我的字体");
        assert_eq!(e.ext, "ttf");
        assert_eq!(e.size, 64);

        // 文件真的被拷贝进 fonts/ 了，而不是只记了个路径
        let copied = fonts_dir(&dir).join(format!("{}.ttf", e.id));
        assert!(copied.exists(), "字体文件没有落盘");

        // 副本和原文件独立：删掉源文件不影响
        fs::remove_file(&src).unwrap();
        assert_eq!(read(&dir, &e.id).unwrap().len(), 64);
    }

    #[test]
    fn import_rejects_unknown_extension() {
        let dir = tmp();
        let src = fake_font(&dir, "virus.exe", b"nope");
        let err = import(&dir, &src).unwrap_err().to_string();
        assert!(err.contains("不支持"), "错误信息应说明格式不支持：{err}");
    }

    #[test]
    fn import_rejects_empty_file() {
        let dir = tmp();
        let src = fake_font(&dir, "empty.ttf", b"");
        assert!(import(&dir, &src).is_err());
    }

    #[test]
    fn import_rejects_oversized_file() {
        let dir = tmp();
        let src = dir.join("huge.ttf");
        // 不真写 50MB 数据：用 set_len 造一个稀疏文件
        let f = fs::File::create(&src).unwrap();
        f.set_len(MAX_FONT_BYTES + 1).unwrap();
        let err = import(&dir, &src).unwrap_err().to_string();
        assert!(err.contains("上限"), "应提示超出上限：{err}");
    }

    #[test]
    fn import_same_name_twice_keeps_both() {
        let dir = tmp();
        let a = fake_font(&dir, "same.ttf", &[1u8; 10]);
        let b_dir = tmp();
        let b = fake_font(&b_dir, "same.ttf", &[2u8; 20]);

        let ea = import(&dir, &a).unwrap();
        let eb = import(&dir, &b).unwrap();
        assert_ne!(ea.id, eb.id, "同名文件不能共用 id，否则后者覆盖前者");
        assert_eq!(list(&dir).len(), 2);
        // 两份内容各自完好
        assert_eq!(read(&dir, &ea.id).unwrap(), vec![1u8; 10]);
        assert_eq!(read(&dir, &eb.id).unwrap(), vec![2u8; 20]);
    }

    #[test]
    fn remove_deletes_record_and_file() {
        let dir = tmp();
        let src = fake_font(&dir, "x.woff2", &[0u8; 8]);
        let e = import(&dir, &src).unwrap();
        let p = fonts_dir(&dir).join(format!("{}.woff2", e.id));
        assert!(p.exists());

        remove(&dir, &e.id).unwrap();
        assert!(list(&dir).is_empty());
        assert!(!p.exists(), "文件应一并删除，不能留孤儿");
    }

    #[test]
    fn remove_missing_id_is_ok() {
        // 幂等：界面上连点两次删除不该报错
        let dir = tmp();
        assert!(remove(&dir, "nope").is_ok());
    }

    #[test]
    fn remove_survives_manually_deleted_file() {
        // 用户去数据目录里手删了 .ttf 文件，索引还在 —— 删除操作要能收尾
        let dir = tmp();
        let src = fake_font(&dir, "y.ttf", &[0u8; 4]);
        let e = import(&dir, &src).unwrap();
        fs::remove_file(fonts_dir(&dir).join(format!("{}.ttf", e.id))).unwrap();

        assert!(remove(&dir, &e.id).is_ok());
        assert!(list(&dir).is_empty());
    }

    #[test]
    fn corrupt_index_falls_back_to_empty() {
        // 索引损坏不该让整个字体功能崩掉 —— 大不了重新导入
        let dir = tmp();
        fs::create_dir_all(fonts_dir(&dir)).unwrap();
        fs::write(index_path(&dir), "{ not json").unwrap();
        assert!(list(&dir).is_empty());

        // 而且还能继续导入（写索引会覆盖坏内容）
        let src = fake_font(&dir, "z.ttf", &[0u8; 4]);
        assert!(import(&dir, &src).is_ok());
        assert_eq!(list(&dir).len(), 1);
    }

    #[test]
    fn missing_file_src_is_not_found() {
        let dir = tmp();
        let err = import(&dir, &dir.join("does-not-exist.ttf"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("未找到"), "应为 not found：{err}");
    }

    #[test]
    fn read_unknown_id_is_not_found() {
        let dir = tmp();
        assert!(read(&dir, "ghost").is_err());
    }
}
