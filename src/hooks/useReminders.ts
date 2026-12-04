/** 提醒调度。PRD FR-09：
 *  - 前端每 20s 轮询一次 due_reminders（Tauri 无后台定时器时最稳）
 *  - 超时 ≤30 分钟：补发通知，标题标注「原定 HH:mm」
 *  - 超时 >30 分钟：不弹窗，仅标记 missed，列表显示「已错过」
 *  - 系统通知失败（未签名被拦截）时降级为应用内弹窗
 */

import { useEffect, useRef } from 'react'
import { api } from '../lib/api'
import type { Store } from './useStore'
import type { Note } from '../types'

const TICK_MS = 20_000
const LATE_OK_MS = 30 * 60 * 1000

function hhmm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

async function tryNotify(title: string, body: string): Promise<boolean> {
  try {
    const mod = await import('@tauri-apps/plugin-notification')
    let granted = await mod.isPermissionGranted()
    if (!granted) granted = (await mod.requestPermission()) === 'granted'
    if (!granted) return false
    mod.sendNotification({ title, body })
    return true
  } catch {
    return false
  }
}

export function useReminders(store: Store, onOpenNote: (id: string) => void) {
  const { state, actions } = store
  const firedRef = useRef<Set<string>>(new Set())
  const readyRef = useRef(false)

  // 首启后延迟 3s 再开始轮询，避免和首屏加载抢资源
  useEffect(() => {
    if (state.loading) return
    const t = setTimeout(() => {
      readyRef.current = true
    }, 3000)
    return () => clearTimeout(t)
  }, [state.loading])

  useEffect(() => {
    let alive = true

    const tick = async () => {
      if (!readyRef.current || !alive) return
      try {
        const due: Note[] = await api.dueReminders(Date.now())
        for (const note of due) {
          if (!alive) return
          if (firedRef.current.has(note.id)) continue
          firedRef.current.add(note.id)

          const late = note.remindAt ? Date.now() - note.remindAt : 0
          if (late > LATE_OK_MS) {
            // 超时太久：不打扰，只打标记
            await api.markReminderMissed(note.id)
            actions.toast('有一条提醒已错过', `${note.title || '未命名'} · 原定 ${hhmm(note.remindAt ?? 0)}`)
          } else {
            const lateTag = late > 60_000 ? `（原定 ${hhmm(note.remindAt ?? 0)}）` : ''
            const title = `便笺提醒${lateTag}`
            const body = note.title || note.content.slice(0, 80) || '查看这条便笺'
            const ok = await tryNotify(title, body)
            if (!ok) {
              // 降级：应用内 toast，并带上「打开」入口
              actions.toast(`提醒：${note.title || '未命名'}`, `${body}　点此打开`)
            }
            await api.markReminderFired(note.id)
          }
          actions.setUndo({ id: note.id, title: note.title || '未命名' })
        }
        if (due.length > 0) {
          await actions.reload()
          if (state.current && due.some((n) => n.id === state.current?.id)) {
            const fresh = await api.getNote(state.current.id)
            actions.setCurrent(fresh)
          }
        }
      } catch {
        // 轮询失败静默，不打扰用户
      }
    }

    const iv = window.setInterval(() => void tick(), TICK_MS)
    void tick()
    return () => {
      alive = false
      window.clearInterval(iv)
    }
    // state.current 只用于回填，不进依赖，避免频繁重建定时器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actions, state.loading])

  void onOpenNote
}
