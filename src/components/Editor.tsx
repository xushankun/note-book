/** 右侧编辑区。PRD FR-02/FR-03/FR-07/FR-08：
 *  - 无保存按钮，正文变化即触发自动保存
 *  - 待办底部条与正文双向联动
 *  - 颜色、置顶、提醒、历史、删除都在顶部工具条
 */

import { useEffect, useMemo, useRef } from 'react'
import type { ColorKey, Note } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import {
  autoFormatTodo,
  continueTodoOnEnter,
  insertTodoAfter,
  parseTodos,
  relTime,
  stampNow,
  toggleTodo,
  toggleTodoAtCaret,
  type EditResult,
} from '../lib/text'
import {
  IconBell,
  IconClock,
  IconHistory,
  IconPin,
  IconPinOff,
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
  draft: string
  setDraft: (s: string) => void
  /** 当前搜索词。从搜索结果打开便笺时，用它把正文滚到第一处命中。 */
  highlightQuery?: string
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

export function Editor({
  store,
  autosave,
  onTogglePin,
  onPickColor,
  onRemind,
  onHistory,
  onDelete,
  draft,
  setDraft,
  highlightQuery,
}: Props) {
  const { state, actions } = store
  const note = state.current
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const remindBtnRef = useRef<HTMLButtonElement>(null)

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

  const onInput = (v: string, caret: number) => {
    setDraft(v)
    autosave.onChange(v)
    actions.patchCurrent({ content: v })
    maybeAutoFormat(v, caret)
  }

  const checkTodo = (line: number, done: boolean) => {
    const next = toggleTodo(draft, line, done)
    setDraft(next)
    autosave.onChange(next)
    actions.patchCurrent({ content: next })
  }

  /** 应用一次编辑结果，并把光标放到指定位置。
   *
   *  光标必须手动还回去：受控 textarea 在 value 变化后，
   *  React 会把光标推到末尾（或保留旧位置），不 setSelectionRange 的话
   *  用户敲完 Ctrl+D 光标会莫名其妙跳到文末。
   *
   *  用 requestAnimationFrame 而不是直接设：此刻 DOM 里的 value 还是旧的，
   *  要等这一帧提交完才能按新文本算位置。 */
  const applyEdit = (r: EditResult) => {
    setDraft(r.content)
    autosave.onChange(r.content)
    actions.patchCurrent({ content: r.content })
    requestAnimationFrame(() => {
      const el = bodyRef.current
      if (!el) return
      el.setSelectionRange(r.caret, r.caret)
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
    const caret = el.selectionStart
    const mod = e.ctrlKey || e.metaKey

    // Ctrl+; 插入当前时间。会议记录、日志式便笺的第一句常常就是时间，
    // 手打「2026-12-09 07:24」既慢又容易错。
    // 用 e.code 兜底：不同键盘布局下 e.key 可能不是 ';'。
    if (mod && (e.key === ';' || e.code === 'Semicolon')) {
      e.preventDefault()
      const stamp = `${stampNow()} `
      applyEdit({
        content: draft.slice(0, caret) + stamp + draft.slice(caret),
        caret: caret + stamp.length,
      })
      return
    }

    // Ctrl+D 勾选当前待办（不选中文本时才有意义 —— 有选区时 Ctrl+D 应该是别的语义，
    // 直接放行让浏览器处理，避免抢走用户想做的复制/查找）
    if (mod && e.key.toLowerCase() === 'd' && el.selectionStart === el.selectionEnd) {
      const r = toggleTodoAtCaret(draft, caret)
      if (r) {
        e.preventDefault()
        applyEdit(r)
        return
      }
    }

    // Ctrl+Enter 在下方插入一条新待办
    if (mod && e.key === 'Enter') {
      e.preventDefault()
      applyEdit(insertTodoAfter(draft, caret))
      return
    }

    // Enter 在待办行末尾自动续写。不是待办行就放行走默认换行
    if (e.key === 'Enter' && !mod && !e.shiftKey && !e.altKey) {
      const r = continueTodoOnEnter(draft, caret)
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

      {todos.length > 0 && (
        <div className="todo-strip">
          <div className="todo-inner">
            <div className="todo-head">
              <span>
                待办 {todos.filter((t) => t.done).length}/{todos.length}
              </span>
              <span className="bar" />
            </div>
            {todos.slice(0, 8).map((t) => (
              <div className="todo-row" key={t.line}>
                <button
                  className={`todo-box${t.done ? ' done' : ''}`}
                  onClick={() => checkTodo(t.line, !t.done)}
                  title={t.done ? '标记为未完成' : '标记为完成'}
                >
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="#1A1408" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4.5 12.5L9.5 17.5L19.5 6.5" />
                  </svg>
                </button>
                <span className={`todo-text${t.done ? ' done' : ''}`}>{t.text || '（空）'}</span>
              </div>
            ))}
            {todos.length > 8 && (
              <div className="todo-more">还有 {todos.length - 8} 项，在正文里查看</div>
            )}
          </div>
        </div>
      )}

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
