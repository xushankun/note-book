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

export function useTrayEvents(
  store: Store,
  flush: () => Promise<void>,
  onCapture: () => void,
): void {
  const { actions } = store

  useEffect(() => {
    let alive = true
    const un = listen(EVENT_QUIT_REQUESTED, () => {
      if (!alive) return
      void (async () => {
        try {
          await flush()
          await api.exitApp()
        } catch (e) {
          if (!alive) return
          actions.toast('内容还没写进磁盘，已取消退出', String(e))
          const w = getCurrentWindow()
          await w.show()
          await w.setFocus()
        }
      })()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [actions, flush])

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
