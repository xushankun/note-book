// @vitest-environment jsdom
/** TitleBar 的窗口按钮测试。
 *
 *  自绘标题栏（decorations:false）意味着「最小化 / 最大化 / 关闭」全靠这三个
 *  按钮，一旦接错窗口方法，用户就彻底失去了关窗口的能力 —— 这是那种
 *  「错了就等于应用不能用」的地方，值得盯。
 *
 *  同时验证「关闭」是 hide 到托盘而不是 close，这是 PRD 明确的产品决策。
 *
 *  **必须是「走命令」而不是直接 `win.hide()`**：隐藏之后要让贴纸知道主窗不在了，
 *  而 WebView2 在 hide() 时不触发 visibilitychange（实测），只有后端能通知。
 *  直接调 window.hide 的写法看起来一样能关窗，却会让贴纸永久停在只读态。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TitleBar } from './TitleBar'

const api = vi.hoisted(() => ({ hideMainWindow: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../lib/api', () => ({ api }))

const win = vi.hoisted(() => ({
  isMaximized: vi.fn(),
  minimize: vi.fn().mockResolvedValue(undefined),
  toggleMaximize: vi.fn().mockResolvedValue(undefined),
  hide: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
  onResized: vi.fn(),
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => win,
}))

let resizeHandler: (() => void) | null = null

beforeEach(() => {
  win.isMaximized.mockReset().mockResolvedValue(false)
  win.minimize.mockClear()
  win.toggleMaximize.mockClear()
  win.hide.mockClear()
  win.close.mockClear()
  api.hideMainWindow.mockClear()
  resizeHandler = null
  win.onResized.mockReset().mockImplementation((cb: () => void) => {
    resizeHandler = cb
    return Promise.resolve(() => {
      resizeHandler = null
    })
  })
})

describe('TitleBar', () => {
  it('三个窗口按钮都在，标题是「便笺」', async () => {
    render(<TitleBar />)
    expect(screen.getByText('便笺')).toBeTruthy()
    expect(screen.getByTitle('最小化')).toBeTruthy()
    expect(screen.getByTitle('最大化')).toBeTruthy()
    expect(screen.getByTitle('关闭到托盘')).toBeTruthy()
  })

  it('品牌区是「图标 + 便笺」，图标与文字同在一个可拖拽的容器里', () => {
    const { container } = render(<TitleBar />)
    const brand = container.querySelector('.tb-brand')
    expect(brand).toBeTruthy()
    // 图标必须真的在，且是内联 SVG（位图缩到 16px 会发虚）
    const logo = brand!.querySelector('svg.tb-logo')
    expect(logo).toBeTruthy()
    expect(logo!.tagName.toLowerCase()).toBe('svg')
    // 文字仍在：图标是替换排版，不是把名字去掉
    expect(brand!.querySelector('.tb-name')?.textContent).toBe('便笺')
    // 整块仍属拖拽区，否则窗口顶部左侧会出现"拖不动的角"
    expect(brand!.getAttribute('data-tauri-drag-region')).not.toBeNull()
  })

  it('点最小化调 win.minimize', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('最小化'))
    expect(win.minimize).toHaveBeenCalledTimes(1)
  })

  it('点最大化调 toggleMaximize', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('最大化'))
    expect(win.toggleMaximize).toHaveBeenCalledTimes(1)
  })

  it('点关闭是隐藏到托盘，不是真的关窗口', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    // 必须走后端命令：只有它能通知贴纸「主窗不在了」
    expect(api.hideMainWindow).toHaveBeenCalledTimes(1)
    // 关键：绝不能调 close，否则后台的落盘会一起停掉
    expect(win.close).not.toHaveBeenCalled()
  })

  it('不直接调 window.hide（否则贴纸永远等不到解锁）', () => {
    render(<TitleBar />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    // 这条是这个 bug 的回归钉子：WebView2 在 hide() 之后不触发
    // visibilitychange，绕过命令就等于没人告诉贴纸「主窗藏了」。
    expect(win.hide).not.toHaveBeenCalled()
  })

  it('传入 onClose 时由 App 的统一动作接管关闭（自己不再直接 hide）', () => {
    const onClose = vi.fn()
    render(<TitleBar onClose={onClose} />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(api.hideMainWindow).not.toHaveBeenCalled()
  })

  it('挂载时读一次最大化状态', async () => {
    win.isMaximized.mockResolvedValue(true)
    render(<TitleBar />)
    await waitFor(() => expect(screen.getByTitle('向下还原')).toBeTruthy())
  })

  it('窗口尺寸变化后按钮跟着变（最大化 ↔ 还原）', async () => {
    render(<TitleBar />)
    await waitFor(() => expect(screen.getByTitle('最大化')).toBeTruthy())

    // 模拟用户双击标题栏最大化：系统事件触发后应切成「向下还原」
    win.isMaximized.mockResolvedValue(true)
    resizeHandler?.()
    await waitFor(() => expect(screen.getByTitle('向下还原')).toBeTruthy())

    win.isMaximized.mockResolvedValue(false)
    resizeHandler?.()
    await waitFor(() => expect(screen.getByTitle('最大化')).toBeTruthy())
  })

  it('非 Tauri 环境下取状态失败也不崩（开发期浏览器直开）', async () => {
    win.isMaximized.mockRejectedValue(new Error('not in tauri'))
    render(<TitleBar />)
    // 仍然渲染出默认态，且不抛异常
    await waitFor(() => expect(screen.getByTitle('最大化')).toBeTruthy())
  })
})
