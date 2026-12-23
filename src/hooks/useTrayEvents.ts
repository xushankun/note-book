/**
 * 托盘发来的两条事件。
 *
 *  - `tray://quit-requested`：用户点了「退出应用」。**先落盘再退**：
 *    防抖是 600ms 的，敲完字立刻退出，最后几个字只在内存里，直接
 *    `app.exit(0)` 就是静默丢数据。落盘失败时不退，把窗口叫回前台并提示
 *    （PRD FR-13.6）；后端另有 3 秒兜底，防止这里卡死。
 *  - `tray://capture`：用户点了「记一条」，打开快速记录浮层。
 *
 * 从 App.tsx 抽出来的理由和拖放导入一样：这两条路径都带着「顺序不能反」
 * 的细节（flush 必须在 exit 之前），而 App 的 JSX 在内联箭头里，单测
 * 碰不到它们。
 */

import { useEffect } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api } from '../lib/api'
import { EVENT_CAPTURE, EVENT_QUIT_REQUESTED } from '../types'
import type { Store } from './useStore'
import type { Autosave } from './useAutosave'

export function useTrayEvents(
  store: Store,
  autosave: Pick<Autosave, 'flush' | 'isDirty'>,
  onCapture: () => void,
): void {
  const { actions } = store
  const { flush, isDirty } = autosave

  useEffect(() => {
    let alive = true
    /** 退出被拦下时的统一收尾：提示原因并把窗口叫回前台。 */
    const cancelQuit = async (detail: string) => {
      if (!alive) return
      actions.toast('内容还没写进磁盘，已取消退出', detail)
      const w = getCurrentWindow()
      await w.show()
      await w.setFocus()
    }

    const un = listen(EVENT_QUIT_REQUESTED, () => {
      if (!alive) return
      void (async () => {
        try {
          // flush() 返回 false = 重试耗尽、内容还在 pending 里；即使它报成功，
          // 也再问一次 isDirty —— 退出不可逆，只有确认没有待写内容才走 exitApp。
          const saved = await flush()
          if (!alive) return
          if (!saved || isDirty()) {
            await cancelQuit('当前内容还没写进磁盘，请稍后重试')
            return
          }
          await api.exitApp()
        } catch (e) {
          // 保留异常路径：flush（旧调用方）或 exitApp 抛错时同样取消退出。
          await cancelQuit(String(e))
        }
      })()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [actions, flush, isDirty])

  useEffect(() => {
    let alive = true
    const un = listen(EVENT_CAPTURE, () => {
      if (alive) onCapture()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [onCapture])
}
