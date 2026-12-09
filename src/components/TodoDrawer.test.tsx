// @vitest-environment jsdom
/** 待办抽屉。
 *
 *  v0.3.4 把交互分工改了一次，这个文件跟着重写了大半：
 *
 *   旧：点勾选框 → 勾选；点文字 → 跳回正文；已完成沉到末尾
 *   新：整行点击 → 勾选；文字旁的悬停按钮 → 复制 / 定位；顺序恒等于正文
 *
 *  所以这里的断言重点也变了：不再验「点文字会不会跳」，而是
 *  **「点文字会不会勾选」和「顺序在勾选前后都不动」**——这两条正是本次
 *  改动的全部理由，回归测试必须盯住它们。
 */

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TodoDrawer } from './TodoDrawer'

interface Opts {
  draft?: string
  jumpTo?: (line: number) => void
  onClose?: () => void
  onChange?: (next: string) => void
  onCopy?: (text: string) => void
}

function renderDrawer(opts: Opts = {}) {
  const onChange = vi.fn(opts.onChange)
  const onJumpToLine = vi.fn(opts.jumpTo)
  const onClose = vi.fn(opts.onClose)
  const onCopy = vi.fn(opts.onCopy)
  const utils = render(
    <TodoDrawer
      draft={opts.draft ?? ''}
      onChange={onChange}
      onJumpToLine={onJumpToLine}
      onClose={onClose}
      onCopy={onCopy}
    />,
  )
  return { ...utils, onChange, onJumpToLine, onClose, onCopy }
}

/** 列表当前显示的文字顺序 —— 专门用来钉「勾选不挪位置」。 */
function labelsInOrder(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.todo-label')).map((el) => el.textContent ?? '')
}

describe('TodoDrawer 列表', () => {
  it('标题显示完成进度', () => {
    renderDrawer({ draft: '- [ ] 第一件\n- [x] 第二件\n普通段落' })
    expect(screen.getByText('待办 1/2')).toBeTruthy()
    expect(screen.getByText('第一件')).toBeTruthy()
    expect(screen.getByText('第二件')).toBeTruthy()
  })

  it('没有待办时给引导而不是空抽屉', () => {
    renderDrawer({ draft: '就是一段普通文字' })
    expect(screen.getByText('这条便笺还没有待办')).toBeTruthy()
    expect(screen.getByText(/Ctrl/)).toBeTruthy()
  })

  it('待办内容为空时显示占位符，不是空白一行', () => {
    renderDrawer({ draft: '- [ ] ' })
    expect(screen.getByText('（空）')).toBeTruthy()
  })

  it('不截断：11 项全部列出（底部条时代只显示 8 项）', () => {
    const draft = Array.from({ length: 11 }, (_, i) => `- [ ] 第 ${i + 1} 项`).join('\n')
    renderDrawer({ draft })
    // 抽屉是滚动容器，没必要再截断 —— 这正是它比底部条强的地方
    expect(screen.getByText('第 1 项')).toBeTruthy()
    expect(screen.getByText('第 11 项')).toBeTruthy()
  })

  it('已完成的项留在原位，不沉到末尾', () => {
    // 这条是 v0.3.4 的核心回归点。旧实现会排成
    // ['未做 A', '未做 B', '已做', '也做了']，导致
    // 「连点勾错」和「勾错了得滚下去找」两个问题。
    const { container } = renderDrawer({
      draft: '- [x] 已做\n- [ ] 未做 A\n- [x] 也做了\n- [ ] 未做 B',
    })
    expect(labelsInOrder(container)).toEqual(['已做', '未做 A', '也做了', '未做 B'])
  })

  it('顺序与正文行序严格一致', () => {
    // 不只是"混在一起"，而是要**和正文一模一样**：
    // 用户一边看列表一边对照正文，行序一致才不会读错位。
    const { container } = renderDrawer({
      draft: '开头\n- [ ] 甲\n- [x] 乙\n中间段落\n- [ ] 丙',
    })
    expect(labelsInOrder(container)).toEqual(['甲', '乙', '丙'])
  })
})

describe('TodoDrawer 勾选（整行可点）', () => {
  it('点文字就把 [x] 写进正文，而不是跳转', () => {
    const { onChange, onJumpToLine } = renderDrawer({ draft: '- [ ] 买菜' })
    fireEvent.click(screen.getByText('买菜'))

    // 正文里必须真的写入 [x]，否则重开这条便笺又变回未完成
    expect(onChange).toHaveBeenCalledWith('- [x] 买菜')
    // 而且**不能**顺带跳走 —— 这是本次改动最容易回退成旧行为的地方
    expect(onJumpToLine).not.toHaveBeenCalled()
  })

  it('点勾选框本身也是切换（不能因为去掉它的 onClick 就失灵）', () => {
    // 勾选框现在是 span + aria-hidden，靠事件冒泡到行容器。
    // 若有人给它加回 stopPropagation，这条会立刻红。
    const { container, onChange } = renderDrawer({ draft: '- [ ] 买菜' })
    fireEvent.click(container.querySelector('.todo-box')!)
    expect(onChange).toHaveBeenCalledWith('- [x] 买菜')
  })

  it('已完成可以取消勾选', () => {
    const { onChange } = renderDrawer({ draft: '- [x] 已完成的事' })
    fireEvent.click(screen.getByText('已完成的事'))
    expect(onChange).toHaveBeenCalledWith('- [ ] 已完成的事')
  })

  it('多行里点某一条只动那一行', () => {
    const { onChange } = renderDrawer({ draft: '- [ ] a\n- [ ] b\n- [ ] c' })
    fireEvent.click(screen.getByText('b'))
    expect(onChange).toHaveBeenCalledWith('- [ ] a\n- [x] b\n- [ ] c')
  })

  it('Enter 与空格都能切换（键盘入口）', () => {
    const { container, onChange } = renderDrawer({ draft: '- [ ] 用键盘勾' })
    const row = container.querySelector('.todo-item')!
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith('- [x] 用键盘勾')
    fireEvent.keyDown(row, { key: ' ' })
    expect(onChange).toHaveBeenLastCalledWith('- [x] 用键盘勾')
  })

  it('行容器带 checkbox 语义与选中态', () => {
    // 光有 role 不够：aria-checked 没跟着 done 走的话，
    // 读屏用户听到的永远是"未选中"。
    const { container } = renderDrawer({ draft: '- [ ] 未做\n- [x] 已做' })
    const rows = Array.from(container.querySelectorAll('.todo-item'))
    expect(rows[0]?.getAttribute('role')).toBe('checkbox')
    expect(rows[0]?.getAttribute('aria-checked')).toBe('false')
    expect(rows[1]?.getAttribute('aria-checked')).toBe('true')
  })

  /**
   * 可访问名必须只是这条待办的文字。
   *
   * 不加 aria-label 时 `role="checkbox"` 会把**所有后代文本**拼进名字，
   * 读屏软件会把每条念成「买牛奶 复制这一条 跳到正文这一行」——
   * 听起来像这一项叫「复制这一条」。实测
   * （Accessibility.getFullAXTree）确认过这个拼接行为。
   */
  it('可访问名就是待办文字，不含次要动作的标签', () => {
    const { container } = renderDrawer({ draft: '- [ ] 买牛奶\n- [x] 交周报' })
    const rows = Array.from(container.querySelectorAll('.todo-item'))
    const name = rows[0]?.getAttribute('aria-label')
    expect(name).toBe('买牛奶')
    expect(name).not.toContain('复制')
    expect(name).not.toContain('跳到正文')
    // aria-label 不该顺手把两个次要动作从树里抹掉
    expect(container.querySelectorAll('.todo-act[role="button"]').length).toBe(4)
  })
})

describe('TodoDrawer 次要动作', () => {
  it('复制按钮复制的是纯文字，不带 - [ ] 前缀', () => {
    // 带前缀复制出去，粘到别处就是一行 Markdown；用户点「复制」想要的是
    // 这句话本身（多半是发给别人）。
    const { onCopy, onChange } = renderDrawer({ draft: '- [ ] 修打印机' })
    fireEvent.click(screen.getByTitle('复制这一条'))
    expect(onCopy).toHaveBeenCalledWith('修打印机')
    // 复制不能顺带勾选 —— 事件必须 stopPropagation
    expect(onChange).not.toHaveBeenCalled()
  })

  it('定位按钮才跳正文，并且不勾选', () => {
    const { onJumpToLine, onChange } = renderDrawer({
      draft: '开头一句\n- [ ] 第二行\n结尾',
    })
    fireEvent.click(screen.getByTitle('跳到正文这一行'))
    // 行号从 0 起，且必须计入前面那句普通文字 —— 差一行就跳到别处去了
    expect(onJumpToLine).toHaveBeenCalledWith(1)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('已完成项的定位行号仍指向正文原位置', () => {
    // 顺序不再重排，但行号本来就来自 parseTodos，这里守一道防回归
    const { onJumpToLine } = renderDrawer({ draft: '- [x] 做完了\n- [ ] 没做' })
    fireEvent.click(screen.getAllByTitle('跳到正文这一行')[0]!)
    expect(onJumpToLine).toHaveBeenCalledWith(0)
  })

  it('没传 onCopy 时点复制不会抛', () => {
    // onCopy 是可选属性，漏传不该炸掉整个抽屉
    const onChange = vi.fn()
    render(
      <TodoDrawer draft="- [ ] 某项" onChange={onChange} onJumpToLine={vi.fn()} onClose={vi.fn()} />,
    )
    expect(() => fireEvent.click(screen.getByTitle('复制这一条'))).not.toThrow()
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('TodoDrawer 底部进度', () => {
  it('显示还剩几项', () => {
    renderDrawer({ draft: '- [ ] a\n- [ ] b\n- [x] c' })
    expect(screen.getByText('还剩 2 项')).toBeTruthy()
  })

  it('全部完成时明说，而不是显示「还剩 0 项」', () => {
    renderDrawer({ draft: '- [x] a\n- [x] b' })
    expect(screen.getByText('全部完成')).toBeTruthy()
    expect(screen.queryByText(/还剩 0 项/)).toBeNull()
  })

  it('没有待办时不显示底部条（避免空壳）', () => {
    const { container } = renderDrawer({ draft: '没有待办' })
    expect(container.querySelector('.todo-foot')).toBeNull()
  })
})

describe('TodoDrawer 关闭', () => {
  it('点关闭按钮回调 onClose', () => {
    const { onClose } = renderDrawer({ draft: '- [ ] a' })
    fireEvent.click(screen.getByTitle('关闭'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('按 Esc 也能关（抽屉的通用约定）', () => {
    const { onClose } = renderDrawer({ draft: '- [ ] a' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
