// @vitest-environment jsdom
/**
 * 拖放导入的 hook 测试。
 *
 * 重点不是「调用没调用 api」，而是三件事：
 *   1. enter / leave 的遮罩状态（漏收起会一直挂在窗口上）
 *   2. drop 之后遮罩必须先收起，再去导
 *   3. 分拣与提示文案（全跳过 / 部分跳过 / 全失败，三种结局不能都说"已导入"）
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useImportDrop } from './useImportDrop'
import type { Store } from './useStore'

const importFiles = vi.fn()
const getNote = vi.fn()

vi.mock('../lib/api', () => ({
  api: {
    importFiles: (...a: unknown[]) => importFiles(...a),
    getNote: (...a: unknown[]) => getNote(...a),
  },
}))

let emit: ((e: unknown) => void) | null = null
const stop = vi.fn()

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: (e: unknown) => void) => {
      emit = cb
      return stop
    },
  }),
}))

function fakeStore() {
  const toasts: unknown[][] = []
  const currents: unknown[] = []
  const store = {
    state: {},
    actions: {
      toast: (...a: unknown[]) => toasts.push(a),
      reload: vi.fn().mockResolvedValue(undefined),
      setCurrent: (n: unknown) => currents.push(n),
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts, currents }
}

/** 渲染并等拖放监听挂上 —— 监听是异步注册的，不等就会 emit 到空 */
async function renderDrop() {
  const { store, toasts, currents } = fakeStore()
  const { result, unmount } = renderHook(() => useImportDrop(store))
  await waitFor(() => expect(emit).not.toBeNull())
  return { result, toasts, currents, unmount }
}

beforeEach(() => {
  emit = null
  stop.mockReset()
  importFiles.mockReset()
  getNote.mockReset()
})

describe('useImportDrop', () => {
  it('拖进来亮遮罩，拖出去收起', async () => {
    const { result } = await renderDrop()

    act(() => emit!({ payload: { type: 'enter', paths: [] } }))
    expect(result.current).toBe(true)

    act(() => emit!({ payload: { type: 'leave', paths: [] } }))
    expect(result.current).toBe(false)
  })

  it('松手时先收遮罩，只把 txt/md 交给后端，并说明跳过了几个', async () => {
    importFiles.mockResolvedValue({
      imported: [{ id: 'n1', name: 'a.txt', title: 'a', chars: 3 }],
      errors: [],
    })
    getNote.mockResolvedValue({ id: 'n1', content: 'a' })
    const { result, toasts, currents } = await renderDrop()

    act(() =>
      emit!({ payload: { type: 'drop', paths: ['C:/a.txt', 'C:/b.png'] } }),
    )

    await waitFor(() => expect(importFiles).toHaveBeenCalledWith(['C:/a.txt']))
    expect(result.current).toBe(false)
    expect(toasts[0]?.[0]).toBe('已导入 1 条')
    expect(String(toasts[0]?.[1])).toContain('跳过 1 个非 txt/md 文件')
    // 导入后直接打开最后一条，不让用户再去列表里找
    expect(currents[0]).toEqual({ id: 'n1', content: 'a' })
  })

  it('全是非 txt/md 时一条都不交后端，直接说清原因', async () => {
    const { toasts } = await renderDrop()

    act(() => emit!({ payload: { type: 'drop', paths: ['C:/a.png', 'C:/b.exe'] } }))

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(importFiles).not.toHaveBeenCalled()
    expect(toasts[0]?.[0]).toBe('没有可导入的文件')
  })

  it('后端全失败时不能报「已导入」', async () => {
    importFiles.mockResolvedValue({ imported: [], errors: ['a.txt：解码失败'] })
    const { toasts } = await renderDrop()

    act(() => emit!({ payload: { type: 'drop', paths: ['C:/a.txt'] } }))

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(toasts[0]?.[0]).toBe('没有导入成功')
    expect(String(toasts[0]?.[1])).toContain('解码失败')
  })

  it('后端抛错时提示失败，不把异常漏到事件回调外', async () => {
    importFiles.mockRejectedValue(new Error('磁盘满了'))
    const { toasts } = await renderDrop()

    act(() => emit!({ payload: { type: 'drop', paths: ['C:/a.txt'] } }))

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(toasts[0]?.[0]).toBe('导入失败')
  })

  it('卸载时注销拖放监听', async () => {
    const { unmount } = await renderDrop()
    unmount()
    expect(stop).toHaveBeenCalled()
  })
})
