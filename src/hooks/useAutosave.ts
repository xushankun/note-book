/** 自动保存。PRD FR-02 / RK-01：
 *  - 停止输入 600ms 落盘（比 PRD 的 1s 更激进，代价仅是略多写盘）
 *  - 切换便笺 / 失焦 / 窗口隐藏 时立即落盘
 *  - 保存失败重试 3 次，仍失败则明确报错，绝不静默吞掉
 *  - 清空正文按普通保存处理；空白便笺只在切走时由调用方清理
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { api } from '../lib/api'
import {
  DEBOUNCE_MS,
  PendingQueue,
  RETRY_DELAY_MS,
  retryDelay,
  shouldPatchCurrent,
  shouldRetry,
} from '../lib/autosave'
import type { Store } from './useStore'

export interface Autosave {
  /** 正文变化时调用 */
  onChange: (content: string) => void
  /**
   * 立即落盘（切便笺/失焦/隐藏前调用）。
   *
   * 返回值是给「会丢数据」的调用方看的：`true` 仅表示调用这一刻队列里的内容
   * 都已成功落盘（或本来就没有待写），可以继续切条 / 删除 / 退出；`false`
   * 表示重试耗尽、内容仍留在 pending 里，调用方必须中止危险操作。
   * 本函数不会 reject —— 失败只以 `false` 报告，避免调用方用 `.catch(() => {})`
   * 把失败又吞回去。
   */
  flush: () => Promise<boolean>
  /** 是否有未落盘的修改 */
  isDirty: () => boolean
  /** 丢弃当前待落盘内容（仅用于便笺已被同步删除、无法再保存时的恢复路径）。 */
  discard: () => void
}

export function useAutosave(store: Store, noteId: string | null): Autosave {
  const { actions } = store
  /* actions 的身份会随查询条件变化（useStore 的 actions 依赖 reload）；
   * 但保存回调不应该跟着换身份 —— 否则 App 里依赖 autosave 的关窗/隐藏
   * 监听会每次查询都重挂一遍，中间的空窗会丢事件。这里用 ref 取最新 actions，
   * 让 flush/onChange 等回调在组件生命周期内保持稳定。 */
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const timer = useRef<number | null>(null)
  const dirty = useRef(false)
  /** 待落盘内容与便笺 id 绑定，防串稿。逻辑见 lib/autosave.ts */
  const pending = useRef(new PendingQueue())
  const saving = useRef(false)
  /** 正在飞行的那一轮保存，供并发调用者等待 */
  const running = useRef<Promise<boolean> | null>(null)
  const idRef = useRef<string | null>(noteId)
  idRef.current = noteId

  const clearTimer = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }

  const doSave = useCallback(async (): Promise<boolean> => {
    // 已有一轮在跑：等它结束。那一轮的 while 循环会顺带处理新入队的内容。
    if (saving.current) {
      const inflight = running.current
      // 理论上 saving 为真时 running 必有值；万一没有，宁可报失败也不替它担保。
      if (!inflight) return false
      const ok = await inflight
      // 那一轮结束时若又有新内容入队，它的成功不代表「现在已全部落盘」：
      // 成功就接着写一轮，失败就把失败原样交给调用方（重试计时器会负责再试）。
      if (pending.current.has() || dirty.current) return ok ? doSave() : false
      return ok
    }

    saving.current = true
    const round = (async (): Promise<boolean> => {
      try {
        // 队列式消费：保存期间用户继续输入的内容不会被丢弃
        while (pending.current.has()) {
          const job = pending.current.take()!
          dirty.current = false

          let ok = false
          for (let attempt = 0; ; attempt++) {
            try {
              const changed = await api.saveNote(job.id, job.content)
              if (changed) {
                // 只有当前正在看这条时才回填 UI，否则会覆盖用户已经切过去的新便笺
                if (shouldPatchCurrent(idRef.current, job.id)) {
                  actionsRef.current.patchCurrent({ content: job.content, updatedAt: Date.now() })
                }
                void actionsRef.current.reload()
              }
              actionsRef.current.saveState('saved', null, Date.now())
              ok = true
              break
            } catch (e) {
              if (!shouldRetry(attempt)) {
                // 若失败期间用户又输入了新内容，以新内容为准；否则把失败的任务放回队列
                if (!pending.current.has()) {
                  pending.current.restore(job)
                  dirty.current = true
                }
                actionsRef.current.saveState('fail', String(e))
                break
              }
              await new Promise((r) => setTimeout(r, retryDelay(attempt)))
            }
          }

          // 失败就退出循环，挂一个延迟重试，避免死循环也避免默默放弃。
          // 返回 false 是给 flush() 的调用方看的：内容还没落盘，危险操作必须中止。
          if (!ok) {
            clearTimer()
            timer.current = window.setTimeout(() => {
              void doSave().catch(() => {})
            }, RETRY_DELAY_MS)
            return false
          }
        }
        // 队列清空且没有残留 dirty 才算真的落盘；否则宁可报失败，
        // 也不能让调用方以为可以放心继续。
        return !pending.current.has() && !dirty.current
      } finally {
        saving.current = false
      }
    })()

    running.current = round
    try {
      return await round
    } finally {
      // 只在还是自己这一轮时清掉：空队列的轮次可能在 await 恢复前就被下一轮覆盖
      if (running.current === round) running.current = null
    }
  }, [])

  const onChange = useCallback(
    (content: string) => {
      if (!pending.current.push(idRef.current, content)) return
      dirty.current = true
      actionsRef.current.saveState('saving')
      clearTimer()
      timer.current = window.setTimeout(() => {
        void doSave().catch(() => {})
      }, DEBOUNCE_MS)
    },
    [doSave],
  )

  const flush = useCallback(async (): Promise<boolean> => {
    clearTimer()
    // 还要看 saving：正在飞行的保存已经 take 走了 job、清了 dirty，
    // 此时若直接报「没有待写」会替一轮注定失败的保存背书。
    if (!saving.current && !dirty.current && !pending.current.has()) return true
    try {
      const ok = await doSave()
      // 只有此刻队列真的空了、没有残留 dirty 才报成功。期间又到的输入
      // 要么已被 doSave 接着写掉，要么在这之后才入队 —— 后者不能替它担保。
      return ok && !pending.current.has() && !dirty.current
    } catch {
      // saveNote 的错误已在 doSave 里按失败处理；这里兜住其他意外异常，
      // 让 flush 的契约是「永不 reject，只用 boolean 报告结果」。
      return false
    }
  }, [doSave])

  const isDirty = useCallback(() => dirty.current || pending.current.has(), [])

  const discard = useCallback(() => {
    clearTimer()
    pending.current = new PendingQueue()
    dirty.current = false
  }, [])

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
      if (dirty.current || pending.current.has()) void doSave().catch(() => {})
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

  // 返回对象同样要稳定：App 的 closeToTray/tray 事件依赖它，不能每次渲染都换。
  return useMemo(() => ({ onChange, flush, isDirty, discard }), [onChange, flush, isDirty, discard])
}
