// @vitest-environment jsdom
/** 贴纸正文区。
 *
 *  与待办抽屉共用语义（整行可点 = 切换），但多了一个「只读」态 ——
 *  它正是这个功能唯一的正确性防线：主窗在看这条时，贴纸点下去必须
 *  什么都不发生。所以这里重点测「点不动」而不是「点得动」。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { StickerBody } from './StickerBody'

function setup(over: Partial<React.ComponentProps<typeof StickerBody>> = {}) {
  const props: React.ComponentProps<typeof StickerBody> = {
    content: '- [ ] 买牛奶\n- [x] 交周报\n普通一行',
    color: 'yellow',
    canWrite: true,
    pinned: true,
    onToggle: vi.fn(),
    onTogglePin: vi.fn(),
    onOpenInMain: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  return { ...render(<StickerBody {...props} />), props }
}

describe('StickerBody', () => {
  it('标题取正文首个非空行，待办标记不算标题', () => {
    const { container } = setup()
    // 注意别用 getByText('买牛奶')：标题和待办的文字是同一个词，
    // 会命中两处。要断言的是「标题元素里是什么」。
    expect(container.querySelector('.sk-title')?.textContent).toBe('买牛奶')
  })

  it('非待办行只展示，不生成勾选控件', () => {
    setup()
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes).toHaveLength(2)
    expect(screen.getByText('普通一行')).toBeTruthy()
  })

  it('已完成的项带 done 状态且留在原位', () => {
    const { container } = setup()
    const rows = [...container.querySelectorAll('.sk-todo')]
    expect(rows).toHaveLength(2)
    expect(rows[0]?.className).not.toContain('done')
    expect(rows[1]?.className).toContain('done')
  })

  it('可写时点整行就切换，并带上行号与该行正文', () => {
    const { props } = setup()
    const rows = screen.getAllByRole('checkbox')
    fireEvent.click(rows[1]!)
    // 行号是正文里的真实行号（第 2 行），不是待办序号（第 1 个）
    expect(props.onToggle).toHaveBeenCalledWith(1, '交周报')
  })

  it('可写时 Enter 与空格都能切换', () => {
    const { props } = setup()
    const rows = screen.getAllByRole('checkbox')
    fireEvent.keyDown(rows[0]!, { key: 'Enter' })
    fireEvent.keyDown(rows[0]!, { key: ' ' })
    expect(props.onToggle).toHaveBeenCalledTimes(2)
  })

  /** 主窗正在看这条时的关键行为：只读。 */
  it('只读时点下去什么都不发生', () => {
    const { props } = setup({ canWrite: false })
    const rows = screen.getAllByRole('checkbox')
    fireEvent.click(rows[0]!)
    fireEvent.keyDown(rows[0]!, { key: 'Enter' })
    expect(props.onToggle).not.toHaveBeenCalled()
  })

  it('只读时明确说出来，而不是静默失效', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('status').textContent).toContain('只读')
  })

  it('只读时待办行不进 Tab 序列（别让键盘用户卡在一堆点不动的东西上）', () => {
    setup({ canWrite: false })
    for (const el of screen.getAllByRole('checkbox')) {
      expect(el.getAttribute('tabindex')).toBe('-1')
    }
  })

  it('每行的可访问名就是该行文字，不含顶栏按钮的标签', () => {
    setup()
    // 这一条防的是「role=checkbox 把后代文本全拼进名字」的老问题：
    // 动作按钮放在顶栏而不是行内，名字才干净。
    expect(screen.getByRole('checkbox', { name: '买牛奶' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: '交周报' })).toBeTruthy()
  })

  it('顶栏三个动作各自打到对应回调', () => {
    const { props } = setup()
    fireEvent.click(screen.getByRole('button', { name: '取消置顶' }))
    fireEvent.click(screen.getByRole('button', { name: '在主窗打开' }))
    fireEvent.click(screen.getByRole('button', { name: '撕掉这张贴纸' }))
    expect(props.onTogglePin).toHaveBeenCalledTimes(1)
    expect(props.onOpenInMain).toHaveBeenCalledTimes(1)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  /** 顶栏按钮要能用键盘操作：它们是 tabIndex=0 的，只响应鼠标等于骗人。 */
  it('顶栏三个动作都能用 Enter / 空格触发', () => {
    const { props } = setup()
    const pin = screen.getByRole('button', { name: '取消置顶' })
    const open = screen.getByRole('button', { name: '在主窗打开' })
    const close = screen.getByRole('button', { name: '撕掉这张贴纸' })

    fireEvent.keyDown(pin, { key: 'Enter' })
    fireEvent.keyDown(open, { key: 'Enter' })
    fireEvent.keyDown(close, { key: ' ' })

    expect(props.onTogglePin).toHaveBeenCalledTimes(1)
    expect(props.onOpenInMain).toHaveBeenCalledTimes(1)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('顶栏按钮上按其他键不触发', () => {
    const { props } = setup()
    fireEvent.keyDown(screen.getByRole('button', { name: '取消置顶' }), { key: 'a' })
    expect(props.onTogglePin).not.toHaveBeenCalled()
  })

  it('未置顶时按钮文案变成「置顶」', () => {
    setup({ pinned: false })
    expect(screen.getByRole('button', { name: '置顶' })).toBeTruthy()
  })

  it('有颜色时画一条强调色，没有就不画', () => {
    const { container, unmount } = setup({ color: 'blue' })
    expect(container.querySelector('.sk-accent')?.getAttribute('style')).toContain(
      'var(--c-blue)',
    )
    unmount()

    const r2 = setup({ color: null })
    expect(r2.container.querySelector('.sk-accent')?.getAttribute('style')).toBeNull()
  })

  it('空正文给一个占位标题，不留空条', () => {
    setup({ content: '' })
    expect(screen.getByText('未命名')).toBeTruthy()
  })

  it('待办正文为空时显示「（空）」但仍可点', () => {
    const { props, container } = setup({ content: '- [ ]' })
    const row = container.querySelector('.sk-todo')
    expect(row).toBeTruthy()
    fireEvent.click(row as Element)
    expect(props.onToggle).toHaveBeenCalledWith(0, '')
  })
})
