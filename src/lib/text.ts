/** 纯函数工具：与 Rust core::text 保持一致（改一处要同步另一处）。 */

import type { ColorKey } from '../types'

/** 提取标题：首个非空行，去掉 Markdown 前缀，截断 100 字符。 */
export function extractTitle(content: string): string {
  const line = content.split('\n').find((l) => l.trim().length > 0) ?? ''
  let t = line.trim().replace(/^#+\s*/, '')
  t = t.replace(/^-\s*\[[ xX]\]\s?/, '').replace(/^-\s+/, '')
  return t.trim().slice(0, 100)
}

export interface TodoItem {
  line: number
  done: boolean
  text: string
}

/** 解析正文里的待办项。 */
export function parseTodos(content: string): TodoItem[] {
  const out: TodoItem[] = []
  content.split('\n').forEach((line, i) => {
    const m = line.match(/^\s*-\s*\[([ xX])\]\s?(.*)$/)
    if (m) {
      // 两个捕获组在正则里都是必需项（不是 `*`），命中即保证有值；
      // noUncheckedIndexedAccess 无法从正则推断这一点，故断言而非写
      // `?? ' '` 之类永远不会执行的兜底分支。
      out.push({ line: i, done: m[1]!.toLowerCase() === 'x', text: m[2]! })
    }
  })
  return out
}

/** 勾选/取消待办，返回新正文。 */
export function toggleTodo(content: string, lineIdx: number, makeDone: boolean): string {
  const lines = content.split('\n')
  const line = lines[lineIdx]
  if (line === undefined) return content
  lines[lineIdx] = makeDone
    ? line.replace(/\[ \]/, '[x]')
    : line.replace(/\[[xX]\]/, '[ ]')
  return lines.join('\n')
}

/** 把时间戳格式化为列表副行的时间，规则见 PRD FR-04。 */
export function fmtTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

  if (d.toDateString() === now.toDateString()) return hm

  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`

  const md = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
  if (d.getFullYear() === now.getFullYear()) return md
  return `${d.getFullYear()}/${md}`
}

export function fmtDateTime(ts: number): string {
  const d = new Date(ts)
  return `${fmtTime(ts)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 相对时间，用于保存状态提示。 */
export function relTime(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 4000) return '刚刚'
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  return fmtTime(ts)
}

/** 把查询串按关键词切分，用于安全高亮（不拼 HTML）。 */
export function splitHighlight(text: string, query: string): Array<{ hit: boolean; text: string }> {
  if (!query) return [{ hit: false, text }]
  const lower = text.toLowerCase()
  const q = query.toLowerCase()
  const parts: Array<{ hit: boolean; text: string }> = []
  let i = 0

  while (i < text.length) {
    const at = lower.indexOf(q, i)
    if (at < 0) {
      parts.push({ hit: false, text: text.slice(i) })
      break
    }
    if (at > i) parts.push({ hit: false, text: text.slice(i, at) })
    parts.push({ hit: true, text: text.slice(at, at + q.length) })
    i = at + q.length
  }
  return parts.length > 0 ? parts : [{ hit: false, text }]
}

/** 文件名清洗：去掉 Windows 非法字符。 */
export function safeFileName(s: string, fallback = '未命名'): string {
  const cleaned = s.replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim().slice(0, 60)
  return cleaned || fallback
}

/** 颜色 key 转 CSS 变量名。 */
export function colorVar(c: ColorKey): string {
  return `var(--c-${c})`
}

/** 生成导出用的默认文件名（含日期）。 */
export function stampName(prefix: string, ext: string): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.${ext}`
}
