// @vitest-environment jsdom
/** 主窗「正在看哪条」的声明。
 *
 *  这些用例盯的是**顺序**和**竞态**，不是调用次数：
 *  隐藏时必须先落盘再放开写入权（反了就是新的覆盖窗口）；
 *  隐藏→显示来回切时，迟到的异步结果不能把状态写反。
 *
 *  背景：真实 WebView2 在 hide() 之后不触发 visibilitychange，
 *  所以「藏起来了」只能由后端发事件。这里的用例就是这个约定的另一半。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useActiveNoteSync } from './useActiveNoteSync'

const api = vi.hoisted(() => ({
  setActiveNote: vi.fn(async () => undefined),
  getNote: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

/** 抓住每个事件的回调，用例里手动触发。
 *
 *  hoisted 里的代码会被提到 import 之前，所以**不能写任何 TS 语法**
 *  （类型断言、泛型参数都会让 esbuild 报 "Expected ) but found ("）。
 *  类型在外层用 as 补回来 —— 这里留下的是"搬不进去"的类型注解。 */
type EvHandler = (ev: { payload?: unknown }) => void
const handlers = vi.hoisted(() => new Map()) as Map<string, EvHandler>
const unlisteners = vi.hoisted(() => []) as Array<ReturnType<typeof vi.fn>>
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, cb: EvHandler) => {
    handlers.set(name, cb)
    const un = vi.fn()
    unlisteners.push(un)
    return Promise.resolve(un)
  },
}))

/** 焦点回调：主窗「重新在前台」靠它，而不是后端事件。
 *
 *  唤出主窗的路径太多（托盘、热键、Alt+Tab、点任务栏图标），
 *  后端只能覆盖自己处理的几条；焦点是所有路径的共同终点。 */
type FocusHandler = (e: { payload: boolean }) => void
const focus = vi.hoisted(() => ({ cb: null, un: null })) as {
  cb: FocusHandler | null
  un: ReturnType<typeof vi.fn> | null
}

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onFocusChanged: (cb: FocusHandler) => {
      focus.cb = cb
      focus.un = vi.fn()
      return Promise.resolve(focus.un)
    },
  }),
}))

function fireFocus(focused: boolean) {
  const cb = focus.cb
  if (!cb) throw new Error('没有注册焦点回调')
  act(() => cb({ payload: focused }))
}

function fire(event: string, payload: unknown = undefined) {
  const h = handlers.get(event)
  if (!h) throw new Error(`没有监听 ${event}`)
  act(() => h({ payload }))
}

/** 把 flush 做成手动控制的 Promise，用来制造「隐藏还在落盘时又显示」的竞态。 */
function deferred() {
  let resolve!: (saved: boolean) => void
  const promise = new Promise<boolean>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const opts = (over: Partial<Parameters<typeof useActiveNoteSync>[0]> = {}) => ({
  currentId: 'n1',
  flush: vi.fn(async () => true),
  getDraft: () => '- [ ] 买牛奶',
  onExternalChange: vi.fn(),
  ...over,
})

beforeEach(() => {
  handlers.clear()
  unlisteners.length = 0
  focus.cb = null
  focus.un = null
  vi.clearAllMocks()
  api.setActiveNote.mockResolvedValue(undefined)
  api.getNote.mockResolvedValue({ id: 'n1', content: '- [ ] 买牛奶' })
})

describe('useActiveNoteSync 声明', () => {
  it('挂载时按 currentId 声明一次', async () => {
    renderHook(() => useActiveNoteSync(opts()))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
  })

  it('没选中任何一条时声明 null', async () => {
    renderHook(() => useActiveNoteSync(opts({ currentId: null })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
  })

  it('切到另一条会重新声明', async () => {
    const { rerender } = renderHook((p) => useActiveNoteSync(p), {
      initialProps: opts(),
    })
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))

    rerender(opts({ currentId: 'n2' }))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n2'))
  })
})

describe('useActiveNoteSync 主窗隐藏', () => {
  it('隐藏时先落盘、再放开写入权（顺序不能反）', async () => {
    const calls: string[] = []
    const flush = vi.fn(async () => {
      calls.push('flush')
      return true
    })
    // mockImplementation 的形参类型必须与 vi.fn 的推断一致（这里是无参签名），
    // 所以用 unknown 接住再转窄 —— 断言的是运行时收到的值，不是类型。
    api.setActiveNote.mockImplementation(async (id?: unknown) => {
      calls.push(`active:${String(id)}`)
    })

    renderHook(() => useActiveNoteSync(opts({ flush })))
    await waitFor(() => expect(calls).toContain('active:n1'))
    calls.length = 0

    fire('app://main-hidden')
    await waitFor(() => expect(calls).toContain('active:null'))

    // 关键断言：flush 必须排在 active:null 前面。
    // 反过来就是「先解锁、后落盘」—— 贴纸勾一下就会被主窗的迟到保存盖掉。
    expect(calls).toEqual(['flush', 'active:null'])
  })

  it('flush 返回 false（重试耗尽）也要解锁（宁可放开，不能锁死）', async () => {
    const flush = vi.fn(async () => false)
    renderHook(() => useActiveNoteSync(opts({ flush })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()

    fire('app://main-hidden')

    // 关键：异常不能把解锁一起吞掉。锁死的贴纸比一次读不到的便笺难受得多。
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
    expect(flush).toHaveBeenCalled()
  })

  it('flush 失败时先请求另存草稿，再解锁', async () => {
    const fail = vi.fn(async () => {})
    const flush = vi.fn(async () => false)
    renderHook(() => useActiveNoteSync(opts({ flush, onFlushFailure: fail })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()
    fire('app://main-hidden')
    await waitFor(() => expect(fail).toHaveBeenCalled())
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
  })

  it('flush 抛异常（旧调用方/意外）也照样解锁，不能让贴纸锁死', async () => {
    const flush = vi.fn(async () => {
      throw new Error('写盘失败')
    })
    renderHook(() => useActiveNoteSync(opts({ flush })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()

    fire('app://main-hidden')

    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
    expect(flush).toHaveBeenCalled()
  })

  it('落盘期间又显示：迟到的解锁不能把声明清掉', async () => {
    const gate = deferred()
    const flush = vi.fn(() => gate.promise)

    renderHook(() => useActiveNoteSync(opts({ flush })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()

    // 隐藏：卡在 flush 里，还没解锁
    fire('app://main-hidden')

    // 用户马上又把窗口叫回来
    fireFocus(true)
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()

    // 现在那次迟到的 flush 才结束 —— 它必须**放弃**解锁
    await act(async () => {
      gate.resolve(true)
      await gate.promise
    })

    expect(api.setActiveNote).not.toHaveBeenCalledWith(null)
  })
})

describe('useActiveNoteSync 主窗重新显示', () => {
  it('正文在隐藏期间被改过 → 用库里的内容覆盖编辑器', async () => {
    api.getNote.mockResolvedValue({ id: 'n1', content: '- [x] 买牛奶' })
    const onExternalChange = vi.fn()
    renderHook(() => useActiveNoteSync(opts({ onExternalChange })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))

    fireFocus(true)

    await waitFor(() =>
      expect(onExternalChange).toHaveBeenCalledWith('- [x] 买牛奶'),
    )
    // 覆盖之后要重新声明「我又在看这条」
    await waitFor(() => expect(api.setActiveNote).toHaveBeenLastCalledWith('n1'))
  })

  it('有未落盘修改时，回焦不能用库里的旧内容覆盖草稿', async () => {
    api.getNote.mockResolvedValue({ id: 'n1', content: '- [ ] 买牛奶（库里）' })
    const onExternalChange = vi.fn()
    renderHook(() => useActiveNoteSync(opts({ onExternalChange, isDirty: () => true })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))

    fireFocus(true)
    await waitFor(() => expect(api.setActiveNote).toHaveBeenLastCalledWith('n1'))
    expect(onExternalChange).not.toHaveBeenCalled()
  })

  it('正文没变就不动编辑器（保住光标）', async () => {
    const onExternalChange = vi.fn()
    renderHook(() => useActiveNoteSync(opts({ onExternalChange })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))

    fireFocus(true)
    await act(async () => {})
    expect(onExternalChange).not.toHaveBeenCalled()
    expect(api.setActiveNote).toHaveBeenLastCalledWith('n1')
  })

  it('没选中任何一条时显示，声明为 null 而不是发一个空 id', async () => {
    renderHook(() => useActiveNoteSync(opts({ currentId: null })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
    api.setActiveNote.mockClear()

    fireFocus(true)
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith(null))
    // 不该去读一条不存在的便笺
    expect(api.getNote).not.toHaveBeenCalled()
  })

  it('读便笺失败时不清空编辑器，但仍重新声明', async () => {
    api.getNote.mockRejectedValue(new Error('库锁住了'))
    const onExternalChange = vi.fn()
    renderHook(() => useActiveNoteSync(opts({ onExternalChange })))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))

    fireFocus(true)
    await waitFor(() => expect(api.setActiveNote).toHaveBeenLastCalledWith('n1'))
    // 读失败时不动正文：清空比不动更糟
    expect(onExternalChange).not.toHaveBeenCalled()
  })
})

describe('useActiveNoteSync 卸载', () => {
  it('卸载时解绑事件与焦点两个监听', async () => {
    const { unmount } = renderHook(() => useActiveNoteSync(opts()))
    await waitFor(() => expect(handlers.size).toBe(1))
    unmount()
    await act(async () => {})
    expect(unlisteners).toHaveLength(1)
    for (const un of unlisteners) expect(un).toHaveBeenCalled()
    expect(focus.un).toHaveBeenCalled()
  })

  it('卸载后获得焦点不再调用后端', async () => {
    const { unmount } = renderHook(() => useActiveNoteSync(opts()))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalled())
    const cb = focus.cb!
    unmount()
    api.setActiveNote.mockClear()
    api.getNote.mockClear()

    act(() => cb({ payload: true }))
    await act(async () => {})
    expect(api.getNote).not.toHaveBeenCalled()
  })
  it('失焦不做任何事（只有重新获得焦点才需要重新声明）', async () => {
    renderHook(() => useActiveNoteSync(opts()))
    await waitFor(() => expect(api.setActiveNote).toHaveBeenCalledWith('n1'))
    api.setActiveNote.mockClear()

    fireFocus(false)
    await act(async () => {})
    // 失焦不代表窗口藏了 —— 用户可能只是去点别的程序，
    // 主窗还好好地摆在屏幕上。此时若解锁，覆盖窗口就回来了。
    expect(api.setActiveNote).not.toHaveBeenCalled()
  })
})
