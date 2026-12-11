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
  // 从 caret **前一个**字符往回找换行。
  //
  // 不能写成 `lastIndexOf('\n', Math.max(0, caret - 1))`：
  // caret=0 且 content[0] 本身就是 '\n'（首行是空行）时，
  // `lastIndexOf('\n', 0)` 会匹配到那个换行符，start 变成 1 ——
  // 于是「在空的第 1 行按 Ctrl+Enter」会去改第 2 行。
  //
  // 也不能指望传 -1：`lastIndexOf` 会把负的 fromIndex 夹到 0，
  // 结果和上面一模一样。caret=0 只能单独处理。
  const start = caret <= 0 ? 0 : content.lastIndexOf('\n', caret - 1) + 1
  const nl = content.indexOf('\n', caret)
  const end = nl === -1 ? content.length : nl
  return { start, end, text: content.slice(start, end) }
}

/** Ctrl+Enter：把光标所在行（或选区内每一行）改造成待办。
 *
 *  语义是「把这些行变成待办」，不是「在下面加一条」。
 *  这个区别是用户实测后定的：原来实现在当前行**下面**插一条空待办，
 *  结果光标跳到了新行，而用户想标记的是眼前这一行内容 —— 还得再删一次。
 *
 *  两种情况：
 *   - 没有选区 → 只管光标那一行
 *   - 有选区   → 选区覆盖到的**每一行**都改造（用户选中三行，
 *                意思就是这三行都要变待办，只改第一行是漏改）
 *
 *  每一行的处理：
 *   - 已经是待办行 → 跳过（不重复加前缀，也不清掉原有的勾选状态）
 *   - 普通行 → 行首补 `- [ ] `，保留原有缩进
 *   - 空行 → 补前缀还是留着？**跳过**。选中一段文字时经常连带选到
 *     行尾的空行，给空行补 `- [ ] ` 会凭空多出一条空待办。
 *
 *  全部行都已是待办时返回 null，交给调用方放行（不吞按键）。
 *
 *  返回的 `caret` 是「选区原本的终点在新文本里的位置」，这样改造完
 *  选区范围仍然框住同一段内容，用户能立刻看到改了什么。
 */
export function makeLineTodo(
  content: string,
  caret: number,
  selectionEnd = caret,
): EditResult | null {
  // 选区可能是反向拖出来的（从下往上选），先归一化
  const from = Math.min(caret, selectionEnd)
  const to = Math.max(caret, selectionEnd)
  const hasSelection = to > from

  // 选出要处理的行：无选区就是一行；有选区按 \n 切开，
  // 但只处理**选区实际覆盖到**的部分。
  const firstStart = lineBounds(content, from).start
  // 选区终点落在行首时，那一行其实没被选中（用户从上一行末尾往下拖），
  // 不该把它算进来。`to - 1` 取的是"最后一个真正被选中的字符"。
  const lastEnd = hasSelection ? lineBounds(content, to - 1).end : lineBounds(content, to).end

  const block = content.slice(firstStart, lastEnd)
  const lines = block.split('\n')

  let changed = false
  const rebuilt: string[] = []
  for (const text of lines) {
    // 已经是待办：原样保留
    if (TODO_LINE.test(text)) {
      rebuilt.push(text)
      continue
    }
    // 空行的处理按场景分开，两种需求是冲突的：
    //   - 单行（没选区）：用户在一个空行上按 Ctrl+Enter，就是要
    //     「给我开一条空待办」，得补前缀
    //   - 多行（有选区）：选中一段文字时常常连带选到行尾的换行，
    //     那一行是空行 —— 给它补前缀会凭空多出一条空待办
    if (text.trim() === '' && hasSelection) {
      rebuilt.push(text)
      continue
    }
    const indent = text.match(/^(\s*)/)?.[1] ?? ''
    rebuilt.push(`${indent}- [ ] ${text.slice(indent.length)}`)
    changed = true
  }

  if (!changed) return null

  const nextBlock = rebuilt.join('\n')
  const next = content.slice(0, firstStart) + nextBlock + content.slice(lastEnd)

  // 光标位置：
  //   - 无选区：按"光标前插了多少字符"平移到新位置
  //   - 有选区：落在改造后这段的**末尾**，于是选区仍框住同一段内容，
  //     用户能立刻看到哪几行被改成了待办
  if (hasSelection) {
    return { content: next, caret: firstStart + nextBlock.length }
  }

  const { start: lineStart, text } = lineBounds(content, caret)
  const indentLen = (text.match(/^(\s*)/)?.[1] ?? '').length
  // 前缀插在缩进之后，所以光标在缩进区内时不动，在正文里时右移 6
  const offset = Math.max(0, caret - lineStart - indentLen)
  return { content: next, caret: lineStart + indentLen + 6 + offset }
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

/** 带时刻的日期，用于「提醒设在哪一刻」「这一版存于何时」这类要说清时分的场合。
 *
 *  不复用 `fmtTime` 拼结果：它今天返回 `11:48`、昨天返回 `昨天 07:08`、
 *  跨天又只返回 `12/08` —— 三种形态里两种已经含时刻，无条件再拼一次就会出现
 *  `11:48 11:48` 和 `昨天 07:08 07:08`（旧版正是如此，旧测试还把重复写成了
 *  预期，于是错误被「固定」了下来）。
 *
 *  这里按日期重新决定前缀，时分拼且只拼一次：
 *    今天     → `11:48`
 *    昨天     → `昨天 07:08`
 *    今年其它 → `12/08 07:08`
 *    往年     → `2025/12/08 07:08`
 */
export function fmtDateTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

  if (d.toDateString() === now.toDateString()) return hm

  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`

  const md = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
  if (d.getFullYear() === now.getFullYear()) return `${md} ${hm}`
  return `${d.getFullYear()}/${md} ${hm}`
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
