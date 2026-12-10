/** 左侧列表。PRD FR-04/FR-05/FR-06：
 *  - 排序：置顶优先 → 手动拖动顺序 → 更新时间倒序（后端 SQL 保证）
 *  - 搜索：标题+正文，命中处高亮
 *  - 颜色筛选：六色 + 未分类
 *  - 新建入口在顶部操作区（与快速记录、设置同一行）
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
  const { notes, query, filterColor, onlyRemind, current, settings, info } = state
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
  const dragOffsetY = useRef(0)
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
  /* 被拖那一行的实时位移。跟手效果全靠它。
   *
   * 为什么必须走 state 而不是直接写 DOM style：
   * 我们要的是「这一行跟着鼠标走」，位移量每帧都变。直接改 DOM 能省一次
   * React 渲染，但会在松手时留下脏 style（列表重排后那条的 transform
   * 还挂在那儿），要额外写清理代码。而一次只更新一个 transform 的
   * 重渲染在 60fps 下远没有到瓶颈 —— 实测拖动期间帧间隔稳定。
   *
   * 用 ref 存最新值给事件回调读，用 state 驱动渲染，两边同步更新。 */
  const dragOffsetRef = useRef(0)
  const [dragOffset, setDragOffset] = useState(0)
  /* 被拖那一行的高度。让位时其余行要正好挪这么多，多一行两行字的高度不同，
     所以必须在按下那一刻量一次，不能在渲染里拿常量估。 */
  const dragRowHeight = useRef(0)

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
    dragOffsetRef.current = 0
    setDraggingId(null)
    setDropAt(null)
    setDragOffset(0)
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

    const container = listRef.current
    const rows = container?.querySelectorAll<HTMLElement>('.item')
    if (!container || !rows || rows.length === 0) return

    rowRects.current = Array.from(rows).map((el) => {
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    })

    // 记录按下点相对这一行顶部的偏移，拖动时用它让行跟住手指/鼠标原来的位置。
    // 不记录的话，行会「跳」到以按下点为中心的对称位置——按住标题上沿时尤其明显。
    const own = e.currentTarget.getBoundingClientRect()
    dragOffsetY.current = e.clientY - own.top
    dragRowHeight.current = own.height

    dragId.current = id
    dragStartY.current = e.clientY
    hasDragged.current = false
  }

  /** 把位移量夹在列表可视范围内。
   *
   *  不夹的话被拖的行会跟着鼠标飞出列表：往上移会盖住侧栏头部的搜索框，
   *  往下移会盖住底部的「共 N 条 / 回收站」。列表项是浮在列表容器里的，
   *  而头部和底部是固定 chrome，被一条漂浮的便笺压住非常难看。
   *
   *  边界取「列表第一行顶部」到「最后一行底部」：
   *  贴到边时这一行刚好完整落在列表区域内，不会半行被裁掉。
   *  ownTop 是被拖行当时的顶部坐标（按下时就固定了，拖动过程中列表并不重排）。 */
  const clampOffset = (dy: number, ownTop: number, ownHeight: number): number => {
    const rows = rowRects.current
    if (rows.length === 0) return dy
    const firstTop = rows[0]!.top
    const lastBottom = rows[rows.length - 1]!.bottom
    // 允许的顶部范围：不能高过列表顶部，也不能让底部超出列表底部
    const minTop = firstTop
    const maxTop = lastBottom - ownHeight
    const targetTop = ownTop + dy
    const clamped = Math.min(maxTop, Math.max(minTop, targetTop))
    return clamped - ownTop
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

      // 跟手位移：让这一行的「按下点」始终贴着指针原来的相对位置。
      // 不加这一项，行会相对指针整体偏移一行的高度，拖起来像「鼠标和行脱节」。
      const ownIndex = notes.findIndex((n) => n.id === id)
      const ownRect = rowRects.current[ownIndex]
      const ownHeight = ownRect ? ownRect.bottom - ownRect.top : 44
      const ownTop = ownRect ? ownRect.top : e.clientY - dragOffsetY.current

      const raw = e.clientY - dragOffsetY.current - ownTop
      const dy = clampOffset(raw, ownTop, ownHeight)
      dragOffsetRef.current = dy
      setDragOffset(dy)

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
          : onlyRemind
            ? '没有带提醒的便笺。在正文里按 Ctrl 点击时间按钮可以设一个提醒。'
            : '还没有便笺。按 Ctrl K 记第一条。'
      : ''

  const canDrag = !query.trim() && !filterColor && !onlyRemind

  return (
    <aside className="sidebar">
      <div className="side-head">
        <span className="brand">便笺</span>
        <div className="side-actions">
          {/* 新建放这里：它是全应用最高频的操作，而侧栏顶部
              本来就有三个按钮的高度，不需要额外占一行。
              底部状态栏只留「共 N 条」和「回收站」这类信息与低频动作。 */}
          <button className="icon-btn" title="新建一条（Ctrl N）" onClick={onNew}>
            <IconPlus />
          </button>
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
          /* 这个按钮在搜索框内部，28px 会把它顶出输入框的视觉范围，
             所以单独给一个小一档的尺寸。用 .icon-btn.xs 而不是内联 style：
             内联会绕过统一的居中规则（place-items），图标会偏。 */
          <button className="icon-btn xs" onClick={() => actions.setQuery('')} title="清除">
            <IconX size={ICON.xs + 2} />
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
        {/* 「只看有提醒」用文字胶囊而不是第七个圆点：它不是颜色，
            和六个色点并列会被读成「第七种颜色」。margin-left:auto 推到右端。 */}
        <button
          className={`cf-remind${onlyRemind ? ' on' : ''}`}
          title="只看设了提醒的便笺"
          aria-pressed={onlyRemind}
          onClick={() => actions.setOnlyRemind(!onlyRemind)}
        >
          有提醒
        </button>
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

            /* 跟手位移。分两种：
             *  - 被拖的那条：直接跟着指针走（dragOffset）
             *  - 其余各行：按「它要不要给被拖的让位」整体挪一个行高
             *
             * 让位规则：拖拽起点在 srcIndex，当前落点在 dropAt（都是「插到第几个之前」）。
             * 落点在下方时，srcIndex 之后到 dropAt 之前的那几行要往上让一行；
             * 落点在上方时，dropAt 到 srcIndex 之前的那几行要往下让一行。
             * 这样列表在松手前就已经预演了最终顺序，不需要等数据库返回。
             *
             * 让位的距离用「被拖那一行自己的高度」，不用目标行的高度：
             * 删除前后列表总高度不变，只有按被移走的那一行算，其余行才刚好补齐
             * 它留下的空档。列表项高度由内容决定（标题可能两行），不是常量。
             */
            let shift = 0
            if (isDragged) {
              shift = dragOffset
            } else if (draggingId && dropAt !== null) {
              const srcIndex = filtered.findIndex((x) => x.id === draggingId)
              if (srcIndex >= 0) {
                const draggedH = dragRowHeight.current || 44
                if (srcIndex < dropAt && i >= srcIndex && i < dropAt) shift = -draggedH
                else if (srcIndex > dropAt && i >= dropAt && i < srcIndex) shift = draggedH
              }
            }

            return (
              <button
                key={n.id}
                data-id={n.id}
                className={`item${current?.id === n.id ? ' active' : ''}${
                  isDragged ? ' dragging' : ''
                }${markBefore ? ' drop-before' : ''}${markAfter ? ' drop-after' : ''}${
                  shift !== 0 ? ' shifting' : ''
                }`}
                style={{
                  transform: shift !== 0 ? `translateY(${shift}px)` : undefined,
                  // 被拖的行要压在其他行上面，否则移到某一行上方时会被那行盖住
                  zIndex: isDragged ? 2 : undefined,
                }}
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
        {/* 底部只留统计与回收站。新建已上移到顶部操作区。 */}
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
