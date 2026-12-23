/**
 * 删除与撤销删除。
 *
 * 两个细节必须保持：
 *  1. **删除前先落盘**。后端会把「库里那一版」存进历史版本供恢复，而 600ms
 *     防抖意味着库里可能缺最后几秒 —— 不 flush 的话，回收站里恢复出来的
 *     内容照样少一截。这和 select() 里的 flush 是同一个理由。
 *  2. **删的是当前条时要自己挑下一条**。否则编辑区停在一个已删除的 id 上，
 *     用户接着打字，保存时才报「未找到」。
 *
 * 从 App.tsx 抽出来是为了能测这两条 —— 它们出错都不报错，只是悄悄丢内容。
 */

import { useCallback } from 'react'
import { api } from '../lib/api'
import type { Store } from './useStore'

export function useNoteDeletion(
  store: Store,
  flush: () => Promise<boolean>,
  currentId: string | null,
  select: (id: string) => Promise<void>,
) {
  const { state, actions } = store

  const doDelete = useCallback(
    async (id: string, title: string) => {
      try {
        // 没把最关键的几百毫秒写进库就删，回收站里恢复出来的内容会少一截。
        // flush 返回 false 表示重试耗尽、内容仍在队列里 —— 这一条不能删。
        const saved = await flush()
        if (!saved) {
          actions.toast('删除已取消', '当前内容还没写进磁盘，请稍后重试')
          return
        }
        await api.deleteNote(id)
        actions.setUndo({ id, title })
        await actions.reload()
        const rest = state.notes.filter((n) => n.id !== id)
        if (id === currentId) {
          const next = rest[0]
          if (next) {
            const full = await api.getNote(next.id)
            actions.setCurrent(full)
          } else {
            actions.setCurrent(null)
          }
        }
        actions.setInfo(await api.appInfo())
      } catch (e) {
        actions.toast('删除失败', String(e))
      }
    },
    [actions, currentId, flush, state.notes],
  )

  const undoDelete = useCallback(async () => {
    const u = state.undo
    if (!u) return
    try {
      await api.restoreNote(u.id)
      actions.setUndo(null)
      await actions.reload()
      actions.setInfo(await api.appInfo())
      actions.toast('已恢复')
      await select(u.id)
    } catch (e) {
      actions.toast('恢复失败', String(e))
    }
  }, [actions, select, state.undo])

  return { doDelete, undoDelete }
}
