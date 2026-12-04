/** 通用弹层件：右键菜单、提醒浮层、确认框、Toast、撤销条、抽屉。 */

import { useEffect, useRef } from 'react'
import type { ColorKey } from '../types'
import { COLORS, COLOR_LABEL } from '../types'
import { fmtDateTime } from '../lib/text'
import {
  IconCheck,
  IconClock,
  IconPin,
  IconPinOff,
  IconTrash,
  IconX,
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
          {color === null && <IconCheck size={8} />}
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
            {color === c && <IconCheck size={8} />}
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

function atHour(h: number, dayOffset = 0): number {
  const d = new Date()
  d.setDate(d.getDate() + dayOffset)
  d.setHours(h, 0, 0, 0)
  return d.getTime()
}

function tonight(): number {
  const d = new Date()
  d.setHours(20, 0, 0, 0)
  // 已过 20 点则顺延到明天 20 点
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1)
  return d.getTime()
}

function tomorrow9(): number {
  return atHour(9, 1)
}

function nextWeek(): number {
  const d = new Date()
  d.setDate(d.getDate() + 7)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

function toLocalInput(ts: number): string {
  const d = new Date(ts - d3(ts))
  void d
  const pad = (n: number) => String(n).padStart(2, '0')
  const local = new Date(ts)
  return `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(local.getHours())}:${pad(local.getMinutes())}`
}

/** Date#getTimezoneOffset 返回分钟，且符号与常见直觉相反 */
function d3(ts: number): number {
  return new Date(ts).getTimezoneOffset() * 60_000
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

  const quick: Array<[string, number]> = [
    ['20 分钟后', Date.now() + 20 * 60_000],
    ['1 小时后', Date.now() + 60 * 60_000],
    ['今晚 20:00', tonight()],
    ['明早 9:00', tomorrow9()],
    ['下周同一时间', nextWeek()],
  ]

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
          <IconClock size={11} />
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
        <IconX size={11} />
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
            <IconX size={12} />
          </button>
        </div>
        <div className="drawer-body">{children}</div>
        {footer && (
          <div style={{ borderTop: '1px solid var(--border)', padding: '10px 18px' }}>{footer}</div>
        )}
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
  children,
}: {
  label: string
  desc?: string
  children?: React.ReactNode
}) {
  return (
    <div className="row">
      <div>
        <div className="lbl">{label}</div>
        {desc && <div className="desc">{desc}</div>}
      </div>
      {children}
    </div>
  )
}

export { IconPin, IconPinOff, IconTrash }
