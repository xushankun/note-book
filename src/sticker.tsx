/** 桌面贴纸窗的入口。
 *
 *  独立页面而不是给 index.html 挂 `?mode=sticker`：贴纸窗最多 8 个，
 *  每个都是独立 WebView2 进程，只加载它需要的那一小块代码能省下
 *  相当一部分常驻内存；也避免往已经 860 行的 App.tsx 里再塞分支。
 *
 *  这里只做三件事：取 label、挂 hook、渲染。逻辑全在 useStickerWindow
 *  （有单测），因为入口文件不进覆盖率统计。
 */

import { getCurrentWindow } from '@tauri-apps/api/window'
import { StrictMode, useMemo } from 'react'
import { createRoot } from 'react-dom/client'
import { StickerBody } from './components/StickerBody'
import { stickerColor, useStickerWindow } from './hooks/useStickerWindow'
import { useStickerAppearance } from './hooks/useStickerAppearance'
import { noteIdFromLabel } from './lib/stickerLabel'
import './index.css'

function StickerApp() {
  const label = useMemo(() => getCurrentWindow().label, [])
  const noteId = useMemo(() => noteIdFromLabel(label), [label])
  // 外观先挂：主题/字号/字体要在窗口显示之前就位，否则会看到一次闪色。
  // 返回值是「设置已经到手」，拿去当显示窗口的闸门之一。
  const appearanceReady = useStickerAppearance()
  const s = useStickerWindow(label, noteId, appearanceReady)

  if (!noteId) {
    return <div className="sk-fatal">窗口标识不对：{label}</div>
  }
  if (!s.note) {
    return <div className="sk-fatal">{s.error ?? '载入中…'}</div>
  }

  return (
    <StickerBody
      content={s.note.content}
      color={stickerColor(s.note)}
      canWrite={s.canWrite}
      pinned={s.pinned}
      onToggle={s.onToggle}
      onTogglePin={s.onTogglePin}
      onOpenInMain={s.onOpenInMain}
      onClose={s.onClose}
    />
  )
}

const el = document.getElementById('root')
if (!el) throw new Error('#root 缺失')
createRoot(el).render(
  <StrictMode>
    <StickerApp />
  </StrictMode>,
)

// 与主窗一致：生产环境禁用 WebView 默认右键菜单
if (import.meta.env.PROD) {
  window.addEventListener('contextmenu', (e) => e.preventDefault())
}
