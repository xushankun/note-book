// @vitest-environment jsdom
/** 待办抽屉。
 *
 *  v0.4.1 把行内最后两个图标（复制 / 定位）撤掉了，交互回到一条主线：
 *  **整行点击 = 勾选**，顺序恒等于正文。所以这里盯三件事：
 *
 *   1. 点文字、点勾选框都只切换勾选，不做别的事
 *   2. 勾选前后位置不动（连点不会勾错，勾错了也不用滚下去找）
 *   3. 两行装不下时，鼠标停在那一行上会按行的位置浮出全文；
 *      装得下就什么都不弹 —— 否则每个短待办都要被一个同样内容的气泡盖一下
 */

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { TodoDrawer } from './TodoDrawer'

function renderDrawer(draft = '', onClose: () => void = vi.fn()) {
  const onChange = vi.fn()
  const utils = render(<TodoDrawer draft={draft} onChange={onChange} onClose={onClose} />)
  return { ...utils, onChange, onClose }
}

/** 列表当前显示的文字顺序 —— 专门用来钉「勾选不挪位置」。 */
function labelsInOrder(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.todo-label')).map((el) => el.textContent ?? '')
}

/** jsdom 没有布局引擎，scrollHeight / clientHeight 恒为 0。
 *  「这一行有没有被截断」只能靠把这两个值设成想要的样子来验证。 */
function clampAs(el: Element, scroll: number, client: number) {
  Object.defineProperty(el, 'scrollHeight', { value: scroll, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: client, configurable: true })
}

const LONG = '把会议室的白板擦干净并拍照发到群里，顺便确认下周三的评审会时间有没有改'

describe('TodoDrawer 列表', () => {
  it('标题显示完成进度', () => {
    renderDrawer('- [ ] 第一件\n- [x] 第二件\n普通段落')
    expect(screen.getByText('待办 1/2')).toBeTruthy()
    expect(screen.getByText('第一件')).toBeTruthy()
    expect(screen.getByText('第二件')).toBeTruthy()
  })

  it('没有待办时给引导而不是空抽屉', () => {
    renderDrawer('就是一段普通文字')
    expect(screen.getByText('这条便笺还没有待办')).toBeTruthy()
    expect(screen.getByText(/Ctrl/)).toBeTruthy()
  })

  it('待办内容为空时显示占位符，不是空白一行', () => {
    renderDrawer('- [ ] ')
    expect(screen.getByText('（空）')).toBeTruthy()
  })

  it('不截断：11 项全部列出（底部条时代只显示 8 项）', () => {
    const draft = Array.from({ length: 11 }, (_, i) => `- [ ] 第 ${i + 1} 项`).join('\n')
    renderDrawer(draft)
    expect(screen.getByText('第 1 项')).toBeTruthy()
    expect(screen.getByText('第 11 项')).toBeTruthy()
  })

  it('已完成的项留在原位，不沉到末尾', () => {
    const { container } = renderDrawer('- [x] 已做\n- [ ] 未做 A\n- [x] 也做了\n- [ ] 未做 B')
    expect(labelsInOrder(container)).toEqual(['已做', '未做 A', '也做了', '未做 B'])
  })

  it('顺序与正文行序严格一致', () => {
    const { container } = renderDrawer('开头\n- [ ] 甲\n- [x] 乙\n中间段落\n- [ ] 丙')
    expect(labelsInOrder(container)).toEqual(['甲', '乙', '丙'])
  })
})

describe('TodoDrawer 勾选（整行可点）', () => {
  it('点文字就把 [x] 写进正文', () => {
    const { onChange } = renderDrawer('- [ ] 买菜')
    fireEvent.click(screen.getByText('买菜'))
    expect(onChange).toHaveBeenCalledWith('- [x] 买菜')
  })

  it('点勾选框本身也是切换（不能因为去掉它的 onClick 就失灵）', () => {
    // 勾选框是 span + aria-hidden，靠事件冒泡到行容器。
    // 若有人给它加回 stopPropagation，这条会立刻红。
    const { container, onChange } = renderDrawer('- [ ] 买菜')
    fireEvent.click(container.querySelector('.todo-box')!)
    expect(onChange).toHaveBeenCalledWith('- [x] 买菜')
  })

  it('已完成可以取消勾选', () => {
    const { onChange } = renderDrawer('- [x] 已完成的事')
    fireEvent.click(screen.getByText('已完成的事'))
    expect(onChange).toHaveBeenCalledWith('- [ ] 已完成的事')
  })

  it('多行里点某一条只动那一行', () => {
    const { onChange } = renderDrawer('- [ ] a\n- [ ] b\n- [ ] c')
    fireEvent.click(screen.getByText('b'))
    expect(onChange).toHaveBeenCalledWith('- [ ] a\n- [x] b\n- [ ] c')
  })

  it('Enter 与空格都能切换（键盘入口）', () => {
    const { container, onChange } = renderDrawer('- [ ] 用键盘勾')
    const row = container.querySelector('.todo-item')!
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith('- [x] 用键盘勾')
    fireEvent.keyDown(row, { key: ' ' })
    expect(onChange).toHaveBeenLastCalledWith('- [x] 用键盘勾')
  })

  it('行容器带 checkbox 语义与选中态', () => {
    const { container } = renderDrawer('- [ ] 未做\n- [x] 已做')
    const rows = Array.from(container.querySelectorAll('.todo-item'))
    expect(rows[0]?.getAttribute('role')).toBe('checkbox')
    expect(rows[0]?.getAttribute('aria-checked')).toBe('false')
    expect(rows[1]?.getAttribute('aria-checked')).toBe('true')
  })

  it('可访问名就是待办文字', () => {
    const { container } = renderDrawer('- [ ] 买牛奶\n- [x] 交周报')
    const rows = Array.from(container.querySelectorAll('.todo-item'))
    expect(rows[0]?.getAttribute('aria-label')).toBe('买牛奶')
    expect(rows[1]?.getAttribute('aria-label')).toBe('交周报')
  })
})

describe('TodoDrawer 行内动作已撤掉', () => {
  it('不再有复制 / 定位按钮（v0.4.1 把宽度还给文字）', () => {
    const { container } = renderDrawer('- [ ] 修打印机\n- [x] 交周报')
    expect(container.querySelectorAll('.todo-act').length).toBe(0)
    expect(container.querySelectorAll('.todo-acts').length).toBe(0)
    expect(screen.queryByTitle('复制这一条')).toBeNull()
    expect(screen.queryByTitle('跳到正文这一行')).toBeNull()
  })

  it('文字没有被截在数据层：全文始终在 DOM 里，只是视觉上省略', () => {
    // 悬停气泡显示的是同一份文本。若哪天为了「省略」把字符串也切了，
    // 气泡里就只剩半句话 —— 这条防的就是那种「优化」。
    const { container } = renderDrawer(`- [ ] ${LONG}`)
    expect(container.querySelector('.todo-label')?.textContent).toBe(LONG)
  })
})

describe('TodoDrawer 悬停看全文', () => {
  it('被截断的行：悬停浮出全文气泡', () => {
    const { container } = renderDrawer(`- [ ] ${LONG}`)
    const row = container.querySelector('.todo-item')!
    // 两行 13.5px/1.6 ≈ 43px，内容溢出了
    clampAs(container.querySelector('.todo-label')!, 64, 43)

    fireEvent.mouseOver(row)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toBe(LONG)
    // 气泡位置按行算（fixed），不是固定在某个角落
    expect(tip.getAttribute('style')).toContain('left')
  })

  it('装得下的行：悬停不弹（否则每个短待办都被同样的字盖一遍）', () => {
    const { container } = renderDrawer('- [ ] 买菜')
    const row = container.querySelector('.todo-item')!
    clampAs(container.querySelector('.todo-label')!, 21, 21)

    fireEvent.mouseOver(row)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('移开就收起', () => {
    const { container } = renderDrawer(`- [ ] ${LONG}`)
    const row = container.querySelector('.todo-item')!
    clampAs(container.querySelector('.todo-label')!, 64, 43)

    fireEvent.mouseOver(row)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.mouseOut(row)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('列表滚动时收起（fixed 气泡不会跟着行走）', () => {
    const { container } = renderDrawer(`- [ ] ${LONG}`)
    const row = container.querySelector('.todo-item')!
    clampAs(container.querySelector('.todo-label')!, 64, 43)

    fireEvent.mouseOver(row)
    expect(screen.getByRole('tooltip')).toBeTruthy()

    /* v0.4.1：收起改由 useTip 统一监听 scroll（document 捕获阶段）承担，
       不再在 .todo-list 上挂 onWheel —— wheel 只盖住鼠标滚轮，键盘翻页、
       拖滚动条都收不起来。这里派发 scroll 才对应真实行为。 */
    fireEvent.scroll(container.querySelector('.todo-list')!)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

describe('TodoDrawer 进度条', () => {
  it('显示还剩几项', () => {
    renderDrawer('- [ ] a\n- [ ] b\n- [x] c')
    expect(screen.getByText('还剩 2 项')).toBeTruthy()
  })

  it('全部完成时明说，而不是显示「还剩 0 项」', () => {
    renderDrawer('- [x] a\n- [x] b')
    expect(screen.getByText('全部完成')).toBeTruthy()
    expect(screen.queryByText(/还剩 0 项/)).toBeNull()
  })

  it('没有待办时不显示进度条（避免空壳）', () => {
    const { container } = renderDrawer('没有待办')
    expect(container.querySelector('.todo-foot')).toBeNull()
  })

  /* 位置回归：这条锁的是「进度条跟着列表走，而不是钉在抽屉底沿」。
   *
   * 曾经它放在 Drawer 的 footer 槽位里（.drawer-foot），于是三五条待办时
   * 列表下面空一大片、进度条孤零零贴在窗口最下沿。挪回槽位就说明改动被
   * 回滚了 —— 光断言"有 .todo-foot"是抓不住的，它在两个位置都存在。 */
  it('进度条在列表内部且吸顶，不挂在抽屉底部槽位', () => {
    const { container } = renderDrawer('- [ ] a\n- [x] b')
    const foot = container.querySelector('.todo-foot')
    expect(foot).toBeTruthy()
    // 挂在 Drawer 的 footer 槽位时，它的祖先里会出现 .drawer-foot
    expect(foot!.closest('.drawer-foot')).toBeNull()
    expect(foot!.parentElement?.classList.contains('todo-list')).toBe(true)
    expect(foot!.classList.contains('is-sticky')).toBe(true)
  })
})

describe('TodoDrawer 关闭', () => {
  it('点关闭按钮回调 onClose', () => {
    const { onClose } = renderDrawer('- [ ] a')
    fireEvent.click(screen.getByTitle('关闭'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('按 Esc 也能关（抽屉的通用约定）', () => {
    const { onClose } = renderDrawer('- [ ] a')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
