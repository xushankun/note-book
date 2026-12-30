/** 通用弹层件：右键菜单、确认框、Toast、撤销条、抽屉。 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ColorKey } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import {
  IconCheck,
  IconInfo,
  IconPin,
  IconPinOff,
  IconTrash,
  IconX,
  ICON,
} from './icons'

/* ---------- 右键菜单 ---------- */

export interface CtxItem {
  key: string
  label: string
  hint?: string
  danger?: boolean
  onClick: () => void
}

interface CtxProps {
  x: number
  y: number
  items: CtxItem[]
  color: ColorKey | null
  onColor: (c: ColorKey | null) => void
  onClose: () => void
}

export function ContextMenu({ x, y, items, color, onColor, onClose }: CtxProps) {
  const ref = useRef<HTMLDivElement>(null)

  // 贴边翻转：菜单不能超出窗口
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.right > window.innerWidth - 4) el.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`
    if (r.bottom > window.innerHeight - 4) el.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`
  }, [])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    // 用 mousedown 而不是 click：click 会被打开菜单的那次点击立刻触达
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div ref={ref} className="ctx" style={{ left: x, top: y }}>
      {items.map((it) => (
        <button
          key={it.key}
          className={`ctx-item${it.danger ? ' danger' : ''}`}
          onClick={() => {
            it.onClick()
            onClose()
          }}
        >
          {it.label}
          {it.hint && <span className="k">{it.hint}</span>}
        </button>
      ))}
      <div className="ctx-sep" />
      <div className="ctx-swatches">
        <button
          className="ctx-sw"
          style={{ borderStyle: 'dashed', borderColor: 'var(--border-2)' }}
          title="无标签"
          onClick={() => {
            onColor(null)
            onClose()
          }}
        >
          {color === null && <IconCheck size={ICON.xs} sw={3.2} />}
        </button>
        {COLORS.map((c) => (
          <button
            key={c}
            className="ctx-sw"
            style={{ background: `var(--c-${c})`, borderColor: color === c ? 'var(--text)' : 'transparent' }}
            title={COLOR_LABEL[c]}
            onClick={() => {
              onColor(c)
              onClose()
            }}
          >
            {color === c && <IconCheck size={ICON.xs} sw={3.2} />}
          </button>
        ))}
      </div>
    </div>
  )
}

/* ---------- 悬停提示 ----------
 *
 * 固定定位（position:fixed），位置由触发元素的 rect 算出来。
 *
 * 为什么不用 CSS 绝对定位：设置页、待办抽屉的可视区都是 `overflow:auto` 的
 * 滚动容器，absolute 气泡贴到边缘会被裁掉，甚至让容器长出横向滚动条。
 * fixed 相对视口定位，不被祖先裁切；代价是位置要用 JS 算，锚点滚动后会飘，
 * 所以调用方在滚动时调一次 hide。
 *
 * 为什么不用原生 title：它不可控（约 1 秒延迟、系统样式、不能多行），而
 * 「圆感叹号 + 悬停说明」在这个应用里是要反复出现的语言，样式必须一致。
 */

export interface TipState {
  text: string
  left: number
  top: number
  /** 气泡挂在锚点下方还是上方 */
  below: boolean
}

/** 气泡最大宽度。位置计算要用到它，所以是常量而不是只写在 CSS 里。
 *
 *  240px 是「一行能放下 16~18 个汉字」的宽度：再宽会让短提示也撑成一整条
 *  横幅，眼睛要在长句里来回扫；再窄则三四个字的提示也会被动折行。
 *  实际宽度由内容决定（`width: max-content` + max-width），这一档只是上限。 */
export const TIP_MAX_W = 240

export function useTip() {
  const [tip, setTip] = useState<TipState | null>(null)
  const hide = useCallback(() => setTip(null), [])
  const show = useCallback((anchor: Element | null, text: string) => {
    if (!anchor || !text) return
    const r = anchor.getBoundingClientRect()
    /* 默认挂在锚点**下方**，下方放不下才翻到上面。
     *
     * 原来是反过来的（离顶边不足 96px 才放下方），对分组标题这类锚点是错的：
     * 气泡盖住的是"上面已经看过的那一组"，而它解释的正是"下面这一组"。
     * 待办行更明显 —— 被截断的那条说明文字，盖在它上方等于挡住上一行，
     * 用户得先在脑子里把两行分开才读得通。
     *
     * 判据用实测的剩余空间而不是固定阈值：抽屉底部条、窗口边缘都会吃掉
     * 可用高度，写死一个数字在 620px 的窗口里必然有一头对不上。
     * 90 ≈ 气泡两三行的常见高度，再小就会贴着边缘只露出半截。
     */
    const below = window.innerHeight - r.bottom >= 90
    setTip({ text, left: r.left, top: below ? r.bottom + 6 : r.top - 6, below })
  }, [])

  /* 滚动或改窗口大小就收起气泡。
   *
   * 气泡是 position:fixed，位置是打开那一刻算死的 —— 锚点一旦动了，
   * 它会留在原地，变成一个和内容对不上的浮块。
   *
   * 不能只在调用方挂 onWheel：那只盖住鼠标滚轮。键盘 PageDown / 方向键、
   * 拖动滚动条、以及锚点的**祖先**容器滚动（设置页里一行气泡、
   * 外层 drawer-body 才是滚动容器）都不发 wheel 事件。
   * 监听 document 的 scroll 用捕获阶段，能收到任意祖先的滚动；
   * window 的 resize 同理 —— 窗口一窄，气泡可能已经出界了。
   *
   * passive 是必要的：scroll 是高频事件，默认非 passive 会拖慢滚动。
   */
  useEffect(() => {
    if (!tip) return
    const onScroll = () => setTip(null)
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', onScroll, { passive: true })
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', onScroll)
    }
  }, [tip])

  return { tip, show, hide }
}

export function TipBubble({ tip }: { tip: TipState | null }) {
  if (!tip) return null
  // 左边缘也要夹住：锚点贴着窗口右边时气泡会伸到窗外
  const left = Math.max(8, Math.min(tip.left, window.innerWidth - TIP_MAX_W - 8))
  return (
    <div
      className="tip-bub"
      role="tooltip"
      style={{
        left,
        top: tip.top,
        maxWidth: TIP_MAX_W,
        transform: tip.below ? undefined : 'translateY(-100%)',
      }}
    >
      {tip.text}
    </div>
  )
}

/** 圆感叹号。悬停或键盘聚焦时浮出说明文字。
 *
 *  用它承载「不那么重要的提示」：说明是给想看的人看的，不占版面，
 *  也不打断正在做别的事的人。 */
export function InfoTip({ text, label = '说明' }: { text: string; label?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const { tip, show, hide } = useTip()
  return (
    <>
      <span
        ref={ref}
        className="tip-i"
        role="img"
        tabIndex={0}
        aria-label={`${label}：${text}`}
        onMouseEnter={() => show(ref.current, text)}
        onMouseLeave={hide}
        onFocus={() => show(ref.current, text)}
        onBlur={hide}
      >
        <IconInfo size={12} />
      </span>
      <TipBubble tip={tip} />
    </>
  )
}

/* ---------- 确认框 ---------- */

interface ConfirmProps {
  title: string
  body?: string
  ok: string
  cancel?: string
  danger?: boolean
  onOk: () => void
  onCancel: () => void
}

export function Confirm({ title, body, ok, cancel = '取消', danger, onOk, onCancel }: ConfirmProps) {
  const okRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  /** 打开前的触发焦点；卸载时归还，否则键盘用户会被丢到 body 上。 */
  const restoreRef = useRef<Element | null>(null)

  // 记录与归还单独一个 effect：danger 变化只影响初始聚焦目标，不该重录触发元素。
  useEffect(() => {
    restoreRef.current = document.activeElement
    return () => {
      const el = restoreRef.current as HTMLElement | null
      // 触发元素可能随列表刷新/弹层一起卸载；仍连接才能安全归还。
      if (el && el.isConnected && typeof el.focus === 'function') el.focus()
    }
  }, [])

  // 打开即把焦点放在安全按钮上：危险操作默认落在「取消」，避免一次回车就永久删除。
  useEffect(() => {
    const target = danger ? cancelRef.current : okRef.current
    target?.focus()
  }, [danger])

  /* 只接管 Esc 与 Tab，Enter 交给聚焦按钮的原生行为。
   *
   * 用 window 捕获阶段而不是 document 冒泡：外层 Drawer 也在 document 冒泡阶段
   * 监听 Esc，只有先一步拦下并 stopPropagation，确认框里的 Esc 才不会连带关掉
   * 抽屉；焦点即使短暂落在弹层外，Tab 仍能拉回安全按钮形成焦点陷阱。
   * 这里刻意不处理 Enter —— 旧实现在 document 上无条件 Enter=确定，
   * 会让「焦点不在确定按钮上」的一次回车直接执行不可逆操作。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onCancel()
        return
      }
      if (e.key !== 'Tab') return
      const focusables = [cancelRef.current, okRef.current].filter(
        (b): b is HTMLButtonElement => b !== null,
      )
      if (focusables.length === 0) return
      const current = focusables.indexOf(document.activeElement as HTMLButtonElement)
      const next = e.shiftKey
        ? current <= 0
          ? focusables.length - 1
          : current - 1
        : current === -1 || current >= focusables.length - 1
          ? 0
          : current + 1
      e.preventDefault()
      // 阻止事件再走到外层 Drawer 的焦点陷阱，否则两套循环会互相抢焦点。
      e.stopPropagation()
      focusables[next]?.focus()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onCancel])

  return (
    <div className="confirm-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="confirm">
        <div className="ct">{title}</div>
        {body && <div className="cb">{body}</div>}
        <div className="cf">
          <button ref={cancelRef} className="btn ghost" onClick={onCancel}>
            {cancel}
          </button>
          <button ref={okRef} className={`btn${danger ? ' primary' : ''}`} onClick={onOk}>
            {ok}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ---------- Toast ---------- */

export function Toast({ title, body }: { title: string; body?: string }) {
  return (
    <div className="toast">
      <div className="tt">{title}</div>
      {body && <div className="tb">{body}</div>}
    </div>
  )
}

export function ToastWrap({
  toast,
  shiftLeft = false,
}: {
  toast: { title: string; body?: string } | null
  /** 抽屉/浮层打开时让位，别盖住用户正在操作的内容 */
  shiftLeft?: boolean
}) {
  if (!toast) return null
  return (
    <div className={`toast-wrap${shiftLeft ? ' shifted' : ''}`}>
      <Toast title={toast.title} body={toast.body} />
    </div>
  )
}

/* ---------- 撤销条 ---------- */

interface UndoProps {
  label: string
  action: string
  onAction: () => void
  onDismiss: () => void
}

export function UndoBar({ label, action, onAction, onDismiss }: UndoProps) {
  return (
    <div className="undo-bar">
      <span>{label}</span>
      <button onClick={onAction}>{action}</button>
      <button
        onClick={onDismiss}
        style={{ color: 'var(--text-3)', fontWeight: 400 }}
        title="关闭"
      >
        <IconX size={ICON.sm} />
      </button>
    </div>
  )
}

/* ---------- 抽屉 ---------- */

interface DrawerProps {
  title: string
  width?: number
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
}

export function Drawer({ title, onClose, children, footer }: DrawerProps) {
  const titleId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const restoreRef = useRef<Element | null>(null)

  // 打开记录触发焦点并聚焦首个安全控件（关闭按钮）；关闭/卸载时归还。
  useEffect(() => {
    restoreRef.current = document.activeElement
    const root = rootRef.current
    const active = document.activeElement
    // 子层（例如同时挂载的 Confirm）的 effect 会先跑并聚焦自己的安全按钮；
    // 焦点已经在抽屉内部时不要再抢回关闭按钮。
    if (!root || !active || !root.contains(active)) closeRef.current?.focus()
    return () => {
      const el = restoreRef.current as HTMLElement | null
      if (el && el.isConnected && typeof el.focus === 'function') el.focus()
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 嵌套 Confirm 已在 window 捕获阶段 preventDefault / stopPropagation，
      // 外层不能再处理同一个 Esc/Tab，否则会误关抽屉或抢走焦点。
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        onClose()
        return
      }
      if (e.key !== 'Tab') return
      const root = rootRef.current
      if (!root) return
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.tabIndex >= 0 && el.getAttribute('aria-hidden') !== 'true')
      if (focusables.length === 0) return
      const active = document.activeElement
      const current = active ? focusables.indexOf(active as HTMLElement) : -1
      const next = e.shiftKey
        ? current <= 0
          ? focusables.length - 1
          : current - 1
        : current === -1 || current >= focusables.length - 1
          ? 0
          : current + 1
      e.preventDefault()
      focusables[next]?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <>
      <div className="modal-mask" onMouseDown={onClose} />
      <div
        ref={rootRef}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="drawer-head">
          <span className="h" id={titleId}>{title}</span>
          <button ref={closeRef} className="icon-btn" onClick={onClose} title="关闭">
            <IconX size={ICON.sm} />
          </button>
        </div>
        <div className="drawer-body">{children}</div>
        {footer && <div className="drawer-foot">{footer}</div>}
      </div>
    </>
  )
}

/* ---------- 小部件 ---------- */

export function Seg<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: Array<{ v: T; label: string }>
  onChange: (v: T) => void
}) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={o.v} className={value === o.v ? 'on' : ''} onClick={() => onChange(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Row({
  label,
  desc,
  descMono,
  info,
  children,
}: {
  label: string
  desc?: string
  /** desc 是否按「路径」排版：单行 + 省略号，完整值走 title 悬停查看。
   *  数据库路径有 80+ 字符，不省略就会把右侧的值挤到第二行。 */
  descMono?: boolean
  /** 挂在标签后面的圆感叹号说明。
   *
   *  和 desc 的分工：desc 是「每次都要看见才有用」的信息（比如备份多久一次），
   *  info 是「想知道的人自己去看」的解释。右侧控件越宽，留给 desc 的
   *  横向空间越少 —— 折成两行后左块比右块高，整行就没法对齐了，
   *  这种时候应该把话挪进 info 而不是硬挤。 */
  info?: string
  children?: React.ReactNode
}) {
  return (
    <div className="row">
      {/* row-main 必须包一层并允许收缩（min-width:0），
          否则 desc 里的长路径会撑开这个 flex 子项，
          把右侧的值挤成两行。见 index.css 里 .row 的注释。 */}
      <div className="row-main">
        <div className="lbl">
          {label}
          {info && <InfoTip text={info} />}
        </div>
        {desc && (
          <div className={descMono ? 'desc mono' : 'desc'} title={descMono ? desc : undefined}>
            {desc}
          </div>
        )}
      </div>
      {children}
    </div>
  )
}

export { IconPin, IconPinOff, IconTrash }
