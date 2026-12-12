/** 提醒调度。PRD FR-09：
 *  - 前端每 20s 轮询一次 due_reminders（Tauri 无后台定时器时最稳）
 *  - 超时 ≤30 分钟：补发通知，标题标注「原定 HH:mm」
 *  - 超时 >30 分钟：不弹窗，仅标记 missed，列表显示「已错过」
 *  - 系统通知失败（未签名被拦截）时降级为应用内弹窗
 *
 *  时间分档的判断逻辑在 lib/remind.ts，纯函数、单独测。
 */

import { useEffect, useRef } from 'react'
import { api } from '../lib/api'
import { decideRemindAction, hhmm, lateTag, remindBody } from '../lib/remind'
import type { Store } from './useStore'
import type { Note } from '../types'

const TICK_MS = 20_000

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

          const action = decideRemindAction(Date.now(), note.remindAt ?? 0)
          if (action === 'missed') {
            // 超时太久：不打扰，只打标记
            await api.markReminderMissed(note.id)
            actions.toast('有一条提醒已错过', `${note.title || '未命名'} · 原定 ${hhmm(note.remindAt ?? 0)}`)
          } else {
            const title = `便笺提醒${lateTag(Date.now(), note.remindAt ?? 0)}`
            const body = remindBody(note.title, note.content)
            const ok = await tryNotify(title, body)
            if (!ok) {
              // 降级：应用内 toast，并带上「打开」入口
              actions.toast(`提醒：${note.title || '未命名'}`, `${body}　点此打开`)
            }
            await api.markReminderFired(note.id)
            // 系统通知可能被静默拦截（未签名应用常见），托盘闪烁是第二条可见信号。
            // 失败不影响提醒本身：图标闪不了，通知与列表状态仍然是对的。
            void api.blinkTray().catch(() => {})
          }
          /* 这里**不能**碰 `actions.setUndo`。
           *
           * 提醒触发后曾经调过一次 `setUndo({ id, title })`，看着像"给用户一个
           * 回到该便笺的入口"，实际后果是：`undo` 状态唯一的渲染点是底部那条
           * 撤销条，而它的文案硬编码为「已删除「xxx」」（App.tsx）。于是提醒
           * 一响，用户看到「已删除「便笺标题」」—— 提示自己的数据被删了，
           * 点「撤销」还会去执行 restoreNote。
           *
           * toast 3.4s 关闭、undo 6s 清空，中间约 2.6 秒会露出这个假消息。
           * 提醒是"该看这条了"，不是"这条没了"，两件事不能共用同一个状态。 */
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
