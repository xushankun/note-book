// @vitest-environment jsdom
/** 待办抽屉。
 *
 *  这个组件取代了原来的 `.todo-strip` 底部条，测的重点也就跟着变：
 * 不再是「底部有没有那一条」，而是**抽屉里的操作有没有真的落到正文上**，
 * 以及「点条目能不能跳回正文」——那是抽屉相对底部条新增的能力。
 */

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TodoDrawer } from './TodoDrawer'

interface Opts {
  draft?: string
  jumpTo?: (line: number) => void
  onClose?: () => void
  onChange?: (next: string) => void
}

function renderDrawer(opts: Opts = {}) {
  const onChange = vi.fn(opts.onChange)
  const onJumpToLine = vi.fn(opts.jumpTo)
  const onClose = vi.fn(opts.onClose)
  const utils = render(
    <TodoDrawer
      draft={opts.draft ?? ''}
      onChange={onChange}
      onJumpToLine={onJumpToLine}
      onClose={onClose}
    />,
  )
  return { ...utils, onChange, onJumpToLine, onClose }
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

  it('已完成的排到末尾，但一条都不隐藏', () => {
    const { container } = renderDrawer({
      draft: '- [x] 已做\n- [ ] 未做 A\n- [x] 也做了\n- [ ] 未做 B',
    })
    const labels = Array.from(container.querySelectorAll('.todo-label')).map(
      (el) => el.textContent,
    )
    // 未完成保持正文顺序在前，已完成的沉到后面
    expect(labels).toEqual(['未做 A', '未做 B', '已做', '也做了'])
  })
})

describe('TodoDrawer 勾选', () => {
  it('勾选要把 [x] 写进正文，而不是只改界面', () => {
    const { onChange } = renderDrawer({ draft: '- [ ] 买菜' })
    fireEvent.click(screen.getByTitle('标记为完成'))

    const written = (onChange.mock.calls[0]?.[0] ?? '') as string
    // 正文里必须真的写入 [x]，否则重开这条便笺又变回未完成
    expect(written).toBe('- [x] 买菜')
  })

  it('已完成可以取消勾选', () => {
    const { onChange } = renderDrawer({ draft: '- [x] 已完成的事' })
    fireEvent.click(screen.getByTitle('标记为未完成'))
    expect(onChange).toHaveBeenCalledWith('- [ ] 已完成的事')
  })

  it('勾选多行里的某一条只动那一行', () => {
    const { onChange } = renderDrawer({ draft: '- [ ] a\n- [ ] b\n- [ ] c' })
    // 第 2 项的勾选框（索引 1）
    fireEvent.click(screen.getAllByTitle('标记为完成')[1]!)
    expect(onChange).toHaveBeenCalledWith('- [ ] a\n- [x] b\n- [ ] c')
  })
})

describe('TodoDrawer 跳转正文', () => {
  it('点待办文字回调行号，行号是正文里的真实行', () => {
    const { onJumpToLine } = renderDrawer({ draft: '开头一句\n- [ ] 第二行\n结尾' })
    fireEvent.click(screen.getByText('第二行'))
    // 行号从 0 起，且必须计入前面那句普通文字 —— 差一行就跳到别处去了
    expect(onJumpToLine).toHaveBeenCalledWith(1)
  })

  it('点文字不会顺带改正文（勾选框和文字是两件事）', () => {
    const { onChange, onJumpToLine } = renderDrawer({ draft: '- [ ] 某项' })
    fireEvent.click(screen.getByText('某项'))
    expect(onJumpToLine).toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('已完成项排在前面时，行号仍指向正文原位置', () => {
    // 排序只影响显示顺序，不能影响行号 —— 否则点已完成项会跳错行
    const { onJumpToLine } = renderDrawer({ draft: '- [x] 做完了\n- [ ] 没做' })
    fireEvent.click(screen.getByText('做完了'))
    expect(onJumpToLine).toHaveBeenCalledWith(0)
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
