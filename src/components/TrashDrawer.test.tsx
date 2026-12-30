// @vitest-environment jsdom
/** TrashDrawer 回收站。
 *
 *  这个抽屉里有两个不可逆操作：「彻底删除单条」和「清空回收站」。
 *  测试的重点不是渲染得对不对，而是：
 *   1. 这两个操作必须经过确认框，不能点一下就执行
 *   2. 在确认框里点取消，绝不能真的删
 *   3. 后端失败时要报错，不能默默当作成功（用户会以为删掉了）
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TrashDrawer } from './TrashDrawer'
import type { Store } from '../hooks/useStore'
import type { NoteSummary } from '../types'

const api = vi.hoisted(() => ({
  listTrash: vi.fn(),
  restoreNote: vi.fn(),
  purgeNote: vi.fn(),
  emptyTrash: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const summary = (id: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id,
  title: '旧便笺',
  color: null,
  pinned: false,
  updatedAt: Date.now(),
  deletedAt: Date.now(),
  snippet: null,
  openTodos: 0,
  ...over,
})

function fakeStore() {
  const toasts: unknown[][] = []
  const store = {
    state: {},
    actions: { toast: (...a: unknown[]) => toasts.push(a) },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts }
}

function renderTrash() {
  const { store, toasts } = fakeStore()
  const onClose = vi.fn()
  const onChanged = vi.fn()
  const utils = render(<TrashDrawer store={store} onClose={onClose} onChanged={onChanged} />)
  return { ...utils, toasts, onClose, onChanged }
}

beforeEach(() => {
  api.listTrash.mockReset().mockResolvedValue([])
  api.restoreNote.mockReset().mockResolvedValue(undefined)
  api.purgeNote.mockReset().mockResolvedValue(undefined)
  api.emptyTrash.mockReset().mockResolvedValue(0)
})

describe('TrashDrawer 三种状态', () => {
  it('读取中显示「读取中…」，不显示空态', async () => {
    let release: (v: NoteSummary[]) => void = () => {}
    api.listTrash.mockImplementation(() => new Promise<NoteSummary[]>((r) => (release = r)))

    renderTrash()
    expect(screen.getByText('读取中…')).toBeTruthy()
    // 关键：加载中不能显示「回收站是空的」，那会让用户以为数据没了
    expect(screen.queryByText('回收站是空的')).toBeNull()

    release([])
    await waitFor(() => expect(screen.getByText('回收站是空的')).toBeTruthy())
  })

  it('空回收站不显示「清空」按钮', async () => {
    renderTrash()
    await waitFor(() => expect(screen.getByText('回收站是空的')).toBeTruthy())
    expect(screen.queryByText(/清空回收站/)).toBeNull()
  })

  it('列表渲染每条，标题为空时显示「未命名」', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: '会议纪要' }), summary('n2', { title: '' })])
    renderTrash()

    await waitFor(() => expect(screen.getByText('会议纪要')).toBeTruthy())
    expect(screen.getByText('未命名')).toBeTruthy()
  })

  it('清空按钮上带条数，用户能确认影响范围', async () => {
    api.listTrash.mockResolvedValue([summary('n1'), summary('n2'), summary('n3')])
    renderTrash()
    await waitFor(() => expect(screen.getByText('清空回收站（3 条）')).toBeTruthy())
  })

  it('读取失败要 toast，而不是显示空回收站', async () => {
    api.listTrash.mockRejectedValue(new Error('数据库锁了'))
    const { toasts } = renderTrash()

    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('读取失败')
  })
})

describe('TrashDrawer 恢复', () => {
  it('点恢复调用后端并刷新列表、通知外部', async () => {
    api.listTrash.mockResolvedValueOnce([summary('n1', { title: '要恢复的' })]).mockResolvedValueOnce([])
    const { onChanged, toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('要恢复的')).toBeTruthy())
    fireEvent.click(screen.getByText('恢复'))

    await waitFor(() => expect(api.restoreNote).toHaveBeenCalledWith('n1'))
    expect(onChanged).toHaveBeenCalled()
    expect(String(toasts.at(-1)?.[0])).toContain('已恢复')
    // 列表应重新拉取（恢复后这条不在回收站了）
    await waitFor(() => expect(screen.getByText('回收站是空的')).toBeTruthy())
  })

  it('恢复不需要二次确认（可逆操作不该加摩擦）', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: 'X' })])
    renderTrash()
    await waitFor(() => expect(screen.getByText('X')).toBeTruthy())

    fireEvent.click(screen.getByText('恢复'))
    await waitFor(() => expect(api.restoreNote).toHaveBeenCalled())
    // 没有弹出确认框
    expect(screen.queryByText('永久删除')).toBeNull()
  })

  it('恢复失败要报错', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: 'X' })])
    api.restoreNote.mockRejectedValue(new Error('找不到'))
    const { toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('X')).toBeTruthy())
    fireEvent.click(screen.getByText('恢复'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('恢复失败'))
  })
})

describe('TrashDrawer 彻底删除', () => {
  it('必须二次确认，点一下不能直接删', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: '要删的' })])
    renderTrash()

    await waitFor(() => expect(screen.getByText('要删的')).toBeTruthy())
    fireEvent.click(screen.getByText('彻底删除'))

    // 此时只应该出现确认框，后端还没被调用
    expect(api.purgeNote).not.toHaveBeenCalled()
    expect(screen.getByText('这条便笺将被彻底删除，无法恢复。')).toBeTruthy()
  })

  it('确认框里点取消，什么都不删', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: '别删我' })])
    renderTrash()

    await waitFor(() => expect(screen.getByText('别删我')).toBeTruthy())
    fireEvent.click(screen.getByText('彻底删除'))
    fireEvent.click(screen.getByText('取消'))

    expect(api.purgeNote).not.toHaveBeenCalled()
    // 确认框消失，条目还在
    expect(screen.queryByText('无法恢复。')).toBeNull()
    expect(screen.getByText('别删我')).toBeTruthy()
  })

  it('嵌套确认框打开时抽屉仍是 aria-modal；取消后焦点回到触发按钮', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: '别删我' })])
    renderTrash()

    await waitFor(() => expect(screen.getByText('别删我')).toBeTruthy())
    const drawer = screen.getByRole('dialog', { name: '回收站' })
    expect(drawer.getAttribute('aria-modal')).toBe('true')
    const trigger = screen.getByText('彻底删除')
    trigger.focus()
    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByText('无法恢复。')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(screen.getByRole('dialog', { name: '回收站' })).toBeTruthy()
  })

  it('确认后真正删除，并刷新列表', async () => {
    api.listTrash.mockResolvedValueOnce([summary('n1', { title: '删掉吧' })]).mockResolvedValueOnce([])
    const { onChanged, toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('删掉吧')).toBeTruthy())
    fireEvent.click(screen.getByText('彻底删除'))

    // 确认框里的同名按钮（危险色那个）
    const dialogOk = screen.getAllByText('永久删除').at(-1)!
    fireEvent.click(dialogOk)

    await waitFor(() => expect(api.purgeNote).toHaveBeenCalledWith('n1'))
    expect(onChanged).toHaveBeenCalled()
    expect(String(toasts.at(-1)?.[0])).toContain('已彻底删除')
  })

  it('确认框标题里带便笺名，避免删错', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: '重要合同' })])
    renderTrash()

    await waitFor(() => expect(screen.getByText('重要合同')).toBeTruthy())
    fireEvent.click(screen.getByText('彻底删除'))
    expect(screen.getByText('永久删除「重要合同」？')).toBeTruthy()
  })

  it('删除失败要报错，且确认框不消失（让用户能重试）', async () => {
    api.listTrash.mockResolvedValue([summary('n1', { title: 'X' })])
    api.purgeNote.mockRejectedValue(new Error('文件锁'))
    const { toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('X')).toBeTruthy())
    fireEvent.click(screen.getByText('彻底删除'))
    fireEvent.click(screen.getAllByText('永久删除').at(-1)!)

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('删除失败'))
    // 仍停在确认框，用户可以再试一次 —— 否则失败后要重新点一遍
    expect(screen.getByText('这条便笺将被彻底删除，无法恢复。')).toBeTruthy()
  })
})

describe('TrashDrawer 清空回收站', () => {
  it('提示里写明条数并建议先备份', async () => {
    api.listTrash.mockResolvedValue([summary('n1'), summary('n2')])
    renderTrash()

    await waitFor(() => expect(screen.getByText('清空回收站（2 条）')).toBeTruthy())
    fireEvent.click(screen.getByText('清空回收站（2 条）'))

    expect(screen.getByText(/将永久删除 2 条便笺/)).toBeTruthy()
    expect(screen.getByText(/建议先做一次整库备份/)).toBeTruthy()
    expect(api.emptyTrash).not.toHaveBeenCalled()
  })

  it('取消则不清空', async () => {
    api.listTrash.mockResolvedValue([summary('n1')])
    renderTrash()

    await waitFor(() => expect(screen.getByText('清空回收站（1 条）')).toBeTruthy())
    fireEvent.click(screen.getByText('清空回收站（1 条）'))
    fireEvent.click(screen.getByText('取消'))

    expect(api.emptyTrash).not.toHaveBeenCalled()
  })

  it('确认后清空，toast 里带删除条数', async () => {
    api.listTrash.mockResolvedValueOnce([summary('n1'), summary('n2')]).mockResolvedValueOnce([])
    api.emptyTrash.mockResolvedValue(2)
    const { onChanged, toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('清空回收站（2 条）')).toBeTruthy())
    fireEvent.click(screen.getByText('清空回收站（2 条）'))
    fireEvent.click(screen.getAllByText('永久删除').at(-1)!)

    await waitFor(() => expect(api.emptyTrash).toHaveBeenCalled())
    expect(onChanged).toHaveBeenCalled()
    expect(String(toasts.at(-1)?.[0])).toContain('已删除 2 条')
    await waitFor(() => expect(screen.getByText('回收站是空的')).toBeTruthy())
  })

  it('清空失败要报错', async () => {
    api.listTrash.mockResolvedValue([summary('n1')])
    api.emptyTrash.mockRejectedValue(new Error('磁盘只读'))
    const { toasts } = renderTrash()

    await waitFor(() => expect(screen.getByText('清空回收站（1 条）')).toBeTruthy())
    fireEvent.click(screen.getByText('清空回收站（1 条）'))
    fireEvent.click(screen.getAllByText('永久删除').at(-1)!)

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('清空失败'))
    expect(api.emptyTrash).toHaveBeenCalled()
  })
})
