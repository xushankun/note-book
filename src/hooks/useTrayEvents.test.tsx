// @vitest-environment jsdom
/**
 * 托盘事件的测试。
 *
 * 这里唯一真正重要的不变量是**顺序**：退出请求必须 flush 成功之后才 exitApp。
 * 反过来写（先退再落盘）不会报错，只会静默丢最后几百毫秒的输入 ——
 * 所以用调用序列断言，而不是各断言一次"调用过"。
 *
 * 还要盯住「flush 说没存下」时的行为：真实 useAutosave.flush 失败时不再抛异常，
 * 而是返回 false。若托盘还只靠 catch 来取消退出，就会把没落盘的内容一起带走。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutosave } from './useAutosave'
import { useTrayEvents } from './useTrayEvents'
import type { Store } from './useStore'

const exitApp = vi.fn()
const saveNote = vi.fn()
vi.mock('../lib/api', () => ({
  api: {
    exitApp: () => exitApp(),
    saveNote: (...a: unknown[]) => saveNote(...a),
  },
}))

const show = vi.fn()
const setFocus = vi.fn()
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: () => show(), setFocus: () => setFocus() }),
}))

type Handler = () => void
const handlers = new Map<string, Handler>()
const stops: Array<() => void> = []
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, cb: Handler) => {
    handlers.set(name, cb)
    const stop = vi.fn()
    stops.push(stop)
    return stop
  },
}))

function fakeStore() {
  const toasts: unknown[][] = []
  const store = {
    state: {},
    actions: {
      toast: (...a: unknown[]) => toasts.push(a),
      saveState: vi.fn(),
      patchCurrent: vi.fn(),
      reload: vi.fn(async () => {}),
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts }
}

async function setup(
  flush: () => Promise<boolean>,
  onCapture: () => void,
  isDirty: () => boolean = () => false,
) {
  const { store, toasts } = fakeStore()
  const utils = renderHook(() => useTrayEvents(store, { flush, isDirty }, onCapture))
  await waitFor(() => expect(handlers.has('tray://quit-requested')).toBe(true))
  return { ...utils, toasts }
}

async function fireQuit() {
  await act(async () => {
    handlers.get('tray://quit-requested')!()
  })
}

beforeEach(() => {
  handlers.clear()
  stops.length = 0
  exitApp.mockReset().mockResolvedValue(undefined)
  saveNote.mockReset().mockResolvedValue(true)
  show.mockReset().mockResolvedValue(undefined)
  setFocus.mockReset().mockResolvedValue(undefined)
})

describe('useTrayEvents', () => {
  it('退出请求：先落盘，再退出', async () => {
    const seq: string[] = []
    const flush = vi.fn(async () => {
      seq.push('flush')
      return true
    })
    exitApp.mockImplementation(async () => {
      seq.push('exit')
    })
    await setup(flush, () => {})

    await fireQuit()

    await waitFor(() => expect(seq).toEqual(['flush', 'exit']))
  })

  it('flush 返回 false（保存失败重试耗尽）时不退出，把窗口叫回前台并提示', async () => {
    // 真实 useAutosave.flush 失败时返回值是 false、不抛异常 —— 这里模拟它的真实契约。
    const flush = vi.fn(async () => false)
    const { toasts } = await setup(flush, () => {})

    await fireQuit()

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(exitApp).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalled()
    expect(setFocus).toHaveBeenCalled()
    expect(toasts[0]?.[0]).toContain('已取消退出')
  })

  it('flush 说成功但 isDirty() 仍为 true 时也不退出', async () => {
    const flush = vi.fn(async () => true)
    const { toasts } = await setup(flush, () => {}, () => true)

    await fireQuit()

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(exitApp).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalled()
    expect(toasts[0]?.[0]).toContain('已取消退出')
  })

  it('落盘抛异常时也不退出（保留原有 catch 路径），把窗口叫回前台并提示', async () => {
    const flush = vi.fn(async () => {
      throw new Error('磁盘满了')
    })
    const { toasts } = await setup(flush, () => {})

    await fireQuit()

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(exitApp).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalled()
    expect(setFocus).toHaveBeenCalled()
    expect(toasts[0]?.[0]).toBe('内容还没写进磁盘，已取消退出')
    expect(toasts[0]?.[1]).toContain('磁盘满了')
  })

  it('真实 useAutosave：重试耗尽后托盘退出被拦下，内容仍在 pending 里', async () => {
    // 不 mock useAutosave：走真实「onChange → 保存重试 → flush 返回 false」，
    // 证明托盘拦的是真实 hook 的失败，而不是只测了一个手写 false。
    saveNote.mockRejectedValue(new Error('磁盘满'))
    const { store, toasts } = fakeStore()
    const { result } = renderHook(() => {
      const autosave = useAutosave(store, 'n1')
      useTrayEvents(store, autosave, () => {})
      return autosave
    })
    await waitFor(() => expect(handlers.has('tray://quit-requested')).toBe(true))

    act(() => result.current.onChange('还没写进磁盘的字'))
    await fireQuit()

    // 3 次尝试 + 两次退避共约 900ms（真实计时器）
    await waitFor(() => expect(toasts.length).toBe(1), { timeout: 3000 })
    expect(exitApp).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalled()
    expect(setFocus).toHaveBeenCalled()
    expect(toasts[0]?.[0]).toContain('已取消退出')
    expect(result.current.isDirty()).toBe(true)

    // 恢复后能把这批内容落盘并清掉 dirty（也给卸载后的自动重试用例收尾）
    saveNote.mockResolvedValue(true)
    await act(async () => {
      expect(await result.current.flush()).toBe(true)
    })
    expect(result.current.isDirty()).toBe(false)
    expect(saveNote).toHaveBeenLastCalledWith('n1', '还没写进磁盘的字')
  })

  it('卸载之后事件不再触发回调', async () => {
    const onCapture = vi.fn()
    const { unmount } = await setup(async () => true, onCapture)
    unmount()

    act(() => handlers.get('tray://capture')!())

    expect(onCapture).not.toHaveBeenCalled()
  })

  it('「记一条」事件打开快速记录浮层', async () => {
    const onCapture = vi.fn()
    await setup(async () => true, onCapture)

    act(() => handlers.get('tray://capture')!())

    expect(onCapture).toHaveBeenCalled()
  })
})
