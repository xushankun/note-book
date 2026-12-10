/**
 * 拖放导入 txt / md。
 *
 * 用 Tauri 原生 DragDropEvent 而不是 HTML5 的 ondrop：Tauri 窗口默认由系统
 * 接管拖放，HTML5 那套 DataTransfer 拿不到真实文件路径（要拿就得关掉原生
 * 拖放，连标题栏拖拽都会受影响）。
 *
 * 三个状态对应三件事：
 *   enter → 亮遮罩，告诉用户「松手就导入」
 *   leave → 收起遮罩（拖出去又回来，不能一直亮着）
 *   drop  → 收起遮罩，交给后端
 *
 * 从 App.tsx 抽出来是为了可测：容易出错的不是「导入」本身，而是这三次状态
 * 切换 —— 遮罩没收起会一直挂在窗口上。App.tsx 的 JSX 在内联箭头里，
 * 单测很难点到，搬进 hook 才能用 assert 钉住。
 */

import { useCallback, useEffect, useState } from 'react'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { api } from '../lib/api'
import type { Store } from './useStore'

export function useImportDrop(store: Store): boolean {
  const { actions } = store
  const [dragOver, setDragOver] = useState(false)

  const importDropped = useCallback(
    async (paths: string[]) => {
      // 先在本地按扩展名过一遍，把明显不收的先摘出去。
      // 全交给后端也能 work，但「拖了 3 个文件、只有 1 个是 txt」这种情况
      // 后端会返回一堆错误串，提示很长；能提前说清就说清。
      const ok = paths.filter((p) => /\.(txt|md)$/i.test(p))
      const skipped = paths.length - ok.length

      if (ok.length === 0) {
        actions.toast('没有可导入的文件', '只支持 .txt 和 .md')
        return
      }

      try {
        const rep = await api.importFiles(ok)
        await actions.reload()

        // 导入完直接打开最后一条 —— 用户拖文件的目的是看内容，
        // 让他再去列表里找一遍是多余的一步。
        const last = rep.imported[rep.imported.length - 1]
        if (last) {
          const full = await api.getNote(last.id)
          actions.setCurrent(full)
        }

        // 提示分三种情况，别让用户从「什么都没发生」里猜结果
        const n = rep.imported.length
        const skippedNote = skipped > 0 ? `跳过 ${skipped} 个非 txt/md 文件` : ''
        if (n > 0 && rep.errors.length === 0 && skipped === 0) {
          actions.toast(`已导入 ${n} 条`)
        } else if (n > 0) {
          actions.toast(
            `已导入 ${n} 条`,
            [...rep.errors, skippedNote].filter(Boolean).join('；'),
          )
        } else {
          actions.toast('没有导入成功', [...rep.errors, skippedNote].filter(Boolean).join('；'))
        }
      } catch (e) {
        actions.toast('导入失败', String(e))
      }
    },
    [actions],
  )

  useEffect(() => {
    let alive = true
    let un: (() => void) | null = null

    void (async () => {
      const stop = await getCurrentWebview().onDragDropEvent((e) => {
        if (!alive) return
        const p = e.payload
        if (p.type === 'enter') {
          setDragOver(true)
          return
        }
        if (p.type === 'leave') {
          setDragOver(false)
          return
        }
        if (p.type !== 'drop') return

        setDragOver(false)
        if (p.paths.length === 0) return
        void importDropped(p.paths)
      })
      if (!alive) {
        stop()
        return
      }
      un = stop
    })()

    return () => {
      alive = false
      un?.()
    }
  }, [importDropped])

  return dragOver
}
