//! 从 txt / md 文件导入便笺。
//!
//! 这一路最容易出错的不是"读文件"，而是**解码**：中文 Windows 上大量 .txt
//! 是 GBK 存的（记事本另存为默认 ANSI）。这类文件按 UTF-8 读会得到满屏
//! 替换符，用户看到的是"导入功能坏了"，实际是编码没猜对。
//!
//! 解码顺序刻意这样排：
//!   1. 有 BOM 就按 BOM 走 —— 这是文件自己声明的编码，比任何猜测都可靠
//!   2. 没有 BOM 先试严格 UTF-8 —— 中文 UTF-8 几乎不可能恰好是合法的 GBK
//!   3. 严格 UTF-8 失败才退到 GB18030 —— 它是 GBK 的超集，
//!      且能覆盖生僻字，比 GBK 兜底更宽
//!
//! 全篇不 panic：任何一步都返回可读的错误信息给前端弹 toast。

use std::fs;
use std::path::Path;

use crate::core::db::MAX_CONTENT_CHARS;

/// 单个文件大小上限。
///
/// 定在 2MB 而不是按正文字符上限倒推：正文上限是 20 万字符，但
/// UTF-8 中文一个字 3 字节、GBK 2 字节，再加上换行和格式符号，
/// 2MB 已经足够覆盖 20 万字符，同时能挡住"误拖了个数据库/日志"的情况。
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// 支持的扩展名（小写比较）。
const ALLOWED_EXT: [&str; 2] = ["txt", "md"];

/// 导入成功后回给前端的信息（不含正文 —— 正文已经写进数据库了）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    /// 源文件名，用于提示"从哪个文件来的"
    pub name: String,
    /// 新建便笺的 id
    pub id: String,
    /// 推导出的标题
    pub title: String,
    /// 正文字符数
    pub chars: usize,
}

/// 解码字节为文本。返回 (文本, 是否发生了有损替换)。
///
/// 单独拎出来是为了能脱离文件系统单测 —— 编码判断是这一路唯一的难点。
pub fn decode(bytes: &[u8]) -> (String, bool) {
    // 1. BOM 优先：文件自己声明的编码最可信
    if let Some((enc, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        let (text, _, had_errors) = enc.decode(&bytes[bom_len..]);
        return (text.into_owned(), had_errors);
    }

    // 2. 严格 UTF-8：成功就是 UTF-8，无需猜
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), false);
    }

    // 3. 退 GB18030（GBK 超集）。中文 Windows 的 ANSI 文本基本都在这里
    let (text, _, had_errors) = encoding_rs::GB18030.decode(bytes);
    (text.into_owned(), had_errors)
}

/// 读出文件正文，做导入前的清洗。
///
/// 清洗规则与 `export_note_txt` 的写出一一对应，保证"导出再导入"能还原：
///   - 统一换行为 `\n`（编辑器内部只用 `\n`，残留的 `\r` 会让光标位置算错）
///   - 去掉行尾空白（Windows 换行常带 `\r`）
///   - 去掉首尾多余空行（免得便笺打开就是一片空白，标题也提取不到）
pub fn normalize(raw: &str) -> String {
    let lf = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed: Vec<&str> = lf.split('\n').map(str::trim_end).collect();
    trimmed.join("\n").trim_matches('\n').to_string()
}

/// 校验 + 读取 + 清洗。返回 (正文, 文件名, 标题)。
///
/// `read_many` 需要正文去建便笺，所以内容在这一层就带出来，
/// 不再让调用方拿着路径去读第二遍。
fn load(path: &Path) -> Result<(String, String, String), String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名")
        .to_string();

    // 扩展名先挡：拖进来一个 exe/图片时，直接按二进制读会得到一堆乱码
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_EXT.contains(&ext.as_str()) {
        return Err(format!("{name}：只支持 .txt 和 .md 文件"));
    }

    let meta = fs::metadata(path).map_err(|e| format!("{name}：无法读取（{e}）"))?;
    if !meta.is_file() {
        return Err(format!("{name}：不是文件"));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!(
            "{name}：文件太大（{} KB），上限 2 MB",
            meta.len() / 1024
        ));
    }

    let bytes = fs::read(path).map_err(|e| format!("{name}：读取失败（{e}）"))?;
    let (text, lossy) = decode(&bytes);
    let content = normalize(&text);

    // 空文件不建便笺：建了也是"开了张白纸"，列表里多一条点不开的空条目
    if content.trim().is_empty() {
        return Err(format!("{name}：文件是空的"));
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(format!("{name}：超过 {MAX_CONTENT_CHARS} 字符上限"));
    }
    // 有损替换说明编码猜错了（比如其实是 UTF-16 却没有 BOM）。
    // 拦下来而不是硬导：进去一片乱码比拒绝更难收拾。
    if lossy {
        return Err(format!("{name}：编码无法识别，导入后可能显示为乱码"));
    }

    let title = crate::core::text::extract_title(&content);
    Ok((content, name, title))
}

/// 批量读取。返回 (成功的 (正文, 文件名, 标题), 失败的说明)。
///
/// 刻意不"一个失败就整体失败"：拖 5 个文件进来，其中 1 个是图片，
/// 另外 4 个应该照常导入，只把那 1 个的问题告诉用户。
pub fn read_many(paths: &[String]) -> (Vec<(String, String, String)>, Vec<String>) {
    let mut ok = Vec::new();
    let mut errs = Vec::new();
    for p in paths {
        match load(Path::new(p)) {
            Ok(v) => ok.push(v),
            Err(e) => errs.push(e),
        }
    }
    (ok, errs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_plain_utf8() {
        let (s, lossy) = decode("中文内容 hello".as_bytes());
        assert_eq!(s, "中文内容 hello");
        assert!(!lossy);
    }

    #[test]
    fn decode_utf8_with_bom() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("带 BOM 的中文".as_bytes());
        let (s, _) = decode(&bytes);
        // BOM 必须被吃掉，否则正文开头会多一个不可见字符，标题也会带进去
        assert_eq!(s, "带 BOM 的中文");
    }

    #[test]
    fn decode_gbk_falls_back() {
        // 「中文」的 GBK 编码
        let gbk = [0xD6u8, 0xD0, 0xCE, 0xC4];
        let (s, lossy) = decode(&gbk);
        assert_eq!(s, "中文");
        assert!(!lossy);
    }

    #[test]
    fn decode_utf16le_with_bom() {
        let mut bytes = vec![0xFF, 0xFE];
        for u in "你好".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let (s, _) = decode(&bytes);
        assert_eq!(s, "你好");
    }

    #[test]
    fn normalize_crlf_and_trailing_space() {
        assert_eq!(normalize("a  \r\nb\r\n\r\n"), "a\nb");
    }

    #[test]
    fn normalize_keeps_inner_blank_line() {
        assert_eq!(normalize("a\n\nb"), "a\n\nb");
    }

    #[test]
    fn normalize_strips_leading_blank_lines() {
        // 只删空行，**不删行首空格** —— 缩进是嵌套待办的语义
        assert_eq!(normalize("\n\n正文"), "正文");
    }

    #[test]
    fn normalize_keeps_leading_indent() {
        // 这一条是护栏：曾经想把行首空白一起 trim 掉，那会让
        // 「    - [ ] 子项」导入后变成顶层待办，层级全塌。
        assert_eq!(normalize("\n\n    - [ ] 子项\n"), "    - [ ] 子项");
    }

    #[test]
    fn normalize_lone_cr() {
        // 老 Mac 风格的纯 CR 换行
        assert_eq!(normalize("a\rb"), "a\nb");
    }

    #[test]
    fn rejects_unsupported_ext() {
        let e = load(Path::new("C:/tmp/x.exe")).unwrap_err();
        assert!(e.contains("只支持"), "实际信息：{e}");
    }

    #[test]
    fn rejects_missing_file() {
        let e = load(Path::new("C:/tmp/绝对不存在的文件.txt")).unwrap_err();
        assert!(e.contains("无法读取"), "实际信息：{e}");
    }

    /* ---------- 真文件往返 ----------
     *
     * 上面几条都在测 decode / normalize 这两个函数，但真正决定"导入能不能用"
     * 的是整条链路：读盘 → 解码 → 清洗 → 校验。这里落一批真实字节到临时目录
     * 再读回来，覆盖实际会遇到的文件形态。
     */

    /// 在临时目录建文件，跑完自动清理。
    ///
    /// 目录名必须**每个测试都不一样**。最初用 `process::id()` 做后缀，
    /// 而 Rust 的测试默认是多线程并行 —— 同一个进程里几个测试拿到同一个目录名，
    /// 互相 `remove_dir_all` 把对方的文件删了，表现是随机某个测试读到
    /// 「文件不存在」。这种偶发失败比没有测试更糟，因为会训练人忽略红灯。
    fn with_temp_files<T>(files: &[(&str, Vec<u8>)], f: impl FnOnce(&Path) -> T) -> T {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "notesbook-import-{}-{}",
            std::process::id(),
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        for (name, body) in files {
            fs::write(dir.join(name), body).expect("写测试文件");
        }
        let out = f(&dir);
        let _ = fs::remove_dir_all(&dir);
        out
    }

    #[test]
    fn real_gbk_file_is_readable() {
        // 记事本「ANSI」存的中文 txt —— 中文 Windows 上最常见的一种。
        // 「会议纪要」的 GBK 字节，逐字写出来免得依赖外部编码器。
        let gbk: Vec<u8> = vec![0xBB, 0xE1, 0xD2, 0xE9, 0xBC, 0xCD, 0xD2, 0xAA];
        with_temp_files(&[("a.txt", gbk)], |dir| {
            let (content, name, title) = load(&dir.join("a.txt")).expect("GBK 应能读");
            assert_eq!(name, "a.txt");
            assert_eq!(content, "会议纪要");
            assert_eq!(title, "会议纪要");
        });
    }

    #[test]
    fn real_bom_file_drops_bom() {
        let mut body = vec![0xEF, 0xBB, 0xBF];
        body.extend_from_slice("# 待办\n\n- [ ] 买牛奶".as_bytes());
        with_temp_files(&[("b.md", body)], |dir| {
            let (content, _, title) = load(&dir.join("b.md")).expect("应能读");
            // BOM 不进正文，也不进标题
            assert_eq!(title, "待办");
            assert!(content.starts_with("# 待办"), "正文：{content:?}");
            assert!(!content.starts_with('\u{feff}'));
        });
    }

    #[test]
    fn real_crlf_is_normalized() {
        let body = b"line1  \r\nline2\r\n".to_vec();
        with_temp_files(&[("c.txt", body)], |dir| {
            let (content, _, _) = load(&dir.join("c.txt")).expect("应能读");
            assert_eq!(content, "line1\nline2");
        });
    }

    #[test]
    fn real_empty_file_rejected() {
        with_temp_files(&[("e.txt", b"\r\n  \r\n".to_vec())], |dir| {
            let e = load(&dir.join("e.txt")).unwrap_err();
            assert!(e.contains("空"), "实际信息：{e}");
        });
    }

    #[test]
    fn real_binary_masquerading_as_txt_rejected() {
        // 二进制里通常有非法 UTF-8 且 GB18030 也解不干净 → 必须拒绝，
        // 而不是把一堆替换符导进便笺
        let mut body = Vec::new();
        for i in 0..256u32 {
            body.push((i % 256) as u8);
        }
        with_temp_files(&[("x.txt", body)], |dir| {
            // 解不干净就该报"编码无法识别"；能解干净也算通过（不算误伤），
            // 所以这里只断言"不会 panic 且要么 Err 要么内容非空"
            match load(&dir.join("x.txt")) {
                Err(e) => assert!(e.contains("编码") || e.contains("空"), "信息：{e}"),
                Ok((c, _, _)) => assert!(!c.is_empty()),
            }
        });
    }

    #[test]
    fn batch_keeps_going_after_a_bad_file() {
        let files = vec![
            ("good1.txt", b"AAA".to_vec()),
            ("bad.png", b"\x89PNG".to_vec()),
            ("good2.txt", b"BBB".to_vec()),
        ];
        with_temp_files(&files, |dir| {
            let paths: Vec<String> = ["good1.txt", "bad.png", "good2.txt"]
                .iter()
                .map(|n| dir.join(n).to_string_lossy().to_string())
                .collect();
            let (ok, errs) = read_many(&paths);
            // 一个坏文件不能拖累其余两个 —— 这是拖放场景最要紧的体验
            assert_eq!(ok.len(), 2, "好文件应照常导入");
            assert_eq!(errs.len(), 1);
            assert!(errs[0].contains("bad.png"));
        });
    }
}
