/** 通用弹层件：右键菜单、提醒浮层、确认框、Toast、撤销条、抽屉。 */

import { useEffect, useRef } from 'react'
import type { ColorKey } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { fmtDateTime } from '../lib/text'
import { quickPicks, toLocalInput } from '../lib/remindQuick'
import {
  IconCheck,
  IconClock,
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

/* ---------- 提醒浮层 ---------- */

interface RemindProps {
  anchor: { x: number; y: number; w: number }
  current: number | null
  onPick: (ts: number | null) => void
  onClose: () => void
}

export function RemindPop({ anchor, current, onPick, onClose }: RemindProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement
      if (ref.current?.contains(t)) return
      if (t.closest('[data-remind-anchor]')) return
      onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [onClose])

  const quick = quickPicks(Date.now())

  const left = Math.min(anchor.x - 220, window.innerWidth - 262)
  const top = Math.max(8, anchor.y + 6)

  return (
    <div ref={ref} className="remind-pop" style={{ left: Math.max(8, left), top }}>
      <div className="rp-t">什么时候提醒</div>
      <div className="rp-quick">
        {quick.map(([label, ts]) => (
          <button key={label} onClick={() => onPick(ts)}>
            {label}
            <span style={{ float: 'right', color: 'var(--text-3)', fontSize: 11 }}>
              {fmtDateTime(ts)}
            </span>
          </button>
        ))}
      </div>
      <div className="rp-custom">
        <input
          type="datetime-local"
          defaultValue={toLocalInput(current ?? Date.now() + 3_600_000)}
          onChange={(e) => {
            const v = e.target.value
            if (!v) return
            const ts = new Date(v).getTime()
            if (!Number.isNaN(ts)) onPick(ts)
          }}
        />
      </div>
      {current && (
        <div className="rp-cur">
          <IconClock size={ICON.sm} />
          已设 {fmtDateTime(current)}
          <button className="x" onClick={() => onPick(null)}>
            清除
          </button>
        </div>
      )}
    </div>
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
      if (e.key === 'Enter') onOk()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onOk, onCancel])

  return (
    <div className="confirm-mask" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="confirm">
        <div className="ct">{title}</div>
        {body && <div className="cb">{body}</div>}
        <div className="cf">
          <button className="btn ghost" onClick={onCancel}>
            {cancel}
          </button>
          <button className={`btn${danger ? ' primary' : ''}`} onClick={onOk}>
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <>
      <div className="modal-mask" onMouseDown={onClose} />
      <div className="drawer" role="dialog" aria-label={title}>
        <div className="drawer-head">
          <span className="h">{title}</span>
          <button className="icon-btn" onClick={onClose} title="关闭">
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
  children,
}: {
  label: string
  desc?: string
  /** desc 是否按「路径」排版：单行 + 省略号，完整值走 title 悬停查看。
   *  数据库路径有 80+ 字符，不省略就会把右侧的值挤到第二行。 */
  descMono?: boolean
  children?: React.ReactNode
}) {
  return (
    <div className="row">
      {/* row-main 必须包一层并允许收缩（min-width:0），
          否则 desc 里的长路径会撑开这个 flex 子项，
          把右侧的值挤成两行。见 index.css 里 .row 的注释。 */}
      <div className="row-main">
        <div className="lbl">{label}</div>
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
