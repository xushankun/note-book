/** 主窗「此刻正在看哪条便笺」的对外声明。
 *
 *  贴纸窗靠这条声明决定自己能不能写：主窗正看着同一条时，贴纸降为只读。
 *  这不是洁癖 —— 主窗的正文在它自己的 React state 里，贴纸若同时改同一条，
 *  主窗下一次自动保存会用旧文本把贴纸的改动覆盖掉，两边都不报错。
 *
 *  ## 为什么不能只在 currentId 变化时声明
 *
 *  最早的写法是 `useEffect(() => setActiveNote(currentId), [currentId])`。
 *  它覆盖了「切到另一条」，却漏掉「主窗被收进托盘」：那时 currentId 没变，
 *  声明依然是「我在看这条」，于是那张贴纸永远显示「主窗正在编辑，此处只读」。
 *  可主窗根本不在屏幕上 —— 用户面对一张锁死的贴纸，得先把主窗叫出来换一条
 *  便笺才能解锁，而窗口里其实什么都没在写。
 *
 *  ## 为什么由后端发事件，而不是监听 visibilitychange
 *
 *  **实测（WebView2 / Tauri v2）：窗口被 `hide()` 之后
 *  `document.visibilityState` 仍然是 `'visible'`，也不触发 `visibilitychange`。**
 *  前端根本无从得知自己已经不在屏幕上。所以「藏起来了」这件事必须由后端说，
 *  前端只负责收到之后做该做的事。
 *
 *  ## 顺序为什么重要
 *
 *  收到「主窗藏了」之后，必须先 `await flush()` 再 `setActiveNote(null)`。
 *  反过来（先放开、后落盘）就是一个新的覆盖窗口：贴纸勾一下，
 *  主窗那条迟到的保存把它盖回去。后端那侧另有一个 2 秒兜底会强制释放，
 *  所以即使这里卡住，贴纸也不会永久锁死。
 *
 *  ## 重新显示时为什么要比一次正文
 *
 *  隐藏期间贴纸可能改过这条。主窗显示时如果不刷新，界面上是旧文本，
 *  下一次自动保存就会把贴纸的改动覆盖掉 —— 正是这个功能要防的事。
 *  这里不依赖 `note://changed` 是否送达，直接读一次库比对内容：
 *  读一次几毫秒，而「事件在窗口隐藏期间是否被正常分发」不该成为正确性的前提。
 *
 *  只在**内容确实不同**时才替换，是为了保住光标：用户把窗口叫回来时
 *  正文没变（绝大多数情况），就不该触发任何重渲染。
 */

import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useRef } from 'react'
import { api } from '../lib/api'
import { EVENT_MAIN_HIDDEN } from '../types'

export interface ActiveNoteSyncOptions {
  /** 主窗当前正在看的便笺。null = 没选中任何一条。 */
  currentId: string | null
  /** 把未落盘的正文立刻写回库。由 useAutosave 提供。 */
  flush: () => Promise<boolean>
  /** 编辑器里此刻的正文。用来判断是否需要重载，**不是**用来落盘的。 */
  getDraft: () => string
  /** 库里的正文与编辑器不一致时回调（主窗隐藏期间被贴纸改过）。 */
  onExternalChange: (content: string) => void
  /** 有未落盘修改时，重新获得焦点不能直接用库里的旧内容覆盖编辑器。 */
  isDirty?: () => boolean
  /** 隐藏时 flush 失败：调用方可以把草稿另存，避免随后的旧重试或解锁覆盖贴纸修改。 */
  onFlushFailure?: () => void | Promise<void>
}

/**
 * 绑定「主窗正在看哪条」的生命周期。无返回值，副作用全在内部。
 */
export function useActiveNoteSync({
  currentId,
  flush,
  getDraft,
  onExternalChange,
  isDirty,
  onFlushFailure,
}: ActiveNoteSyncOptions): void {
  // 事件回调里要用最新值，但不能把它们放进 effect 依赖 ——
  // 否则每次输入（getDraft 是新闭包）都会重挂一次监听。
  const idRef = useRef<string | null>(currentId)
  idRef.current = currentId
  const flushRef = useRef(flush)
  flushRef.current = flush
  const draftRef = useRef(getDraft)
  draftRef.current = getDraft
  const changeRef = useRef(onExternalChange)
  changeRef.current = onExternalChange
  const dirtyRef = useRef(isDirty ?? (() => false))
  dirtyRef.current = isDirty ?? (() => false)
  const flushFailRef = useRef(onFlushFailure)
  flushFailRef.current = onFlushFailure

  /* ---------- 切便笺 → 立刻声明 ---------- */
  useEffect(() => {
    void api.setActiveNote(currentId ?? null)
  }, [currentId])

  /* ---------- 主窗被藏 / 被重新叫出来 ---------- */
  useEffect(() => {
    let alive = true
    /**
     * 代际。异步流程回来时比对：不一致说明期间又发生了一次显隐，
     * 这一轮的结果必须丢弃。
     *
     * 没有它会出现这种错序：隐藏的 `await flush()` 还没回来，用户又把窗口
     * 叫了出来并声明「我在看这条」，随后那次 flush 才完成、把声明清成 null ——
     * 于是主窗明明开着这条，贴纸却以为没人看它、可以写，覆盖窗口又回来了。
     */
    let gen = 0

    /** 「我又在看这条了」：补读正文 + 重新声明。 */
    const reacquire = (my: number, id: string | null) => {
      void (async () => {
        if (!id) {
          if (alive && gen === my) void api.setActiveNote(null).catch(() => {})
          return
        }
        try {
          const note = await api.getNote(id)
          if (!alive || gen !== my) return
          // 只在内容真变了的时候才替换正文，否则会白白打掉光标位置
          if (note && note.content !== draftRef.current() && !dirtyRef.current()) {
            changeRef.current(note.content)
          }
        } catch {
          // 读失败就保持界面原样。此时清空或不动都可疑，不动至少不会
          // 丢掉用户看得见的字；后端那边的 readonly 声明照样会重新生效。
        }
        if (!alive || gen !== my) return
        void api.setActiveNote(id).catch(() => {})
      })()
    }

    // 「主窗藏了」只能由后端说（WebView2 隐藏时前端感知不到）。
    const unHidden = listen(EVENT_MAIN_HIDDEN, () => {
      if (!alive) return
      const my = ++gen
      void (async () => {
        // 先落盘，再放开写入权。顺序反了就是一个新的覆盖窗口。
        //
        // 落盘失败也必须继续解锁：`useAutosave.flush` 自己会重试并把任务
        // 放回队列（现在它以 `false` 报告失败，不再抛异常；这里的 catch 是
        // 给旧调用方/意外异常留的退路）。若因为一次失败就跳过解锁，那张贴纸
        // 会被永久锁死（后端虽有 2 秒兜底，但不该把正确性押在兜底上）。
        // 捕获而不外抛还有第二个理由：未处理的 rejection 会让整个测试进程
        // 变成「全绿 + 1 个 error」—— 那是最容易被忽略的失败形态。
        let flushed = false
        try {
          flushed = await flushRef.current()
        } catch {
          /* 落盘失败：仍要解锁，理由见上 */
        }
        if (!flushed) {
          // 失败时先把草稿另存（App 注入），否则 2 秒后的旧内容重试会覆盖
          // 已解锁贴纸刚写入的改动。另存失败也只是保持原行为（仍解锁）。
          try { await flushFailRef.current?.() } catch { /* 保持原行为 */ }
        }
        if (!alive || gen !== my) return
        void api.setActiveNote(null).catch(() => {})
      })()
    })

    /**
     * 「我又在前台了」用**焦点**判断，而不是配一个后端 shows 事件。
     *
     * 唤出主窗的路径太多：托盘左键、托盘菜单、全局热键、单实例二次启动、
     * Alt+Tab、点任务栏图标、程序从最小化还原。后端只能覆盖它自己处理的那几条 ——
     * 点任务栏图标这条根本不过 Rust，前端收不到任何事件，贴纸就会一直可写，
     * 而主窗正在编辑同一条：覆盖窗口又回来了。
     *
     * 焦点是这些路径的**共同终点**，且是窗口自己就知道的事。
     */
    const win = getCurrentWindow()
    const unFocus = win.onFocusChanged(({ payload: focused }) => {
      if (!alive || !focused) return
      const my = ++gen
      reacquire(my, idRef.current)
    })

    return () => {
      alive = false
      void unHidden.then((u) => u())
      void unFocus.then((u) => u())
    }
  }, [])
}
