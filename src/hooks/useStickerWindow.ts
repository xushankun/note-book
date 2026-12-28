/** 贴纸窗的全部状态与行为。
 *
 *  从 sticker.tsx 抽出来是为了**可测**：入口文件（main.tsx / sticker.tsx）
 *  只负责挂载，不在覆盖率统计里；而这里装的是这个功能里最容易出错的部分 ——
 *  跨窗口事件要不要响应、只读态怎么切换、写入者怎么忽略自己的回显。
 *  留在入口文件里等于这些逻辑一条断言都覆盖不到。
 */

import { listen } from '@tauri-apps/api/event'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { EVENT_ACTIVE_CHANGED, EVENT_NOTE_CHANGED } from '../types'
import type { ColorKey, Note } from '../types'

export interface StickerState {
  note: Note | null
  canWrite: boolean
  pinned: boolean
  error: string | null
  onToggle: (lineIndex: number, lineText: string) => void
  onTogglePin: () => void
  onOpenInMain: () => void
  onClose: () => void
}

export function useStickerWindow(
  label: string,
  noteId: string | null,
  /** 外观是否已就位。窗口要等它和正文都好了才显示。 */
  readyGate = true,
): StickerState {
  const [note, setNote] = useState<Note | null>(null)
  const [canWrite, setCanWrite] = useState(false)
  const [pinned, setPinned] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // 卸载后不再 setState：贴纸窗被撕掉时事件监听可能还在飞
  const alive = useRef(true)

  const reload = useCallback(async () => {
    if (!noteId) return
    try {
      const [n, writable, stickers] = await Promise.all([
        api.getNote(noteId),
        api.stickerCanWrite(noteId),
        api.listStickers(),
      ])
      if (!alive.current) return
      // 便笺被彻底删掉了：这张贴纸没有存在的意义。
      // 走命令而不是自己 close()：close 会进入「用户主动撕掉」的分支，
      // 那个分支会删记录，语义不对。
      if (!n || n.deletedAt) {
        await api.closeSticker(noteId)
        return
      }
      setNote(n)
      setCanWrite(writable)
      // 初始置顶图标要读回库里的真实状态；之前写死 true，重启后取消过置顶的贴纸
      // 会显示成「已置顶」，第一次点击却没有反应。
      const row = stickers.find((x) => x.noteId === noteId)
      setPinned(row ? row.alwaysOnTop : true)
      setError(null)
    } catch (e) {
      if (!alive.current) return
      setError(String(e))
    }
  }, [noteId])

  useEffect(() => {
    alive.current = true
    void reload()
    return () => {
      alive.current = false
    }
  }, [reload, noteId])

  /* 首次渲染完再显示窗口（建窗时 visible:false，防白屏）。
   *
   * 触发条件有三个，缺一个都会露出一次不该看见的中间态：
   *   1. 正文已到手    —— 否则先显示一个空的贴纸，内容再跳进来
   *   2. 外观已到手    —— 否则先按系统偏好画一帧，再刷成设置里的主题
   *   3. readyGate     —— 由入口决定（见 sticker.tsx）
   * 后端另有 2.5 秒强制显示兜底，所以这里等太久也不会让窗口消失。 */
  useEffect(() => {
    if (!noteId || !readyGate || !note) return
    void api.stickerReady(noteId)
  }, [noteId, readyGate, note])

  useEffect(() => {
    const uns: Array<() => void> = []
    let live = true

    // 别处改了这条正文 → 重载。
    // **必须比对 source**：写入者自己也会收到这条事件，不比对就会把自己
    // 刚做的改动再刷一遍，滚动位置跳掉。
    void listen<{ noteId: string; source: string }>(EVENT_NOTE_CHANGED, (ev) => {
      if (!live) return
      if (ev.payload.noteId !== noteId) return
      if (ev.payload.source === label) return
      void reload()
    }).then((u) => uns.push(u))

    // 主窗切换「正在看哪条」→ 重新判断只读态。
    // 这里直接按载荷算，不再查一次后端：事件本身就是最新事实。
    void listen<{ noteId: string | null }>(EVENT_ACTIVE_CHANGED, (ev) => {
      if (!live) return
      if (!noteId) return
      setCanWrite(ev.payload.noteId !== noteId)
    }).then((u) => uns.push(u))

    return () => {
      live = false
      for (const u of uns) u()
    }
  }, [noteId, label, reload])

  const onToggle = useCallback(
    (lineIndex: number, lineText: string) => {
      if (!noteId) return
      void (async () => {
        try {
          const r = await api.toggleStickerTodo(noteId, lineIndex, lineText)
          if (!alive.current) return
          setNote((prev) => (prev ? { ...prev, content: r.content } : prev))
        } catch {
          // 常见原因：主窗刚好打开这条（自动转只读），或这一行已经变了。
          // 先重新读一次，让界面回到**实际**状态（用户最需要看到的是真相），
          // 然后再给提示。
          //
          // 顺序不能反：reload 成功会把 error 清空，如果先 setError 再 reload，
          // 那句话只存在一帧，用户根本看不到。
          if (!alive.current) return
          await reload()
          if (!alive.current) return
          setError('这条待办没切成功，可能刚被别处改过')
        }
      })()
    },
    [noteId, reload],
  )

  const onTogglePin = useCallback(() => {
    if (!noteId) return
    // 乐观更新：点一下就该立刻看到图钉换状态，等 IPC 回来才动会顿一下
    setPinned((prev) => {
      const next = !prev
      void api.setStickerPinned(noteId, next).catch(() => {
        // 失败回滚，别让按钮显示的和实际不一致
        if (alive.current) setPinned(prev)
      })
      return next
    })
  }, [noteId])

  const onOpenInMain = useCallback(() => {
    if (noteId) void api.showNoteInMain(noteId)
  }, [noteId])

  const onClose = useCallback(() => {
    if (noteId) void api.closeSticker(noteId)
  }, [noteId])

  return {
    note,
    canWrite,
    pinned,
    error,
    onToggle,
    onTogglePin,
    onOpenInMain,
    onClose,
  }
}

/** 颜色字段透传。抽出来是为了让入口文件不掺类型转换。 */
export function stickerColor(note: Note | null): ColorKey | null {
  return (note?.color ?? null) as ColorKey | null
}
