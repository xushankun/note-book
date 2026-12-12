// @vitest-environment jsdom
/** Editor 的交互测试。
 *
 *  这里盯三件事，都是「看着简单但错了很难发现」的：
 *   1. 没有选中便笺时的空状态引导（用户第一次打开就看到它）
 *   2. 输入时同时通知 autosave 和 store —— 少通知一处就会导致
 *      「界面有字但没保存」或「保存了但界面不变」
 *   3. 待办勾选要回写正文（不是只改 UI），否则重新打开又变回未完成
 */

import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Editor } from './Editor'
import type { Autosave } from '../hooks/useAutosave'
import type { Store } from '../hooks/useStore'
import type { Note } from '../types'

const note = (over: Partial<Note> = {}): Note => ({
  id: 'n1',
  title: '标题',
  content: '',
  color: null,
  pinned: false,
  remindAt: null,
  remindState: 'none',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

function fakeStore(current: Note | null): Store {
  return {
    state: {
      current,
      saveState: 'idle',
      lastSavedAt: 0,
      saveError: null,
    },
    actions: {
      patchCurrent: vi.fn(),
    },
    dispatch: vi.fn(),
  } as unknown as Store
}

function fakeAutosave(): Autosave & { onChange: ReturnType<typeof vi.fn>; flush: ReturnType<typeof vi.fn> } {
  return {
    onChange: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    isDirty: () => false,
  } as unknown as Autosave & { onChange: ReturnType<typeof vi.fn>; flush: ReturnType<typeof vi.fn> }
}

const noop = () => {}

interface Opts {
  current?: Note | null
  draft?: string
  setDraft?: (s: string) => void
}

function renderEditor(opts: Opts = {}) {
  const current = opts.current === undefined ? note() : opts.current
  const store = fakeStore(current)
  const autosave = fakeAutosave()
  // 显式标注成 Mock，否则联合类型（真函数 | Mock）拿不到 .mock
  const setDraft = (opts.setDraft ?? vi.fn()) as ReturnType<typeof vi.fn>
  const utils = render(
    <Editor
      store={store}
      autosave={autosave}
      onTogglePin={noop}
      onPickColor={noop}
      onRemind={noop}
      onDelete={noop}
      onToggleTodos={noop}
      todosOpen={false}
      draft={opts.draft ?? current?.content ?? ''}
      setDraft={setDraft}
    />,
  )
  return { ...utils, store, autosave, setDraft }
}

describe('Editor 空状态', () => {
  it('没有选中便笺时给出 Ctrl K 引导，而不是空白', () => {
    renderEditor({ current: null })
    expect(screen.getByText(/左侧选一条便笺/)).toBeTruthy()
    // 空状态下不该出现正文输入框
    expect(screen.queryByPlaceholderText(/写点什么/)).toBeNull()
  })
})

describe('Editor 输入与保存', () => {
  it('输入同时通知 autosave 与 store（少一处就会丢字或界面不同步）', () => {
    const { autosave, store, setDraft } = renderEditor()
    const textarea = screen.getByPlaceholderText(/写点什么/)

    fireEvent.change(textarea, { target: { value: '新写的内容' } })

    expect(setDraft).toHaveBeenCalledWith('新写的内容')
    expect(autosave.onChange).toHaveBeenCalledWith('新写的内容')
    expect(store.actions.patchCurrent).toHaveBeenCalledWith({ content: '新写的内容' })
  })

  it('正文失焦即 flush（用户点到别处不能等防抖）', () => {
    const { autosave } = renderEditor()
    fireEvent.blur(screen.getByPlaceholderText(/写点什么/))
    expect(autosave.flush).toHaveBeenCalled()
  })
})

describe('Editor 待办入口', () => {
  it('工具条上有待办按钮，标题带完成进度', () => {
    renderEditor({ draft: '- [ ] 第一件\n- [x] 第二件\n普通段落' })
    // 底部条已改成抽屉，入口只剩这一个按钮 —— 它必须在，否则功能不可达
    expect(screen.getByTitle('待办还剩 1 项（共 2 项）')).toBeTruthy()
  })

  it('没有任何待办时按钮仍在，并提示怎么加（不能靠「有内容才出现」）', () => {
    renderEditor({ draft: '就是一段普通文字' })
    const btn = screen.getByTitle(/待办（Ctrl\+Enter/)
    expect(btn).toBeTruthy()
    // 没有待办就不该有徽标
    expect(btn.querySelector('.ed-badge')).toBeNull()
  })

  it('徽标显示未完成条数，全部完成时显示对勾', () => {
    const { container, unmount } = renderEditor({ draft: '- [ ] a\n- [ ] b\n- [x] c' })
    expect(container.querySelector('.ed-badge')?.textContent).toBe('2')
    unmount()

    const r2 = renderEditor({ draft: '- [x] a\n- [x] b' })
    const badge = r2.container.querySelector('.ed-badge')
    expect(badge?.textContent).toBe('✓')
    expect(badge?.classList.contains('done')).toBe(true)
  })

  it('点按钮回调，不自己开抽屉（开关状态归 App）', () => {
    const onToggleTodos = vi.fn()
    const store = fakeStore(note())
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={noop}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={onToggleTodos}
        todosOpen={false}
        draft="- [ ] a"
        setDraft={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTitle('待办还剩 1 项（共 1 项）'))
    expect(onToggleTodos).toHaveBeenCalledTimes(1)
  })

  it('抽屉展开时按钮处于 on 态', () => {
    const store = fakeStore(note())
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={noop}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={noop}
        todosOpen
        draft="- [ ] a"
        setDraft={vi.fn()}
      />,
    )
    const btn = screen.getByTitle('待办还剩 1 项（共 1 项）')
    expect(btn.className).toContain('on')
  })

  it('底部不再有 todo-strip（正文区不该被待办挤占）', () => {
    const { container } = renderEditor({ draft: '- [ ] a\n- [ ] b\n- [ ] c' })
    expect(container.querySelector('.todo-strip')).toBeNull()
  })
})

describe('Editor 顶部工具条', () => {
  it('置顶按钮的图标与标题随状态切换', () => {
    const pinned = renderEditor({ current: note({ pinned: true }) })
    expect(screen.getByTitle('取消置顶')).toBeTruthy()
    pinned.unmount()

    renderEditor({ current: note({ pinned: false }) })
    expect(screen.getByTitle('置顶')).toBeTruthy()
  })

  it('提醒按钮在无提醒时提示「设置提醒」，有提醒时显示时间', () => {
    const { unmount } = renderEditor({ current: note() })
    expect(screen.getByTitle('设置提醒')).toBeTruthy()
    unmount()

    renderEditor({
      current: note({ remindAt: Date.now() + 3600_000, remindState: 'pending' }),
    })
    expect(screen.queryByTitle('设置提醒')).toBeNull()
    // 1 小时后会走 fmtTime，形如「提醒 14:30」
    expect(screen.getByTitle(/^提醒 /)).toBeTruthy()
  })

  it('提醒已错过时按钮明确写「已错过」，不能只靠颜色区分', () => {
    renderEditor({
      current: note({ remindAt: Date.now() - 3600_000, remindState: 'missed' }),
    })
    expect(screen.getByTitle('提醒已错过')).toBeTruthy()
  })

  it('已提醒过的标注「已提醒」并带相对时间', () => {
    renderEditor({
      current: note({ remindAt: Date.now() - 60_000, remindState: 'fired' }),
    })
    expect(screen.getByTitle(/已提醒/)).toBeTruthy()
  })

  it('点颜色按钮回调对应色值，点当前色则取消', () => {
    const onPickColor = vi.fn()
    const store = fakeStore(note({ color: 'blue' }))
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={onPickColor}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={noop}
        todosOpen={false}
        draft=""
        setDraft={vi.fn()}
      />,
    )

    // 点当前已选的颜色 → 取消
    fireEvent.click(screen.getByTitle('蓝'))
    expect(onPickColor).toHaveBeenCalledWith(null)

    // 点另一个颜色 → 切换
    fireEvent.click(screen.getByTitle('黄'))
    expect(onPickColor).toHaveBeenCalledWith('yellow')
  })

  it('点「无标签」清空颜色', () => {
    const onPickColor = vi.fn()
    const store = fakeStore(note({ color: 'blue' }))
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={onPickColor}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={noop}
        todosOpen={false}
        draft=""
        setDraft={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTitle('无标签'))
    expect(onPickColor).toHaveBeenCalledWith(null)
  })

  it('删除按钮只是回调，不自己删（撤销逻辑归 App）', () => {
    const onDelete = vi.fn()
    const store = fakeStore(note())
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={noop}
        onRemind={noop}
        onDelete={onDelete}
        onToggleTodos={noop}
        todosOpen={false}
        draft=""
        setDraft={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })
})

describe('Editor 保存状态指示', () => {
  it.each([
    ['saving', /保存中/],
    ['fail', /未保存/],
  ] as const)('saveState=%s 时显示对应文案', (st, re) => {
    const store = {
      state: { current: note(), saveState: st, lastSavedAt: 0, saveError: '磁盘满' },
      actions: { patchCurrent: vi.fn() },
      dispatch: vi.fn(),
    } as unknown as Store
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={noop}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={noop}
        todosOpen={false}
        draft=""
        setDraft={vi.fn()}
      />,
    )
    expect(screen.getByText(re)).toBeTruthy()
  })

  it('saved 时显示「已保存」加相对时间', () => {
    const store = {
      state: { current: note(), saveState: 'saved', lastSavedAt: Date.now(), saveError: null },
      actions: { patchCurrent: vi.fn() },
      dispatch: vi.fn(),
    } as unknown as Store
    render(
      <Editor
        store={store}
        autosave={fakeAutosave()}
        onTogglePin={noop}
        onPickColor={noop}
        onRemind={noop}
        onDelete={noop}
        onToggleTodos={noop}
        todosOpen={false}
        draft=""
        setDraft={vi.fn()}
      />,
    )
    expect(screen.getByText(/已保存/)).toBeTruthy()
  })

  it('idle 且从未保存过时不显示任何状态文字（避免闪一个空壳）', () => {
    const { container } = renderEditor()
    const el = container.querySelector('.save-state')
    expect(el?.textContent?.trim()).toBe('')
  })
})

/* ---------- 待办键盘增强 ----------
 *
 * 纯函数在 lib/text.test.ts 里已经测透了，这里只测**接线**：
 * 按下某个键之后，正文是否真的被改、光标是否被放回去。
 * 这类「逻辑对但没挂上事件」的 bug，纯函数测试一条都发现不了。
 */
describe('Editor 待办键盘增强', () => {
  /** 受控 textarea 需要跟着 setDraft 更新 value，否则读不到新内容 */
  function renderControlled(initial: string) {
    const store = fakeStore(note({ content: initial }))
    const autosave = fakeAutosave()
    const setDraft = vi.fn()
    function Wrap() {
      const [v, setV] = useState(initial)
      return (
        <Editor
          store={store}
          autosave={autosave}
          onTogglePin={noop}
          onPickColor={noop}
          onRemind={noop}
          onDelete={noop}
          onToggleTodos={noop}
          todosOpen={false}
          draft={v}
          setDraft={(s: string) => {
            setDraft(s)
            setV(s)
          }}
        />
      )
    }
    render(<Wrap />)
    const ta = screen.getByPlaceholderText(/写点什么/) as HTMLTextAreaElement
    return { ta, setDraft, autosave, store }
  }

  it('Ctrl+Enter 把光标所在行变成待办（不是往下插一行）', () => {
    const { ta, setDraft } = renderControlled('第一行')
    ta.setSelectionRange(3, 3)
    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true })
    // 原文字成为待办正文，光标行不动 —— 用户想标记的就是眼前这一行
    expect(setDraft).toHaveBeenCalledWith('- [ ] 第一行')
  })

  it('Ctrl+Enter 在已是待办的行上不接管', () => {
    // 这条原来叫「在已选中的多行上不接管」，但实际测的是 (10,10)
    // 一个单行光标 —— 名字和内容对不上，而且名字里那句「多行不接管」
    // 正是被用户推翻的旧设计（用户原话：选中文本时加待办应该算一个 item）。
    // 现在多行要接管，这条退回它真正在测的东西：已是待办则不动。
    const { ta, setDraft } = renderControlled('- [ ] 已经是待办')
    ta.setSelectionRange(10, 10)
    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('Ctrl+Enter 选中多行时每一行都变成待办', () => {
    const { ta, setDraft } = renderControlled('aaa\nbbb\nccc')
    ta.setSelectionRange(0, 11)
    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true })
    expect(setDraft).toHaveBeenCalledWith('- [ ] aaa\n- [ ] bbb\n- [ ] ccc')
  })

  it('Ctrl+Enter 选中多行后选区仍框住改造结果', async () => {
    // rAF 里的断言如果直接写在回调里，测试函数早就返回了，失败也抓不到。
    // 这里用 vi.waitFor 真正等一帧。
    const { ta } = renderControlled('aaa\nbbb')
    ta.setSelectionRange(0, 7)
    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true })
    await vi.waitFor(() => {
      // 选区没被折叠成光标：用户能立刻看到哪几行被改了
      expect(ta.selectionStart).toBe(0)
      expect(ta.selectionEnd).toBeGreaterThan(0)
    })
  })

  it('DOM 值与 state 不一致时，以 DOM 为准（坐标必须与文本同源）', () => {
    // 这是一次真机偶发失败挖出来的缺陷。
    //
    // selectionStart/End 是 DOM 的坐标，draft 是 React state。用户刚敲完、
    // React 还没提交这一帧时两者会不一致：「用 DOM 的坐标切 state 的文本」
    // 切出来的内容就是错的。真机当时表现为「送进去 29 字符、首行被截空、
    // 行数从 4 变 3」，重跑还不复现（典型竞态）。
    //
    // 渲染 prop 是 4 行，但把 DOM 的 value 改成 3 行、并按 3 行的坐标设选区。
    // 正确实现（读 el.value）会得到 3 行全变待办；
    // 错误实现（读 draft）会拿 3 行的坐标去切 4 行的文本，切出乱七八糟的结果。
    const { ta, setDraft } = renderControlled('L1\nL2\nL3\nL4')
    const domVal = 'A\nB\nC'
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!
    setter.call(ta, domVal)
    ta.setSelectionRange(0, domVal.length)

    fireEvent.keyDown(ta, { key: 'Enter', ctrlKey: true })

    expect(setDraft).toHaveBeenCalledWith('- [ ] A\n- [ ] B\n- [ ] C')
  })

  it('待办行尾按 Enter 续写，且不产生普通换行', () => {
    const { ta, setDraft } = renderControlled('- [ ] 买牛奶')
    ta.setSelectionRange(10, 10)
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(setDraft).toHaveBeenCalledWith('- [ ] 买牛奶\n- [ ] ')
  })

  it('普通文本行按 Enter 不接管（交给浏览器换行）', () => {
    const { ta, setDraft } = renderControlled('普通一行')
    ta.setSelectionRange(4, 4)
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('Ctrl+D 勾选当前待办', () => {
    const { ta, setDraft } = renderControlled('- [ ] 买牛奶')
    ta.setSelectionRange(5, 5)
    fireEvent.keyDown(ta, { key: 'd', ctrlKey: true })
    expect(setDraft).toHaveBeenCalledWith('- [x] 买牛奶')
  })

  it('Ctrl+; 在光标处插入时间戳，并留一个空格', () => {
    // 会议记录、日志式便笺的第一句常常就是时间；手打既慢又容易错。
    const { ta, setDraft } = renderControlled('会议：')
    ta.setSelectionRange(3, 3)
    fireEvent.keyDown(ta, { key: ';', ctrlKey: true })

    const next = setDraft.mock.calls[0]?.[0] as string
    // 时间戳格式必须是「可回看的绝对时间」，不接受「今天 9:00」这种相对表述
    expect(next).toMatch(/^会议：\d{4}-\d{2}-\d{2} \d{2}:\d{2} $/)
  })

  it('Ctrl+; 把时间戳插在光标处，而不是末尾', () => {
    const { ta, setDraft } = renderControlled('AB')
    ta.setSelectionRange(1, 1)
    fireEvent.keyDown(ta, { key: ';', ctrlKey: true })

    const next = setDraft.mock.calls[0]?.[0] as string
    expect(next.startsWith('A')).toBe(true)
    expect(next.endsWith('B')).toBe(true)
  })

  it('有选区时 Ctrl+D 不接管（那是用户想复制/查找）', () => {
    const { ta, setDraft } = renderControlled('- [ ] 买牛奶')
    ta.setSelectionRange(2, 6)
    fireEvent.keyDown(ta, { key: 'd', ctrlKey: true })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('输入法组词时按 Enter 绝不能插待办', () => {
    const { ta, setDraft } = renderControlled('- [ ] 买牛奶')
    ta.setSelectionRange(10, 10)
    // nativeEvent.isComposing 才是关键：拼音选词时 Enter 是这个状态
    fireEvent.keyDown(ta, { key: 'Enter', isComposing: true })
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('行首敲 [] 后自动补成标准待办', () => {
    const { ta, setDraft } = renderControlled('')
    // 模拟用户刚敲完 "[]"，光标在末尾
    fireEvent.change(ta, { target: { value: '[]', selectionStart: 2 } })
    expect(setDraft).toHaveBeenCalledWith('- [ ] ')
  })

  it('行内出现的 [] 不被改写', () => {
    const { ta, setDraft } = renderControlled('')
    fireEvent.change(ta, { target: { value: '数组 arr[] 后面', selectionStart: 12 } })
    expect(setDraft).toHaveBeenCalledWith('数组 arr[] 后面')
  })

  it('Shift+Enter 不被接管（要用来在待办里换行）', () => {
    const { ta, setDraft } = renderControlled('- [ ] 买牛奶')
    ta.setSelectionRange(10, 10)
    fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true })
    expect(setDraft).not.toHaveBeenCalled()
  })
})
