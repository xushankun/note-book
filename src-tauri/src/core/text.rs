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

/// 简易 HTML/文本安全转义不在这里做——前端用 textContent 渲染，不拼 HTML。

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
}
