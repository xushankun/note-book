// @vitest-environment jsdom
/** useStore 的 hook 主体（首启、重载、主题、字号、自动关闭）。
 *
 *  为什么跟 useStore.test.ts 分开：那个文件测 reducer（纯函数，node 环境跑得飞快），
 *  这里要真渲染 hook —— 涉及 useEffect、document、window.matchMedia、定时器，
 *  必须是 jsdom。混在一起会让 reducer 测试也被 jsdom 拖慢 3 秒。
 *
 *  这里最值钱的一条是「重载丢弃过期响应」：快速输入时先后发出两个请求，
 *  如果慢的那个后到还覆盖了列表，用户会看到列表闪回旧结果 —— 这种 bug
 *  在真实使用里几乎必然出现，而且很难复现。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INITIAL, useStore } from './useStore'
import type { AppInfo, Note, NoteSummary, Settings } from '../types'

const api = vi.hoisted(() => ({
  getSettings: vi.fn(),
  appInfo: vi.fn(),
  listNotes: vi.fn(),
  getNote: vi.fn(),
  listFonts: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const settings = (over: Partial<Settings> = {}): Settings => ({
  theme: 'system',
  fontSize: 'md',
  fontFamily: 'system',
  sidebarWidth: 258,
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
  firstRunTipShown: false,
  usageStatsEnabled: true,
  ...over,
})

const info = (): AppInfo => ({
  version: '0.1.1',
  dataDir: 'D:/data',
  dbPath: 'D:/data/notes.db',
  noteCount: 1,
  trashCount: 0,
})

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  title: `标题 ${id}`,
  content: `正文 ${id}`,
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

const summary = (id: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id,
  title: `标题 ${id}`,
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  updatedAt: 1,
  deletedAt: null,
  snippet: null,
  openTodos: 0,
  ...over,
})

beforeEach(() => {
  api.getSettings.mockReset().mockResolvedValue(settings())
  api.appInfo.mockReset().mockResolvedValue(info())
  api.listNotes.mockReset().mockResolvedValue([])
  api.getNote.mockReset().mockImplementation((id: string) => Promise.resolve(note(id)))
  // 默认没有自导入字体。测字体相关的用例自己 set 返回值。
  api.listFonts.mockReset().mockResolvedValue([])

  // matchMedia：默认浅色，允许测试改
  window.matchMedia = ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia

  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.size
  document.documentElement.style.removeProperty('--sidebar-w')
})

afterEach(() => {
  vi.useRealTimers()
})

/** 把首启那一串 Promise 跑完。 */
async function boot() {
  const utils = renderHook(() => useStore())
  await act(async () => {
    await Promise.resolve()
  })
  await waitFor(() => expect(utils.result.current.state.loading).toBe(false))
  return utils
}

describe('useStore 首启', () => {
  it('启动后取设置、信息、列表，并选中第一条的完整正文', async () => {
    api.listNotes.mockResolvedValue([summary('n1'), summary('n2')])

    const { result } = await boot()

    expect(api.getSettings).toHaveBeenCalled()
    expect(api.appInfo).toHaveBeenCalled()
    // 首屏必须拿到正文，否则右侧空白
    expect(api.getNote).toHaveBeenCalledWith('n1')
    expect(result.current.state.current?.content).toBe('正文 n1')
    expect(result.current.state.notes).toHaveLength(2)
    expect(result.current.state.loading).toBe(false)
    expect(result.current.state.fatal).toBeNull()
  })

  it('列表为空时不请求正文（省一次 IPC，也避免 null 处理）', async () => {
    api.listNotes.mockResolvedValue([])
    const { result } = await boot()

    expect(api.getNote).not.toHaveBeenCalled()
    expect(result.current.state.current).toBeNull()
  })

  it('启动失败时进入 fatal 而不是白屏', async () => {
    api.getSettings.mockRejectedValue(new Error('数据库打不开'))
    const { result } = await boot()

    expect(result.current.state.fatal).toContain('数据库打不开')
    expect(result.current.state.loading).toBe(false)
  })

  it('首启完成后会再触发一次列表重载（query/filter 的 effect）', async () => {
    api.listNotes.mockResolvedValue([summary('n1')])
    await boot()

    // 一次来自首启，一次来自 loading 变为 false 后的 reload effect
    await waitFor(() => expect(api.listNotes.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it('卸载后迟到的列表响应不再触发后续动作（避免卸载后 setState）', async () => {
    /* 让 getSettings/appInfo 立刻完成、listNotes 挂住 —— 这样代码能真正走到
     * boot 里的 `if (!alive) return`，而不是卡在前面的 await。
     *
     * 可观察的结果：列表里有一条便笺，若 alive 检查失效，首启后续会再调
     * getNote 去载入正文。所以断言「卸载后没有 getNote 调用」。 */
    let releaseList: (v: NoteSummary[]) => void = () => {}
    api.getSettings.mockResolvedValue(settings())
    api.appInfo.mockResolvedValue(info())
    api.listNotes.mockImplementation(() => new Promise<NoteSummary[]>((r) => (releaseList = r)))

    const { unmount } = renderHook(() => useStore())
    // 让 getSettings / appInfo 完成，此时停在 listNotes 上
    await act(async () => {
      await Promise.resolve()
    })

    unmount()
    await act(async () => {
      releaseList([summary('late')])
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.getNote).not.toHaveBeenCalled()
  })
})

describe('useStore 列表重载与过期响应', () => {
  it('「只看有提醒」在客户端过滤，已触发与已错过也算', async () => {
    api.listNotes.mockResolvedValue([
      summary('n1', { remindAt: 111, remindState: 'pending' }),
      summary('n2'),
      summary('n3', { remindAt: 222, remindState: 'fired' }),
      summary('n4', { remindAt: 333, remindState: 'missed' }),
    ])
    const { result } = await boot()
    await waitFor(() => expect(result.current.state.notes.length).toBe(4))

    act(() => result.current.actions.setOnlyRemind(true))
    await waitFor(() =>
      expect(result.current.state.notes.map((n) => n.id)).toEqual(['n1', 'n3', 'n4']),
    )
    // 过滤在前端做：后端查询参数不能因为这次点击而变化
    expect(api.listNotes).toHaveBeenLastCalledWith('', null, false)

    act(() => result.current.actions.setOnlyRemind(false))
    await waitFor(() => expect(result.current.state.notes.length).toBe(4))
  })


  it('快速连续改搜索词时，慢的旧响应不能覆盖新结果', async () => {
    vi.useFakeTimers()
    // 首启给空列表，避免干扰
    api.listNotes.mockResolvedValue([])

    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // 让「a」这个查询故意慢 1 秒返回旧数据
    api.listNotes.mockImplementation((q: string) => {
      if (q === 'a') {
        return new Promise<NoteSummary[]>((r) => setTimeout(() => r([summary('old')]), 1000))
      }
      return Promise.resolve([summary('new')])
    })

    // 搜索输入有 140ms 防抖：推进时间要越过它，否则查询根本没发出去。
    // 这条测的是「迟到的旧响应必须被丢弃」，与防抖是两件事。
    act(() => result.current.actions.setQuery('a'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    // 还没等 a 回来就改成「ab」
    act(() => result.current.actions.setQuery('ab'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    // 新查询先回来
    expect(result.current.state.notes.map((n) => n.id)).toEqual(['new'])

    // 再让旧的慢响应到达 —— 必须被丢弃
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200)
    })
    expect(result.current.state.notes.map((n) => n.id)).toEqual(['new'])
    expect(result.current.state.query).toBe('ab')
  })

  it('列表加载失败时报 toast，而不是清空列表', async () => {
    api.listNotes.mockResolvedValue([summary('n1')])
    const { result } = await boot()
    const before = result.current.state.notes

    api.listNotes.mockRejectedValue(new Error('查询超时'))
    act(() => result.current.actions.setQuery('x'))
    await waitFor(() => expect(result.current.state.toast).not.toBeNull())

    expect(result.current.state.toast?.title).toBe('列表加载失败')
    // 失败不能把已有列表清空 —— 用户会以为数据没了
    expect(result.current.state.notes).toEqual(before)
  })

  it('fatal 状态下不再发起列表请求', async () => {
    api.getSettings.mockRejectedValue(new Error('boom'))
    const { result } = await boot()
    const calls = api.listNotes.mock.calls.length

    act(() => result.current.actions.setQuery('whatever'))
    // 越过防抖窗口：fatal 状态下即使定时器到点也不该发请求
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220))
    })
    expect(api.listNotes.mock.calls.length).toBe(calls)
  })

  it('连续输入只发一次请求（防抖），且带上最后一次的词', async () => {
    // 固定行为而不是"等得够久"：几千条时每次查询都要 200ms+，
    // 每敲一个字打一次会让输入明显发卡。这条钉住「只发最后一次」。
    vi.useFakeTimers()
    api.listNotes.mockResolvedValue([])
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    api.listNotes.mockClear()

    act(() => result.current.actions.setQuery('金'))
    act(() => result.current.actions.setQuery('金桥'))
    act(() => result.current.actions.setQuery('金桥路'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    expect(api.listNotes).toHaveBeenCalledTimes(1)
    expect(api.listNotes).toHaveBeenLastCalledWith('金桥路', null, false)
  })

  it('清空搜索立即生效，不等防抖', async () => {
    // 清空是「我要看全部」，多等 140ms 没有意义
    vi.useFakeTimers()
    api.listNotes.mockResolvedValue([])
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    act(() => result.current.actions.setQuery('金桥'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    api.listNotes.mockClear()

    act(() => result.current.actions.setQuery(''))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.listNotes).toHaveBeenCalledTimes(1)
    expect(api.listNotes).toHaveBeenLastCalledWith('', null, false)
  })

  it('reload 可手动调用（删除/恢复后刷新用）', async () => {
    const { result } = await boot()
    api.listNotes.mockClear()
    api.listNotes.mockResolvedValue([summary('fresh')])

    await act(async () => {
      await result.current.actions.reload()
    })
    expect(api.listNotes).toHaveBeenCalled()
    expect(result.current.state.notes.map((n) => n.id)).toEqual(['fresh'])
  })

  it('reload 会把当前 query 与颜色筛选带上', async () => {
    const { result } = await boot()
    api.listNotes.mockClear()

    act(() => {
      result.current.actions.setQuery('金桥')
      result.current.actions.setFilterColor('blue')
    })
    // 防抖 140ms
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220))
    })

    expect(api.listNotes).toHaveBeenLastCalledWith('金桥', 'blue', false)
  })
})

describe('useStore 主题', () => {
  it('dark 设置写到 html[data-theme]', async () => {
    api.getSettings.mockResolvedValue(settings({ theme: 'dark' }))
    await boot()
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('light 设置写到 html[data-theme]', async () => {
    api.getSettings.mockResolvedValue(settings({ theme: 'light' }))
    await boot()
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('system 跟随系统：系统浅色时 theme=light', async () => {
    window.matchMedia = ((q: string) => ({
      matches: false, // 系统浅色
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    api.getSettings.mockResolvedValue(settings({ theme: 'system' }))
    await boot()
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('system 且系统深色时 theme=dark', async () => {
    window.matchMedia = ((q: string) => ({
      matches: true, // prefers-color-scheme: dark
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    api.getSettings.mockResolvedValue(settings({ theme: 'system' }))
    await boot()
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('system 模式会监听系统主题变化，并在卸载时解除', async () => {
    const add = vi.fn()
    const remove = vi.fn()
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addEventListener: add,
      removeEventListener: remove,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    api.getSettings.mockResolvedValue(settings({ theme: 'system' }))
    const { unmount } = await boot()

    // 不监听的话，用户在系统里切了深色，应用不会跟着变
    expect(add).toHaveBeenCalledWith('change', expect.any(Function))
    unmount()
    expect(remove).toHaveBeenCalledWith('change', expect.any(Function))
  })

  it('固定主题时最终不监听系统变化（省一次订阅）', async () => {
    const add = vi.fn()
    const remove = vi.fn()
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addEventListener: add,
      removeEventListener: remove,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    api.getSettings.mockResolvedValue(settings({ theme: 'dark' }))
    await boot()

    /* 注意不能断言 add 从未被调用。首启时 settings 还是 INITIAL 的 'system'，
     * effect 先按 system 订阅了一次，读到 'dark' 后立刻解除 —— 净效果是没订阅。
     * 这里断言的是净效果：注册与解除次数相等。
     * （首启那一瞬的订阅无害：即使系统主题此刻变了，下一个 effect 也会覆盖。） */
    expect(add.mock.calls.length).toBe(remove.mock.calls.length)
  })

  it('系统主题变化时会重新应用', async () => {
    let handler: (() => void) | null = null
    let dark = false
    window.matchMedia = ((q: string) => ({
      get matches() {
        return dark
      },
      media: q,
      onchange: null,
      addEventListener: (_: string, cb: () => void) => {
        handler = cb
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    api.getSettings.mockResolvedValue(settings({ theme: 'system' }))
    await boot()
    expect(document.documentElement.dataset.theme).toBe('light')

    // 用户在系统设置里切成深色
    dark = true
    await act(async () => {
      handler?.()
    })
    expect(document.documentElement.dataset.theme).toBe('dark')
  })
})

describe('useStore 字号与侧栏宽', () => {
  it('字号写到 html[data-size]', async () => {
    api.getSettings.mockResolvedValue(settings({ fontSize: 'lg' }))
    await boot()
    expect(document.documentElement.dataset.size).toBe('lg')
  })

  it('侧栏宽写到 CSS 变量 --sidebar-w（拖拽调宽靠它）', async () => {
    api.getSettings.mockResolvedValue(settings({ sidebarWidth: 320 }))
    await boot()
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('320px')
  })

  it('改字号立刻生效，不必重启', async () => {
    const { result } = await boot()
    act(() => result.current.actions.setSettings(settings({ fontSize: 'sm' })))
    await waitFor(() => expect(document.documentElement.dataset.size).toBe('sm'))
  })
})

describe('useStore 自动关闭', () => {
  it('toast 3.4 秒后自动消失', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => result.current.actions.toast('已复制'))
    expect(result.current.state.toast?.title).toBe('已复制')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3300)
    })
    // 还没到时间
    expect(result.current.state.toast).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(result.current.state.toast).toBeNull()
  })

  it('连续两个 toast 只保留最后一个，且计时重新开始', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => result.current.actions.toast('第一条'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    act(() => result.current.actions.toast('第二条'))
    expect(result.current.state.toast?.title).toBe('第二条')

    // 再过 2 秒：按第一条的计时该消失了，但第二条的计时还没到
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(result.current.state.toast?.title).toBe('第二条')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600)
    })
    expect(result.current.state.toast).toBeNull()
  })

  it('撤销条 6 秒后自动消失', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => result.current.actions.setUndo({ id: 'n1', title: '删掉的' }))
    expect(result.current.state.undo?.id).toBe('n1')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5900)
    })
    expect(result.current.state.undo).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(result.current.state.undo).toBeNull()
  })

  it('手动关 toast 会清掉定时器（不会误关后来的 toast）', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useStore())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => result.current.actions.toast('一'))
    act(() => result.current.actions.closeToast())
    expect(result.current.state.toast).toBeNull()

    // 立刻来新的
    act(() => result.current.actions.toast('二'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    // 1000ms 后「二」还在，说明没被「一」的旧定时器误杀
    expect(result.current.state.toast?.title).toBe('二')
  })
})

describe('useStore actions', () => {
  it('每个 action 都落到对应字段', async () => {
    const { result } = await boot()

    act(() => {
      result.current.actions.setQuery('q')
      result.current.actions.setFilterColor('none')
    })
    expect(result.current.state.query).toBe('q')
    expect(result.current.state.filterColor).toBe('none')

    act(() => result.current.actions.setSwitching(true))
    expect(result.current.state.switching).toBe(true)
    expect(result.current.state.loading).toBe(false)

    act(() => result.current.actions.setSettings(settings({ theme: 'light' })))
    expect(result.current.state.settings.theme).toBe('light')

    act(() => result.current.actions.setInfo({ ...info(), noteCount: 9 }))
    expect(result.current.state.info?.noteCount).toBe(9)

    act(() => result.current.actions.setTrash([summary('t1')]))
    expect(result.current.state.trash).toHaveLength(1)
    // 回收站不影响主列表
    expect(result.current.state.notes).toHaveLength(0)

    act(() => result.current.actions.setNotes([summary('x')]))
    expect(result.current.state.notes.map((n) => n.id)).toEqual(['x'])

    act(() => result.current.actions.setCurrent(note('y')))
    expect(result.current.state.current?.id).toBe('y')

    act(() => result.current.actions.patchCurrent({ content: '改过' }))
    expect(result.current.state.current?.content).toBe('改过')

    act(() => result.current.actions.saveState('fail', '磁盘满'))
    expect(result.current.state.saveState).toBe('fail')
    expect(result.current.state.saveError).toBe('磁盘满')

    act(() => result.current.actions.setFatal('起不来'))
    expect(result.current.state.fatal).toBe('起不来')
  })

  it('初始状态与 INITIAL 一致（订阅前不会闪现脏值）', () => {
    api.getSettings.mockReturnValue(new Promise<Settings>(() => {}))
    const { result } = renderHook(() => useStore())
    expect(result.current.state.loading).toBe(INITIAL.loading)
    expect(result.current.state.query).toBe(INITIAL.query)
    expect(result.current.state.fatal).toBe(INITIAL.fatal)
  })
})
