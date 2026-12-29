// @vitest-environment jsdom
/**
 * 右键改色的测试。
 *
 * 关键点：改的如果是当前正在编辑的那条，必须回读正文 —— 否则工具栏的
 * 颜色点与正文区的色带会停在旧值上，用户会以为「点了没反应」。
 */

import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteColor } from './useNoteColor'
import type { Store } from './useStore'

const setColor = vi.fn()
const getNote = vi.fn()

vi.mock('../lib/api', () => ({
  api: {
    setColor: (...a: unknown[]) => setColor(...a),
    getNote: (...a: unknown[]) => getNote(...a),
  },
}))

function fakeStore() {
  const calls = { current: [] as unknown[], patches: [] as unknown[], toasts: [] as unknown[][], reload: 0 }
  const store = {
    state: {},
    actions: {
      setCurrent: (n: unknown) => calls.current.push(n),
      patchCurrent: (p: unknown) => calls.patches.push(p),
      toast: (...a: unknown[]) => calls.toasts.push(a),
      reload: async () => {
        calls.reload += 1
      },
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, calls }
}

beforeEach(() => {
  setColor.mockReset().mockResolvedValue(undefined)
  getNote.mockReset().mockResolvedValue({ id: 'n1', color: 'blue' })
})

describe('useNoteColor', () => {
  it('改当前条的颜色先 flush 再 setColor，只 patch color 而不回读正文', async () => {
    const order: string[] = []
    const flush = vi.fn(async () => {
      order.push('flush')
      return true
    })
    setColor.mockImplementation(async () => {
      order.push('setColor')
    })
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1', flush))

    await act(() => result.current('n1', 'blue'))

    expect(order).toEqual(['flush', 'setColor'])
    expect(setColor).toHaveBeenCalledWith('n1', 'blue')
    expect(calls.reload).toBe(1)
    expect(calls.patches[0]).toEqual({ color: 'blue' })
    expect(getNote).not.toHaveBeenCalled()
    expect(calls.current.length).toBe(0)
  })

  it('改别的条时不 flush、不 patch，只刷新列表', async () => {
    const flush = vi.fn().mockResolvedValue(true)
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1', flush))

    await act(() => result.current('n2', 'green'))

    expect(flush).not.toHaveBeenCalled()
    expect(getNote).not.toHaveBeenCalled()
    expect(calls.current.length).toBe(0)
    expect(calls.patches.length).toBe(0)
    expect(calls.reload).toBe(1)
  })

  it('当前条改色前 flush 失败：toast 并中止，不改色也不刷新', async () => {
    const flush = vi.fn().mockResolvedValue(false)
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1', flush))

    await act(() => result.current('n1', 'blue'))

    expect(flush).toHaveBeenCalled()
    expect(setColor).not.toHaveBeenCalled()
    expect(calls.reload).toBe(0)
    expect(calls.patches.length).toBe(0)
    expect(calls.toasts[0]?.[0]).toBe('改色已取消')
  })

  it('失败只提示，不把异常抛出去', async () => {
    setColor.mockRejectedValue(new Error('数据库锁不可用'))
    const flush = vi.fn().mockResolvedValue(true)
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1', flush))

    await act(() => result.current('n1', null))

    expect(calls.toasts[0]?.[0]).toBe('设置颜色失败')
    expect(calls.patches.length).toBe(0)
  })
})
