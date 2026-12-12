/** 左侧列表。PRD FR-04/FR-05/FR-06：
 *  - 排序：置顶优先 → 手动拖动顺序 → 更新时间倒序（后端 SQL 保证）
 *  - 搜索：标题+正文，命中处高亮
 *  - 颜色筛选：六色 + 未分类
 *  - 新建入口在顶部操作区（与快速记录、设置同一行）
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { ColorKey } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { splitHighlight } from '../lib/text'
import { subLine } from '../lib/sublabel'
import { ESTIMATED_ROW_H, indexAtOffset, offsetsOf, totalOf, windowOf } from '../lib/listWindow'
import {
  IconBolt,
  IconCheck,
  IconInbox,
  IconPlus,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
  ICON,
} from './icons'
import type { Store } from '../hooks/useStore'
import type { Selection } from '../hooks/useSelection'

/* 视口高度还没量到时（首帧、jsdom 里没有布局）先按这个排窗口。
 * 不拿 0 当哨兵：0 会让首帧退化成「整份列表全量渲染」，正好是要避免的那件事。 */
const DEFAULT_VIEW_H = 720

/* 上下各多渲染几行，滚动时先有内容再补。
 * 0 的话快速拖动滚动条会看到一片空白，8 行大约 350px，够一次惯性滚动。 */
const OVERSCAN = 8

/** 交给上层（App 的键盘导航）的命令式入口。
 *
 *  为什么要暴露它：窗口化之后屏外的行根本没有 DOM，方向键要切到的那一行
 *  可能不在文档里，`focus()` 无处可调。让列表自己「滚到那儿 + 聚焦」是唯一
 *  不依赖渲染时序的做法 —— 在外面用 requestAnimationFrame 碰运气，
 *  会在慢机器上偶尔失效，而这种偶发失效最难查。
 */
export interface SidebarControl {
  /** 把 id 那一行滚进视野；focus 为真时顺带聚焦（键盘上下移动靠它）。 */
  reveal: (id: string, focus?: boolean) => void
}

interface Props {
  store: Store
  /** 上层拿到的命令式入口。不传就只是一个纯展示列表。 */
  control?: { current: SidebarControl | null }
  onSelect: (id: string) => void
  onCapture: () => void
  onSettings: () => void
  onTrash: () => void
  onRowMenu: (id: string, x: number, y: number) => void
  onNew: () => void
  /**
   * 插在侧栏顶部操作区与搜索框之间的内容（目前用于首启引导条）。
   *
   * 用插槽而不是让 Sidebar 自己判断：引导条要不要显示、关掉后写什么，
   * 属于 App 的状态；Sidebar 只负责「这个位置有一个空档」。
   */
  topSlot?: React.ReactNode
  /**
   * 批量整理状态。不传 = 不具备批量能力（老调用方、单测），
   * 此时列表的一切交互与加这个功能之前**完全一致**。
   */
  selection?: Selection
  /** 选择模式下点某一行：`shift` 表示要按范围选 */
  onRowSelect?: (id: string, shift: boolean) => void
  onBulkDelete?: () => void
  onBulkColor?: (c: ColorKey | null) => void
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
  control,
  onSelect,
  onCapture,
  onSettings,
  onTrash,
  onRowMenu,
  onNew,
  topSlot,
  selection,
  onRowSelect,
  onBulkDelete,
  onBulkColor,
}: Props) {
  const { state, actions } = store
  const { notes, query, filterColor, onlyRemind, current, settings, info } = state
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  /* 列表就是「后端已经筛好的结果」：搜索、颜色、有提醒都在查询里做掉了，
   * 这里不再过滤 —— 所以它同时也是拖动排序和键盘导航的顺序依据。 */
  const filtered = notes

  /* ---------- 窗口化渲染：只挂视口附近的行 ----------
   *
   * 为什么做：几千条时一次性建几千个 DOM 节点，清空搜索重建列表要六百多
   * 毫秒，大半花在建节点和给屏外行算布局上。行身上的
   * `content-visibility: auto` 只挡得住绘制，挡不住节点本身和 React 的协调。
   * 只渲染视口附近的行之后，节点数就与总条数无关了。
   *
   * 三个必须自己维护的量：
   *   heights   每行的实测高度。行高不是常量（标题可以折行、副行可能带
   *             「置顶 · / 已错过 ·」前缀，字号设置也会变），按常量算位置
   *             会越往下越偏，拖到列表底部时落点完全不对。
   *   viewH     视口高度，0 表示还没量到。
   *   scrollTop 滚动位置，决定渲染哪一段。
   */
  const heightsRef = useRef(new Map<string, number>())
  /* 还没量过的行用「已测行的平均值」估，而不是固定的 44。
   *
   * 固定值会让未测量部分的累积高度整体偏短：实测行高约 55px，比 44 大
   * 四分之一，五千条时内容总高会少报五万像素 —— 表现是拖滚动条到最底
   * 落不到底（最后一行被裁掉一截），以及千万行里「停在第几条」和缩略图
   * 对不上。用平均值估算时，量完第一屏就基本精确，因为同一字号下所有行
   * 一样高。 */
  const avgH = useRef(ESTIMATED_ROW_H)
  const measureKey = useRef('')
  const [viewH, setViewH] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)
  /* heightsRef 是 ref，改了不触发渲染，而 offsets 必须跟着重算 ——
   * 用这个计数推一把。解构留空位是刻意的：它本身没人读。 */
  const [, setHeightVersion] = useState(0)
  /* 聚焦请求同理：pendingFocus 改了不会渲染，靠计数把「该聚焦了」传下去。
   * 带 tries 是因为它可能永远找不到目标：reveal 之后那一行又被搜索/筛选排除，
   * 请求就会挂在那里，等用户下一次随手滚动时把焦点突然抢走。 */
  const pendingFocus = useRef<{ id: string; tries: number } | null>(null)
  const [focusTick, setFocusTick] = useState(0)

  const heights = filtered.map((n) => heightsRef.current.get(n.id) ?? avgH.current)
  const offsets = offsetsOf(heights)
  const total = totalOf(offsets)
  const viewport = viewH || DEFAULT_VIEW_H
  const win = windowOf(scrollTop, viewport, offsets, OVERSCAN)

  /* 这一段该渲染哪些行。除了窗口本身，还额外钉住「选中那一行」——
   * 它可能已经滚到屏外（被裁掉，看不见），但焦点可能正落在它身上：
   * 卸载它会把焦点丢给 body，之后按方向键就会从第一条重新开始，
   * 用户会觉得「方向键乱了」。多一个不可见的节点，换掉这个坑很划算。 */
  const visible = filtered
    .slice(win.start, win.end)
    .map((note, k) => ({ note, index: win.start + k }))
  const currentIndex = current ? filtered.findIndex((n) => n.id === current.id) : -1
  if (currentIndex >= 0 && (currentIndex < win.start || currentIndex >= win.end)) {
    visible.push({ note: filtered[currentIndex]!, index: currentIndex })
  }

  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  /* 拖动排序的运行时状态。
   * 坐标等热数据放 ref：拖动过程中每帧都要读，走 state 会触发重渲染、列表跟着抖。
   * 只有「正在拖哪一条」和「插入线画在第几位」需要驱动样式，用 state。 */
  const dragId = useRef<string | null>(null)
  const dragStartY = useRef(0)
  const dragOffsetY = useRef(0)
  /* 按下那一刻的列表几何快照：容器顶部、当时的滚动位置、全部行的 offsets。
   *
   * 为什么快照而不是每次现算：拖动全程列表不滚动（没做边缘自动滚），
   * 快照就是一致的坐标系；现算会读到「正在被 translateY 挪动」的行位置，
   * 落点在拖动中会自己漂。窗口化之后屏外的行没有 DOM，
   * 命中判定也只能靠 offsets 而不是 getBoundingClientRect。 */
  const dragGeom = useRef<{ listTop: number; scrollTop: number; offsets: number[] } | null>(null)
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
    dragGeom.current = null
    hasDragged.current = false
    dragOffsetRef.current = 0
    setDraggingId(null)
    setDropAt(null)
    setDragOffset(0)
    document.body.classList.remove('reordering')
  }

  /** 根据鼠标 Y 坐标算出「应该插到第几条之前」。
   *
   *  判定本身交给 lib/listWindow 的 indexAtOffset（按每行中线二分）。
   *  这里只负责把视口坐标翻译成「相对第一行顶部的内容坐标」：
   *  减去容器顶部，再把已滚过的距离加回来。
   *
   *  为什么不直接在渲染里用常量行高算：行高由内容决定，而拖动命中的精度
   *  直接决定落点对不对。offsets 覆盖全部行（含屏外），所以窗口化之后
   *  同一个函数照样准 —— 不存在「只有屏内能拖」的半个功能。
   */
  const indexAt = (y: number): number => {
    const g = dragGeom.current
    if (!g) return 0
    return indexAtOffset(y - g.listTop + g.scrollTop, g.offsets)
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
    if (!container || filtered.length === 0) return

    // 整份列表的几何在这里定格（含屏外的行，offsets 全都有）
    const geom = {
      listTop: container.getBoundingClientRect().top,
      scrollTop: container.scrollTop,
      offsets,
    }
    dragGeom.current = geom

    const ownIndex = filtered.findIndex((n) => n.id === id)
    if (ownIndex < 0) return

    // 记录按下点相对这一行顶部的偏移，拖动时用它让行跟住手指/鼠标原来的位置。
    // 不记录的话，行会「跳」到以按下点为中心的对称位置——按住标题上沿时尤其明显。
    const ownTop = geom.listTop - geom.scrollTop + offsets[ownIndex]!
    dragOffsetY.current = e.clientY - ownTop
    dragRowHeight.current = offsets[ownIndex + 1]! - offsets[ownIndex]!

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
    const g = dragGeom.current
    if (!g) return dy
    // 允许的顶部范围：不能高过列表顶部，也不能让底部超出列表底部
    const firstTop = g.listTop - g.scrollTop
    const lastBottom = firstTop + totalOf(g.offsets)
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
      const g = dragGeom.current
      if (!g) return
      const ownIndex = notes.findIndex((n) => n.id === id)
      const ownHeight =
        ownIndex >= 0 ? g.offsets[ownIndex + 1]! - g.offsets[ownIndex]! : ESTIMATED_ROW_H
      const ownTop =
        ownIndex >= 0 ? g.listTop - g.scrollTop + g.offsets[ownIndex]! : e.clientY - dragOffsetY.current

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

  /* ---------- 窗口化的三块副作用 ---------- */

  /* 视口高度：ResizeObserver 管住「窗口变大变小、侧栏被拖宽变高」。
   * 只读 clientHeight，不读 scrollHeight —— 后者依赖我们撑出来的占位高度，
   * 会自己套自己。 */
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const sync = () => setViewH(el.clientHeight)
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /* 行高测量。
   *
   * 只在「可能变了」的时候读布局：缓存里没有的行（刚滚进窗口）、或者
   * 宽度/字号变了（折行与行高都会跟着变）。getBoundingClientRect 会强制
   * 一次布局同步，每帧对三十来行全量读没必要 —— 而读来的值又是我们马上
   * 要拿去算位置的，读错一次的位置会一直错下去，所以阈值给 0.5px，
   * 亚像素抖动不至于把缓存推翻。
   */
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return

    /* 内容变短时浏览器会自己把 scrollTop 夹回去，而 state 里还是旧值。
     * 不同步的话会拿「旧的滚动位置」去算窗口 —— 表现是筛选后列表一片空白。 */
    if (el.scrollTop !== scrollTop) setScrollTop(el.scrollTop)

    const key = `${el.clientWidth}x${settings.fontSize}`
    const widthChanged = key !== measureKey.current
    measureKey.current = key

    let changed = false
    for (const node of Array.from(el.querySelectorAll<HTMLElement>('.item'))) {
      const id = node.dataset.id
      if (!id) continue
      const known = heightsRef.current.get(id)
      if (known !== undefined && !widthChanged) continue
      const h = node.getBoundingClientRect().height
      // jsdom 里没有布局，高度恒为 0。0 会把整份列表压成一堆，宁可留着估计值。
      if (h <= 0) continue
      if (known === undefined || Math.abs(known - h) > 0.5) {
        heightsRef.current.set(id, h)
        changed = true
      }
    }
    if (heightsRef.current.size) {
      let sum = 0
      for (const h of heightsRef.current.values()) sum += h
      avgH.current = sum / heightsRef.current.size
    }
    if (changed) setHeightVersion((v) => v + 1)
  }, [filtered, query, scrollTop, win.start, win.end, viewH, settings.fontSize])

  /* 命令式 reveal：把某一行滚进视野，必要时再聚焦。
   *
   * 每次渲染重建闭包（无依赖），这样它永远读到最新的 offsets 与顺序，
   * 而外层拿到的那个函数不必随列表变化重建。
   */
  const revealRef = useRef<(id: string, focus?: boolean) => void>(() => {})
  useLayoutEffect(() => {
    revealRef.current = (id, focus = true) => {
      const el = listRef.current
      if (!el) return
      const idx = filtered.findIndex((n) => n.id === id)
      if (idx < 0) return
      const view = el.clientHeight || DEFAULT_VIEW_H
      const top = offsets[idx]!
      const bottom = offsets[idx + 1]!
      if (top < el.scrollTop) el.scrollTop = top
      else if (bottom > el.scrollTop + view) el.scrollTop = bottom - view
      pendingFocus.current = focus ? { id, tries: 3 } : null
      if (focus) setFocusTick((v) => v + 1)
    }
  })

  useEffect(() => {
    if (!control) return
    control.current = { reveal: (id, focus) => revealRef.current(id, focus) }
    return () => {
      control.current = null
    }
  }, [control])

  /* 该聚焦的那一行聚焦。
   *
   * 分两次跑是必要的：reveal 可能刚把列表滚过去，那一行的 DOM 要等这次
   * 渲染完才存在。找不到就先留着，滚动触发的下一次渲染会再进这里 ——
   * 比在外面轮询说明「等到出现为止」可靠。 */
  useLayoutEffect(() => {
    const req = pendingFocus.current
    if (!req) return
    const el = listRef.current
    if (!el) return
    for (const node of Array.from(el.querySelectorAll<HTMLElement>('.item'))) {
      if (node.dataset.id !== req.id) continue
      pendingFocus.current = null
      node.focus({ preventScroll: true })
      return
    }
    // 三次渲染还没找到就放弃：目标行可能已经被筛掉，或者根本滚不到。
    // 留着它会变成「过一会儿焦点自己跳走」，比不聚焦更让人困惑。
    if (--req.tries <= 0) pendingFocus.current = null
  }, [focusTick, win.start, win.end])

  /* 选中项可能在窗口之外：提醒弹窗、全局快捷键、撤销删除都会「在列表外」
   * 选中一条。不把它滚过来，用户看到的是一份没有任何一行高亮的列表。 */
  useEffect(() => {
    if (current?.id) revealRef.current(current.id, false)
  }, [current?.id])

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

  /* 选择模式下拖拽必须停用：整理时按住行想勾选，稍微一移就会变成拖动排序，
   * 而排序是有副作用的写操作 —— 用户只是想多选几条，结果顺序被打乱了。 */
  const dragEnabled = !query.trim() && !filterColor && !onlyRemind && !selection?.active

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

      {topSlot}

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

      <div
        className="list"
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        {emptyText ? (
          <div className="list-empty">
            <IconInbox />
            <div style={{ marginTop: 8 }}>{emptyText}</div>
          </div>
        ) : (
          /* .list-body 只干一件事：把总高度撑出来，让滚动条长度是对的。
             行本身绝对定位在各自的 offset 上，所以屏外的行不需要存在。 */
          <div className="list-body" style={{ height: total }}>
            {visible.map(({ note: n, index: i }) => {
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
                const draggedH = dragRowHeight.current || ESTIMATED_ROW_H
                if (srcIndex < dropAt && i >= srcIndex && i < dropAt) shift = -draggedH
                else if (srcIndex > dropAt && i >= dropAt && i < srcIndex) shift = draggedH
              }
            }

            const selMode = !!selection?.active
            const picked = selMode && !!selection?.has(n.id)

            return (
              <button
                key={n.id}
                data-id={n.id}
                className={`item${current?.id === n.id && !selMode ? ' active' : ''}${
                  picked ? ' picked' : ''
                }${isDragged ? ' dragging' : ''
                }${markBefore ? ' drop-before' : ''}${markAfter ? ' drop-after' : ''}${
                  shift !== 0 ? ' shifting' : ''
                }`}
                style={{
                  /* 绝对定位是窗口化的前提：中间那些屏外的行没有 DOM，
                     交给文档流排版的话下面的行会被顶上来，位置全错。 */
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  top: offsets[i],
                  transform: shift !== 0 ? `translateY(${shift}px)` : undefined,
                  // 被拖的行要压在其他行上面，否则移到某一行上方时会被那行盖住
                  zIndex: isDragged ? 2 : undefined,
                }}
                /* 选择模式下点击的语义变了：从「打开这条」变成「勾选这条」。
                   这是整个功能里唯一改动既有交互的地方，所以只在 selMode 下分支，
                   其余情况与加这个功能之前逐字一致。 */
                onClick={(e) => {
                  if (selMode) {
                    onRowSelect?.(n.id, e.shiftKey)
                    return
                  }
                  onSelect(n.id)
                }}
                onPointerDown={(e) => {
                  if (selMode) return // 整理时不启动拖拽，见 dragEnabled 的说明
                  onRowPointerDown(e, n.id)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onRowMenu(n.id, e.clientX, e.clientY)
                }}
                title={
                  selMode ? '点击勾选（Shift 连选）' : dragEnabled ? '按住可拖动调整顺序' : undefined
                }
              >
                {/* 选择模式下用复选框**替换**颜色点：258px 的侧栏塞不下两个 15px 的
                    前置元素，而"这条勾没勾"此刻比"它是什么颜色"重要得多。 */}
                {selMode ? (
                  <span className={`sel-box${picked ? ' on' : ''}`} aria-hidden="true">
                    <IconCheck />
                  </span>
                ) : (
                  <span
                    className={`dot${n.color ? '' : ' blank'}`}
                    style={n.color ? { background: `var(--c-${n.color})` } : undefined}
                  />
                )}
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
            })}
          </div>
        )}
      </div>

      {/* 选择模式下底部换成整理操作条。
          放在这里而不是顶部：顶部是「便笺 / + / 快捷记录 / 设置」，整理时
          那些入口都用不上，但把整块换掉会让人找不到退出；底部本来就是
          「状态 + 低频动作」的位置，语义正好对上。 */}
      {selection?.active ? (
        <div className="side-foot sel-foot">
          <div className="sel-row">
            <span className="foot-count">已选 {selection.count} 条</span>
            <button
              className="foot-btn"
              onClick={() =>
                selection.setAll(
                  filtered.map((n) => n.id),
                  selection.count < filtered.length,
                )
              }
            >
              {selection.count >= filtered.length && filtered.length > 0 ? '全不选' : '全选'}
            </button>
            <button className="foot-btn" onClick={selection.exit}>
              取消
            </button>
          </div>
          <div className="sel-row">
            {/* 七个点：六色 + 清除。每个 14px，连间距约 130px。
                用圆点而不是下拉框：批量改色本来就是"点一下就完事"的动作，
                让它多一步展开没有必要。 */}
            <div className="sel-colors">
              {COLORS.map((c) => (
                <button
                  key={c}
                  className="sel-dot"
                  style={{ background: `var(--c-${c})` }}
                  title={COLOR_LABEL[c]}
                  aria-label={`标为${COLOR_LABEL[c]}`}
                  onClick={() => onBulkColor?.(c)}
                />
              ))}
              <button
                className="sel-dot sel-dot-none"
                title="清除颜色"
                aria-label="清除颜色"
                onClick={() => onBulkColor?.(null)}
              />
            </div>
            <button
              className="foot-btn danger"
              disabled={selection.count === 0}
              onClick={onBulkDelete}
              title="移到回收站（可恢复）"
            >
              <IconTrash size={ICON.sm} />
              删除
            </button>
          </div>
        </div>
      ) : (
        <div className="side-foot">
          {/* 底部只留统计与回收站。新建已上移到顶部操作区。 */}
          <span className="foot-count">{info ? `共 ${filtered.length} 条` : ''}</span>
          <button className="foot-btn" onClick={onTrash} title="回收站">
            <IconTrash size={ICON.sm} />
            回收站
            {info && info.trashCount > 0 ? <span className="badge">{info.trashCount}</span> : null}
          </button>
        </div>
      )}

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
