//! 文本处理：标题提取、待办解析、片段生成。
//!
//! 这些规则必须与前端保持一致（前端用于实时预览，后端用于列表与检索），
//! 所以两边的实现是刻意重复的，修改时需同步。

/// 从正文提取标题：取第一个非空行，去掉 Markdown 前缀，截断到 100 字符。
pub fn extract_title(content: &str) -> String {
    let line = content
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");

    let mut t = line.trim();
    // 去掉标题井号
    t = t.trim_start_matches('#').trim_start();
    // 去掉待办标记
    if let Some(rest) = t.strip_prefix("- [ ] ") {
        t = rest;
    } else if let Some(rest) = t.strip_prefix("- [x] ") {
        t = rest;
    } else if let Some(rest) = t.strip_prefix("- [X] ") {
        t = rest;
    } else if let Some(rest) = t.strip_prefix("- ") {
        t = rest;
    }

    let t = t.trim();
    if t.is_empty() {
        return String::new();
    }
    t.chars().take(100).collect()
}

/// 统计未完成待办数量（`- [ ]` 形式）。
pub fn count_open_todos(content: &str) -> i64 {
    content
        .lines()
        .filter(|l| {
            let s = l.trim_start();
            s.starts_with("- [ ]")
        })
        .count() as i64
}

/// 一行待办的解析结果。
///
/// 存字节偏移而不是字符下标：调用方要就地替换那个 `[ ]`，用字节偏移
/// 可以直接切片。偏移都落在 ASCII 区域（`-`、`[`、空格），不会切断
/// 多字节字符。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTodo {
    /// 中括号里那个标记字符的字节位置（空格 / x / X）。
    pub mark_pos: usize,
    /// 括号后的正文（已去掉一个可选空格）。
    pub text: String,
    /// 是否已完成。
    pub done: bool,
}

/// 解析一行待办。不是待办行返回 None。
///
/// 必须与前端 `parseTodos` 的正则 `/^\s*-\s*\[([ xX])\]\s?(.*)$/` **逐条对齐**：
///   - 项目符号只认 `-`（不是 `*`）
///   - `-` 前后允许任意空白（`-  [ ]` 也算）
///   - 括号后最多吃掉一个空白
///
/// 不对齐的后果很具体：`-  [ ]`（两个空格）在前端是待办、能画勾选框，
/// 而后端若要求恰好一个空格就会拒绝对它翻转 —— 用户看到的是
/// 「点得下去，但提示这一行已经变了」。
///
/// 按字节扫描而不是按字符：偏移要用来就地替换那个标记字符，
/// 而涉及的字符全是 ASCII，字节扫描最直接。
pub fn parse_todo_line(line: &str) -> Option<ParsedTodo> {
    let b = line.as_bytes();
    let mut i = 0;

    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    if i >= b.len() || b[i] != b'-' {
        return None;
    }
    i += 1;

    let ws_start = i;
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    // 符号后必须有空白，否则 "-foo" 会被当成待办
    if i == ws_start {
        return None;
    }
    if i >= b.len() || b[i] != b'[' {
        return None;
    }
    i += 1;

    if i >= b.len() {
        return None;
    }
    let done = match b[i] {
        b' ' => false,
        b'x' | b'X' => true,
        _ => return None,
    };
    let mark_pos = i;
    i += 1;

    if i >= b.len() || b[i] != b']' {
        return None;
    }
    i += 1;

    // 括号后允许一个空白（前端正则里的 `\s?`），但不算正文
    if i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }

    Some(ParsedTodo {
        mark_pos,
        text: line[i..].to_string(),
        done,
    })
}

/// 行级翻转的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToggleResult {
    pub content: String,
    /// 翻转后这一行是否已完成。
    pub done: bool,
}

/// 翻转正文里某一行的待办状态。
///
/// 这是贴纸窗唯一会写正文的地方，所以**只改那一个字符**，不做整篇覆盖 ——
/// 主窗可能同时在写别的段落，整篇写回会把它没保存的内容抹掉。
///
/// 定位用「行号 + 该行正文」双保险：
///   - 行号在，且那一行的文字与预期一致 → 直接用它（重复文案也能分清）
///   - 行号对不上（正文被别处改过、行数变了）→ 按文字找第一处匹配
///   - 都找不到 → None，调用方提示「这条已变化，请刷新」
///
/// 不做「只按行号」：行号会漂，改错一行比不改更糟。
pub fn toggle_todo_at(content: &str, index: usize, expected: &str) -> Option<ToggleResult> {
    let want = expected.trim();
    let lines: Vec<&str> = content.split('\n').collect();

    let mut target: Option<usize> = None;
    if let Some(line) = lines.get(index) {
        if let Some(parsed) = parse_todo_line(line) {
            if parsed.text.trim() == want {
                target = Some(index);
            }
        }
    }
    if target.is_none() {
        target = lines.iter().position(|line| {
            parse_todo_line(line)
                .map(|p| p.text.trim() == want)
                .unwrap_or(false)
        });
    }
    let target = target?;

    let parsed = parse_todo_line(lines[target])?;
    let flipped = if parsed.done { ' ' } else { 'x' };
    let mut new_line = String::with_capacity(lines[target].len());
    new_line.push_str(&lines[target][..parsed.mark_pos]);
    new_line.push(flipped);
    new_line.push_str(&lines[target][parsed.mark_pos + 1..]);

    let mut out_lines = lines.clone();
    out_lines[target] = &new_line;
    Some(ToggleResult {
        content: out_lines.join("\n"),
        done: !parsed.done,
    })
}

/// 生成搜索片段：关键词前后各 20/26 字符，换行压成空格。
/// 返回 (片段, 命中起始字节偏移) 供前端高亮；无命中返回 None。
pub fn make_snippet(content: &str, query: &str) -> Option<String> {
    if query.is_empty() {
        return None;
    }
    let flat: String = content.replace(['\n', '\r'], " ");
    let lower_flat = flat.to_lowercase();
    let lower_q = query.to_lowercase();
    let pos = lower_flat.find(&lower_q)?;

    // 用字符边界做窗口，避免切断多字节字符
    let chars: Vec<char> = flat.chars().collect();
    let byte_pos = pos;
    let char_pos = flat[..byte_pos].chars().count();
    let q_chars = query.chars().count();

    let start = char_pos.saturating_sub(20);
    let end = (char_pos + q_chars + 26).min(chars.len());

    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    Some(out)
}

// 简易 HTML/文本安全转义不在这里做——前端用 textContent 渲染，不拼 HTML。
//
// 用 `//` 而不是 `///`：`///` 是文档注释，会挂到紧跟其后的 item 上。这里后面是
// `mod tests`，挂上去就等于宣称「这个测试模块是一个转义函数」，clippy 报
// 「doc comment 后有空行」正是在指这种悬空。注释本身有价值（说明为什么**没有**
// 这个函数），保留；形式改为普通注释。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_skips_blank_lines() {
        assert_eq!(extract_title("\n\n  第一行内容  \n第二行"), "第一行内容");
    }

    #[test]
    fn title_strips_markdown_prefix() {
        assert_eq!(extract_title("## 会议纪要"), "会议纪要");
        assert_eq!(extract_title("- [ ] 交周报"), "交周报");
        assert_eq!(extract_title("- 普通列表"), "普通列表");
    }

    #[test]
    fn title_truncates_to_100_chars() {
        let long = "字".repeat(200);
        assert_eq!(extract_title(&long).chars().count(), 100);
    }

    #[test]
    fn title_empty_on_whitespace() {
        assert_eq!(extract_title("   \n\t\n"), "");
    }

    #[test]
    fn open_todos_counts_unchecked_only() {
        let c = "- [ ] 一\n- [x] 二\n- [ ] 三\n普通行";
        assert_eq!(count_open_todos(c), 2);
    }

    #[test]
    fn snippet_marks_both_ellipsis() {
        let c = format!("{}关键词{}", "前".repeat(50), "后".repeat(50));
        let s = make_snippet(&c, "关键词").unwrap();
        assert!(s.starts_with('…'));
        assert!(s.ends_with('…'));
        assert!(s.contains("关键词"));
    }

    #[test]
    fn snippet_none_when_missing() {
        assert!(make_snippet("abc", "xyz").is_none());
    }

    #[test]
    fn snippet_handles_multibyte() {
        let s = make_snippet("浦东新区金桥路825号", "金桥").unwrap();
        assert!(s.contains("金桥"));
    }

    // ---------- 行级待办切换（贴纸窗唯一的写路径） ----------

    #[test]
    fn parse_todo_accepts_both_bullets_and_indent() {
        let p = parse_todo_line("- [ ] 买菜").unwrap();
        assert!(!p.done);
        assert_eq!(p.text, "买菜");
        assert_eq!(p.mark_pos, 3);

        // 缩进不影响标记位置算错
        let p = parse_todo_line("    - [X] 大写的X").unwrap();
        assert!(p.done);
        assert_eq!(p.mark_pos, 4 + 3);
        assert_eq!(p.text, "大写的X");
    }

    /// 前端正则用的是 `\s*`，`-  [ ]`（两个空格）在界面上仍然是个待办。
    /// 后端若要求恰好一个空格，就会出现「点得下去但提示这行变了」。
    #[test]
    fn parse_todo_tolerates_extra_whitespace_like_frontend() {
        let p = parse_todo_line("-  [ ]  两个空格").unwrap();
        assert!(!p.done);
        assert_eq!(p.text, " 两个空格", "括号后只吃掉一个空白，其余属于正文");

        let p = parse_todo_line("  -\t[x]\t制表符").unwrap();
        assert!(p.done);
        // 制表符也算那「一个可选空白」，不会留在正文里（前端 `\s?` 同理）
        assert_eq!(p.text, "制表符");
    }

    #[test]
    fn parse_todo_rejects_non_todo() {
        assert!(parse_todo_line("普通一行").is_none());
        assert!(parse_todo_line("- 普通列表").is_none());
        assert!(parse_todo_line("-foo").is_none(), "符号后没有空白不算待办");
        assert!(parse_todo_line("- [?] 非法标记").is_none());
        // 前端只认 "-"，"*" 不算待办 —— 两边必须一致
        assert!(parse_todo_line("* [ ] 星号列表").is_none());
        assert!(parse_todo_line("- [").is_none());
        assert!(parse_todo_line("- [ 买").is_none(), "缺右括号不认");
        // 空正文的待办是合法的：前端正则的 `(.*)` 允许空
        assert_eq!(parse_todo_line("- [ ]").unwrap().text, "");
        assert!(parse_todo_line("").is_none());
    }

    #[test]
    fn parse_todo_without_space_after_bracket() {
        // 前端正则允许 `\s?`，也就是 "- [x]写" 合法，正文是「写」
        let p = parse_todo_line("- [x]紧贴").unwrap();
        assert_eq!(p.text, "紧贴");
    }

    #[test]
    fn toggle_marks_done_and_back() {
        let src = "- [ ] 买牛奶";
        let r = toggle_todo_at(src, 0, "买牛奶").unwrap();
        assert!(r.done);
        assert_eq!(r.content, "- [x] 买牛奶");

        let r2 = toggle_todo_at(&r.content, 0, "买牛奶").unwrap();
        assert!(!r2.done);
        assert_eq!(r2.content, "- [ ] 买牛奶");
    }

    #[test]
    fn toggle_only_touches_target_line() {
        let src = "- [ ] 甲\n普通一行\n- [ ] 乙";
        let r = toggle_todo_at(src, 2, "乙").unwrap();
        assert_eq!(r.content, "- [ ] 甲\n普通一行\n- [x] 乙");
    }

    /// 行号漂了也要找得到：主窗可能刚在当前便笺上方插了一行。
    #[test]
    fn toggle_falls_back_to_text_when_index_drifted() {
        let src = "新插入的一行\n- [ ] 目标";
        // 前端持有的是旧行号 0，但第 0 行已经不是它了
        let r = toggle_todo_at(src, 0, "目标").unwrap();
        assert_eq!(r.content, "新插入的一行\n- [x] 目标");
    }

    /// 同名待办有两条时，行号优先 —— 否则会改错那一条。
    #[test]
    fn toggle_prefers_index_when_text_repeats() {
        let src = "- [ ] 交周报\n- [ ] 交周报";
        let r = toggle_todo_at(src, 1, "交周报").unwrap();
        assert_eq!(r.content, "- [ ] 交周报\n- [x] 交周报");
    }

    #[test]
    fn toggle_returns_none_when_line_is_gone() {
        let src = "- [ ] 甲";
        assert!(toggle_todo_at(src, 0, "乙").is_none(), "文字对不上且找不到就不改");
        assert!(toggle_todo_at("普通一行", 0, "普通一行").is_none());
        assert!(toggle_todo_at("", 0, "任意").is_none());
    }

    #[test]
    fn toggle_keeps_trailing_newline() {
        // 空行要原样保留，否则每勾一次就少一个空行，正文结构慢慢被吃掉
        let src = "- [ ] 甲\n\n";
        let r = toggle_todo_at(src, 0, "甲").unwrap();
        assert_eq!(r.content, "- [x] 甲\n\n");
    }

    #[test]
    fn toggle_handles_crlf_untouched() {
        // 库里正常是 LF（导入时归一过），但万一有 CRLF 也不能把 \r 切坏
        let src = "- [ ] 甲\r\n- [ ] 乙";
        let r = toggle_todo_at(src, 1, "乙").unwrap();
        assert_eq!(r.content, "- [ ] 甲\r\n- [x] 乙");
    }
}
