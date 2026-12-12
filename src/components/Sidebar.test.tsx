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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar, type SidebarControl } from './Sidebar'
import { ESTIMATED_ROW_H } from '../lib/listWindow'
import type { Store } from '../hooks/useStore'
import type { Selection } from '../hooks/useSelection'
import type { AppInfo, ColorKey, NoteSummary, Settings } from '../types'

/* vi.mock 会被提升到文件最顶端，工厂里不能引用普通变量。
 * 用 vi.hoisted 把 mock 的桩提前创建好，工厂就能安全闭包引用。 */
const api = vi.hoisted(() => ({
  createNote: vi.fn(),
  updateSettings: vi.fn().mockResolvedValue(null),
  reorderNotes: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../lib/api', () => ({ api }))

const settings: Settings = {
  theme: 'dark',
  fontSize: 'md',
  fontFamily: 'system',
  sidebarWidth: 258,
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
  firstRunTipShown: false,
  usageStatsEnabled: true,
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
      onlyRemind: false,
      current: null,
      settings,
      info: info(),
      ...over,
    },
    actions: {
      setQuery: vi.fn(),
      setFilterColor: vi.fn(),
      setOnlyRemind: vi.fn(),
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

function renderSidebar(
  store: Store,
  onNew: () => void = noop,
  control?: { current: SidebarControl | null },
) {
  return render(
    <Sidebar
      store={store}
      control={control}
      onSelect={noop}
      onCapture={noop}
      onSettings={noop}
      onTrash={noop}
      onRowMenu={noop}
      onNew={onNew}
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
      <Sidebar store={store} onSelect={onSelect} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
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

  it('「有提醒」点一下开启，再点关闭（它是开关，不是单选）', () => {
    const setOnlyRemind = vi.fn()
    const store = fakeStore({ notes: [summary('n1')], onlyRemind: false }, { setOnlyRemind })
    renderSidebar(store)

    fireEvent.click(screen.getByTitle('只看设了提醒的便笺'))
    expect(setOnlyRemind).toHaveBeenCalledWith(true)
  })

  it('已开启「有提醒」时再点会关掉', () => {
    const setOnlyRemind = vi.fn()
    const store = fakeStore({ notes: [summary('n1')], onlyRemind: true }, { setOnlyRemind })
    renderSidebar(store)

    fireEvent.click(screen.getByTitle('只看设了提醒的便笺'))
    expect(setOnlyRemind).toHaveBeenCalledWith(false)
  })

  it('开启「有提醒」但一条都没有时，空状态说清是筛选造成的', () => {
    renderSidebar(fakeStore({ notes: [], onlyRemind: true }))
    expect(screen.getByText(/没有带提醒的便笺/)).toBeTruthy()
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

describe('Sidebar 新建', () => {
  /* 新建的实现在 App（Ctrl+N 与按钮共用同一条路径），
     Sidebar 只负责"点了就通知我"。所以这里断言的是回调，
     真正"传 allowEmpty=true / 失败要 toast"由 App.test.tsx 兜底。 */
  it('点顶部的「新建」会回调上层', () => {
    const onNew = vi.fn()
    renderSidebar(fakeStore({ notes: [summary('n1')] }), onNew)

    fireEvent.click(screen.getByTitle('新建一条（Ctrl N）'))
    expect(onNew).toHaveBeenCalledTimes(1)
  })

  /* 新建按钮挪到顶部操作区，跟快速记录、设置排在一行。
     这条测试钉住位置：它必须落在 .side-actions 里，
     不能又滑回底部状态栏（底部只剩统计和回收站）。 */
  it('新建按钮在顶部操作区，不在底部状态栏', () => {
    const { container } = renderSidebar(fakeStore({ notes: [summary('n1')] }))
    const btn = screen.getByTitle('新建一条（Ctrl N）')
    expect(btn.closest('.side-actions')).not.toBeNull()
    expect(container.querySelector('.side-foot')?.contains(btn)).toBe(false)
  })

  /* 顶部原来有「便笺 n 条」的副标题，占位置还和顶部按钮争宽度。
     现在条数只在底部保留一份。 */
  it('顶部不再显示「n 条」，只有底部统计', () => {
    const { container } = renderSidebar(fakeStore({ notes: [summary('n1'), summary('n2')] }))
    const head = container.querySelector('.side-head')!
    expect(head.textContent).toBe('便笺')
    expect(head.querySelector('.brand-sub')).toBeNull()
    // 底部那一份还在
    expect(screen.getByText('共 2 条')).toBeTruthy()
  })

  /* 新建按钮原来挤在颜色筛选行右端，靠 flex 去跟 10px 的小圆点对齐，
     两者视觉中心差 3px。挪走后这行只剩圆点，
     这条测试钉住"筛选行里不该再有按钮"。 */
  it('颜色筛选行里不再有按钮，只有色点', () => {
    const { container } = renderSidebar(fakeStore({ notes: [summary('n1')] }))
    const row = container.querySelector('.color-filter')!
    const tags = Array.from(row.querySelectorAll('*')).map((el) => el.tagName.toLowerCase())
    expect(tags).not.toContain('svg')
    // 七个色点：六色 + 未分类
    expect(row.querySelectorAll('.cf-dot, .cf-none')).toHaveLength(7)
  })
})

/* ---------- 拖动排序 ----------
 *
 * jsdom 没有真实布局，getBoundingClientRect 全返回 0，
 * 所以这里给 .list 桩一个顶部坐标，让 indexAt() 有可用的坐标。
 * 行高不用桩：jsdom 里量出来是 0，列表会当成「量不到」而退回估计值。
 * 事件顺序必须写全（down → move… → up），且中间不留 await ——
 * 这一组的第一条用例专门复现「同步事件序列里闭包里的 state 还没更新」
 * 这个真实踩过的坑：原先 onUp 读闭包里的 draggingId 判断有没有在拖，
 * 若松手发生在 React 重渲染之前就会被判为「没在拖」，整个拖动被丢弃。
 */
/* 命中几何现在由「容器顶部 + 每行 offsets」算出来 —— 窗口化之后屏外的行
 * 没有 DOM，本来也只能这么算。所以桩打在容器上：列表顶部放在 y=100，
 * 每行的高度走 ESTIMATED_ROW_H（jsdom 量不出高度，测到的 0 会被忽略，
 * 列表退回估计值 44px）。 */
function stubRows(container: HTMLElement) {
  const list = container.querySelector<HTMLElement>('.list')!
  list.getBoundingClientRect = () =>
    ({
      top: 100,
      bottom: 100,
      height: 0,
      left: 0,
      right: 200,
      width: 200,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    }) as DOMRect
  return Array.from(container.querySelectorAll<HTMLElement>('.item'))
}

const threeNotes = () => [
  summary('a', { title: 'A' }),
  summary('b', { title: 'B' }),
  summary('c', { title: 'C' }),
]

describe('Sidebar 拖动排序', () => {
  /* api 的 mock 是模块级的，调用记录会跨用例残留。
     这个 describe 里大量用「不该被调用」做断言，
     不清理的话前一条的调用会让后一条永远失败。 */
  beforeEach(() => {
    api.reorderNotes.mockClear()
  })

  it('同步的 down→move→up 也能改顺序（不依赖 React 重渲染时机）', async () => {
    const store = fakeStore({ notes: threeNotes() })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    // 按住第一条（中心 y=120），一路拖到第三条下沿之外（y=220）
    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 180, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 220, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 220, pointerId: 1 })

    // 期望 A 挪到 C 后面：b, c, a
    await waitFor(() => expect(api.reorderNotes).toHaveBeenCalledWith(['b', 'c', 'a']))
  })

  it('移动不到 4px 当普通点击，不写库（否则手抖一下也会重排）', async () => {
    const store = fakeStore({ notes: threeNotes() })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 122, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 122, pointerId: 1 })

    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('位置没变就不写库（拖了一圈又放回原处）', async () => {
    const store = fakeStore({ notes: threeNotes() })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[1]!, { clientY: 160, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 150, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 150, pointerId: 1 })

    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('搜索态不开放拖动（列表只是子集，"插第几条"没法解释）', () => {
    const store = fakeStore({ notes: threeNotes(), query: 'A' })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 220, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 220, pointerId: 1 })

    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('筛选态不开放拖动', () => {
    const store = fakeStore({ notes: threeNotes(), filterColor: 'blue' })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 220, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 220, pointerId: 1 })

    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('右键按下不启动拖动（要留给上下文菜单）', () => {
    const store = fakeStore({ notes: threeNotes() })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 2, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 220, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 220, pointerId: 1 })

    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('写库失败要 toast 并回读列表，不能停在错误顺序上', async () => {
    ;(api.reorderNotes as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('库锁了'))
    const toast = vi.fn()
    const reload = vi.fn().mockResolvedValue(undefined)
    const store = fakeStore({ notes: threeNotes() }, { toast, reload })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 220, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 220, pointerId: 1 })

    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(reload).toHaveBeenCalled()
  })

  it('越过阈值时给 body 挂 reordering（拖动中禁选，不然会选中文字）', () => {
    const store = fakeStore({ notes: threeNotes() })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 180, pointerId: 1 })
    expect(document.body.classList.contains('reordering')).toBe(true)

    fireEvent.pointerUp(window, { clientY: 180, pointerId: 1 })
    expect(document.body.classList.contains('reordering')).toBe(false)
  })

  /* 置顶项拖不出置顶组。
   *
   * 这是 e2e 里真实踩到的坑：`ORDER BY pinned DESC` 是第一排序键，
   * 把置顶项拖到第 3 位、松手后它照样弹回第一位。用户看到条目跟着鼠标走、
   * 插入线也画了，松手却原地不动 —— 会直接判定"拖动坏了"。
   * 所以落点要夹在分组内，跨组拖动不产生任何动作预告。
   */
  it('置顶项拖不出置顶组（否则松手弹回原位，像坏了）', async () => {
    const store = fakeStore({
      notes: [
        summary('p1', { title: '置顶项', pinned: true }),
        summary('a', { title: 'A' }),
        summary('b', { title: 'B' }),
      ],
    })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    // 把唯一的置顶项一路拖到最下面
    fireEvent.pointerDown(items[0]!, { clientY: 120, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 200, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 200, pointerId: 1 })

    // 落点被夹回 [0,1]，摘掉自己后 insertAt=0，等于没动 → 不该写库
    expect(api.reorderNotes).not.toHaveBeenCalled()
  })

  it('非置顶项不能拖到置顶项前面', async () => {
    const store = fakeStore({
      notes: [
        summary('p1', { title: '置顶项', pinned: true }),
        summary('a', { title: 'A' }),
        summary('b', { title: 'B' }),
      ],
    })
    const { container } = renderSidebar(store)
    const items = stubRows(container)

    // 按住 A（第 2 行，中心 160）往上拖到置顶项之前
    fireEvent.pointerDown(items[1]!, { clientY: 160, button: 0, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 110, pointerId: 1 })
    fireEvent.pointerUp(window, { clientY: 110, pointerId: 1 })

    // 落点被夹到 lo=1，摘掉 A 后 insertAt=1 → 位置没变，不该写库
    expect(api.reorderNotes).not.toHaveBeenCalled()
  })
})

describe('Sidebar 拖拽调宽', () => {
  it('拖动时实时改 CSS 变量（不等松手就有反馈）', () => {
    const store = fakeStore({ notes: [summary('n1')] })
    const { container } = render(
      <Sidebar store={store} onSelect={noop} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
    )

    const resizer = container.querySelector('.resizer')!
    fireEvent.pointerDown(resizer, { clientX: 258, pointerId: 1 })

    fireEvent.pointerMove(window, { clientX: 320 })
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('320px')
  })

  it('松手后保存宽度（重启后保持），并写盘', async () => {
    const setSettings = vi.fn()
    const store = fakeStore({ notes: [summary('n1')] }, { setSettings })
    const { container } = render(
      <Sidebar store={store} onSelect={noop} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
    )

    const resizer = container.querySelector('.resizer')!
    fireEvent.pointerDown(resizer, { clientX: 258, pointerId: 1 })
    fireEvent.pointerMove(window, { clientX: 300 })
    fireEvent.pointerUp(window, { clientX: 300 })

    expect(setSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebarWidth: 300 }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebarWidth: 300 })))
  })

  it('宽度夹在 200 到 420 之间（拖太窄按钮会挤没，太宽没内容）', () => {
    const setSettings = vi.fn()
    const store = fakeStore({ notes: [summary('n1')] }, { setSettings })
    const { container } = render(
      <Sidebar store={store} onSelect={noop} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
    )

    const resizer = container.querySelector('.resizer')!

    // 往左拖 500px：应夹到 200
    fireEvent.pointerDown(resizer, { clientX: 258, pointerId: 1 })
    fireEvent.pointerMove(window, { clientX: -242 })
    fireEvent.pointerUp(window, { clientX: -242 })
    expect(setSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 200 }))

    // 往右拖 1000px：应夹到 420
    fireEvent.pointerDown(resizer, { clientX: 258, pointerId: 1 })
    fireEvent.pointerMove(window, { clientX: 1258 })
    fireEvent.pointerUp(window, { clientX: 1258 })
    expect(setSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarWidth: 420 }))
  })

  it('没按下就移动不改宽度（避免鼠标掠过就变宽）', () => {
    // --sidebar-w 挂在 documentElement 上，会被前面的用例留下值，先清掉
    document.documentElement.style.removeProperty('--sidebar-w')
    const store = fakeStore({ notes: [summary('n1')] })
    render(
      <Sidebar store={store} onSelect={noop} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
    )

    fireEvent.pointerMove(window, { clientX: 400 })
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('')
  })

  it('保存失败不打断界面（宽度已生效，失败只是静默）', async () => {
    ;(api.updateSettings as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('写不进去'))
    const store = fakeStore({ notes: [summary('n1')] })
    const { container } = render(
      <Sidebar store={store} onSelect={noop} onCapture={noop} onSettings={noop} onTrash={noop} onRowMenu={noop} onNew={noop} />,
    )

    const resizer = container.querySelector('.resizer')!
    fireEvent.pointerDown(resizer, { clientX: 258, pointerId: 1 })
    // 变量只在 move 里设；up 只负责保存设置，所以要有 move
    fireEvent.pointerMove(window, { clientX: 300 })
    fireEvent.pointerUp(window, { clientX: 300 })

    // 不抛异常，变量仍已更新
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled())
    expect(document.documentElement.style.getPropertyValue('--sidebar-w')).toBe('300px')
  })
})


/* ---------- 窗口化渲染 ----------
 *
 * 这一组守的是「几千条时只挂一屏」这件事本身：节点数、占位高度、
 * 滚动后渲染的段落、以及键盘导航要用的 reveal。
 *
 * jsdom 里 scrollTop 设了不保留、也没有布局，所以要自己桩一个可读写的
 * scrollTop 再手动派发 scroll 事件 —— 否则测出来永远是「没滚动」。
 */
function stubScroll(el: HTMLElement) {
  let top = 0
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = v
    },
  })
  return () => top
}

const manyNotes = (n: number) =>
  Array.from({ length: n }, (_, i) => summary(`n${i}`, { title: `第 ${i} 条` }))

describe('Sidebar 窗口化渲染', () => {
  it('几百条时只挂视口附近的行，节点数不随条数涨', () => {
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(500) }))
    const rows = container.querySelectorAll('.item')
    // 一屏 720px / 每行 44px ≈ 17 行，加上下 overscan 也就三十来行
    expect(rows.length).toBeGreaterThan(5)
    expect(rows.length).toBeLessThan(40)
  })

  it('屏外的行确实不在文档里（不是靠 CSS 藏起来）', () => {
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(300) }))
    expect(container.querySelector('[data-id="n0"]')).not.toBeNull()
    expect(container.querySelector('[data-id="n299"]')).toBeNull()
  })

  it('占位层高度等于全部行的总高，滚动条长度才是对的', () => {
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(100) }))
    const body = container.querySelector<HTMLElement>('.list-body')!
    // jsdom 量不出行高，全部按估计值算
    expect(body.style.height).toBe(`${100 * ESTIMATED_ROW_H}px`)
  })

  it('滚动后渲染的是那一段，而不是永远从头开始', () => {
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(200) }))
    const list = container.querySelector<HTMLElement>('.list')!
    stubScroll(list)
    list.scrollTop = ESTIMATED_ROW_H * 100
    fireEvent.scroll(list)

    expect(container.textContent).toContain('第 100 条')
    expect(container.textContent).not.toContain('第 0 条')
  })

  /* 选中行被钉在窗口里。看着奇怪（明明滚到很远的地方了），
   * 但它是「焦点不丢」的唯一办法：焦点所在的行一旦被卸载，
   * 焦点就掉到 body 上，之后按方向键会从第一条重新开始。 */
  it('选中行即使滚到屏外也留在 DOM 里', () => {
    const store = fakeStore({
      notes: manyNotes(300),
      current: {
        id: 'n200',
        title: '第 200 条',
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
    const { container } = renderSidebar(store)
    expect(container.querySelector('[data-id="n200"]')).not.toBeNull()
  })

  it('reveal 把屏外的那一行滚进视野（键盘导航靠它定位）', () => {
    const control: { current: SidebarControl | null } = { current: null }
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(300) }), noop, control)
    const list = container.querySelector<HTMLElement>('.list')!
    const readTop = stubScroll(list)

    control.current!.reveal('n100', false)

    // 目标是「刚好露出来」，不是「滚到最上面」，所以位置一定大于 0
    expect(readTop()).toBeGreaterThan(0)

    // 真的滚过去之后，那一段就该渲染出来了
    fireEvent.scroll(list)
    expect(container.textContent).toContain('第 100 条')
  })

  it('reveal(…, true) 会把焦点放到那一行上', () => {
    const control: { current: SidebarControl | null } = { current: null }
    const { container } = renderSidebar(fakeStore({ notes: manyNotes(300) }), noop, control)
    stubScroll(container.querySelector<HTMLElement>('.list')!)

    // 聚焦是「下一次渲染之后」发生的，必须包在 act 里等它落定
    act(() => control.current!.reveal('n5', true))

    expect(document.activeElement?.getAttribute('data-id')).toBe('n5')
  })

  it('reveal 一个不存在的 id 不会炸（刚被删掉的那条）', () => {
    const control: { current: SidebarControl | null } = { current: null }
    renderSidebar(fakeStore({ notes: manyNotes(5) }), noop, control)
    expect(() => control.current!.reveal('不存在', true)).not.toThrow()
  })

  it('列表为空时不渲染占位层，空状态照旧', () => {
    const { container } = renderSidebar(fakeStore({ notes: [] }))
    expect(container.querySelector('.list-body')).toBeNull()
    expect(container.querySelector('.list-empty')).not.toBeNull()
  })
})


/* ================= 批量整理（选择模式） =================
 *
 * 这里守的核心是一件事：**选择模式只改变点击语义，不改变其他任何东西**。
 * 普通模式下点行必须仍然是「打开这条」—— 那是列表最基础的交互，
 * 一旦被批量功能带偏，日常使用会立刻觉得"点了没反应"。
 */

/** 直接构造 Selection，不走 useSelection：测试要能精确控制"已选哪几条"。 */
function fakeSelection(over: Partial<Selection> = {}): Selection {
  const ids = over.ids ?? new Set<string>()
  return {
    active: true,
    ids,
    count: ids.size,
    has: (id: string) => ids.has(id),
    enter: vi.fn(),
    exit: vi.fn(),
    toggle: vi.fn(),
    toggleRange: vi.fn(),
    setAll: vi.fn(),
    clear: vi.fn(),
    prune: vi.fn(),
    ...over,
  }
}

function renderWithSelection(opts: {
  store: Store
  selection: Selection
  onSelect?: (id: string) => void
  onRowSelect?: (id: string, shift: boolean) => void
  onBulkDelete?: () => void
  onBulkColor?: (c: ColorKey | null) => void
}) {
  return render(
    <Sidebar
      store={opts.store}
      onSelect={opts.onSelect ?? noop}
      onCapture={noop}
      onSettings={noop}
      onTrash={noop}
      onRowMenu={noop}
      onNew={noop}
      selection={opts.selection}
      onRowSelect={opts.onRowSelect}
      onBulkDelete={opts.onBulkDelete}
      onBulkColor={opts.onBulkColor}
    />,
  )
}

describe('Sidebar 批量整理', () => {
  const twoNotes = () => fakeStore({ notes: [summary('n1'), summary('n2')] })

  it('选择模式下点行是勾选，不是打开', () => {
    const onSelect = vi.fn()
    const onRowSelect = vi.fn()
    const { container } = renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection(),
      onSelect,
      onRowSelect,
    })

    fireEvent.click(container.querySelector('[data-id="n1"]')!)
    expect(onRowSelect).toHaveBeenCalledWith('n1', false)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('普通模式下点行仍然是打开（不能被批量功能带偏）', () => {
    const onSelect = vi.fn()
    const { container } = renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection({ active: false, ids: new Set(), count: 0 }),
      onSelect,
    })

    fireEvent.click(container.querySelector('[data-id="n1"]')!)
    expect(onSelect).toHaveBeenCalledWith('n1')
  })

  it('Shift+点击把 shift 传上去（范围选择靠它）', () => {
    const onRowSelect = vi.fn()
    const { container } = renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection(),
      onRowSelect,
    })

    fireEvent.click(container.querySelector('[data-id="n1"]')!, { shiftKey: true })
    expect(onRowSelect).toHaveBeenCalledWith('n1', true)
  })

  it('选择模式下用复选框替掉颜色点，已选的显示勾选态', () => {
    const { container } = renderWithSelection({
      store: fakeStore({ notes: [summary('n1', { color: 'blue' }), summary('n2', { color: 'blue' })] }),
      selection: fakeSelection({ ids: new Set(['n1']) }),
    })

    const row1 = container.querySelector('[data-id="n1"]')!
    const row2 = container.querySelector('[data-id="n2"]')!

    // 勾选框出现，颜色点消失（258px 放不下两个前置元素）
    expect(row1.querySelector('.sel-box')).not.toBeNull()
    expect(row1.querySelector('.dot')).toBeNull()
    expect(row1.querySelector('.sel-box')!.classList.contains('on')).toBe(true)

    expect(row2.querySelector('.sel-box')!.classList.contains('on')).toBe(false)
    expect(row1.classList.contains('picked')).toBe(true)
    expect(row2.classList.contains('picked')).toBe(false)
  })

  it('普通模式下颜色点还在（不因为新增选择模式而丢信息）', () => {
    const { container } = renderWithSelection({
      store: fakeStore({ notes: [summary('n1', { color: 'blue' })] }),
      selection: fakeSelection({ active: false, ids: new Set(), count: 0 }),
    })
    const row = container.querySelector('[data-id="n1"]')!
    expect(row.querySelector('.dot')).not.toBeNull()
    expect(row.querySelector('.sel-box')).toBeNull()
  })

  it('底部从「共 N 条 + 回收站」换成整理操作条', () => {
    const { container } = renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection({ ids: new Set(['n1']) }),
    })

    expect(screen.getByText('已选 1 条')).toBeTruthy()
    // 回收站入口让位给整理动作，避免两个语义混在同一行
    expect(screen.queryByTitle('回收站')).toBeNull()
    expect(container.querySelector('.sel-foot')).not.toBeNull()
  })

  it('全选按钮调用 setAll 并把所有当前可见 id 传进去', () => {
    const selection = fakeSelection()
    renderWithSelection({ store: twoNotes(), selection })

    fireEvent.click(screen.getByText('全选'))
    expect(selection.setAll).toHaveBeenCalledWith(['n1', 'n2'], true)
  })

  it('已全选时按钮变成「全不选」', () => {
    const selection = fakeSelection({ ids: new Set(['n1', 'n2']) })
    renderWithSelection({ store: twoNotes(), selection })

    expect(screen.getByText('全不选')).toBeTruthy()
    fireEvent.click(screen.getByText('全不选'))
    expect(selection.setAll).toHaveBeenCalledWith(['n1', 'n2'], false)
  })

  it('取消按钮退出选择模式', () => {
    const selection = fakeSelection()
    renderWithSelection({ store: twoNotes(), selection })

    fireEvent.click(screen.getByText('取消'))
    expect(selection.exit).toHaveBeenCalled()
  })

  it('点删除触发批量删除回调', () => {
    const onBulkDelete = vi.fn()
    renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection({ ids: new Set(['n1']) }),
      onBulkDelete,
    })

    fireEvent.click(screen.getByTitle('移到回收站（可恢复）'))
    expect(onBulkDelete).toHaveBeenCalled()
  })

  it('一条没选时删除按钮是禁用的（避免"点了没反应"）', () => {
    renderWithSelection({ store: twoNotes(), selection: fakeSelection() })
    const btn = screen.getByTitle('移到回收站（可恢复）') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('点颜色点把颜色传上去，清除色传 null', () => {
    const onBulkColor = vi.fn()
    renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection({ ids: new Set(['n1']) }),
      onBulkColor,
    })

    fireEvent.click(screen.getByLabelText('标为蓝'))
    expect(onBulkColor).toHaveBeenCalledWith('blue')

    fireEvent.click(screen.getByLabelText('清除颜色'))
    expect(onBulkColor).toHaveBeenCalledWith(null)
  })

  it('选择模式下拖拽提示消失（整理时不该误触排序）', () => {
    const { container } = renderWithSelection({
      store: twoNotes(),
      selection: fakeSelection(),
    })
    const row = container.querySelector('[data-id="n1"]')!
    // 提示改为「点击勾选」，不再是拖动
    expect(row.getAttribute('title')).toBe('点击勾选（Shift 连选）')
  })
})
