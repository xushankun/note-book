// @vitest-environment jsdom
/** 贴纸窗的状态与行为。
 *
 *  这些用例盯的是贴纸功能里**最容易出错**的地方，不是渲染细节：
 *  跨窗口事件该不该响应、只读态怎么切、写入者怎么忽略自己的回显。
 *  逻辑放在 hook 里正是为了能这样测 —— 入口文件 jsdom 跑不起来。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useStickerWindow } from './useStickerWindow'
import type { Note } from '../types'

const api = vi.hoisted(() => ({
  getNote: vi.fn(),
  stickerCanWrite: vi.fn(async () => true),
  stickerReady: vi.fn(async () => undefined),
  closeSticker: vi.fn(async () => undefined),
  toggleStickerTodo: vi.fn(),
  setStickerPinned: vi.fn(async () => undefined),
  showNoteInMain: vi.fn(async () => undefined),
  listStickers: vi.fn(async () => []),
}))
vi.mock('../lib/api', () => ({ api }))

/** 抓住每个事件的回调，用例里手动触发。 */
const handlers = vi.hoisted(() => new Map<string, (ev: unknown) => void>())
const unlisteners = vi.hoisted(() => [] as Array<() => void>)
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, cb: (ev: unknown) => void) => {
    handlers.set(name, cb)
    const un = vi.fn()
    unlisteners.push(un)
    return Promise.resolve(un)
  },
}))

const NOTE = {
  id: 'n1',
  title: '购物',
  content: '- [ ] 买牛奶\n- [x] 交周报',
  color: 'yellow',
  pinned: false,
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
} as unknown as Note

function fire(event: string, payload: unknown) {
  const h = handlers.get(event)
  if (!h) throw new Error(`没有监听 ${event}`)
  act(() => h({ payload }))
}

beforeEach(() => {
  handlers.clear()
  unlisteners.length = 0
  vi.clearAllMocks()
  api.getNote.mockResolvedValue(NOTE)
  api.stickerCanWrite.mockResolvedValue(true)
  api.listStickers.mockReset().mockResolvedValue([])
})

describe('useStickerWindow 载入', () => {
  it('读到便笺并显示窗口', async () => {
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note?.id).toBe('n1'))
    expect(api.stickerReady).toHaveBeenCalledWith('n1')
    expect(result.current.canWrite).toBe(true)
  })

  it('初始置顶图标来自数据库，不写死为已置顶', async () => {
    api.listStickers.mockResolvedValue([
      { noteId: 'n1', title: '购物', x: 1, y: 2, width: 260, height: 300, alwaysOnTop: false, deletedAt: null },
    ] as never)
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note?.id).toBe('n1'))
    expect(result.current.pinned).toBe(false)
  })

  it('便笺进了回收站就自己收窗（不留在桌面上显示已删内容）', async () => {
    api.getNote.mockResolvedValue({ ...NOTE, deletedAt: 99 })
    renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.closeSticker).toHaveBeenCalledWith('n1'))
  })

  it('便笺已经不在了也收窗', async () => {
    api.getNote.mockResolvedValue(null)
    renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.closeSticker).toHaveBeenCalledWith('n1'))
  })

  it('读取失败时给出错误文案，不是空白窗', async () => {
    api.getNote.mockRejectedValue(new Error('数据库打不开'))
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.error).toContain('数据库打不开'))
  })

  it('label 解析不出 id 时什么都不做（不崩）', async () => {
    const { result } = renderHook(() => useStickerWindow('main', null))
    await waitFor(() => expect(result.current.note).toBeNull())
    expect(api.getNote).not.toHaveBeenCalled()
    expect(api.stickerReady).not.toHaveBeenCalled()
  })
})

describe('useStickerWindow 跨窗口同步', () => {
  it('别处改了这条 → 重载', async () => {
    renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalledTimes(1))

    api.getNote.mockResolvedValue({ ...NOTE, content: '- [x] 买牛奶' })
    fire('note://changed', { noteId: 'n1', source: 'main' })
    await waitFor(() => expect(api.getNote).toHaveBeenCalledTimes(2))
  })

  it('自己写入的回显要忽略（否则滚动位置会被自己刷掉）', async () => {
    renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalledTimes(1))

    fire('note://changed', { noteId: 'n1', source: 'sticker-n1' })
    // 给一个 microtask 的机会，确认没有触发
    await act(async () => {})
    expect(api.getNote).toHaveBeenCalledTimes(1)
  })

  it('别的便笺变了不关我事', async () => {
    renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalledTimes(1))

    fire('note://changed', { noteId: 'n2', source: 'main' })
    await act(async () => {})
    expect(api.getNote).toHaveBeenCalledTimes(1)
  })

  it('主窗打开这条 → 立刻转只读', async () => {
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.canWrite).toBe(true))

    fire('note://active', { noteId: 'n1' })
    expect(result.current.canWrite).toBe(false)
  })

  it('主窗切走 → 恢复可写', async () => {
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.canWrite).toBe(true))

    fire('note://active', { noteId: 'n1' })
    expect(result.current.canWrite).toBe(false)

    fire('note://active', { noteId: 'n2' })
    expect(result.current.canWrite).toBe(true)
  })

  it('卸载时解绑监听，收窗后不再响应事件', async () => {
    const { unmount } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalled())
    unmount()
    await act(async () => {})
    expect(unlisteners).toHaveLength(2)
    for (const un of unlisteners) expect(un).toHaveBeenCalled()
  })
})

describe('useStickerWindow 写入', () => {
  it('勾掉一条待办后正文就地更新', async () => {
    api.toggleStickerTodo.mockResolvedValue({
      done: true,
      content: '- [x] 买牛奶\n- [x] 交周报',
    })
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note).not.toBeNull())

    act(() => result.current.onToggle(0, '买牛奶'))

    await waitFor(() =>
      expect(result.current.note?.content).toBe('- [x] 买牛奶\n- [x] 交周报'),
    )
    expect(api.toggleStickerTodo).toHaveBeenCalledWith('n1', 0, '买牛奶')
  })

  it('写入失败要说出来，并重新读一次（可能刚被别处改过）', async () => {
    api.toggleStickerTodo.mockRejectedValue('这条便笺正在主窗编辑，暂时只读')
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note).not.toBeNull())
    const before = api.getNote.mock.calls.length

    act(() => result.current.onToggle(0, '买牛奶'))

    await waitFor(() => expect(result.current.error).toContain('没切成功'))
    await waitFor(() => expect(api.getNote.mock.calls.length).toBeGreaterThan(before))
  })

  it('置顶是乐观更新：点一下立刻变，失败再回滚', async () => {
    api.setStickerPinned.mockRejectedValueOnce(new Error('没权限'))
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note).not.toBeNull())
    expect(result.current.pinned).toBe(true)

    act(() => result.current.onTogglePin())
    expect(result.current.pinned).toBe(false)
    expect(api.setStickerPinned).toHaveBeenCalledWith('n1', false)

    await waitFor(() => expect(result.current.pinned).toBe(true))
  })

  it('「在主窗打开」和「撕掉」分别打到对应命令', async () => {
    const { result } = renderHook(() => useStickerWindow('sticker-n1', 'n1'))
    await waitFor(() => expect(result.current.note).not.toBeNull())

    act(() => result.current.onOpenInMain())
    expect(api.showNoteInMain).toHaveBeenCalledWith('n1')

    act(() => result.current.onClose())
    expect(api.closeSticker).toHaveBeenCalledWith('n1')
  })
})
