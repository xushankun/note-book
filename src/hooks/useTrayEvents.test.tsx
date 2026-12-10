// @vitest-environment jsdom
/**
 * 托盘事件的测试。
 *
 * 这里唯一真正重要的不变量是**顺序**：退出请求必须 flush 成功之后才 exitApp。
 * 反过来写（先退再落盘）不会报错，只会静默丢最后几百毫秒的输入 ——
 * 所以用调用序列断言，而不是各断言一次"调用过"。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useTrayEvents } from './useTrayEvents'
import type { Store } from './useStore'

const exitApp = vi.fn()
vi.mock('../lib/api', () => ({ api: { exitApp: () => exitApp() } }))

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
    actions: { toast: (...a: unknown[]) => toasts.push(a) },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts }
}

async function setup(flush: () => Promise<void>, onCapture: () => void) {
  const { store, toasts } = fakeStore()
  const utils = renderHook(() => useTrayEvents(store, flush, onCapture))
  await waitFor(() => expect(handlers.has('tray://quit-requested')).toBe(true))
  return { ...utils, toasts }
}

beforeEach(() => {
  handlers.clear()
  stops.length = 0
  exitApp.mockReset().mockResolvedValue(undefined)
  show.mockReset().mockResolvedValue(undefined)
  setFocus.mockReset().mockResolvedValue(undefined)
})

describe('useTrayEvents', () => {
  it('退出请求：先落盘，再退出', async () => {
    const seq: string[] = []
    const flush = vi.fn(async () => {
      seq.push('flush')
    })
    exitApp.mockImplementation(async () => {
      seq.push('exit')
    })
    await setup(flush, () => {})

    await act(async () => {
      handlers.get('tray://quit-requested')!()
    })

    await waitFor(() => expect(seq).toEqual(['flush', 'exit']))
  })

  it('落盘失败时不退出，把窗口叫回前台并提示', async () => {
    const flush = vi.fn(async () => {
      throw new Error('磁盘满了')
    })
    const { toasts } = await setup(flush, () => {})

    await act(async () => {
      handlers.get('tray://quit-requested')!()
    })

    await waitFor(() => expect(toasts.length).toBe(1))
    expect(exitApp).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalled()
    expect(setFocus).toHaveBeenCalled()
    expect(toasts[0]?.[0]).toBe('内容还没写进磁盘，已取消退出')
  })

  it('卸载之后事件不再触发回调', async () => {
    const onCapture = vi.fn()
    const { unmount } = await setup(async () => {}, onCapture)
    unmount()

    act(() => handlers.get('tray://capture')!())

    expect(onCapture).not.toHaveBeenCalled()
  })

  it('「记一条」事件打开快速记录浮层', async () => {
    const onCapture = vi.fn()
    await setup(async () => {}, onCapture)

    act(() => handlers.get('tray://capture')!())

    expect(onCapture).toHaveBeenCalled()
  })
})
