/** 右侧编辑区。PRD FR-02/FR-03/FR-07/FR-08：
 *  - 无保存按钮，正文变化即触发自动保存
 *  - 待办面板与正文双向联动（面板走右侧抽屉，见 TodoDrawer）
 *  - 颜色、置顶、提醒、历史、删除都在顶部工具条
 */

import { useEffect, useMemo, useRef } from 'react'
import type { ColorKey, Note } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import {
  autoFormatTodo,
  continueTodoOnEnter,
  makeLineTodo,
  parseTodos,
  relTime,
  stampNow,
  toggleTodoAtCaret,
  type EditResult,
} from '../lib/text'
import {
  IconBell,
  IconClock,
  IconHistory,
  IconPin,
  IconPinOff,
  IconTodoList,
  IconTrash,
  ICON,
} from './icons'
import type { Store } from '../hooks/useStore'
import type { Autosave } from '../hooks/useAutosave'

interface Props {
  store: Store
  autosave: Autosave
  onTogglePin: () => void
  onPickColor: (c: ColorKey | null) => void
  onRemind: (anchor: DOMRect) => void
  onHistory: () => void
  onDelete: () => void
  onToggleTodos: () => void
  /** 待办抽屉是否展开。用来给按钮上「on」态。 */
  todosOpen: boolean
  draft: string
  setDraft: (s: string) => void
  /** 当前搜索词。从搜索结果打开便笺时，用它把正文滚到第一处命中。 */
  highlightQuery?: string
  /** 待办抽屉点某一行后要跳到那里。新对象即新请求。 */
  jump: { line: number } | null
}

/** 量出「某段前缀文字」在给定 textarea 里占的高度。
 *
 *  用途只有一个：把搜索命中滚进视野。textarea 没有「scrollToIndex」，
 *  原生唯一相关的是 setSelectionRange —— 它只管光标，不保证滚动。
 *  所以用镜像 div 复刻字体与宽度，让浏览器自己算换行后的高度。
 *
 *  退出时一定要移除节点：这个函数会在每次切换便笺时调用，
 *  漏一个就是一条永久挂着的隐藏 div。
 */
function measurePrefixHeight(el: HTMLTextAreaElement, prefix: string): number {
  const cs = getComputedStyle(el)
  const mirror = document.createElement('div')
  mirror.style.position = 'absolute'
  mirror.style.left = '-9999px'
  mirror.style.top = '0'
  mirror.style.visibility = 'hidden'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.overflowWrap = 'break-word'
  mirror.style.boxSizing = 'border-box'
  mirror.style.width = `${el.clientWidth}px`
  mirror.style.fontFamily = cs.fontFamily
  mirror.style.fontSize = cs.fontSize
  mirror.style.fontWeight = cs.fontWeight
  mirror.style.lineHeight = cs.lineHeight
  mirror.style.letterSpacing = cs.letterSpacing
  mirror.style.padding = cs.padding
  mirror.style.borderWidth = cs.borderWidth
  mirror.textContent = prefix.length ? prefix : ' '
  document.body.appendChild(mirror)
  const height = mirror.scrollHeight
  document.body.removeChild(mirror)
  return height
}

/** 把光标所在行滚进可视区。
 *
 *  `setSelectionRange` 只移动光标，**不触发滚动** —— 这是浏览器的既定行为
 *  （它只保证选区在 DOM 里正确，不保证可见）。于是当内容正好写到可视区
 *  最下方时，程序化插入的换行会把光标行推到框外，用户得自己滚一下才看得到。
 *
 *  为什么不用 `el.scrollTop = el.scrollHeight`：那会无条件跳到最底部。
 *  光标在文档中间时这么干，等于把用户的视野抢走。只在「光标超出可视范围」
 *  时才动滚动条，这是最小干预。
 *
 *  行高取 `lineHeight` 计算值：纯数字（如 `1.7`）时浏览器按字号换算，
 *  `getComputedStyle` 在 Chrome/WebView2 上已返回像素值，无需自己乘。
 */
function revealCaret(el: HTMLTextAreaElement, content: string, caret: number): void {
  // 用镜像量出光标之前那一截文字有多高，就是光标的纵向位置
  const y = measurePrefixHeight(el, content.slice(0, caret))

  const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 22
  const top = el.scrollTop
  const bottom = top + el.clientHeight
  // 光标行底边留一点余量，否则最后一行刚好压着边框，看不出已经滚到位
  const caretBottom = y + lineHeight

  if (caretBottom > bottom) {
    el.scrollTop = caretBottom - el.clientHeight + lineHeight * 0.5
  } else if (y < top) {
    el.scrollTop = Math.max(0, y - lineHeight * 0.5)
  }
}

export function Editor({
  store,
  autosave,
  onTogglePin,
  onPickColor,
  onRemind,
  onHistory,
  onDelete,
  onToggleTodos,
  todosOpen,
  draft,
  setDraft,
  highlightQuery,
  jump,
}: Props) {
  const { state, actions } = store
  const note = state.current
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const remindBtnRef = useRef<HTMLButtonElement>(null)
  /** 输入法是否正在组字。见 onInput 里的说明。 */
  const composingRef = useRef(false)

  const todos = useMemo(() => parseTodos(draft), [draft])

  // 切换便笺后的定位。
  //
  // 两种情况：
  //   1. 普通切换 → 滚回顶部、光标放末尾（键盘流用户不用再点一次）
  //   2. 从搜索结果点进来 → 滚到第一处命中并选中它
  //
  // 第 2 种以前完全没有：搜到一条长便笺，点进去停在开头，得自己往下翻 ——
  // 搜索只解决了「哪一条」，没解决「哪一句」。
  //
  // 用双 rAF 等 draft 落到 DOM：App 在 effect 里 setDraft，晚于子组件的
  // effect，直接读 el.value 会读到上一条便笺的内容。
  useEffect(() => {
    if (!note) return
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        const el = bodyRef.current
        if (!el) return
        const q = (highlightQuery ?? '').trim()
        const at = q ? el.value.toLowerCase().indexOf(q.toLowerCase()) : -1

        if (at >= 0) {
          // 命中位置的行高偏移：textarea 自己没有「滚动到第 N 个字符」的原生能力，
          // 用一个同字体同宽度的隐藏 div 摆下命中之前的文字，量它的高度。
          const y = measurePrefixHeight(el, el.value.slice(0, at))
          // 留出三分之一屏的上下文，比把命中顶在窗口最上面好读
          el.scrollTop = Math.max(0, y - el.clientHeight / 3)
          el.setSelectionRange(at, at + q.length)
          return
        }

        el.scrollTop = 0
        if (document.activeElement === el) {
          el.setSelectionRange(el.value.length, el.value.length)
        }
      })
    })
    return () => {
      cancelAnimationFrame(outer)
      if (inner) cancelAnimationFrame(inner)
    }
  }, [note?.id, highlightQuery])

  // 待办抽屉点了某一条 → 正文滚到那一行并选中它。
  //
  // 复用 measurePrefixHeight 算纵向位置，和搜索命中用的是同一套办法：
  // textarea 没有「滚到第 N 行」的能力，只能量出前 N 行有多高。
  //
  // 选中而不只是移动光标：用户从抽屉跳过来，是为了「看到并改这句话」，
  // 只有光标的话在密集文字里根本找不着。
  useEffect(() => {
    if (!jump || !bodyRef.current) return
    const el = bodyRef.current
    const lines = el.value.split('\n')
    const line = jump.line
    if (line >= lines.length) return

    const start = lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0)
    const end = start + lines[line]!.length
    const y = measurePrefixHeight(el, el.value.slice(0, start))

    el.focus()
    // 留出三分之一屏的上下文，比把目标行顶在框最上面好读
    el.scrollTop = Math.max(0, y - el.clientHeight / 3)
    el.setSelectionRange(start, end)
  }, [jump])

  // 正文为空且已有便笺时，退出编辑就视为删除（PRD：空内容不保留）
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const onBlur = () => {
      void autosave.flush()
    }
    el.addEventListener('blur', onBlur)
    return () => el.removeEventListener('blur', onBlur)
  }, [autosave])

  // 输入法组字状态。用原生事件而不是 React 的 onCompositionStart，
  // 是因为这里只需要一个布尔量，原生监听少一层合成事件的开销，
  // 也不会因为重渲染漏掉事件。
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const onStart = () => {
      composingRef.current = true
    }
    const onEnd = () => {
      composingRef.current = false
    }
    el.addEventListener('compositionstart', onStart)
    el.addEventListener('compositionend', onEnd)
    return () => {
      el.removeEventListener('compositionstart', onStart)
      el.removeEventListener('compositionend', onEnd)
    }
  }, [note?.id])

  const onInput = (v: string, caret: number) => {
    setDraft(v)
    autosave.onChange(v)
    actions.patchCurrent({ content: v })

    // 中文输入法组字期间不做自动格式化。
    //
    // 组字时 DOM 的 value 里已经有拼音字母（或候选字预览），而 `caret`
    // 落在组字串内部。此时若 autoFormatTodo 命中并 applyEdit，就会
    // setDraft → React 重设 textarea.value → **打断组字**，表现为
    // 「打了一半突然跳走，得重新选词」。用户反馈的偶发跳光标就是这条。
    //
    // 用 composing ref 而不是 e.nativeEvent.isComposing：React 的 onChange
    // 在部分输入法下拿不到 isComposing=true 的时刻，ref 由 compositionstart
    // / compositionend 维护，比事件属性可靠。
    if (composingRef.current) return

    maybeAutoFormat(v, caret)
  }

  /** 应用一次编辑结果，并把光标放到指定位置。
   *
   *  光标必须手动还回去：受控 textarea 在 value 变化后，
   *  React 会把光标推到末尾（或保留旧位置），不 setSelectionRange 的话
   *  用户敲完 Ctrl+D 光标会莫名其妙跳到文末。
   *
   *  用 requestAnimationFrame 而不是直接设：此刻 DOM 里的 value 还是旧的，
   *  要等这一帧提交完才能按新文本算位置。 */
  const applyEdit = (r: EditResult, selectionFrom?: number) => {
    setDraft(r.content)
    autosave.onChange(r.content)
    actions.patchCurrent({ content: r.content })
    requestAnimationFrame(() => {
      const el = bodyRef.current
      if (!el) return
      // selectionFrom 有值时保留一段选区（多行改造后仍框住原内容），
      // 否则折叠成单个光标。
      if (selectionFrom !== undefined && selectionFrom < r.caret) {
        el.setSelectionRange(selectionFrom, r.caret)
      } else {
        el.setSelectionRange(r.caret, r.caret)
      }
      revealCaret(el, r.content, r.caret)
    })
  }

  /** 正文键盘增强：Ctrl+D 勾选、Ctrl+Enter 加待办、行尾 Enter 续写。
   *
   *  只在确实命中时才 preventDefault —— 普通打字、Shift+Enter、
   *  行中间的 Enter 都要留给浏览器，抢过来只会让编辑器变得不听话。 */
  const onBodyKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法正在组词时的 Enter/Esc 是「确认候选词」，不是用户的编辑意图。
    // 不挡掉的话，用拼音打「待办」按 Enter 选词会顺手插进一条空待办。
    if (e.nativeEvent.isComposing) return

    const el = e.currentTarget
    // ===== 文本源取 el.value，不取 draft =====
    //
    // selectionStart/selectionEnd 是 **DOM 的** 坐标，而 draft 是 **React state**。
    // 两者在「用户刚敲完、React 还没提交这一帧」的瞬间会不一致 ——
    // 用 DOM 的坐标去切 state 的文本，切出来的内容就是错的。
    //
    // 这不是理论风险：多行 Ctrl+Enter 的视觉核对跑出过一次
    // 「第 1 行变待办 ""、行数 3」—— 送进去 29 个字符，却被从错误的下标切开，
    // 首行被截掉、总行数少一。重跑三次都没复现，正是典型的竞态。
    //
    // el.value 与 selectionStart 同源，坐标必然自洽。受控组件里
    // 绝大多数时候 el.value === draft，所以这个改动在正常路径上零影响；
    // 只在那一帧不一致时，它才把结果从「错的」变成「对的」。
    const text = el.value
    const caret = el.selectionStart
    const mod = e.ctrlKey || e.metaKey

    // Ctrl+; 插入当前时间。会议记录、日志式便笺的第一句常常就是时间，
    // 手打「2026-12-09 07:24」既慢又容易错。
    // 用 e.code 兜底：不同键盘布局下 e.key 可能不是 ';'。
    if (mod && (e.key === ';' || e.code === 'Semicolon')) {
      e.preventDefault()
      const stamp = `${stampNow()} `
      applyEdit({
        content: text.slice(0, caret) + stamp + text.slice(caret),
        caret: caret + stamp.length,
      })
      return
    }

    // Ctrl+D 勾选当前待办（不选中文本时才有意义 —— 有选区时 Ctrl+D 应该是别的语义，
    // 直接放行让浏览器处理，避免抢走用户想做的复制/查找）
    if (mod && e.key.toLowerCase() === 'd' && el.selectionStart === el.selectionEnd) {
      const r = toggleTodoAtCaret(text, caret)
      if (r) {
        e.preventDefault()
        applyEdit(r)
        return
      }
    }

    // Ctrl+Enter 把光标所在行（或选区内每一行）改造成待办。
    // 全部行都已是待办时返回 null —— 这时放行让浏览器处理，不吞掉用户的按键。
    if (mod && e.key === 'Enter') {
      const selStart = el.selectionStart
      const selEnd = el.selectionEnd
      const r = makeLineTodo(text, selStart, selEnd)
      if (r) {
        e.preventDefault()
        // 有选区时选区仍框住原内容：起点不变（行首没动过），终点跟着右移。
        // 无选区时传 undefined，光标折叠到 r.caret。
        applyEdit(r, selEnd > selStart ? selStart : undefined)
        return
      }
    }

    // Enter 在待办行末尾自动续写。不是待办行就放行走默认换行
    if (e.key === 'Enter' && !mod && !e.shiftKey && !e.altKey) {
      const r = continueTodoOnEnter(text, caret)
      if (r) {
        e.preventDefault()
        applyEdit(r)
        return
      }
    }
  }

  /** 输入后检查要不要把 `[] ` 变成标准待办。
   *
   *  放在 onChange 之后而不是 keydown 里：要拿到"已经敲进去的字符"才能判断，
   *  keydown 时 value 还是旧的。 */
  const maybeAutoFormat = (v: string, caret: number) => {
    const r = autoFormatTodo(v, caret)
    if (r) applyEdit(r)
  }

  if (!note) {
    return (
      <div className="editor">
        <div className="ed-scroll">
          <div className="ed-inner">
            <div className="list-empty" style={{ marginTop: 90 }}>
              左侧选一条便笺，或按 <kbd>Ctrl</kbd> <kbd>K</kbd> 快速记一条
            </div>
          </div>
        </div>
      </div>
    )
  }

  const remindText = note.remindAt
    ? note.remindState === 'missed'
      ? '提醒已错过'
      : note.remindState === 'fired'
        ? `已提醒 ${relTime(note.remindAt)}`
        : `提醒 ${relTime(note.remindAt)}`
    : ''

  const leftCount = todos.length - todos.filter((t) => t.done).length
  // 标题与徽标必须说同一件事。
  // 原来标题写「待办 已完成/总数」（1/3），徽标写未完成数（2），
  // 同一个按钮上出现两个不同的数字，看着像两个功能的计数。
  // 现在徽标 = 未完成数，标题就把未完成数说全：「还剩 2 项 / 共 3 项」。
  const todoTitle = todos.length
    ? leftCount === 0
      ? `待办全部完成（共 ${todos.length} 项）`
      : `待办还剩 ${leftCount} 项（共 ${todos.length} 项）`
    : '待办（Ctrl+Enter 把当前行变待办）'

  return (
    <div className="editor">
      <div className="ed-head">
        <div className="ed-colors">
          <button
            className={`ed-dot none${!note.color ? ' on' : ''}`}
            title="无标签"
            onClick={() => onPickColor(null)}
          />
          {COLORS.map((c) => (
            <button
              key={c}
              className={`ed-dot${note.color === c ? ' on' : ''}`}
              style={{ background: `var(--c-${c})`, color: `var(--c-${c})` }}
              title={COLOR_LABEL[c]}
              onClick={() => onPickColor(note.color === c ? null : c)}
            />
          ))}
        </div>

        <div className="ed-tools">
          <button
            className={`icon-btn${note.pinned ? ' on' : ''}`}
            title={note.pinned ? '取消置顶' : '置顶'}
            onClick={onTogglePin}
          >
            {note.pinned ? <IconPin /> : <IconPinOff />}
          </button>
          <button
            ref={remindBtnRef}
            className={`icon-btn${note.remindState === 'pending' ? ' on' : ''}`}
            title={remindText || '设置提醒'}
            onClick={(e) => onRemind(e.currentTarget.getBoundingClientRect())}
          >
            <IconBell />
          </button>
          {/* 待办入口。没有任何待办时也显示按钮（带计数 0），
              否则用户不知道这个功能存在 —— 底部条时代它是靠「有内容才出现」的，
              但那也意味着第一次想用的人找不到入口。 */}
          <button
            className={`icon-btn${todosOpen ? ' on' : ''}`}
            title={todoTitle}
            onClick={onToggleTodos}
          >
            <IconTodoList />
            {todos.length > 0 && (
              <span className={`ed-badge${todos.every((t) => t.done) ? ' done' : ''}`}>
                {todos.filter((t) => !t.done).length || '✓'}
              </span>
            )}
          </button>
          <button className="icon-btn" title="历史版本" onClick={onHistory}>
            <IconHistory />
          </button>
          <button className="icon-btn" title="删除（可撤销）" onClick={onDelete}>
            <IconTrash />
          </button>
        </div>
      </div>

      <div className="ed-scroll">
        <div className="ed-inner">
          <textarea
            id="edBody"
            ref={bodyRef}
            className="ed-body"
            value={draft}
            placeholder="写点什么。支持 - [ ] 待办、# 标题。"
            onChange={(e) => onInput(e.target.value, e.target.selectionStart)}
            onKeyDown={onBodyKeyDown}
            spellCheck={false}
          />
        </div>
      </div>

      <div className="ed-foot">
        <SaveIndicator state={state.saveState} at={state.lastSavedAt} error={state.saveError} />
        <div className="hint">
          {note.remindAt && (
            <span style={{ color: note.remindState === 'missed' ? 'var(--danger)' : 'var(--text-3)' }}>
              <IconClock size={ICON.sm} /> {remindText}
            </span>
          )}
          <span>
            <kbd>Ctrl</kbd> <kbd>Enter</kbd> 加待办
          </span>
          <span>
            <kbd>Ctrl</kbd> <kbd>D</kbd> 勾选
          </span>
          <span>
            <kbd>Ctrl</kbd> <kbd>K</kbd> 记录
          </span>
          <span>
            <kbd>Ctrl</kbd> <kbd>F</kbd> 搜索
          </span>
        </div>
      </div>
    </div>
  )
}

function SaveIndicator({
  state,
  at,
  error,
}: {
  state: 'idle' | 'saving' | 'saved' | 'fail'
  at: number
  error: string | null
}) {
  if (state === 'fail') {
    return (
      <span className="save-state fail" title={error ?? ''}>
        <span className="sd" />
        未保存，请重试
      </span>
    )
  }
  if (state === 'saving') {
    return (
      <span className="save-state editing">
        <span className="sd" />
        保存中
      </span>
    )
  }
  if (state === 'saved' && at) {
    return (
      <span className="save-state">
        <span className="sd" />
        已保存 {relTime(at)}
      </span>
    )
  }
  return <span className="save-state" />
}

export type { Note }
