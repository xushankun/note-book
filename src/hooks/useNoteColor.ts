/**
 * 右键菜单改色。
 *
 * 改的可能是当前正在编辑的那条，也可能不是 —— 是的话要回读一次正文，
 * 否则工具栏的颜色点与正文区的色带会停在旧值上（用户会以为没生效）。
 * 失败只提示不抛出：颜色是装饰，不该把右键菜单卡住。
 */

import { useCallback } from 'react'
import { api } from '../lib/api'
import type { ColorKey } from '../types'
import type { Store } from './useStore'

export function useNoteColor(store: Store, currentId: string | null) {
  const { actions } = store

  return useCallback(
    async (id: string, color: ColorKey | null) => {
      try {
        await api.setColor(id, color)
        await actions.reload()
        if (id === currentId) {
          const full = await api.getNote(id)
          actions.setCurrent(full)
        }
      } catch (e) {
        actions.toast('设置颜色失败', String(e))
      }
    },
    [actions, currentId],
  )
}
