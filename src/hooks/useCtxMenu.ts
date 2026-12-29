/**
 * 列表行右键菜单的菜单项构造。
 *
 * **为什么从 App.tsx 抽出来**：那六项每个都写成
 * `void (async () => { try { api…; toast } catch { toast } })()` 的三段式，
 * 一百多行内联在组件里。后果有三个：
 *   1. 每个动作都**不可单测** —— 要验"置顶后当前便笺要重新拉一次"，
 *      必须渲染整个 App 并点对那个位置；
 *   2. 主组件的函数覆盖率被这些箭头函数拖到 67%，成了全项目最弱的一环；
 *   3. 后续每改一次右键菜单，都要在 750 行的文件里找那一块。
 *
 * 抽出来之后每个动作是一个具名 `useCallback`，依赖显式、可单独断言。
 *
 * **依赖注入而不是直接 import**：
 *   - `saveAs`（文件对话框）在这里直接调 Tauri 插件的话，
 *     单测就必须 mock 那个模块；注入之后测试传一个假函数就行；
 *   - `onRequestDelete` 把「弹哪个确认框」留给 App —— 删除确认属于 App 的
 *     状态（它还要处理撤销条），菜单只负责"用户点了删除"。
 */

import { useCallback } from 'react'
import { api } from '../lib/api'
import { extractTitle } from '../lib/text'
import type { Store } from './useStore'
import type { CtxItem } from '../components/Overlays'

/** 右键落在哪一行。x/y 由菜单自己用，这里只关心 id。 */
export interface CtxTarget {
  id: string
  x: number
  y: number
}

interface Deps {
  store: Store
  /** 当前正在看的那条：只有它身上可能有还没落盘的草稿。 */
  currentId: string | null
  /**
   * 把当前便笺的防抖队列冲出去。对当前条执行动作前必须先等它成功，
   * 否则从库里读到的正文会缺最后几百毫秒，写回状态后还会覆盖脏草稿。
   */
  flush: () => Promise<boolean>
  /** 进入批量整理并选中这一条 */
  onEnterSelection: (id: string) => void
  /** 请求删除（由 App 弹确认框，确认后才真正删） */
  onRequestDelete: (id: string, title: string) => void
  /** 关掉菜单。每个动作执行前都要先关：菜单盖在内容上，动作结果会被它遮住 */
  close: () => void
  /** 文件保存对话框。签名与 `@tauri-apps/plugin-dialog` 的 save 一致 */
  saveAs: (opts: {
    title?: string
    defaultPath?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => Promise<string | null | undefined>
}

export function useCtxMenu({
  store,
  currentId,
  flush,
  onEnterSelection,
  onRequestDelete,
  close,
  saveAs,
}: Deps) {
  const { state, actions } = store

  /** 只有当前条可能带着未落盘草稿；失败时提示并让调用方中止动作。 */
  const flushCurrent = useCallback(
    async (id: string, cancelTitle: string): Promise<boolean> => {
      if (id !== currentId) return true
      if (await flush()) return true
      actions.toast(cancelTitle, '当前内容还没写进磁盘，请稍后重试')
      return false
    },
    [actions, currentId, flush],
  )

  const togglePin = useCallback(
    async (id: string) => {
      try {
        if (!(await flushCurrent(id, '置顶已取消'))) return
        const pinned = await api.togglePin(id)
        // 只看当前条的图钉状态：只 patch pinned，不能回读正文覆盖脏草稿。
        if (id === currentId) actions.patchCurrent({ pinned })
        await actions.reload()
      } catch (e) {
        actions.toast('操作失败', String(e))
      }
    },
    [actions, currentId, flushCurrent],
  )

  const copyBody = useCallback(
    async (id: string) => {
      if (!(await flushCurrent(id, '复制已取消'))) return
      const n = await api.getNote(id)
      if (!n) return
      await navigator.clipboard.writeText(n.content)
      actions.toast('已复制')
    },
    [actions, flushCurrent],
  )

  const saveTxt = useCallback(
    async (id: string) => {
      try {
        // 落盘后再读库：否则导出的 TXT 会缺最后一段还没写进 DB 的正文。
        if (!(await flushCurrent(id, '保存已取消'))) return
        // 先取内容再弹框：默认文件名要用标题，取不到就只能给「未命名」。
        // 顺带在用户取消保存时也白拿了一次数据（无副作用）。
        const n = await api.getNote(id)
        if (!n) return
        const base = (n.title.trim() || '未命名')
          // 文件名里不能出现 \ / : * ? " < > |
          .replace(/[\\/:*?"<>|]/g, '_')
          .slice(0, 60)
        const path = await saveAs({
          title: '另存为 TXT',
          defaultPath: `${base}.txt`,
          filters: [{ name: '纯文本', extensions: ['txt'] }],
        })
        if (!path || typeof path !== 'string') return
        await api.exportNoteTxt(id, path)
        actions.toast('已保存', path)
      } catch (e) {
        actions.toast('保存失败', String(e))
      }
    },
    [actions, flushCurrent, saveAs],
  )

  const stickToDesktop = useCallback(
    async (id: string) => {
      try {
        // 贴纸窗从库里读正文，先把当前条未落盘的修改冲出去。
        if (!(await flushCurrent(id, '贴到桌面已取消'))) return
        await api.openSticker(id)
      } catch (e) {
        // 上限已满、便笺在回收站等都在这里返回可读的原因，
        // 原样展示比换一句「操作失败」有用
        actions.toast('贴到桌面失败', String(e))
      }
    },
    [actions, flushCurrent],
  )

  return useCallback(
    (ctx: CtxTarget): CtxItem[] => {
      const note = state.notes.find((n) => n.id === ctx.id)
      const title = extractTitle(note?.title ?? '') || '未命名'

      return [
        {
          key: 'multi',
          label: '多选',
          hint: '',
          onClick: () => {
            /* 进入选择模式并先选中这一条。
             * 从右键进来而不是在界面上再摆一个常驻按钮：整理是低频动作，
             * 常驻入口会白占版面；而右键是"我要对这条做点什么"的自然起点。 */
            onEnterSelection(ctx.id)
            close()
          },
        },
        {
          key: 'pin',
          label: note?.pinned ? '取消置顶' : '置顶',
          onClick: () => void togglePin(ctx.id),
        },
        {
          key: 'copy',
          label: '复制正文',
          onClick: () => void copyBody(ctx.id),
        },
        {
          key: 'txt',
          label: '另存为 TXT',
          onClick: () => void saveTxt(ctx.id),
        },
        {
          key: 'sticker',
          label: '贴到桌面',
          onClick: () => void stickToDesktop(ctx.id),
        },
        {
          key: 'del',
          label: '删除',
          danger: true,
          hint: 'Del',
          onClick: () => onRequestDelete(ctx.id, title),
        },
      ]
    },
    [state.notes, onEnterSelection, close, togglePin, copyBody, saveTxt, stickToDesktop, onRequestDelete],
  )
}
