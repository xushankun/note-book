/** 自动保存。PRD FR-02 / RK-01：
 *  - 停止输入 600ms 落盘（比 PRD 的 1s 更激进，代价仅是略多写盘）
 *  - 切换便笺 / 失焦 / 窗口隐藏 时立即落盘
 *  - 保存失败重试 3 次，仍失败则明确报错，绝不静默吞掉
 *  - 空内容不落盘（避免产生空便笺），由调用方决定是否删除
 */

import { useCallback, useEffect, useRef } from 'react'
import { api } from '../lib/api'
import type { Store } from './useStore'

const DEBOUNCE_MS = 600
const MAX_RETRY = 3
const RETRY_DELAY_MS = 2000

export interface Autosave {
  /** 正文变化时调用 */
  onChange: (content: string) => void
  /** 立即落盘（切便笺/失焦/隐藏前调用） */
  flush: () => Promise<void>
  /** 是否有未落盘的修改 */
  isDirty: () => boolean
}

export function useAutosave(
  store: Store,
  noteId: string | null,
  getContent: () => string,
): Autosave {
  const { actions } = store
  const timer = useRef<number | null>(null)
  const dirty = useRef(false)
  /** 待落盘的内容必须与它的便笺 id 绑在一起。
   *  只存 content 会串稿：切换便笺时 id 已换成新的，
   *  但队列里还是上一条的内容，结果把 A 的字写进 B。 */
  const pending = useRef<{ id: string; content: string } | null>(null)
  const saving = useRef(false)
  /** 正在飞行的那一轮保存，供并发调用者等待 */
  const running = useRef<Promise<void> | null>(null)
  const idRef = useRef<string | null>(noteId)
  idRef.current = noteId

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  const doSave = useCallback(async (): Promise<void> => {
    // 已有一轮在跑：等它结束。那一轮的 while 循环会顺带处理新入队的内容。
    if (saving.current) {
      if (running.current) await running.current
      return
    }

    saving.current = true
    const round = (async () => {
      try {
        // 队列式消费：保存期间用户继续输入的内容不会被丢弃
        while (pending.current) {
          const job = pending.current
          pending.current = null
          dirty.current = false

          let ok = false
          for (let attempt = 0; ; attempt++) {
            try {
              const changed = await api.saveNote(job.id, job.content)
              if (changed) {
                // 只有当前正在看这条时才回填 UI，否则会覆盖用户已经切过去的新便笺
                if (idRef.current === job.id) {
                  actions.patchCurrent({ content: job.content, updatedAt: Date.now() })
                }
                void actions.reload()
              }
              actions.saveState('saved', null, Date.now())
              ok = true
              break
            } catch (e) {
              if (attempt >= MAX_RETRY - 1) {
                actions.saveState('fail', String(e))
                // 若失败期间用户又输入了新内容，以新内容为准；否则把失败的任务放回队列
                if (!pending.current) {
                  pending.current = job
                  dirty.current = true
                }
                break
              }
              await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
            }
          }

          // 失败就退出循环，挂一个延迟重试，避免死循环也避免默默放弃
          if (!ok) {
            clearTimer()
            timer.current = window.setTimeout(() => {
              void doSave().catch(() => {})
            }, RETRY_DELAY_MS)
            return
          }
        }
      } finally {
        saving.current = false
        running.current = null
      }
    })()

    running.current = round
    await round
  }, [actions])

  const onChange = useCallback(
    (content: string) => {
      const id = idRef.current
      if (!id) return
      pending.current = { id, content }
      dirty.current = true
      actions.saveState('saving')
      clearTimer()
      timer.current = window.setTimeout(() => {
        void doSave().catch(() => {})
      }, DEBOUNCE_MS)
    },
    [actions, doSave],
  )

  const flush = useCallback(async () => {
    clearTimer()
    if (!dirty.current && !pending.current) return
    await doSave().catch(() => {})
  }, [doSave])

  const isDirty = useCallback(() => dirty.current || pending.current !== null, [])

  // 切换便笺前必须先把上一条落盘。注意此时 idRef 已指向新便笺，
  // 靠 pending 里记的 id 才能写对地方。
  const prevId = useRef<string | null>(null)
  useEffect(() => {
    if (prevId.current !== null && prevId.current !== noteId) {
      void flush()
    }
    prevId.current = noteId
  }, [noteId, flush])

  // 窗口隐藏 / 卸载时落盘
  useEffect(() => {
    const onHide = () => {
      if (dirty.current || pending.current) void doSave().catch(() => {})
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') onHide()
    }
    window.addEventListener('beforeunload', onHide)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('beforeunload', onHide)
      document.removeEventListener('visibilitychange', onVis)
      clearTimer()
      onHide()
    }
  }, [doSave])

  // 暴露给外部手动 flush（失焦时）
  void getContent

  return { onChange, flush, isDirty }
}
