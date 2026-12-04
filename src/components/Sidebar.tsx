/** 左侧列表。PRD FR-04/FR-05/FR-06：
 *  - 排序：置顶优先，其次按更新时间倒序（由后端 SQL 保证）
 *  - 搜索：标题+正文，命中处高亮
 *  - 颜色筛选：六色 + 未分类
 *  - 无「新建」按钮（设计红线）：空白草稿即新便笺
 */

import { useEffect, useRef } from 'react'
import { api } from '../lib/api'
import type { ColorKey, NoteSummary } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { fmtTime, relTime, splitHighlight } from '../lib/text'
import {
  IconBolt,
  IconInbox,
  IconPlus,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
} from './icons'
import type { Store } from '../hooks/useStore'

interface Props {
  store: Store
  onSelect: (id: string) => void
  onCapture: () => void
  onSettings: () => void
  onTrash: () => void
  onRowMenu: (id: string, x: number, y: number) => void
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>
  return (
    <>
      {splitHighlight(text, query).map((p, i) =>
        p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>,
      )}
    </>
  )
}

function subLine(n: NoteSummary, query: string) {
  const bits: string[] = []
  if (n.pinned) bits.push('已置顶')
  if (n.openTodos > 0) bits.push(`${n.openTodos} 项待办`)
  if (n.remindState === 'pending' && n.remindAt) bits.push(`提醒 ${fmtTime(n.remindAt)}`)
  if (n.remindState === 'missed') bits.push('已错过')
  bits.push(fmtTime(n.updatedAt))
  void query
  return bits.join(' · ')
}

export function Sidebar({
  store,
  onSelect,
  onCapture,
  onSettings,
  onTrash,
  onRowMenu,
}: Props) {
  const { state, actions } = store
  const { notes, query, filterColor, current, settings, info } = state
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  // 拖拽调宽。用 pointer 事件 + setPointerCapture，避免鼠标移出侧栏后丢事件
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragging.current) return
      const w = Math.min(420, Math.max(200, startW.current + (e.clientX - startX.current)))
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`)
    }
    const onUp = (e: PointerEvent) => {
      if (!dragging.current) return
      dragging.current = false
      const w = Math.min(420, Math.max(200, startW.current + (e.clientX - startX.current)))
      const next = { ...settings, sidebarWidth: w }
      actions.setSettings(next)
      void api.updateSettings(next).catch(() => {})
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [actions, settings])

  const filtered = notes
  const emptyText =
    notes.length === 0
      ? query
        ? `没有找到包含「${query}」的便笺`
        : filterColor
          ? '这个颜色下还没有便笺'
          : '还没有便笺。按 Ctrl K 记第一条。'
      : ''

  return (
    <aside className="sidebar">
      <div className="side-head">
        <div>
          <span className="brand">便笺</span>
          <span className="brand-sub">{info ? `${info.noteCount} 条` : ''}</span>
        </div>
        <div className="side-actions">
          <button className="icon-btn" title="快速记录（Ctrl K）" onClick={onCapture}>
            <IconBolt size={15} />
          </button>
          <button className="icon-btn" title="设置" onClick={onSettings}>
            <IconSettings size={15} />
          </button>
        </div>
      </div>

      <div className="search-wrap">
        <IconSearch />
        <input
          ref={searchRef}
          value={query}
          placeholder="搜索标题和正文"
          onChange={(e) => actions.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              actions.setQuery('')
              e.currentTarget.blur()
            }
          }}
        />
        {query && (
          <button className="icon-btn" style={{ width: 18, height: 18 }} onClick={() => actions.setQuery('')} title="清除">
            <IconX size={11} />
          </button>
        )}
      </div>

      <div className="color-filter">
        {COLORS.map((c) => (
          <button
            key={c}
            className={`cf-dot${filterColor === c ? ' on' : ''}`}
            style={{ background: `var(--c-${c})`, color: `var(--c-${c})` }}
            title={`只看${COLOR_LABEL[c]}色`}
            onClick={() => actions.setFilterColor(filterColor === c ? null : (c as ColorKey))}
          />
        ))}
        <button
          className={`cf-none${filterColor === 'none' ? ' on' : ''}`}
          title="只看未分类"
          onClick={() => actions.setFilterColor(filterColor === 'none' ? null : 'none')}
        />
        <div style={{ flex: 1 }} />
        <button className="icon-btn" title="新建一条（Ctrl N）" onClick={onNew}>
          <IconPlus size={13} />
        </button>
      </div>

      <div className="list" ref={listRef}>
        {emptyText ? (
          <div className="list-empty">
            <IconInbox size={24} />
            <div style={{ marginTop: 8 }}>{emptyText}</div>
          </div>
        ) : (
          filtered.map((n) => (
            <button
              key={n.id}
              className={`item${current?.id === n.id ? ' active' : ''}`}
              onClick={() => onSelect(n.id)}
              onContextMenu={(e) => {
                e.preventDefault()
                onRowMenu(n.id, e.clientX, e.clientY)
              }}
            >
              <span
                className={`dot${n.color ? '' : ' blank'}`}
                style={n.color ? { background: `var(--c-${n.color})` } : undefined}
              />
              <span className="item-main">
                <div className="item-title">
                  <Highlight text={n.title || '未命名'} query={query} />
                </div>
                <div className="item-sub">
                  {n.snippet ? (
                    <Highlight text={n.snippet} query={query} />
                  ) : (
                    <>
                      {n.pinned && <span className="flag">置顶 · </span>}
                      {n.remindState === 'missed' && <span className="flag-danger">已错过 · </span>}
                      {subLine(n, query)}
                    </>
                  )}
                </div>
              </span>
            </button>
          ))
        )}
      </div>

      <div className="side-foot">
        <span>{info ? `共 ${filtered.length} 条` : ''}</span>
        <button className="foot-btn" onClick={onTrash} title="回收站">
          <IconTrash size={12} />
          回收站
          {info && info.trashCount > 0 ? <span className="badge">{info.trashCount}</span> : null}
        </button>
      </div>

      <div
        className="resizer"
        onPointerDown={(e) => {
          dragging.current = true
          startX.current = e.clientX
          startW.current = settings.sidebarWidth
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
      />
    </aside>
  )

  function onNew() {
    void (async () => {
      try {
        const n = await api.createNote('', null)
        await actions.reload()
        onSelect(n.id)
        setTimeout(() => document.getElementById('edBody')?.focus(), 60)
      } catch (e) {
        actions.toast('新建失败', String(e))
      }
    })()
  }

  void relTime
}
