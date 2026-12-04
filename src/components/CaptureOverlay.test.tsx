// @vitest-environment jsdom
/** CaptureOverlay 快速记录浮层。
 *
 *  这是用户最常用的入口（Ctrl+K），也是最容易出「按了 Enter 却发出半句话」的地方。
 *  三个必须钉住的点：
 *   1. **中文输入法按 Enter 是选词，不是提交**。拼音打到一半按 Enter，
 *      如果没有 isComposing 判断，会把半截拼音存成一条便笺。
 *   2. Shift+Enter 要换行，不是提交。
 *   3. 空内容（含纯空白）按 Enter 不能产生空便笺 —— PRD 明确要求。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CaptureOverlay } from './CaptureOverlay'
import type { Store } from '../hooks/useStore'

const api = vi.hoisted(() => ({
  createNote: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

interface FakeStore {
  store: Store
  toasts: unknown[][]
  reload: ReturnType<typeof vi.fn>
}

function fakeStore(): FakeStore {
  const toasts: unknown[][] = []
  const reload = vi.fn().mockResolvedValue(undefined)
  const store = {
    state: {},
    actions: {
      toast: (...a: unknown[]) => toasts.push(a),
      reload,
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts, reload }
}

function renderCapture(open = true) {
  const { store, toasts, reload } = fakeStore()
  const onClose = vi.fn()
  const onCreated = vi.fn()
  const utils = render(
    <CaptureOverlay open={open} onClose={onClose} store={store} onCreated={onCreated} />,
  )
  return { ...utils, toasts, reload, onClose, onCreated, store }
}

/** 在 textarea 里打字（onChange 走 ref 记录，不是受控值）。 */
function type(text: string) {
  const el = screen.getByPlaceholderText('记点什么…')
  fireEvent.change(el, { target: { value: text } })
  return el
}

beforeEach(() => {
  api.createNote.mockReset().mockResolvedValue({ id: 'new1' })
})

describe('CaptureOverlay 开关', () => {
  it('open=false 时什么都不渲染', () => {
    const { container } = renderCapture(false)
    expect(container.firstChild).toBeNull()
  })

  it('打开时渲染输入框与三个快捷键提示', () => {
    renderCapture()
    expect(screen.getByPlaceholderText('记点什么…')).toBeTruthy()
    // 用精确文本，别用 /Enter/ —— 那会同时命中「Shift Enter」
    expect(screen.getByText('Enter')).toBeTruthy()
    expect(screen.getByText('Shift Enter')).toBeTruthy()
    expect(screen.getByText('Esc')).toBeTruthy()
  })

  it('每次打开都清空上一次的草稿（避免把上次没发的内容带进来）', () => {
    const { rerender, store } = renderCapture()
    type('上一次没发的内容')

    // 关闭再打开
    rerender(<CaptureOverlay open={false} onClose={vi.fn()} store={store} onCreated={vi.fn()} />)
    rerender(<CaptureOverlay open onClose={vi.fn()} store={store} onCreated={vi.fn()} />)

    const el = screen.getByPlaceholderText('记点什么…') as HTMLTextAreaElement
    expect(el.value).toBe('')
  })
})

describe('CaptureOverlay 提交', () => {
  it('Enter 提交并保存', async () => {
    const { onClose, onCreated } = renderCapture()
    const el = type('买牛奶')
    fireEvent.keyDown(el, { key: 'Enter' })

    await waitFor(() => expect(api.createNote).toHaveBeenCalledWith('买牛奶', null))
    expect(onCreated).toHaveBeenCalledWith('new1')
    expect(onClose).toHaveBeenCalled()
  })

  it('Shift+Enter 不提交（要能换行写多行）', () => {
    renderCapture()
    const el = type('第一行')
    fireEvent.keyDown(el, { key: 'Enter', shiftKey: true })
    expect(api.createNote).not.toHaveBeenCalled()
  })

  it('中文输入法选词时按 Enter 不提交（最关键的一条）', () => {
    // 拼音打到一半按 Enter 是「选词」，此时 nativeEvent.isComposing 为 true。
    // 少了这个判断，用户会得到一条内容为「mai」的便笺。
    renderCapture()
    const el = type('买牛奶')
    fireEvent.keyDown(el, { key: 'Enter', isComposing: true })
    expect(api.createNote).not.toHaveBeenCalled()
  })

  it('内容前后空白被 trim 掉再保存', async () => {
    renderCapture()
    const el = type('  两边有空格  ')
    fireEvent.keyDown(el, { key: 'Enter' })

    await waitFor(() => expect(api.createNote).toHaveBeenCalledWith('两边有空格', null))
  })

  it('纯空白内容按 Enter 只关闭，不创建空便笺', async () => {
    const { onClose } = renderCapture()
    const el = type('   \n  ')
    fireEvent.keyDown(el, { key: 'Enter' })

    // 立刻关闭，且从未请求后端
    expect(onClose).toHaveBeenCalled()
    expect(api.createNote).not.toHaveBeenCalled()
  })

  it('完全空内容按 Enter 同样不创建', () => {
    const { onClose } = renderCapture()
    fireEvent.keyDown(screen.getByPlaceholderText('记点什么…'), { key: 'Enter' })
    expect(onClose).toHaveBeenCalled()
    expect(api.createNote).not.toHaveBeenCalled()
  })

  it('保存成功后刷新列表（新便笺要立刻出现在侧栏）', async () => {
    const { reload, toasts } = renderCapture()
    const el = type('新内容')
    fireEvent.keyDown(el, { key: 'Enter' })

    await waitFor(() => expect(reload).toHaveBeenCalled())
    expect(String(toasts.at(-1)?.[0])).toContain('已记录')
  })

  it('toast 里用首行摘要，长内容截到 40 字（避免弹窗被撑爆）', async () => {
    const { toasts } = renderCapture()
    const long = `第一行标题${'很长的正文'.repeat(20)}\n第二行`
    const el = type(long)
    fireEvent.keyDown(el, { key: 'Enter' })

    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    const body = String(toasts.at(-1)?.[1] ?? '')
    expect(body.startsWith('第一行标题')).toBe(true)
    expect(body.length).toBeLessThanOrEqual(40)
    expect(body).not.toContain('第二行')
  })

  it('保存失败要报错，且不关闭（内容还在输入框里，用户能重试）', async () => {
    api.createNote.mockRejectedValue(new Error('数据库只读'))
    const { toasts, onClose, onCreated } = renderCapture()
    const el = type('会失败的内容')
    fireEvent.keyDown(el, { key: 'Enter' })

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('记录失败'))
    expect(onCreated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('CaptureOverlay 取消', () => {
  it('Esc 关闭且不保存', () => {
    const { onClose } = renderCapture()
    const el = type('不想保存')
    fireEvent.keyDown(el, { key: 'Escape' })

    expect(onClose).toHaveBeenCalled()
    expect(api.createNote).not.toHaveBeenCalled()
  })

  it('点遮罩关闭，点输入区不关闭', () => {
    const { container, onClose } = renderCapture()

    fireEvent.mouseDown(container.querySelector('.capture')!)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(container.querySelector('.overlay')!)
    expect(onClose).toHaveBeenCalled()
  })
})
