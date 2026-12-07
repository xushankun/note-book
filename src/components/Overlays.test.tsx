// @vitest-environment jsdom
/** Overlays 里的通用弹层件。
 *
 *  这些是「所有危险操作都绕不过去」的一层：彻底删除、清空回收站、从备份恢复
 *  全都要经过 Confirm。所以这里的键盘行为和遮罩行为值得钉死 ——
 *  Esc 该取消、点遮罩该取消、点内容区不该取消。错一个用户就会误删。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  Confirm,
  ContextMenu,
  Drawer,
  RemindPop,
  Row,
  Seg,
  Toast,
  ToastWrap,
  UndoBar,
} from './Overlays'

describe('Confirm 确认框', () => {
  const base = { title: '确认删除？', ok: '删除' }

  it('渲染标题、正文与两个按钮', () => {
    render(<Confirm {...base} body="删了就没了" onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByText('确认删除？')).toBeTruthy()
    expect(screen.getByText('删了就没了')).toBeTruthy()
    expect(screen.getByText('删除')).toBeTruthy()
    expect(screen.getByText('取消')).toBeTruthy()
  })

  it('不传 body 时不渲染空正文块', () => {
    const { container } = render(<Confirm {...base} onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(container.querySelector('.cb')).toBeNull()
  })

  it('点确定与取消各自回调', () => {
    const onOk = vi.fn()
    const onCancel = vi.fn()
    render(<Confirm {...base} onOk={onOk} onCancel={onCancel} />)

    fireEvent.click(screen.getByText('删除'))
    expect(onOk).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('取消'))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('Esc 取消', () => {
    const onCancel = vi.fn()
    render(<Confirm {...base} onOk={vi.fn()} onCancel={onCancel} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('点遮罩取消，点内容区不取消', () => {
    const onCancel = vi.fn()
    const { container } = render(<Confirm {...base} onOk={vi.fn()} onCancel={onCancel} />)

    // 点内容区：不该关闭
    fireEvent.mouseDown(container.querySelector('.confirm')!)
    expect(onCancel).not.toHaveBeenCalled()

    // 点遮罩：关闭
    fireEvent.mouseDown(container.querySelector('.confirm-mask')!)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('自定义取消文案生效（如「先备份」）', () => {
    render(<Confirm {...base} cancel="先备份" onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByText('先备份')).toBeTruthy()
  })

  it('danger 时确定按钮带 primary 样式（与普通确认框视觉区分）', () => {
    const { container, unmount } = render(<Confirm {...base} danger onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(container.querySelector('.cf .btn.primary')).toBeTruthy()
    unmount()

    const plain = render(<Confirm {...base} onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(plain.container.querySelector('.cf .btn.primary')).toBeNull()
  })

  it('Enter 会触发确定', () => {
    // 注意：这意味着「永久删除」也能被 Enter 触发。行为如此，先钉住，
    // 若要改成「危险操作禁用 Enter」需同时改这里和 TrashDrawer 的用例。
    const onOk = vi.fn()
    render(<Confirm {...base} onOk={onOk} onCancel={vi.fn()} />)
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(onOk).toHaveBeenCalledTimes(1)
  })

  it('卸载后不再响应键盘（避免遮罩外的按键误触已关闭的对话框）', () => {
    const onOk = vi.fn()
    const onCancel = vi.fn()
    const { unmount } = render(<Confirm {...base} onOk={onOk} onCancel={onCancel} />)
    unmount()

    fireEvent.keyDown(document, { key: 'Enter' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onOk).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe('Drawer 抽屉', () => {
  it('渲染标题与内容，带 role=dialog', () => {
    render(
      <Drawer title="设置" onClose={vi.fn()}>
        <div>内容</div>
      </Drawer>,
    )
    expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy()
    expect(screen.getByText('内容')).toBeTruthy()
  })

  it('关闭按钮、点遮罩、Esc 都能关', () => {
    const onClose = vi.fn()
    const { container } = render(
      <Drawer title="回收站" onClose={onClose}>
        <div />
      </Drawer>,
    )

    fireEvent.click(screen.getByTitle('关闭'))
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.mouseDown(container.querySelector('.modal-mask')!)
    expect(onClose).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it('点抽屉内容区不会关（只有遮罩关）', () => {
    const onClose = vi.fn()
    const { container } = render(
      <Drawer title="设置" onClose={onClose}>
        <div>点我</div>
      </Drawer>,
    )
    fireEvent.mouseDown(screen.getByText('点我'))
    expect(container.querySelector('.drawer')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('有 footer 时才渲染页脚区', () => {
    const { unmount } = render(
      <Drawer title="回收站" onClose={vi.fn()} footer={<button>清空</button>}>
        <div />
      </Drawer>,
    )
    expect(screen.getByText('清空')).toBeTruthy()
    unmount()

    const plain = render(
      <Drawer title="回收站" onClose={vi.fn()}>
        <div />
      </Drawer>,
    )
    expect(plain.container.querySelector('.drawer')?.children.length).toBe(2) // head + body
  })
})

describe('Seg 分段选择器', () => {
  const opts = [
    { v: 'light' as const, label: '浅色' },
    { v: 'dark' as const, label: '深色' },
  ]

  it('当前值带 on 类', () => {
    const { container } = render(<Seg value="dark" options={opts} onChange={vi.fn()} />)
    const on = container.querySelector('.seg .on')
    expect(on?.textContent).toBe('深色')
  })

  it('点未选中项回调它的值', () => {
    const onChange = vi.fn()
    render(<Seg value="light" options={opts} onChange={onChange} />)
    fireEvent.click(screen.getByText('深色'))
    expect(onChange).toHaveBeenCalledWith('dark')
  })

  it('点已选中项也会回调（幂等，由上层决定要不要处理）', () => {
    const onChange = vi.fn()
    render(<Seg value="dark" options={opts} onChange={onChange} />)
    fireEvent.click(screen.getByText('深色'))
    expect(onChange).toHaveBeenCalledWith('dark')
  })
})

describe('Row 行', () => {
  it('label 必显，desc 可选', () => {
    const { unmount } = render(<Row label="主题" desc="跟随系统" />)
    expect(screen.getByText('主题')).toBeTruthy()
    expect(screen.getByText('跟随系统')).toBeTruthy()
    unmount()

    const plain = render(<Row label="主题" />)
    expect(plain.container.querySelector('.desc')).toBeNull()
  })

  it('右侧 children 渲染在值区', () => {
    render(
      <Row label="条数">
        <span>12 条</span>
      </Row>,
    )
    expect(screen.getByText('12 条')).toBeTruthy()
  })

  /**
   * 左侧文字必须包在 .row-main 里。
   *
   * 这不是结构洁癖：.row 是 flex，左侧那层如果不带 min-width:0 的容器，
   * 长 desc（真实数据库路径有 80+ 字符）会把自己的 flex 子项撑开，
   * 右侧的值被挤到第二行 —— 实际表现是「7 条」竖着排成「7」+「条」。
   * jsdom 没有布局引擎，量不出宽度，只能钉住「结构对不对」。
   */
  it('左侧内容包在 row-main 里，防止长 desc 挤坏右侧值', () => {
    const { container } = render(
      <Row label="便笺条数" desc="C:\\studySpace\\agentStudy\\prototype\\note-book\\x.db">
        <span className="val">7 条</span>
      </Row>,
    )
    const main = container.querySelector('.row > .row-main')
    expect(main).toBeTruthy()
    // 值和 label 必须在不同分支，否则挤压时无法各自伸缩
    expect(main?.querySelector('.lbl')?.textContent).toBe('便笺条数')
    // 值不在 row-main 内部 —— 它是同级兄弟，才能各自独立收缩
    expect(main?.querySelector('.val')).toBeNull()
    expect(container.querySelector('.row > .val')?.textContent).toBe('7 条')
  })

  it('descMono 给 desc 加省略号类并把完整值放进 title', () => {
    const long = 'C:\\studySpace\\agentStudy\\prototype\\note-book\\.shots\\.tmp\\data\\notes.db'
    const { container } = render(<Row label="便笺条数" desc={long} descMono />)
    const desc = container.querySelector('.desc')
    expect(desc?.classList.contains('mono')).toBe(true)
    // 视觉上被截断了，完整路径仍要能看到
    expect(desc?.getAttribute('title')).toBe(long)
  })

  it('不传 descMono 时 desc 不加 mono 类（普通说明照常换行）', () => {
    const { container } = render(<Row label="主题" desc="跟随系统" />)
    expect(container.querySelector('.desc')?.classList.contains('mono')).toBe(false)
  })
})

describe('Toast 与 ToastWrap', () => {
  it('有正文时渲染两行，没有时只渲染标题', () => {
    const { unmount } = render(<Toast title="已保存" body="12 条" />)
    expect(screen.getByText('已保存')).toBeTruthy()
    expect(screen.getByText('12 条')).toBeTruthy()
    unmount()

    const plain = render(<Toast title="已保存" />)
    expect(plain.container.querySelector('.tb')).toBeNull()
  })

  it('toast 为 null 时 ToastWrap 不渲染任何东西', () => {
    const { container } = render(<ToastWrap toast={null} />)
    expect(container.firstChild).toBeNull()
  })

  it('shiftLeft 时加 shifted 类（抽屉打开时让位）', () => {
    const { container, unmount } = render(<ToastWrap toast={{ title: 'x' }} shiftLeft />)
    expect(container.querySelector('.toast-wrap.shifted')).toBeTruthy()
    unmount()

    const plain = render(<ToastWrap toast={{ title: 'x' }} />)
    expect(plain.container.querySelector('.toast-wrap')?.className).not.toContain('shifted')
  })
})

describe('UndoBar 撤销条', () => {
  it('三个可点元素都在，点击各自回调', () => {
    const onAction = vi.fn()
    const onDismiss = vi.fn()
    render(<UndoBar label="已删除「会议」" action="撤销" onAction={onAction} onDismiss={onDismiss} />)

    expect(screen.getByText('已删除「会议」')).toBeTruthy()
    fireEvent.click(screen.getByText('撤销'))
    expect(onAction).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTitle('关闭'))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})

describe('ContextMenu 右键菜单', () => {
  const items = [
    { key: 'pin', label: '置顶', hint: 'P', onClick: vi.fn() },
    { key: 'del', label: '删除', danger: true, onClick: vi.fn() },
  ]

  it('渲染全部菜单项与色块', () => {
    render(<ContextMenu x={10} y={10} items={items} color={null} onColor={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('置顶')).toBeTruthy()
    expect(screen.getByText('P')).toBeTruthy()
    expect(screen.getByText('删除')).toBeTruthy()
    expect(screen.getByTitle('无标签')).toBeTruthy()
  })

  it('点菜单项先执行动作再关闭（顺序不能反）', () => {
    const calls: string[] = []
    const onClose = vi.fn(() => calls.push('close'))
    const one = [{ key: 'a', label: 'A', onClick: () => calls.push('action') }]

    render(<ContextMenu x={0} y={0} items={one} color={null} onColor={vi.fn()} onClose={onClose} />)
    fireEvent.click(screen.getByText('A'))

    // 先 action 后 close；反了的话菜单一关，动作可能读到已卸载的状态
    expect(calls).toEqual(['action', 'close'])
  })

  it('danger 项带 danger 类', () => {
    const { container } = render(
      <ContextMenu x={0} y={0} items={items} color={null} onColor={vi.fn()} onClose={vi.fn()} />,
    )
    const danger = Array.from(container.querySelectorAll('.ctx-item')).find((b) => b.textContent?.includes('删除'))
    expect(danger?.className).toContain('danger')
  })

  it('点色块回调颜色并关闭', () => {
    const onColor = vi.fn()
    const onClose = vi.fn()
    render(<ContextMenu x={0} y={0} items={[]} color={null} onColor={onColor} onClose={onClose} />)

    fireEvent.click(screen.getByTitle('蓝'))
    expect(onColor).toHaveBeenCalledWith('blue')
    expect(onClose).toHaveBeenCalled()
  })

  it('点「无标签」清空颜色', () => {
    const onColor = vi.fn()
    render(<ContextMenu x={0} y={0} items={[]} color="blue" onColor={onColor} onClose={vi.fn()} />)
    fireEvent.click(screen.getByTitle('无标签'))
    expect(onColor).toHaveBeenCalledWith(null)
  })

  it('当前颜色带勾选标记（只有一个）', () => {
    const { container } = render(
      <ContextMenu x={0} y={0} items={[]} color="blue" onColor={vi.fn()} onClose={vi.fn()} />,
    )
    // 7 个色块里只有当前色有勾
    const checks = container.querySelectorAll('.ctx-sw svg')
    expect(checks).toHaveLength(1)
    expect(container.querySelector('[title="蓝"] svg')).toBeTruthy()
  })

  it('点菜单外面关闭，点菜单里面不关', () => {
    const onClose = vi.fn()
    render(<ContextMenu x={0} y={0} items={items} color={null} onColor={vi.fn()} onClose={onClose} />)

    fireEvent.mouseDown(screen.getByText('置顶'))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Esc 关闭', () => {
    const onClose = vi.fn()
    render(<ContextMenu x={0} y={0} items={[]} color={null} onColor={vi.fn()} onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('RemindPop 提醒浮层', () => {
  const anchor = { x: 400, y: 300, w: 32 }

  it('列出快捷选项，每项带具体时间', () => {
    render(<RemindPop anchor={anchor} current={null} onPick={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('什么时候提醒')).toBeTruthy()
    // 快捷项形如「今晚 20:00」，右侧浮着 fmtDateTime
    expect(screen.getByText(/今晚/)).toBeTruthy()
    expect(screen.getByText(/明早/)).toBeTruthy()
  })

  it('点快捷项回调时间戳', () => {
    const onPick = vi.fn()
    render(<RemindPop anchor={anchor} current={null} onPick={onPick} onClose={vi.fn()} />)

    fireEvent.click(screen.getByText(/今晚/))
    expect(onPick).toHaveBeenCalledTimes(1)
    const ts = onPick.mock.calls[0]?.[0] as number
    expect(typeof ts).toBe('number')
    expect(ts).toBeGreaterThan(Date.now())
  })

  it('没有已设提醒时不显示「清除」', () => {
    render(<RemindPop anchor={anchor} current={null} onPick={vi.fn()} onClose={vi.fn()} />)
    expect(screen.queryByText('清除')).toBeNull()
  })

  it('已有提醒时显示当前时间并可清除', () => {
    const onPick = vi.fn()
    render(<RemindPop anchor={anchor} current={Date.now() + 3600_000} onPick={onPick} onClose={vi.fn()} />)

    expect(screen.getByText(/已设/)).toBeTruthy()
    fireEvent.click(screen.getByText('清除'))
    expect(onPick).toHaveBeenCalledWith(null)
  })

  it('自定义时间输入回调时间戳', () => {
    const onPick = vi.fn()
    const { container } = render(
      <RemindPop anchor={anchor} current={null} onPick={onPick} onClose={vi.fn()} />,
    )
    const input = container.querySelector('input[type="datetime-local"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '2027-01-01T09:30' } })
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(typeof onPick.mock.calls[0]?.[0]).toBe('number')
  })

  it('非法时间不回调（避免写入 NaN）', () => {
    const onPick = vi.fn()
    const { container } = render(
      <RemindPop anchor={anchor} current={null} onPick={onPick} onClose={vi.fn()} />,
    )
    const input = container.querySelector('input[type="datetime-local"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    expect(onPick).not.toHaveBeenCalled()
  })

  it('点外面关闭，点提醒按钮本身不关（否则会关掉刚打开的浮层）', () => {
    const onClose = vi.fn()
    const { container } = render(
      <RemindPop anchor={anchor} current={null} onPick={vi.fn()} onClose={onClose} />,
    )

    // 模拟点触发器：外面包一层带 data-remind-anchor 的元素
    const trigger = document.createElement('button')
    trigger.setAttribute('data-remind-anchor', '')
    document.body.appendChild(trigger)
    fireEvent.mouseDown(trigger)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(container.querySelector('.rp-t')!)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
