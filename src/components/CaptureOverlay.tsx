/** 快速记录浮层。PRD FR-01：一次操作到输入框。
 *  - Esc 关闭且不保存（内容留作草稿由上层决定丢弃）
 *  - Enter 保存并关闭；Shift+Enter 换行
 *  - 空内容 Enter 直接关闭，不产生空便笺
 */

import { useEffect, useRef } from 'react'
import { api } from '../lib/api'
import type { Store } from '../hooks/useStore'

interface Props {
  open: boolean
  onClose: () => void
  store: Store
  onCreated: (id: string) => void
}

export function CaptureOverlay({ open, onClose, store, onCreated }: Props) {
  const { actions } = store
  const ref = useRef<HTMLTextAreaElement>(null)
  const val = useRef('')

  useEffect(() => {
    if (!open) return
    val.current = ''
    const el = ref.current
    if (el) {
      el.value = ''
      // 等一帧，浮层动画开始后再聚焦，否则 Chrome 有时聚焦失败
      requestAnimationFrame(() => el.focus())
    }
  }, [open])

  if (!open) return null

  const submit = async () => {
    const text = val.current.trim()
    if (!text) {
      onClose()
      return
    }
    try {
      const note = await api.createNote(text, null)
      await actions.reload()
      actions.toast('已记录', text.split('\n')[0]?.slice(0, 40))
      onCreated(note.id)
      onClose()
    } catch (e) {
      actions.toast('记录失败', String(e))
    }
  }

  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="capture">
        <textarea
          ref={ref}
          placeholder="记点什么…"
          onChange={(e) => {
            val.current = e.target.value
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              onClose()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <div className="capture-hint">
          <span>
            <b>Enter</b> 保存
          </span>
          <span>
            <b>Shift Enter</b> 换行
          </span>
          <span>
            <b>Esc</b> 取消
          </span>
          <span className="grow" />
          <span>支持 - [ ] 待办</span>
        </div>
      </div>
    </div>
  )
}
