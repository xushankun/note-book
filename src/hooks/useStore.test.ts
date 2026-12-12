import { describe, expect, it } from 'vitest'
import { INITIAL, storeReducer } from './useStore'
import type { AppInfo, Note, NoteSummary, Settings } from '../types'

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

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  title: '标题',
  content: '正文',
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

const summary = (id: string): NoteSummary => ({
  id,
  title: '标题',
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  updatedAt: 1,
  deletedAt: null,
  snippet: null,
  openTodos: 0,
})

const info = (): AppInfo => ({
  version: '0.1.0',
  dataDir: 'D:/data',
  dbPath: 'D:/data/notes.db',
  noteCount: 1,
  trashCount: 0,
})

describe('storeReducer', () => {
  it('boot 写入首屏数据并解除 loading', () => {
    const s = storeReducer(INITIAL, {
      type: 'boot',
      notes: [summary('a')],
      settings,
      info: info(),
    })
    expect(s.loading).toBe(false)
    expect(s.notes).toHaveLength(1)
    expect(s.settings.theme).toBe('dark')
  })

  it('boot 会清掉之前的 fatal', () => {
    const broken = storeReducer(INITIAL, { type: 'fatal', error: '起不来' })
    expect(broken.fatal).toBe('起不来')
    const fixed = storeReducer(broken, {
      type: 'boot',
      notes: [],
      settings,
      info: info(),
    })
    expect(fixed.fatal).toBeNull()
  })

  it('fatal 停止 loading 并记录错误', () => {
    const s = storeReducer(INITIAL, { type: 'fatal', error: '数据库打不开' })
    expect(s.loading).toBe(false)
    expect(s.fatal).toBe('数据库打不开')
  })

  it('patchCurrent 只在有当前便笺时生效', () => {
    const empty = storeReducer(INITIAL, { type: 'patchCurrent', patch: { title: 'x' } })
    expect(empty.current).toBeNull()

    const withNote = storeReducer(
      { ...INITIAL, current: note('a') },
      { type: 'patchCurrent', patch: { title: '新标题' } },
    )
    expect(withNote.current?.title).toBe('新标题')
  })

  it('patchCurrent 不覆盖未提及的字段', () => {
    const s = storeReducer(
      { ...INITIAL, current: note('a', { content: '原正文' }) },
      { type: 'patchCurrent', patch: { title: '改标题' } },
    )
    expect(s.current?.content).toBe('原正文')
  })

  it('saveState(saved) 记录时间戳', () => {
    const s = storeReducer(INITIAL, { type: 'saveState', state: 'saved', at: 12345 })
    expect(s.saveState).toBe('saved')
    expect(s.lastSavedAt).toBe(12345)
    expect(s.saveError).toBeNull()
  })

  it('saveState(fail) 带上错误信息', () => {
    const s = storeReducer(INITIAL, { type: 'saveState', state: 'fail', error: '磁盘满' })
    expect(s.saveState).toBe('fail')
    expect(s.saveError).toBe('磁盘满')
  })

  it('saveState 未给 at 时保留上一次的时间', () => {
    const prev = { ...INITIAL, lastSavedAt: 999 }
    const s = storeReducer(prev, { type: 'saveState', state: 'saving' })
    expect(s.lastSavedAt).toBe(999)
  })

  it('saveState 成功会清空旧的错误', () => {
    const failed = storeReducer(INITIAL, { type: 'saveState', state: 'fail', error: 'x' })
    const ok = storeReducer(failed, { type: 'saveState', state: 'saved', at: 1 })
    expect(ok.saveError).toBeNull()
  })

  it('toast 每次拿到新的 id（同文案也不合并）', () => {
    const a = storeReducer(INITIAL, { type: 'toast', title: '保存失败' })
    const b = storeReducer(a, { type: 'toast', title: '保存失败' })
    expect(a.toast).not.toBeNull()
    expect(b.toast!.id).toBeGreaterThan(a.toast!.id)
  })

  it('closeToast 清空弹窗', () => {
    const a = storeReducer(INITIAL, { type: 'toast', title: 'x' })
    expect(storeReducer(a, { type: 'closeToast' }).toast).toBeNull()
  })

  it('undo 可以设置与清除', () => {
    const a = storeReducer(INITIAL, { type: 'undo', note: { id: 'n1', title: '某条' } })
    expect(a.undo?.id).toBe('n1')
    expect(storeReducer(a, { type: 'undo', note: null }).undo).toBeNull()
  })

  it('query 与 filterColor 各自独立', () => {
    let s = storeReducer(INITIAL, { type: 'query', query: '金桥' })
    expect(s.query).toBe('金桥')
    s = storeReducer(s, { type: 'filterColor', color: 'blue' })
    expect(s.filterColor).toBe('blue')
    expect(s.query).toBe('金桥')
  })

  it('onlyRemind 是开关，与颜色筛选互不影响', () => {
    const on = storeReducer(INITIAL, { type: 'onlyRemind', on: true })
    expect(on.onlyRemind).toBe(true)
    // 颜色筛选不因为打开「有提醒」被清掉，反之亦然
    const both = storeReducer(on, { type: 'filterColor', color: 'blue' })
    expect(both.onlyRemind).toBe(true)
    expect(both.filterColor).toBe('blue')
    expect(storeReducer(both, { type: 'onlyRemind', on: false }).onlyRemind).toBe(false)
  })

  it('filterColor 支持「未分类」与清空', () => {
    const none = storeReducer(INITIAL, { type: 'filterColor', color: 'none' })
    expect(none.filterColor).toBe('none')
    expect(storeReducer(none, { type: 'filterColor', color: null }).filterColor).toBeNull()
  })

  it('switching 只影响 loading 之外的切换态', () => {
    const s = storeReducer(INITIAL, { type: 'switching', on: true })
    expect(s.switching).toBe(true)
    expect(s.loading).toBe(true)
  })

  it('settings 与 info 整体替换', () => {
    const s = storeReducer(INITIAL, {
      type: 'settings',
      settings: { ...settings, theme: 'light', fontSize: 'lg' },
    })
    expect(s.settings.theme).toBe('light')
    expect(s.settings.fontSize).toBe('lg')
  })

  it('notes 整体替换列表，不动其它字段', () => {
    const prev = { ...INITIAL, current: note('a'), trash: [summary('t')] }
    const s = storeReducer(prev, { type: 'notes', notes: [summary('x'), summary('y')] })

    expect(s.notes.map((n) => n.id)).toEqual(['x', 'y'])
    // 换列表不该把当前打开的便笺清掉 —— 那是另一个 action 的事
    expect(s.current?.id).toBe('a')
    expect(s.trash).toHaveLength(1)
  })

  it('current 可以设置与清空', () => {
    const set = storeReducer(INITIAL, { type: 'current', note: note('n1') })
    expect(set.current?.id).toBe('n1')
    // 搜索无结果时要把编辑区清空，传 null 必须能生效
    expect(storeReducer(set, { type: 'current', note: null }).current).toBeNull()
  })

  it('info 整体替换（条数、回收站数随数据变动刷新）', () => {
    const s = storeReducer(INITIAL, { type: 'info', info: { ...info(), noteCount: 40, trashCount: 3 } })
    expect(s.info?.noteCount).toBe(40)
    expect(s.info?.trashCount).toBe(3)
    // 不该顺手把 loading 改掉（首屏与刷新是两件事）
    expect(s.loading).toBe(INITIAL.loading)
  })

  it('trash 列表独立于主列表', () => {
    const s = storeReducer({ ...INITIAL, notes: [summary('a')] }, { type: 'trash', items: [summary('b')] })
    expect(s.notes).toHaveLength(1)
    expect(s.trash).toHaveLength(1)
  })

  it('未知 action 原样返回同一对象（不触发重渲染）', () => {
    const s = storeReducer(INITIAL, { type: '不存在的动作' } as never)
    expect(s).toBe(INITIAL)
  })

  it('INITIAL 的默认值符合预期', () => {
    expect(INITIAL.loading).toBe(true)
    expect(INITIAL.query).toBe('')
    expect(INITIAL.filterColor).toBeNull()
    expect(INITIAL.settings.theme).toBe('system')
    expect(INITIAL.fatal).toBeNull()
  })
})
