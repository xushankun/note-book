/**
 * 右键菜单改色。
 *
 * 改的可能是当前正在编辑的那条，也可能不是 —— 是的话先把它未落盘的正文冲出去，
 * 失败就中止；成功后只 patch color 字段，绝不能用 getNote 的旧库正文覆盖脏草稿。
 * 失败只提示不抛出：颜色是装饰，不该把右键菜单卡住。
 */

import { useCallback } from 'react'
import { api } from '../lib/api'
import type { ColorKey } from '../types'
import type { Store } from './useStore'

export function useNoteColor(
  store: Store,
  currentId: string | null,
  flush: () => Promise<boolean>,
) {
  const { actions } = store

  return useCallback(
    async (id: string, color: ColorKey | null) => {
      try {
        if (id === currentId && !(await flush())) {
          actions.toast('改色已取消', '当前内容还没写进磁盘，请稍后重试')
          return
        }
        await api.setColor(id, color)
        // 只 patch 颜色：正文留在编辑器草稿里，回读整条会把它冲掉。
        if (id === currentId) actions.patchCurrent({ color })
        await actions.reload()
      } catch (e) {
        actions.toast('设置颜色失败', String(e))
      }
    },
    [actions, currentId, flush],
  )
}
