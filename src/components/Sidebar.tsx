/** 左侧列表。PRD FR-04/FR-05/FR-06：
 *  - 排序：置顶优先 → 手动拖动顺序 → 更新时间倒序（后端 SQL 保证）
 *  - 搜索：标题+正文，命中处高亮
 *  - 颜色筛选：六色 + 未分类
 *  - 新建入口在底部状态栏（与「回收站」同一行），不占筛选行的空间
 */

import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { ColorKey } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { splitHighlight } from '../lib/text'
import { subLine } from '../lib/sublabel'
import {
  IconBolt,
  IconInbox,
  IconPlus,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
  ICON,
} from './icons'
import type { Store } from '../hooks/useStore'

interface Props {
  store: Store
  onSelect: (id: string) => void
  onCapture: () => void
  onSettings: () => void
  onTrash: () => void
  onRowMenu: (id: string, x: number, y: number) => void
  onNew: () => void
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

export function Sidebar({
  store,
  onSelect,
  onCapture,
  onSettings,
  onTrash,
  onRowMenu,
  onNew,
}: Props) {
  const { state, actions } = store
  const { notes, query, filterColor, current, settings, info } = state
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  /* 拖动排序的运行时状态。
   * 坐标等热数据放 ref：拖动过程中每帧都要读，走 state 会触发重渲染、列表跟着抖。
   * 只有「正在拖哪一条」和「插入线画在第几位」需要驱动样式，用 state。 */
  const dragId = useRef<string | null>(null)
  const dragStartY = useRef(0)
  const rowRects = useRef<Array<{ top: number; bottom: number }>>([])
  const dropIndex = useRef<number | null>(null)
  /* 「这次按下是否已经越过阈值」必须用 ref。
   * 原先读的是 state `draggingId`，而 onUp 的闭包是在事件订阅那一刻定住的：
   * 若松手发生在 React 还没重新渲染之前（同一帧内的快速拖动、或被合成事件驱动），
   * 闭包里的 draggingId 仍是 null → wasDragging 判定为 false → 整个拖动被丢弃。
   * 用 ref 后松手判定与渲染时机彻底解耦。 */
  const hasDragged = useRef(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<number | null>(null)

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

  /* ---------- 拖动排序 ----------
   *
   * 为什么用 pointer 事件而不是 HTML5 drag&drop：
   *   - 原生 drag 在 WebView2 里会拖出一个半透明截图当幽灵，
   *     那种"网页味"和这个自绘窗口的观感不搭
   *   - 原生 drag 的 drop 目标判定要写 dragover/dragleave 计数，
   *     漏一层就会在子元素之间闪
   *   - pointer 事件能拿到精确坐标，自己算插入点更可控
   *
   * 手感选择：整行都能按住拖（不是只抓左边的小把手）。
   * 列表项只有两行字，加一个把手会挤掉标题的宽度；
   * 而"按住行拖动"在资源管理器、Notion 里都是这个行为。
   * 代价是：按住后轻微移动会被当拖动，所以要一个 4px 阈值，
   * 低于阈值就当普通点击。
   */
  const DRAG_THRESHOLD = 4

  const endDrag = () => {
    dragId.current = null
    dropIndex.current = null
    rowRects.current = []
    hasDragged.current = false
    setDraggingId(null)
    setDropAt(null)
    document.body.classList.remove('reordering')
  }

  /** 根据鼠标 Y 坐标算出「应该插到第几条之前」 */
  const indexAt = (y: number): number => {
    const rows = rowRects.current
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!
      if (y < (r.top + r.bottom) / 2) return i
    }
    return rows.length
  }

  /** 把落点夹在被拖条目所属分组的范围内（置顶组 / 非置顶组）。
   *
   *  不加这道夹紧会出现「拖了但什么都没发生」：`ORDER BY pinned DESC` 是
   *  第一排序键，把置顶项拖到第 3 位、松手后它照样弹回第一位。用户看到的是
   *  条目跟着鼠标走、插入线也画了，松手却原地不动 —— 会直接判定拖动失灵。
   *
   *  夹紧之后插入线永远落在本组内，跨组拖动根本发起不了，
   *  置顶项在只有一条时也就不会产生任何虚假的动作预告。 */
  const clampToGroup = (idx: number): number => {
    const dragged = notes.find((n) => n.id === dragId.current)
    if (!dragged) return idx
    const pinnedCount = notes.filter((n) => n.pinned).length
    const lo = dragged.pinned ? 0 : pinnedCount
    const hi = dragged.pinned ? pinnedCount : notes.length
    return Math.min(hi, Math.max(lo, idx))
  }

  const onRowPointerDown = (e: React.PointerEvent<HTMLButtonElement>, id: string) => {
    // 只响应主键；右键要留给上下文菜单
    if (e.button !== 0) return
    // 搜索/筛选态下不开放拖动：列表只是全量数据的子集，
    // 「插到第几条」在用户认知里是模糊的（看不见的那些该去哪？），
    // 与其给出一个能跑但难解释的行为，不如明确不支持。
    if (query.trim() || filterColor) return

    const rows = listRef.current?.querySelectorAll<HTMLElement>('.item')
    if (!rows) return
    rowRects.current = Array.from(rows).map((el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    })

    dragId.current = id
    dragStartY.current = e.clientY
    hasDragged.current = false
  }

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const id = dragId.current
      if (!id) return

      // 阈值内不算拖动，让普通点击照常工作
      if (!hasDragged.current && Math.abs(e.clientY - dragStartY.current) < DRAG_THRESHOLD) return

      if (!hasDragged.current) {
        hasDragged.current = true
        document.body.classList.add('reordering')
        setDraggingId(id)
      }
      const idx = clampToGroup(indexAt(e.clientY))
      dropIndex.current = idx
      setDropAt(idx)
    }

    const onUp = () => {
      const id = dragId.current
      const target = dropIndex.current
      const wasDragging = hasDragged.current
      endDrag()
      if (!id || target === null || !wasDragging) return

      // 计算新顺序：把被拖的那条从原位置摘掉，再插到目标位置。
      // `target` 是"插入到第几个之前"，摘除后若原位置在目标之前，
      // 目标下标要减一 —— 最经典的差一错误来源。
      const ids = notes.map((n) => n.id)
      const from = ids.indexOf(id)
      if (from < 0) return
      ids.splice(from, 1)
      const insertAt = from < target ? target - 1 : target
      ids.splice(insertAt, 0, id)

      // 位置没变就别写库
      if (notes.every((n, i) => n.id === ids[i])) return

      void (async () => {
        try {
          await api.reorderNotes(ids)
          await actions.reload()
        } catch (err) {
          actions.toast('排序失败', String(err))
          await actions.reload()
        }
      })()
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  // 依赖里刻意不含 draggingId：拖动判定已全部走 ref，
  // 若仍监听它，越过阈值那一刻 effect 会重建监听器 —— 白白在拖动中途拆装一次。
  }, [actions, notes, query, filterColor])

  const filtered = notes
  const emptyText =
    notes.length === 0
      ? query
        ? `没有找到包含「${query}」的便笺`
        : filterColor
          ? '这个颜色下还没有便笺'
          : '还没有便笺。按 Ctrl K 记第一条。'
      : ''

  const canDrag = !query.trim() && !filterColor

  return (
    <aside className="sidebar">
      <div className="side-head">
        <div>
          <span className="brand">便笺</span>
          <span className="brand-sub">{info ? `${info.noteCount} 条` : ''}</span>
        </div>
        <div className="side-actions">
          <button className="icon-btn" title="快速记录（Ctrl K）" onClick={onCapture}>
            <IconBolt />
          </button>
          <button className="icon-btn" title="设置" onClick={onSettings}>
            <IconSettings />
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
            <IconX size={ICON.sm} />
          </button>
        )}
      </div>

      {/* 颜色筛选单独一行，右侧留空 —— 新建按钮挪到底部状态栏了。
          原来这一行右边挂一个加号，导致加号和左边 10px 的小圆点
          在垂直方向上必须靠 flex 的 baseline 去凑，而圆点有 6px 的
          margin，算出来的基线跟 26px 的图标按钮根本对不齐。 */}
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
      </div>

      <div className="list" ref={listRef}>
        {emptyText ? (
          <div className="list-empty">
            <IconInbox />
            <div style={{ marginTop: 8 }}>{emptyText}</div>
          </div>
        ) : (
          filtered.map((n, i) => {
            const isDragged = draggingId === n.id
            // 插入线画在「第 i 条的上沿」；dropAt === 长度 时画在最后一条下沿
            const markBefore = dropAt === i && !isDragged
            const markAfter = dropAt === filtered.length && i === filtered.length - 1 && !isDragged
            return (
              <button
                key={n.id}
                data-id={n.id}
                className={`item${current?.id === n.id ? ' active' : ''}${
                  isDragged ? ' dragging' : ''
                }${markBefore ? ' drop-before' : ''}${markAfter ? ' drop-after' : ''}`}
                onClick={() => onSelect(n.id)}
                onPointerDown={(e) => onRowPointerDown(e, n.id)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onRowMenu(n.id, e.clientX, e.clientY)
                }}
                title={canDrag ? '按住可拖动调整顺序' : undefined}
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
                        {subLine(n)}
                      </>
                    )}
                  </div>
                </span>
              </button>
            )
          })
        )}
      </div>

      <div className="side-foot">
        {/* 新建按钮放这里：底部状态栏一行有足够高度（26px），
            和「共 N 条」「回收站」同一水平线，天然对齐；
            比夹在颜色圆点中间更符合"主操作放边上"的直觉。 */}
        <button className="foot-btn new-btn" onClick={onNew} title="新建一条（Ctrl N）">
          <IconPlus size={ICON.sm} />
          新建
        </button>
        <span className="foot-count">{info ? `共 ${filtered.length} 条` : ''}</span>
        <button className="foot-btn" onClick={onTrash} title="回收站">
          <IconTrash size={ICON.sm} />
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
}
