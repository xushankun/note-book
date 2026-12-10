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
  const calls = { current: [] as unknown[], toasts: [] as unknown[][], reload: 0 }
  const store = {
    state: {},
    actions: {
      setCurrent: (n: unknown) => calls.current.push(n),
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
  it('改当前条的颜色会回读正文', async () => {
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1'))

    await act(() => result.current('n1', 'blue'))

    expect(setColor).toHaveBeenCalledWith('n1', 'blue')
    expect(calls.reload).toBe(1)
    expect(calls.current[0]).toEqual({ id: 'n1', color: 'blue' })
  })

  it('改别的条时不回读，只刷新列表', async () => {
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1'))

    await act(() => result.current('n2', 'green'))

    expect(getNote).not.toHaveBeenCalled()
    expect(calls.current.length).toBe(0)
    expect(calls.reload).toBe(1)
  })

  it('失败只提示，不把异常抛出去', async () => {
    setColor.mockRejectedValue(new Error('数据库锁不可用'))
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useNoteColor(store, 'n1'))

    await act(() => result.current('n1', null))

    expect(calls.toasts[0]?.[0]).toBe('设置颜色失败')
  })
})
