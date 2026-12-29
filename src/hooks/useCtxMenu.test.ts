// @vitest-environment jsdom
/**
 * 右键菜单的六个动作。
 *
 * 这些断言在抽成 hook 之前**做不到**：每个动作都是一段内联的
 * `void (async () => { … })()`，只能靠渲染整个 App、点对位置、再看副作用 —
 * 覆盖成本高到没人愿意为"失败分支"再写一遍。
 */

import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useCtxMenu } from './useCtxMenu'
import type { Store } from './useStore'
import type { Note, NoteSummary, Settings } from '../types'

const api = vi.hoisted(() => ({
  togglePin: vi.fn(),
  getNote: vi.fn(),
  exportNoteTxt: vi.fn(),
  openSticker: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const settings: Settings = {
  theme: 'system',
  fontSize: 'md',
  fontFamily: 'system',
  sidebarWidth: 258,
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
}

const summary = (id: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id,
  title: '标题',
  color: null,
  pinned: false,
  updatedAt: 1,
  deletedAt: null,
  snippet: null,
  openTodos: 0,
  ...over,
})

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  title: '标题',
  content: '正文',
  color: null,
  pinned: false,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

function fakeStore(over: Partial<Store['state']> = {}) {
  const actions = {
    reload: vi.fn().mockResolvedValue(undefined),
    setCurrent: vi.fn(),
    patchCurrent: vi.fn(),
    toast: vi.fn(),
  }
  const store = {
    state: { notes: [], current: null, settings, ...over },
    actions,
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, actions }
}

function setup(over: {
  store?: Store
  currentId?: string | null
  flush?: () => Promise<boolean>
  saveAs?: (o: unknown) => Promise<string | null | undefined>
} = {}) {
  const { store, actions } = fakeStore()
  const flush = over.flush ?? vi.fn().mockResolvedValue(true)
  const deps = {
    store: over.store ?? store,
    currentId: over.currentId ?? null,
    flush,
    onEnterSelection: vi.fn(),
    onRequestDelete: vi.fn(),
    close: vi.fn(),
    saveAs: over.saveAs ?? vi.fn().mockResolvedValue(undefined),
  }
  const { result } = renderHook(() => useCtxMenu(deps))
  const items = result.current({ id: 'n1', x: 0, y: 0 })
  const byKey = (k: string) => items.find((i) => i.key === k)!
  return { items, byKey, deps, actions, flush }
}

beforeEach(() => {
  api.togglePin.mockReset().mockResolvedValue(true)
  api.getNote.mockReset().mockResolvedValue(note('n1'))
  api.exportNoteTxt.mockReset().mockResolvedValue(undefined)
  api.openSticker.mockReset().mockResolvedValue(undefined)
})

describe('useCtxMenu 菜单结构', () => {
  it('六项且顺序稳定（顺序变了用户会点错）', () => {
    const { items } = setup()
    expect(items.map((i) => i.key)).toEqual(['multi', 'pin', 'copy', 'txt', 'sticker', 'del'])
  })

  it('「删除」是危险项且带 Del 提示', () => {
    const { byKey } = setup()
    const del = byKey('del')
    expect(del.danger).toBe(true)
    expect(del.hint).toBe('Del')
  })

  it('未置顶时是「置顶」，已置顶时是「取消置顶」', () => {
    const { store } = fakeStore({ notes: [summary('n1', { pinned: false })] })
    const a = setup({ store })
    expect(a.byKey('pin').label).toBe('置顶')

    const { store: store2 } = fakeStore({ notes: [summary('n1', { pinned: true })] })
    const b = setup({ store: store2 })
    expect(b.byKey('pin').label).toBe('取消置顶')
  })
})

describe('useCtxMenu 多选', () => {
  it('进入选择模式并先选中这条，同时关掉菜单', () => {
    const { byKey, deps } = setup()
    byKey('multi').onClick()
    expect(deps.onEnterSelection).toHaveBeenCalledWith('n1')
    expect(deps.close).toHaveBeenCalled()
  })
})

describe('useCtxMenu 置顶', () => {
  it('调命令并刷新列表', async () => {
    const { byKey, actions, flush } = setup()
    byKey('pin').onClick()
    await vi.waitFor(() => expect(api.togglePin).toHaveBeenCalledWith('n1'))
    await vi.waitFor(() => expect(actions.reload).toHaveBeenCalled())
    // 不是当前条：没有脏草稿可冲，不该打扰当前条的落盘队列
    expect(flush).not.toHaveBeenCalled()
  })

  it('置顶的正是当前便笺时只 patch pinned，不回读正文覆盖脏草稿', async () => {
    const { byKey, actions } = setup({ currentId: 'n1' })
    byKey('pin').onClick()
    await vi.waitFor(() => expect(actions.patchCurrent).toHaveBeenCalledWith({ pinned: true }))
    expect(api.getNote).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('置顶当前便笺前先 flush，且 flush 先于 togglePin', async () => {
    const order: string[] = []
    const flush = vi.fn(async () => {
      order.push('flush')
      return true
    })
    api.togglePin.mockImplementation(async () => {
      order.push('pin')
      return true
    })
    const { byKey } = setup({ currentId: 'n1', flush })
    byKey('pin').onClick()
    await vi.waitFor(() => expect(api.togglePin).toHaveBeenCalledWith('n1'))
    expect(order).toEqual(['flush', 'pin'])
  })

  it('置顶当前便笺前 flush 失败：toast 并中止，不改库也不刷新', async () => {
    const { byKey, actions, flush } = setup({
      currentId: 'n1',
      flush: vi.fn().mockResolvedValue(false),
    })
    byKey('pin').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('置顶已取消', expect.any(String)),
    )
    expect(flush).toHaveBeenCalled()
    expect(api.togglePin).not.toHaveBeenCalled()
    expect(actions.reload).not.toHaveBeenCalled()
    expect(actions.patchCurrent).not.toHaveBeenCalled()
  })

  it('置顶的不是当前便笺时不碰编辑区', async () => {
    const { byKey, actions } = setup({ currentId: 'other' })
    byKey('pin').onClick()
    await vi.waitFor(() => expect(api.togglePin).toHaveBeenCalled())
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('失败时如实报错，不吞掉原因', async () => {
    api.togglePin.mockRejectedValue(new Error('locked'))
    const { byKey, actions } = setup()
    byKey('pin').onClick()
    await vi.waitFor(() => expect(actions.toast).toHaveBeenCalledWith('操作失败', 'Error: locked'))
  })
})

describe('useCtxMenu 复制正文', () => {
  it('写入剪贴板并提示', async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true })
    const { byKey, actions } = setup()
    byKey('copy').onClick()
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('正文'))
    expect(actions.toast).toHaveBeenCalledWith('已复制')
  })

  it('取不到便笺时不做任何事（不写空字符串到剪贴板）', async () => {
    const write = vi.fn()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true })
    api.getNote.mockResolvedValue(null)
    const { byKey } = setup()
    byKey('copy').onClick()
    await vi.waitFor(() => expect(api.getNote).toHaveBeenCalled())
    expect(write).not.toHaveBeenCalled()
  })

  it('复制当前条前先 flush，读库拿到落盘后的最新正文', async () => {
    const order: string[] = []
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true })
    const flush = vi.fn(async () => {
      order.push('flush')
      return true
    })
    api.getNote.mockImplementation(async () => {
      order.push('get')
      return note('n1', { content: '落盘后的最新正文' })
    })
    const { byKey } = setup({ currentId: 'n1', flush })
    byKey('copy').onClick()
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('落盘后的最新正文'))
    expect(order).toEqual(['flush', 'get'])
  })

  it('复制当前条前 flush 失败：toast 并中止，不读旧库也不写剪贴板', async () => {
    const write = vi.fn()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true })
    api.getNote.mockResolvedValue(note('n1', { content: '旧正文' }))
    const { byKey, actions } = setup({
      currentId: 'n1',
      flush: vi.fn().mockResolvedValue(false),
    })
    byKey('copy').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('复制已取消', expect.any(String)),
    )
    expect(api.getNote).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })
})

describe('useCtxMenu 另存为 TXT', () => {
  it('默认文件名取标题', async () => {
    api.getNote.mockResolvedValue(note('n1', { title: '周会记录' }))
    const saveAs = vi.fn().mockResolvedValue('D:/out/周会记录.txt')
    const { byKey } = setup({ saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: '周会记录.txt' }),
      ),
    )
  })

  it('标题里的非法字符替换成下划线（否则 Windows 存不了）', async () => {
    api.getNote.mockResolvedValue(note('n1', { title: 'a/b:c*d?e"f<g>h|i' }))
    const saveAs = vi.fn().mockResolvedValue(undefined)
    const { byKey } = setup({ saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: 'a_b_c_d_e_f_g_h_i.txt' }),
      ),
    )
  })

  it('标题为空时用「未命名」', async () => {
    api.getNote.mockResolvedValue(note('n1', { title: '   ' }))
    const saveAs = vi.fn().mockResolvedValue(undefined)
    const { byKey } = setup({ saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '未命名.txt' })),
    )
  })

  it('用户在对话框里取消 → 不导出、不提示', async () => {
    const saveAs = vi.fn().mockResolvedValue(null)
    const { byKey, actions } = setup({ saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() => expect(saveAs).toHaveBeenCalled())
    expect(api.exportNoteTxt).not.toHaveBeenCalled()
    expect(actions.toast).not.toHaveBeenCalled()
  })

  it('导出失败要报错', async () => {
    api.exportNoteTxt.mockRejectedValue(new Error('disk full'))
    const saveAs = vi.fn().mockResolvedValue('D:/out/a.txt')
    const { byKey, actions } = setup({ saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('保存失败', 'Error: disk full'),
    )
  })

  it('当前条另存为 TXT 前先 flush，导出的是落盘后的最新内容', async () => {
    const order: string[] = []
    const flush = vi.fn(async () => {
      order.push('flush')
      return true
    })
    api.getNote.mockImplementation(async () => {
      order.push('get')
      return note('n1', { title: '周会记录', content: '最新正文' })
    })
    api.exportNoteTxt.mockImplementation(async () => {
      order.push('export')
    })
    const saveAs = vi.fn(async () => {
      order.push('dialog')
      return 'D:/out/周会记录.txt'
    })
    const { byKey } = setup({ currentId: 'n1', flush, saveAs })
    byKey('txt').onClick()
    await vi.waitFor(() => expect(api.exportNoteTxt).toHaveBeenCalled())
    expect(order).toEqual(['flush', 'get', 'dialog', 'export'])
  })

  it('当前条另存为 TXT 时 flush 失败：toast 并中止，不读旧文也不弹保存框', async () => {
    const saveAs = vi.fn().mockResolvedValue('D:/out/a.txt')
    const { byKey, actions } = setup({
      currentId: 'n1',
      flush: vi.fn().mockResolvedValue(false),
      saveAs,
    })
    byKey('txt').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('保存已取消', expect.any(String)),
    )
    expect(api.getNote).not.toHaveBeenCalled()
    expect(saveAs).not.toHaveBeenCalled()
    expect(api.exportNoteTxt).not.toHaveBeenCalled()
  })
})

describe('useCtxMenu 贴到桌面', () => {
  it('调 openSticker', async () => {
    const { byKey } = setup()
    byKey('sticker').onClick()
    await vi.waitFor(() => expect(api.openSticker).toHaveBeenCalledWith('n1'))
  })

  it('失败时展示后端给的原因（上限已满 / 在回收站），不吞成「操作失败」', async () => {
    api.openSticker.mockRejectedValue(new Error('最多同时贴 8 个'))
    const { byKey, actions } = setup()
    byKey('sticker').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('贴到桌面失败', 'Error: 最多同时贴 8 个'),
    )
  })

  it('当前条贴到桌面时 flush 失败：toast 并中止，不打开贴纸', async () => {
    const { byKey, actions } = setup({
      currentId: 'n1',
      flush: vi.fn().mockResolvedValue(false),
    })
    byKey('sticker').onClick()
    await vi.waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('贴到桌面已取消', expect.any(String)),
    )
    expect(api.openSticker).not.toHaveBeenCalled()
  })
})

describe('useCtxMenu 删除', () => {
  it('把 id 与标题交给 App 弹确认框（菜单自己不删）', () => {
    const { store } = fakeStore({ notes: [summary('n1', { title: '买牛奶' })] })
    const { byKey, deps } = setup({ store })
    byKey('del').onClick()
    expect(deps.onRequestDelete).toHaveBeenCalledWith('n1', '买牛奶')
  })

  it('标题为空时给「未命名」，避免确认框出现一个空白书名号', () => {
    const { store } = fakeStore({ notes: [summary('n1', { title: '' })] })
    const { byKey, deps } = setup({ store })
    byKey('del').onClick()
    expect(deps.onRequestDelete).toHaveBeenCalledWith('n1', '未命名')
  })
})
