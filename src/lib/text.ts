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

/* ---------- 待办编辑（键盘增强） ----------
 *
 * 手打 `- [ ] ` 是 6 个字符，记一件事的成本全耗在这上面了。
 * 下面这几个纯函数把高频动作变成一次按键，全部返回「新正文 + 新光标位置」，
 * 不碰 DOM、不碰 React，方便单测覆盖边界。
 *
 * 统一约定：返回的 `caret` 是字符下标（与 textarea.selectionStart 同单位）。
 */

export interface EditResult {
  content: string
  caret: number
}

const TODO_LINE = /^(\s*)([-*])\s*\[([ xX])\]\s?/

/** 光标所在的行号与行首/行尾字符下标。 */
function lineBounds(content: string, caret: number): { start: number; end: number; text: string } {
  const start = content.lastIndexOf('\n', Math.max(0, caret - 1)) + 1
  const nl = content.indexOf('\n', caret)
  const end = nl === -1 ? content.length : nl
  return { start, end, text: content.slice(start, end) }
}

/** Ctrl+Enter：把光标所在行改造成一条待办。
 *
 *  语义是「把这一行变成待办」，不是「在下面加一条」。
 *  这个区别是用户实测后定的：原来实现在当前行**下面**插一条空待办，
 *  结果光标跳到了新行，而用户想标记的是眼前这一行内容 —— 还得再删一次。
 *
 *  三种情况：
 *   - 已经是待办行 → 原样返回 null（不重复加前缀，交给调用方放行）
 *   - 普通行有不含空白的正文 → 行首补 `- [ ] `，原文字成为待办正文
 *   - 普通行是空的 → 也补前缀，用户接着写就行
 *
 *  返回值里 `caret` 会平移到新位置：插了 6 个字符，光标跟着右移 6，
 *  否则光标会停在原字符位置，看起来像「跳到前面去了」。
 */
export function makeLineTodo(content: string, caret: number): EditResult | null {
  const { start, text } = lineBounds(content, caret)
  if (TODO_LINE.test(text)) return null

  // 保留原有缩进：`  foo` → `  - [ ] foo`
  const indent = text.match(/^(\s*)/)?.[1] ?? ''
  const prefix = `${indent}- [ ] `
  const next = content.slice(0, start) + prefix + content.slice(start + indent.length)

  // 光标原本落在行内哪些字符之后就跟着平移，落在前缀区就停在正文起点
  const offset = Math.max(0, caret - start - indent.length)
  return { content: next, caret: start + prefix.length + offset }
}

/** 待办行末尾按 Enter：自动续写一条新待办。
 *
 *  返回 null 表示「这不是待办行（或光标不在行尾）」，交给浏览器默认行为，
 *  我们不要抢走普通换行。
 *
 *  空待办上按 Enter 的约定（和主流待办工具一致）：
 *  把这条空待办**删掉**并跳出列表 —— 否则列表永远关不上，用户只能手动删。
 */
export function continueTodoOnEnter(content: string, caret: number): EditResult | null {
  const { start, end, text } = lineBounds(content, caret)
  // 只在行尾触发：行中间按 Enter 应该是拆行，不是新增待办
  if (caret !== end) return null

  const m = text.match(TODO_LINE)
  if (!m) return null

  const indent = m[1]!
  const bullet = m[2]!
  // 去掉前缀后如果没有正文，说明这是一条空待办
  const body = text.slice(m[0].length)
  if (body.trim() === '') {
    // 删掉这一行，但**只删一个**换行，否则会把上下两行粘成一行。
    // 优先删行尾那个（"a\n- [ ]\nb" → "a\nb"），没有才删行首那个（末行的情况）。
    const before = content.slice(0, start)
    const after = content.slice(end)
    if (after.startsWith('\n')) return { content: before + after.slice(1), caret: start }
    if (before.endsWith('\n')) return { content: before.slice(0, -1), caret: start - 1 }
    return { content: '', caret: 0 }
  }

  const line = `${indent}${bullet} [ ] `
  const next = `${content.slice(0, end)}\n${line}${content.slice(end)}`
  return { content: next, caret: end + 1 + line.length }
}

/** Ctrl+D：勾选/取消光标所在的那条待办。不是待办行则返回 null。 */
export function toggleTodoAtCaret(content: string, caret: number): EditResult | null {
  const { start, text } = lineBounds(content, caret)
  const m = text.match(TODO_LINE)
  if (!m) return null
  const done = m[3]!.toLowerCase() === 'x'
  const newText = done
    ? text.replace(/\[[xX]\]/, '[ ]')
    : text.replace(/\[ \]/, '[x]')
  return {
    content: content.slice(0, start) + newText + content.slice(start + text.length),
    // 勾选后光标留在原位（行内容长度不变，只是 [ ] ↔ [x]）
    caret,
  }
}

/** 行首输入 `[] ` 或 `[x] ` 时自动补成标准待办。
 *
 *  只在**行首**（允许前导空白）触发，行内出现的 `[]` 不动 ——
 *  否则正文里写个数组 `[1,2]` 都会被改写。
 */
export function autoFormatTodo(content: string, caret: number): EditResult | null {
  const { start, text } = lineBounds(content, caret)
  // 光标必须在刚敲完的位置之后
  const head = content.slice(start, caret)
  // 尾部的 `\s?` 是给「打完 `[]` 顺手敲了个空格」这个习惯留的：
  // 用户敲的是 `[] `，不该因为我们只认 `[]` 而不触发。
  const m = head.match(/^(\s*)\[\s?\]\s?$/)
  const mx = head.match(/^(\s*)\[[xX]\]\s?$/)
  const hit = m ?? mx
  if (!hit) return null
  // 已经带列表符号的不再重复处理
  if (/^\s*[-*]\s/.test(text)) return null

  const done = Boolean(mx)
  const prefix = `${hit[1]!}- [${done ? 'x' : ' '}] `
  const next = content.slice(0, start) + prefix + content.slice(start + hit[0].length)
  return { content: next, caret: start + prefix.length }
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

/** 插入用的时间戳：`YYYY-MM-DD HH:mm`。
 *
 *  为什么不做「今天/昨天」这种相对表述：它是要留在正文里当记录的，
 *  半个月后回看必须能确定是哪一天。相对词在写下那一刻就过期了。
 *
 *  用本地时间：用户写的是「几点开的会」，不是 UTC。
 */
export function stampNow(ts: number = Date.now()): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 距今多久，用于「上次备份」这类不需要精确到分钟的地方。
 *
 *  和 `relTime` 的区别：`relTime` 超过一小时就直接显示时分（如 "09:41"），
 *  在列表里够用（那是今天的时间）。但备份可能是三天前的，显示 "09:41"
 *  会让人误以为是今天早上。这里按小时/天递进，跨天才说「昨天 / N 天前」。
 *
 *  `now` 可注入，便于测试边界；不给就用当前时间。
 */
export function fmtAge(ts: number, now: number = Date.now()): string {
  const diff = now - ts
  if (diff < 60_000) return '刚刚'
  const min = Math.floor(diff / 60_000)
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  return fmtDateTime(ts)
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
