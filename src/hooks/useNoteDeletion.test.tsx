// @vitest-environment jsdom
/**
 * 删除与撤销的测试。
 *
 * 两条不变量出错都不会报错，只会悄悄丢内容：
 *   1. 删除前必须 flush（否则历史版本里缺最后几秒）
 *   2. 删掉当前条后必须自己挑下一条（否则编辑区停在一个不存在的 id 上）
 * 所以这里断言的是顺序与"切到谁"，不是"调用没调用"。
 */

import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteDeletion } from './useNoteDeletion'
import type { Store } from './useStore'

const deleteNote = vi.fn()
const restoreNote = vi.fn()
const getNote = vi.fn()
const appInfo = vi.fn()

vi.mock('../lib/api', () => ({
  api: {
    deleteNote: (...a: unknown[]) => deleteNote(...a),
    restoreNote: (...a: unknown[]) => restoreNote(...a),
    getNote: (...a: unknown[]) => getNote(...a),
    appInfo: () => appInfo(),
  },
}))

const row = (id: string) => ({ id, title: id })

function fakeStore(state: Record<string, unknown>) {
  const calls = {
    undo: [] as unknown[],
    current: [] as unknown[],
    info: 0,
    toasts: [] as unknown[][],
    reload: 0,
  }
  const store = {
    state,
    actions: {
      setUndo: (u: unknown) => calls.undo.push(u),
      setCurrent: (n: unknown) => calls.current.push(n),
      setInfo: () => (calls.info += 1),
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
  deleteNote.mockReset().mockResolvedValue(undefined)
  restoreNote.mockReset().mockResolvedValue(undefined)
  getNote.mockReset().mockResolvedValue({ id: 'n2', content: '第二条' })
  appInfo.mockReset().mockResolvedValue({ noteCount: 1, trashCount: 1 })
})

describe('useNoteDeletion', () => {
  it('删除前先落盘，再删', async () => {
    const seq: string[] = []
    const flush = async () => {
      seq.push('flush')
      return true
    }
    deleteNote.mockImplementation(async () => {
      seq.push('delete')
    })
    const { store } = fakeStore({ notes: [row('n1'), row('n2')], undo: null })
    const { result } = renderHook(() => useNoteDeletion(store, flush, 'n2', async () => {}))

    await act(() => result.current.doDelete('n1', '第一条'))

    expect(seq).toEqual(['flush', 'delete'])
  })

  it('删掉正在看的那条时，自动切到下一条', async () => {
    const { store, calls } = fakeStore({ notes: [row('n1'), row('n2')], undo: null })
    const { result } = renderHook(() => useNoteDeletion(store, async () => true, 'n1', async () => {}))

    await act(() => result.current.doDelete('n1', '第一条'))

    expect(getNote).toHaveBeenCalledWith('n2')
    expect(calls.current[0]).toEqual({ id: 'n2', content: '第二条' })
    expect(calls.undo[0]).toEqual({ id: 'n1', title: '第一条' })
  })

  it('删掉最后一条时清空编辑区，而不是留着旧 id', async () => {
    const { store, calls } = fakeStore({ notes: [row('n1')], undo: null })
    const { result } = renderHook(() => useNoteDeletion(store, async () => true, 'n1', async () => {}))

    await act(() => result.current.doDelete('n1', '唯一一条'))

    expect(calls.current[0]).toBeNull()
    expect(getNote).not.toHaveBeenCalled()
  })

  it('删除失败只提示，不把异常抛给调用方', async () => {
    deleteNote.mockRejectedValue(new Error('文件被锁'))
    const { store, calls } = fakeStore({ notes: [row('n1')], undo: null })
    const { result } = renderHook(() => useNoteDeletion(store, async () => true, 'n1', async () => {}))

    await act(() => result.current.doDelete('n1', '第一条'))

    expect(calls.toasts[0]?.[0]).toBe('删除失败')
  })

  it('flush 返回 false 时中止删除，不把没落盘的内容送进回收站', async () => {
    const { store, calls } = fakeStore({ notes: [row('n1'), row('n2')], undo: null })
    const flush = vi.fn(async () => false)
    const { result } = renderHook(() => useNoteDeletion(store, flush, 'n2', async () => {}))

    await act(() => result.current.doDelete('n1', '第一条'))

    expect(flush).toHaveBeenCalled()
    expect(deleteNote).not.toHaveBeenCalled()
    expect(calls.undo).toHaveLength(0)
    expect(calls.reload).toBe(0)
    expect(String(calls.toasts[0]?.[0])).toContain('删除已取消')
  })

  it('flush 抛异常时也不继续删除（旧语义），走删除失败提示', async () => {
    const { store, calls } = fakeStore({ notes: [row('n1')], undo: null })
    const flush = vi.fn(async () => {
      throw new Error('磁盘已满')
    })
    const { result } = renderHook(() => useNoteDeletion(store, flush, 'n1', async () => {}))

    await act(() => result.current.doDelete('n1', '第一条'))

    expect(deleteNote).not.toHaveBeenCalled()
    expect(calls.toasts[0]?.[0]).toBe('删除失败')
  })

  it('撤销会恢复、刷新并重新选中那一条', async () => {
    const select = vi.fn().mockResolvedValue(undefined)
    const { store, calls } = fakeStore({ notes: [], undo: { id: 'n1', title: '第一条' } })
    const { result } = renderHook(() => useNoteDeletion(store, async () => true, null, select))

    await act(() => result.current.undoDelete())

    expect(restoreNote).toHaveBeenCalledWith('n1')
    expect(select).toHaveBeenCalledWith('n1')
    expect(calls.undo[0]).toBeNull()
    expect(calls.toasts[0]?.[0]).toBe('已恢复')
  })

  it('没有可撤销的东西时什么都不做', async () => {
    const { store } = fakeStore({ notes: [], undo: null })
    const { result } = renderHook(() => useNoteDeletion(store, async () => true, null, async () => {}))

    await act(() => result.current.undoDelete())

    expect(restoreNote).not.toHaveBeenCalled()
  })
})
