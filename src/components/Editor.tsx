/** 右侧编辑区。PRD FR-02/FR-03/FR-07/FR-08：
 *  - 无保存按钮，正文变化即触发自动保存
 *  - 待办底部条与正文双向联动
 *  - 颜色、置顶、提醒、历史、删除都在顶部工具条
 */

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { ColorKey, Note } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { parseTodos, relTime, toggleTodo } from '../lib/text'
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
}: Props) {
  const { state, actions } = store
  const note = state.current
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const remindBtnRef = useRef<HTMLButtonElement>(null)

  const todos = useMemo(() => parseTodos(draft), [draft])

  // 切换便笺后把光标放回正文开头，键盘流用户不用再点一次
  useLayoutEffect(() => {
    if (!note) return
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = 0
    if (document.activeElement === el) {
      el.setSelectionRange(el.value.length, el.value.length)
    }
  }, [note?.id])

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

  const onInput = (v: string) => {
    setDraft(v)
    autosave.onChange(v)
    actions.patchCurrent({ content: v })
  }

  const checkTodo = (line: number, done: boolean) => {
    const next = toggleTodo(draft, line, done)
    setDraft(next)
    autosave.onChange(next)
    actions.patchCurrent({ content: next })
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
            onChange={(e) => onInput(e.target.value)}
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
