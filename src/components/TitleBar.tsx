/** 自绘标题栏。PRD 决策：decorations:false，自己画窗口按钮。
 *  拖拽区用 data-tauri-drag-region，按钮区必须 no-drag。
 */

import { useEffect, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  IconClose,
  IconMaximize,
  IconMinimize,
  IconRestoreDown,
} from './icons'

export function TitleBar() {
  const [maxed, setMaxed] = useState(false)
  const win = getCurrentWindow()

  useEffect(() => {
    let alive = true
    const sync = async () => {
      try {
        const m = await win.isMaximized()
        if (alive) setMaxed(m)
      } catch {
        /* 开发期非 Tauri 环境下忽略 */
      }
    }
    void sync()
    const un = win.onResized(() => void sync())
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [win])

  return (
    <div className="titlebar" data-tauri-drag-region>
      <span className="tb-brand" data-tauri-drag-region>
        便笺
      </span>
      <span className="tb-spacer" data-tauri-drag-region />
      <div className="win-controls">
        <button className="win-btn" title="最小化" onClick={() => void win.minimize()}>
          <IconMinimize />
        </button>
        <button
          className="win-btn"
          title={maxed ? '向下还原' : '最大化'}
          onClick={() => void win.toggleMaximize()}
        >
          {maxed ? <IconRestoreDown /> : <IconMaximize />}
        </button>
        <button
          className="win-btn close"
          title="关闭到托盘"
          onClick={() => void win.hide()}
        >
          <IconClose />
        </button>
      </div>
    </div>
  )
}
