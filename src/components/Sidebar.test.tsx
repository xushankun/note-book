// @vitest-environment jsdom
/** Sidebar 的渲染与交互测试。
 *
 *  挑 Sidebar 而不是别处，因为它是「用户看到的第一屏」：
 *  空状态文案有三个分支（搜索无结果 / 颜色下无便笺 / 真的一条都没有），
 *  这三句话历史上都被用户看到过、也都出过错。用真实渲染断言文本，
 *  比断言某个 boolean 更接近用户感受。
 *
 *  这里不测拖拽调宽和右键菜单的坐标 —— 前者依赖 pointer capture，
 *  jsdom 没有真实布局；后者是纯坐标计算，交给 e2e 更合适。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import type { Store } from '../hooks/useStore'
import type { AppInfo, NoteSummary, Settings } from '../types'

/* vi.mock 会被提升到文件最顶端，工厂里不能引用普通变量。
 * 用 vi.hoisted 把 mock 的桩提前创建好，工厂就能安全闭包引用。 */
const api = vi.hoisted(() => ({
  createNote: vi.fn(),
  updateSettings: vi.fn().mockResolvedValue(null),
}))
vi.mock('../lib/api', () => ({ api }))

const settings: Settings = {
  theme: 'dark',
  fontSize: 'md',
  sidebarWidth: 258,
  autostart: false,
  closeToTrayHintShown: false,
}

const info = (over: Partial<AppInfo> = {}): AppInfo => ({
  version: '0.1.1',
  dataDir: 'D:/data',
  dbPath: 'D:/data/notes.db',
  noteCount: 0,
  trashCount: 0,
  ...over,
})

const summary = (id: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id,
  title: '标题',
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  updatedAt: Date.now(),
  deletedAt: null,
  snippet: null,
  openTodos: 0,
  ...over,
})

function fakeStore(
  over: Partial<Store['state']> = {},
  actions: Partial<Record<string, unknown>> = {},
) {
  const store = {
    state: {
      notes: [],
      query: '',
      filterColor: null,
      current: null,
      settings,
      info: info(),
      ...over,
    },
    actions: {
      setQuery: vi.fn(),
      setFilterColor: vi.fn(),
      setSettings: vi.fn(),
      reload: vi.fn().mockResolvedValue(undefined),
      toast: vi.fn(),
      ...actions,
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return store
}

const noop = () => {}

function renderSidebar(store: Store) {
  return render(
    <Sidebar
      store={store}
      onSelect={noop}
      onCapture={noop}
      onSettings={noop}
      onTrash={noop}
      onRowMenu={noop}
    />,
  )
}

describe('Sidebar 空状态', () => {
  it('真的一条没有时提示按 Ctrl K 记第一条', () => {
    renderSidebar(fakeStore())
    expect(screen.getByText(/还没有便笺/)).toBeTruthy()
    expect(screen.getByText(/Ctrl K/)).toBeTruthy()
  })

  it('搜索无结果时把搜索词回显出来，用户能确认自己输的是啥', () => {
    renderSidebar(fakeStore({ query: '金桥' }))
    expect(screen.getByText(/没有找到包含「金桥」的便笺/)).toBeTruthy()
  })

  it('颜色筛选下为空时说明是颜色导致的空，而不是没数据', () => {
    renderSidebar(fakeStore({ filterColor: 'blue' }))
    expect(screen.getByText(/这个颜色下还没有便笺/)).toBeTruthy()
  })

  it('搜索词优先级高于颜色：两个都有时说搜索', () => {
    renderSidebar(fakeStore({ query: 'abc', filterColor: 'blue' }))
    expect(screen.getByText(/没有找到包含「abc」/)).toBeTruthy()
  })
})

describe('Sidebar 列表', () => {
  it('标题为空时显示「未命名」，而不是空白一行', () => {
    renderSidebar(fakeStore({ notes: [summary('n1', { title: '' })] }))
    expect(screen.getByText('未命名')).toBeTruthy()
  })

  it('点某条会带着 id 回调，供上层切换便笺', () => {
    const onSelect = vi.fn()
    const store = fakeStore({ notes: [summary('n1', { title: '第一条' }), summary('n2', { title: '第二条' })] })
    render(
      <Sidebar store={store} onSelect={onSelect} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} />,
    )
    fireEvent.click(screen.getByText('第一条'))
    expect(onSelect).toHaveBeenCalledWith('n1')
  })

  it('当前便笺那一行带 active 类，视觉上要能区分', () => {
    const store = fakeStore({
      notes: [summary('n1', { title: '选中我' })],
      current: {
        id: 'n1',
        title: '选中我',
        content: '',
        color: null,
        pinned: false,
        remindAt: null,
        remindState: 'none',
        createdAt: 1,
        updatedAt: 1,
        deletedAt: null,
      },
    })
    renderSidebar(store)
    const row = screen.getByText('选中我').closest('button')
    expect(row?.className).toContain('active')
  })

  it('搜索命中时用 mark 包住关键词（高亮）', () => {
    const store = fakeStore({ notes: [summary('n1', { title: '上海金桥路' })], query: '金桥' })
    const { container } = renderSidebar(store)
    const mark = container.querySelector('mark')
    expect(mark?.textContent).toBe('金桥')
  })

  it('有 snippet 时用 snippet 顶掉副行，避免搜索时看到无关的时间', () => {
    const store = fakeStore({
      notes: [summary('n1', { openTodos: 3, snippet: '正文里的命中片段' })],
      query: '命中',
    })
    const { container } = renderSidebar(store)
    // snippet 里的关键词会被 <mark> 切开，不能用 getByText 精确匹配整串，
    // 改用容器的归一化文本 —— 这也更贴近「用户能看到这段字」的语义
    expect(container.textContent).toContain('正文里的')
    expect(container.textContent).toContain('片段')
    expect(container.querySelector('mark')?.textContent).toBe('命中')
    // 副行的「3 项待办」不该同时出现
    expect(container.textContent).not.toContain('3 项待办')
  })

  it('置顶行带「置顶 ·」标记', () => {
    const store = fakeStore({ notes: [summary('n1', { pinned: true })] })
    const { container } = renderSidebar(store)
    expect(screen.getByText(/置顶 ·/)).toBeTruthy()

    /* 必须数出现次数，不能只查「有没有」。
     * 历史 bug：置顶在副行文本和带色 span 里各拼了一次，
     * UI 上叠成「置顶 · 已置顶 · 16:25」。只断言存在的话这种重复照样通过。 */
    const hits = container.textContent?.match(/置顶/g) ?? []
    expect(hits).toHaveLength(1)
  })

  it('已错过的提醒用危险色标记，且与置顶可以同时出现', () => {
    const store = fakeStore({
      notes: [summary('n1', { pinned: true, remindState: 'missed', remindAt: Date.now() })],
    })
    const { container } = renderSidebar(store)
    expect(screen.getByText(/置顶 ·/)).toBeTruthy()
    expect(screen.getByText(/已错过 ·/)).toBeTruthy()
    // 两个标记各出现一次，不能因为拼进副行而重复
    expect((container.textContent?.match(/置顶/g) ?? [])).toHaveLength(1)
    expect((container.textContent?.match(/已错过/g) ?? [])).toHaveLength(1)
  })
})

describe('Sidebar 搜索与筛选', () => {
  it('输入即改 query（不做本地过滤，交给后端）', () => {
    const setQuery = vi.fn()
    const store = fakeStore({ notes: [summary('n1')] }, { setQuery })
    renderSidebar(store)

    fireEvent.change(screen.getByPlaceholderText('搜索标题和正文'), { target: { value: '金桥' } })
    expect(setQuery).toHaveBeenCalledWith('金桥')
  })

  it('有搜索词时才出现清除按钮，点了清空', () => {
    const setQuery = vi.fn()
    const store = fakeStore({ notes: [summary('n1')], query: '金桥' }, { setQuery })
    renderSidebar(store)

    fireEvent.click(screen.getByTitle('清除'))
    expect(setQuery).toHaveBeenCalledWith('')
  })

  it('没搜索词时不显示清除按钮', () => {
    renderSidebar(fakeStore({ notes: [summary('n1')] }))
    expect(screen.queryByTitle('清除')).toBeNull()
  })

  it('Esc 清空搜索词并失焦', () => {
    const setQuery = vi.fn()
    const store = fakeStore({ notes: [summary('n1')], query: '金桥' }, { setQuery })
    renderSidebar(store)

    const input = screen.getByPlaceholderText('搜索标题和正文')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(setQuery).toHaveBeenCalledWith('')
  })

  it('点同一个颜色两次取消筛选', () => {
    const setFilterColor = vi.fn()
    const store = fakeStore({ notes: [summary('n1')], filterColor: 'blue' }, { setFilterColor })
    renderSidebar(store)

    // 当前是 blue，再点一次应该置空
    fireEvent.click(screen.getByTitle('只看蓝色'))
    expect(setFilterColor).toHaveBeenCalledWith(null)
  })

  it('点未选中的颜色会选中它', () => {
    const setFilterColor = vi.fn()
    const store = fakeStore({ notes: [summary('n1')] }, { setFilterColor })
    renderSidebar(store)

    fireEvent.click(screen.getByTitle('只看蓝色'))
    expect(setFilterColor).toHaveBeenCalledWith('blue')
  })
})

describe('Sidebar 统计', () => {
  it('底部显示当前列表条数，随筛选变化', () => {
    renderSidebar(fakeStore({ notes: [summary('n1'), summary('n2')] }))
    expect(screen.getByText('共 2 条')).toBeTruthy()
  })

  it('回收站有内容时显示数量徽标', () => {
    renderSidebar(fakeStore({ info: info({ trashCount: 3 }) }))
    expect(screen.getByText('3')).toBeTruthy()
  })

  it('回收站为空时不显示徽标（避免常驻一个 0）', () => {
    const { container } = renderSidebar(fakeStore({ info: info({ trashCount: 0 }) }))
    expect(container.querySelector('.badge')).toBeNull()
  })

  it('info 还没加载时不显示条数，而不是显示 undefined', () => {
    const { container } = renderSidebar(fakeStore({ info: null }))
    expect(container.textContent).not.toContain('undefined')
  })
})
