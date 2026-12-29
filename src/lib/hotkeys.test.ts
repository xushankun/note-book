/**
 * 快捷键决策的穷举测试。
 *
 * 这类逻辑的特点：分支多、彼此有优先级、**错一处的代价是数据丢失**
 * （正文里按 Delete 删掉整条便笺、批量整理时删掉没勾的那条）。
 * 所以不测"主路径能跑通"，而是把「按键 × 上下文」的组合摆出来逐个断言。
 *
 * 抽成纯函数之前，这些断言一条都写不出来 —— 只能渲染整个 App 再派发事件，
 * 而"摆出待办抽屉开着且焦点在正文"这种组合在集成测试里极难重现。
 */

import { describe, expect, it } from 'vitest'
import { resolveHotkey } from './hotkeys'
import type { KeyContext } from './hotkeys'

/** 一个"什么都没开、焦点在空白处"的基线上下文。 */
const base = (over: Partial<KeyContext> = {}): KeyContext => ({
  selectionActive: false,
  selectionCount: 0,
  modalOpen: false,
  todosOpen: false,
  hasCurrent: true,
  tag: null,
  isContentEditable: false,
  inSearch: false,
  inList: false,
  ids: ['a', 'b', 'c'],
  focusedId: 'b',
  currentId: 'b',
  canUndo: false,
  ...over,
})

/** 只提供用到的字段，其余按"没按修饰键"处理。 */
const key = (k: string, over: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
})

describe('批量整理是最高优先级的模态', () => {
  it('Del 走批量确认，不是"删当前这条"', () => {
    const r = resolveHotkey(key('Delete'), base({ selectionActive: true, selectionCount: 2 }))
    expect(r).toEqual({ kind: 'bulkDelete' })
  })

  it('一条没勾时 Del 什么都不做（不是弹一个空确认框）', () => {
    expect(resolveHotkey(key('Delete'), base({ selectionActive: true, selectionCount: 0 })).kind).toBe('none')
  })

  it('Esc 退出选择模式', () => {
    expect(resolveHotkey(key('Escape'), base({ selectionActive: true }))).toEqual({
      kind: 'exitSelection',
    })
  })

  it('选择模式下方向键仍能换"当前便笺"（整理时要一边勾一边翻看）', () => {
    // 断言的是"能换条"，不是"不接管" —— 早期注释写成"不接管方向键"，
    // 与实际行为（继续走导航分支）不符，抽成纯函数时才暴露出来。
    expect(resolveHotkey(key('ArrowDown'), base({ selectionActive: true, inList: true }))).toEqual({
      kind: 'select',
      id: 'c',
      reveal: true,
    })
  })

  it('选择模式下方向键只换条，不改变已勾选的集合', () => {
    const ctx = base({ selectionActive: true, selectionCount: 3, inList: true })
    const r = resolveHotkey(key('ArrowDown'), ctx)
    // 意图里没有任何与勾选相关的字段 —— 勾选状态由 useSelection 独占
    expect(Object.keys(r).sort()).toEqual(['id', 'kind', 'reveal'])
  })

  it('选择模式下 Ctrl+N 仍能新建 —— 拦截只针对 Esc/Del', () => {
    expect(resolveHotkey(key('n', { ctrlKey: true }), base({ selectionActive: true }))).toEqual({
      kind: 'new',
    })
  })
})

describe('模态弹层打开时所有快捷键都不接管', () => {
  /* 确认框 / 右键菜单 / 设置 / 回收站 / 快速记录 / 批量删除确认 / 云恢复遮罩
   * 打开时，按键属于那一层。最危险的是批量整理里按 Esc/Del 或 Ctrl+N，
   * 穿透会把确认框背后的便笺删掉、新建或启动别的流程。 */
  it.each<[string, ReturnType<typeof key>, Partial<KeyContext>]>([
    ['Ctrl+K', key('k', { ctrlKey: true }), {}],
    ['Ctrl+F', key('f', { ctrlKey: true }), {}],
    ['Ctrl+N', key('n', { ctrlKey: true }), {}],
    ['Ctrl+S', key('s', { ctrlKey: true }), {}],
    ['Ctrl+Z', key('z', { ctrlKey: true }), { canUndo: true }],
    ['Esc', key('Escape'), { selectionActive: true }],
    ['Del 批量', key('Delete'), { selectionActive: true, selectionCount: 2 }],
    ['Ctrl+N 批量', key('n', { ctrlKey: true }), { selectionActive: true }],
    ['↓ 列表', key('ArrowDown'), { inList: true, focusedId: 'b' }],
    ['Enter 列表', key('Enter'), { inList: true }],
    ['Del 当前条', key('Delete'), { inList: true }],
  ])('%s 在 modalOpen 下返回 none', (_label, e, over) => {
    expect(resolveHotkey(e, base({ modalOpen: true, ...over }))).toEqual({ kind: 'none' })
  })

  it('待办抽屉不算模态：modalOpen 仍能处理列表导航', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ modalOpen: false, todosOpen: true, inList: true }))).toEqual({
      kind: 'select',
      id: 'c',
      reveal: true,
    })
  })
})

describe('修饰键命令', () => {
  it('Ctrl+K 唤起快速记录', () => {
    expect(resolveHotkey(key('k', { ctrlKey: true }), base())).toEqual({ kind: 'capture' })
  })

  it('Cmd 键（mac 习惯）等同 Ctrl', () => {
    expect(resolveHotkey(key('k', { metaKey: true }), base())).toEqual({ kind: 'capture' })
  })

  it('Ctrl+F 聚焦搜索', () => {
    expect(resolveHotkey(key('f', { ctrlKey: true }), base())).toEqual({ kind: 'focusSearch' })
  })

  it('Ctrl+S 落盘而不是弹浏览器保存框', () => {
    expect(resolveHotkey(key('s', { ctrlKey: true }), base())).toEqual({ kind: 'flush' })
  })

  it('Ctrl+Z 在列表里撤销删除', () => {
    expect(resolveHotkey(key('z', { ctrlKey: true }), base({ canUndo: true }))).toEqual({ kind: 'undo' })
  })

  it('Ctrl+Z 在正文里让给编辑器自己的撤销栈（否则会把刚打的字撤成删除恢复）', () => {
    expect(
      resolveHotkey(key('z', { ctrlKey: true }), base({ canUndo: true, tag: 'TEXTAREA' })).kind,
    ).toBe('none')
  })

  it('Ctrl+Z 在任意输入框里都不接管（搜索框同样有自己的输入撤销）', () => {
    expect(
      resolveHotkey(key('z', { ctrlKey: true }), base({ canUndo: true, tag: 'INPUT', inSearch: false })).kind,
    ).toBe('none')
    expect(
      resolveHotkey(key('z', { ctrlKey: true }), base({ canUndo: true, tag: 'INPUT', inSearch: true })).kind,
    ).toBe('none')
  })

  it('Ctrl+Z 在 contenteditable 里也不接管', () => {
    expect(
      resolveHotkey(
        key('z', { ctrlKey: true }),
        base({ canUndo: true, isContentEditable: true, tag: 'DIV' }),
      ).kind,
    ).toBe('none')
  })

  it('没有可撤销的删除时 Ctrl+Z 不接管', () => {
    expect(resolveHotkey(key('z', { ctrlKey: true }), base({ canUndo: false })).kind).toBe('none')
  })

  it('大写字母也认得（Caps Lock / Shift 下的键值）', () => {
    expect(resolveHotkey(key('N', { ctrlKey: true, shiftKey: true }), base())).toEqual({ kind: 'new' })
  })
})

describe('列表键盘导航', () => {
  it('↓ 选下一条', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ inList: true }))).toEqual({
      kind: 'select',
      id: 'c',
      reveal: true,
    })
  })

  it('↑ 选上一条', () => {
    expect(resolveHotkey(key('ArrowUp'), base({ inList: true }))).toEqual({
      kind: 'select',
      id: 'a',
      reveal: true,
    })
  })

  it('到底了不越界', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ inList: true, focusedId: 'c' })).kind).toBe('none')
  })

  it('到顶了不越界', () => {
    expect(resolveHotkey(key('ArrowUp'), base({ inList: true, focusedId: 'a' })).kind).toBe('none')
  })

  it('焦点不在列表里（如搜索框）时 ↓ 从第一条开始', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ inSearch: true, tag: 'INPUT', focusedId: null }))).toEqual({
      kind: 'select',
      id: 'a',
      reveal: true,
    })
  })

  it('焦点不在列表里时 ↑ 从最后一条开始', () => {
    expect(resolveHotkey(key('ArrowUp'), base({ inSearch: true, tag: 'INPUT', focusedId: null }))).toEqual({
      kind: 'select',
      id: 'c',
      reveal: true,
    })
  })

  it('顺序以 ids 为准，不受 DOM 窗口化影响（滚到边界后仍能继续往下）', () => {
    // 列表有 500 条、DOM 里只渲染 20 行时，按 DOM 找会"停在边界"
    const ids = Array.from({ length: 500 }, (_, i) => `n${i}`)
    const r = resolveHotkey(key('ArrowDown'), base({ inList: true, ids, focusedId: 'n19' }))
    expect(r).toEqual({ kind: 'select', id: 'n20', reveal: true })
  })

  it('列表为空时方向键不接管', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ ids: [] })).kind).toBe('none')
  })

  it('正文里按 ↑↓ 绝不接管（用户是在移动光标）', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ tag: 'TEXTAREA' })).kind).toBe('none')
  })

  it('非搜索框的 INPUT 里不接管', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ tag: 'INPUT', inSearch: false })).kind).toBe('none')
  })

  it('搜索框里 ↓ 放入列表（键盘流的入口）', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ tag: 'INPUT', inSearch: true })).kind).toBe('select')
  })

  it('模态层开着时方向键归那一层', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ modalOpen: true, inList: true })).kind).toBe('none')
  })

  it('待办抽屉开着时方向键仍然可用（它是侧栏不是模态）', () => {
    expect(resolveHotkey(key('ArrowDown'), base({ todosOpen: true, inList: true })).kind).toBe('select')
  })

  it('搜索框里回车 = 选中第一条并进正文', () => {
    expect(resolveHotkey(key('Enter'), base({ tag: 'INPUT', inSearch: true }))).toEqual({
      kind: 'edit',
      id: 'a',
    })
  })

  it('列表里回车 = 进正文（不换条）', () => {
    expect(resolveHotkey(key('Enter'), base({ inList: true }))).toEqual({ kind: 'edit', id: undefined })
  })

  it('焦点在别处（侧栏按钮）时回车不接管', () => {
    expect(resolveHotkey(key('Enter'), base({ tag: 'BUTTON' })).kind).toBe('none')
  })
})

describe('Del 删除当前便笺', () => {
  it('列表里按 Del 弹确认', () => {
    expect(resolveHotkey(key('Delete'), base({ inList: true }))).toEqual({ kind: 'deleteCurrent' })
  })

  it('正文里按 Del 绝不删整条（用户是要删一个字）', () => {
    expect(resolveHotkey(key('Delete'), base({ tag: 'TEXTAREA' })).kind).toBe('none')
  })

  it('搜索框里按 Del 不删整条', () => {
    expect(resolveHotkey(key('Delete'), base({ tag: 'INPUT', inSearch: true })).kind).toBe('none')
  })

  it('待办抽屉开着时不删整条（代价不对称：删一个待办项 vs 删整条便笺）', () => {
    expect(resolveHotkey(key('Delete'), base({ todosOpen: true, inList: true })).kind).toBe('none')
  })

  it('模态层开着时不穿透', () => {
    expect(resolveHotkey(key('Delete'), base({ modalOpen: true, inList: true })).kind).toBe('none')
  })

  it('没有打开的便笺时无事可做', () => {
    expect(resolveHotkey(key('Delete'), base({ currentId: null, hasCurrent: false })).kind).toBe('none')
  })

  it('带修饰键的 Del 不接管（Alt+Del 之类另有含义）', () => {
    expect(resolveHotkey(key('Delete', { altKey: true }), base({ inList: true })).kind).toBe('none')
    expect(resolveHotkey(key('Delete', { shiftKey: true }), base({ inList: true })).kind).toBe('none')
    expect(resolveHotkey(key('Delete', { ctrlKey: true }), base({ inList: true })).kind).toBe('none')
  })
})

describe('富文本（contenteditable）里的保护', () => {
  /* 本产品正文是 textarea，但贴纸窗与将来可能的富文本编辑区是 contenteditable。
   * 两条都要挡：方向键是移动光标，Delete 是删字 —— 都不是"操作列表"。 */
  it('contenteditable 里方向键不接管', () => {
    expect(
      resolveHotkey(key('ArrowDown'), base({ isContentEditable: true, tag: 'DIV' })).kind,
    ).toBe('none')
  })

  it('contenteditable 里 Del 不删整条', () => {
    expect(resolveHotkey(key('Delete'), base({ isContentEditable: true, tag: 'DIV' })).kind).toBe(
      'none',
    )
  })
})

describe('不该拦的键', () => {
  it('普通打字不看：字母 a 不产生任何意图', () => {
    expect(resolveHotkey(key('a'), base()).kind).toBe('none')
  })

  it('Esc 在非选择模式下不接管（交给各弹层自己处理）', () => {
    expect(resolveHotkey(key('Escape'), base()).kind).toBe('none')
  })

  it('Shift+方向键不接管（那是选中文字的行为）', () => {
    expect(resolveHotkey(key('ArrowDown', { shiftKey: true }), base({ inList: true })).kind).toBe('none')
  })
})
