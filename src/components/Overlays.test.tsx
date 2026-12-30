// @vitest-environment jsdom
/** Overlays 里的通用弹层件。
 *
 *  这些是「所有危险操作都绕不过去」的一层：彻底删除、清空回收站、从备份恢复
 *  全都要经过 Confirm。所以这里的键盘行为和遮罩行为值得钉死 ——
 *  Esc 该取消、点遮罩该取消、点内容区不该取消。错一个用户就会误删。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  Confirm,
  ContextMenu,
  Drawer,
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

  it('打开即聚焦安全按钮：普通确认聚焦确定，危险操作聚焦取消', () => {
    const plain = render(<Confirm {...base} onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '删除' }))
    plain.unmount()

    render(<Confirm {...base} danger onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))
  })

  it('Tab 在确认框按钮间循环，Shift+Tab 反向循环', () => {
    render(<Confirm {...base} onOk={vi.fn()} onCancel={vi.fn()} />)
    const cancel = screen.getByRole('button', { name: '取消' })
    const ok = screen.getByRole('button', { name: '删除' })
    expect(document.activeElement).toBe(ok)

    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(ok)
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(cancel)
  })

  it('危险确认从取消按钮 Shift+Tab 能反向循环到确定按钮', () => {
    render(<Confirm {...base} danger onOk={vi.fn()} onCancel={vi.fn()} />)
    const cancel = screen.getByRole('button', { name: '取消' })
    const ok = screen.getByRole('button', { name: '删除' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(ok)
    fireEvent.keyDown(ok, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
  })

  it('打开记录触发焦点，卸载时归还给仍连接的触发元素', () => {
    const trigger = document.createElement('button')
    trigger.textContent = '触发删除'
    document.body.appendChild(trigger)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    const { unmount } = render(<Confirm {...base} danger onOk={vi.fn()} onCancel={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))

    unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('触发元素已随列表卸载时不报错，也不把焦点留在已断开的节点', () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const { unmount } = render(<Confirm {...base} onOk={vi.fn()} onCancel={vi.fn()} />)
    trigger.remove()
    expect(() => unmount()).not.toThrow()
    expect(document.activeElement).not.toBe(trigger)
  })

  it('Esc 取消，并阻止冒泡不关外层 Drawer', () => {
    const onCancel = vi.fn()
    const onDrawerClose = vi.fn()
    render(
      <Drawer title="回收站" onClose={onDrawerClose}>
        <Confirm {...base} danger onOk={vi.fn()} onCancel={onCancel} />
      </Drawer>,
    )
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onDrawerClose).not.toHaveBeenCalled()
  })

  it('Esc 直接在 document 上派发时也不会连带关闭外层 Drawer', () => {
    const onCancel = vi.fn()
    const onDrawerClose = vi.fn()
    render(
      <Drawer title="回收站" onClose={onDrawerClose}>
        <Confirm {...base} danger onOk={vi.fn()} onCancel={onCancel} />
      </Drawer>,
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onDrawerClose).not.toHaveBeenCalled()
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

  it('Enter 不再由 document 无条件触发确定，交给原生按钮 click', () => {
    // 旧实现在 document 上监听 Enter=确定：焦点滑走后一次回车就会直接执行
    // 不可逆操作。现在只保留按钮原生行为，点击（或浏览器里按钮聚焦时回车）
    // 才会触发 onOk。
    const onOk = vi.fn()
    const onCancel = vi.fn()
    render(<Confirm {...base} danger onOk={onOk} onCancel={onCancel} />)
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(onOk).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()

    // jsdom 不会把 keydown 自动合成 click；按钮点击仍照常执行确定。
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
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

  it('对话框带 aria-modal 与 aria-labelledby，标题元素 id 对应', () => {
    const { container } = render(
      <Drawer title="设置" onClose={vi.fn()}>
        <div>内容</div>
      </Drawer>,
    )
    const dialog = screen.getByRole('dialog', { name: '设置' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = dialog.getAttribute('aria-labelledby')
    expect(labelledBy).toBeTruthy()
    expect(container.querySelector('.drawer-head .h')?.getAttribute('id')).toBe(labelledBy)
    expect(document.getElementById(labelledBy!)?.textContent).toBe('设置')
  })

  it('打开聚焦关闭按钮，关闭/卸载时把焦点归还触发元素', () => {
    const trigger = document.createElement('button')
    trigger.textContent = '打开设置'
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = render(
      <Drawer title="设置" onClose={vi.fn()}>
        <button>内容按钮</button>
      </Drawer>,
    )
    const close = screen.getByTitle('关闭')
    expect(document.activeElement).toBe(close)

    unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('Tab 在抽屉内循环，Shift+Tab 反向循环，焦点从外面回来时落到首/尾', () => {
    render(
      <Drawer title="设置" onClose={vi.fn()} footer={<button>完成</button>}>
        <button>内容按钮</button>
      </Drawer>,
    )
    const close = screen.getByTitle('关闭')
    const content = screen.getByText('内容按钮')
    const done = screen.getByText('完成')
    expect(document.activeElement).toBe(close)

    fireEvent.keyDown(close, { key: 'Tab' })
    expect(document.activeElement).toBe(content)
    fireEvent.keyDown(content, { key: 'Tab' })
    expect(document.activeElement).toBe(done)
    fireEvent.keyDown(done, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(done)

    // 焦点不在抽屉里（例如被脚本挪到 body）时 Tab 也能拉回第一个/最后一个
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(done)
  })

  it('嵌套 Confirm 的 Tab 只在确认框按钮间循环，不落到抽屉控件', () => {
    render(
      <Drawer title="回收站" onClose={vi.fn()}>
        <button>抽屉按钮</button>
        <Confirm title="确认删除？" ok="删除" danger onOk={vi.fn()} onCancel={vi.fn()} />
      </Drawer>,
    )
    const cancel = screen.getByRole('button', { name: '取消' })
    const ok = screen.getByRole('button', { name: '删除' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.keyDown(cancel, { key: 'Tab' })
    expect(document.activeElement).toBe(ok)
    fireEvent.keyDown(ok, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    expect(document.activeElement).not.toBe(screen.getByTitle('关闭'))
  })

  it('Drawer 跳过子控件已 defaultPrevented 的 Tab/Esc（不自作主张抢焦点或关闭）', () => {
    const onClose = vi.fn()
    render(
      <Drawer title="设置" onClose={onClose}>
        <button
          onKeyDown={(e) => {
            if (e.key === 'Tab' || e.key === 'Escape') e.preventDefault()
          }}
        >
          保留
        </button>
      </Drawer>,
    )
    const btn = screen.getByText('保留')
    btn.focus()
    fireEvent.keyDown(btn, { key: 'Tab' })
    expect(document.activeElement).toBe(btn)
    fireEvent.keyDown(btn, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('嵌套 Confirm 关闭后焦点回到抽屉里的触发按钮，Drawer 保持打开', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <Drawer title="回收站" onClose={vi.fn()}>
          <button onClick={() => setOpen(true)}>彻底删除</button>
          {open && (
            <Confirm
              title="确认删除？"
              ok="删除"
              danger
              onOk={vi.fn()}
              onCancel={() => setOpen(false)}
            />
          )}
        </Drawer>
      )
    }
    render(<Harness />)
    const trigger = screen.getByText('彻底删除')
    trigger.focus()
    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByText('确认删除？')).toBeNull()
    expect(screen.getByRole('dialog', { name: '回收站' })).toBeTruthy()
    expect(document.activeElement).toBe(trigger)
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

  /* info 是把说明挪出 desc 的通道。
   *
   * 起因是「字体」那一行：右侧下拉框 max-width 230px，抽屉 400px，
   * 留给左侧只有 110px，「同时作用于界面与正文」正好折成两行，左侧文字块
   * 比右侧控件高，整行就没法对齐（实测 descLines 从 2 变 0）。
   * 所以这里要保证两件事：说明还在（只是换了载体），且不再占一行。 */
  it('info 挂成标签后的圆感叹号，不再占一行', () => {
    const { container } = render(<Row label="字体" info="同时作用于界面与正文" />)
    const lbl = container.querySelector('.lbl')
    expect(lbl?.textContent).toContain('字体')
    // 不再有 .desc 那一行
    expect(container.querySelector('.desc')).toBeNull()
    // 图标与标签同在一个 .lbl 里，才会跟文字垂直居中
    expect(lbl?.querySelector('.tip-i')).toBeTruthy()
  })

  it('Row 的 info 悬停才出气泡，键盘聚焦同样能看', () => {
    const { container } = render(<Row label="字体" info="同时作用于界面与正文" />)
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseOver(container.querySelector('.lbl .tip-i')!)
    expect(screen.getByRole('tooltip').textContent).toContain('同时作用于界面与正文')
    fireEvent.mouseLeave(container.querySelector('.lbl .tip-i')!)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // 纯键盘用户也要能读到：Tab 到这里聚焦即展开
    fireEvent.focus(container.querySelector('.lbl .tip-i')!)
    expect(screen.getByRole('tooltip').textContent).toContain('同时作用于界面与正文')
  })

  it('不传 info 时不渲染圆感叹号', () => {
    const { container } = render(<Row label="主题" />)
    expect(container.querySelector('.tip-i')).toBeNull()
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

/* 悬停气泡的方向。
 *
 * 这是「提示到底该往上还是往下」这个问题唯一能自动化验证的地方：
 * 方向错的时候界面不会报错，只是气泡盖住了它本该解释的那一行 ——
 * 而 e2e 里只能看截图，说不清「这个位置对不对」。
 *
 * jsdom 没有布局，getBoundingClientRect 恒返回全 0。所以这里给锚点
 * 桩一个 rect，再读渲染出来的 style 反推方向：
 *   below → 不带 transform（normal 流，从 top 往下长）
 *   上方  → translateY(-100%)，把自身整体抬到锚点之上
 */
describe('InfoTip 气泡方向', () => {
  const stubRect = (el: Element, rect: Partial<DOMRect>) => {
    el.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, ...rect }) as DOMRect
  }

  it('默认挂在锚点下方', () => {
    const { container } = render(<Row label="字体" info="说明" />)
    const anchor = container.querySelector('.lbl .tip-i')!
    stubRect(anchor, { top: 100, bottom: 116, left: 40, right: 56 })

    fireEvent.mouseOver(anchor)
    const bub = screen.getByRole('tooltip')
    // 下方：top 落在锚点底边之下，且不靠 transform 抬升
    expect(parseInt(bub.style.top, 10)).toBe(122)
    expect(bub.style.transform).toBe('')
  })

  it('下方放不下才翻到上方', () => {
    const { container } = render(<Row label="字体" info="说明" />)
    const anchor = container.querySelector('.lbl .tip-i')!
    // 窗口高度在 jsdom 里是可写的，摆一个「锚点贴着底边」的场景
    const prev = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })
    stubRect(anchor, { top: 560, bottom: 576, left: 40, right: 56 })

    fireEvent.mouseOver(anchor)
    const bub = screen.getByRole('tooltip')
    expect(bub.style.transform).toBe('translateY(-100%)')

    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prev })
  })

  it('锚点贴着右边缘时把气泡夹回窗口内', () => {
    const { container } = render(<Row label="字体" info="说明" />)
    const anchor = container.querySelector('.lbl .tip-i')!
    stubRect(anchor, { top: 100, bottom: 116, left: 880, right: 896 })

    fireEvent.mouseOver(anchor)
    const bub = screen.getByRole('tooltip')
    // 880 起会伸出窗外，夹到 innerWidth - 240 - 8 之内
    expect(parseInt(bub.style.left, 10)).toBeLessThanOrEqual(window.innerWidth - 240 - 8)
    expect(parseInt(bub.style.left, 10)).toBeGreaterThanOrEqual(8)
  })

  /* 锚点一动，气泡就必须消失。
   *
   * 气泡是 position:fixed —— 位置在打开那一刻算死，不会跟着内容走。
   * 只在鼠标滚轮（onWheel）里收起是不够的：键盘 PageDown、拖滚动条、
   * 以及**祖先**容器滚动都不发 wheel 事件，气泡会留在原地变成一个
   * 和内容对不上的浮块。所以这里验的是「任意滚动都收」。 */
  it('滚动时收起，且能收到祖先容器的滚动（捕获阶段）', () => {
    const { container } = render(
      <div className="scroll-parent">
        <Row label="字体" info="说明" />
      </div>,
    )
    const anchor = container.querySelector('.lbl .tip-i')!
    stubRect(anchor, { top: 100, bottom: 116, left: 40, right: 56 })

    fireEvent.mouseOver(anchor)
    expect(screen.getByRole('tooltip')).toBeTruthy()

    // 在祖先上派发 scroll，冒泡阶段到不了 document —— 必须靠捕获
    fireEvent.scroll(container.querySelector('.scroll-parent')!)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('窗口尺寸变化也收起（窄了可能已经出界）', () => {
    const { container } = render(<Row label="字体" info="说明" />)
    const anchor = container.querySelector('.lbl .tip-i')!
    stubRect(anchor, { top: 100, bottom: 116, left: 40, right: 56 })

    fireEvent.mouseOver(anchor)
    expect(screen.getByRole('tooltip')).toBeTruthy()

    fireEvent(window, new Event('resize'))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
