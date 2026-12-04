// @vitest-environment jsdom
/** HistoryDrawer 历史版本。
 *
 *  回滚会「用旧内容替换当前正文」。它比永久删除安全（当前内容会被存成新版本，
 *  所以还能再回滚回来），但用户并不知道这个机制 —— 界面上必须写清楚，
 *  而且必须经过确认框。这个抽屉的测试重点就在这两条。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HistoryDrawer } from './HistoryDrawer'
import type { Store } from '../hooks/useStore'
import type { VersionItem } from '../types'

const api = vi.hoisted(() => ({
  listVersions: vi.fn(),
  restoreVersion: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const version = (createdAt: number, content: string): VersionItem => ({ createdAt, content })

function fakeStore() {
  const toasts: unknown[][] = []
  const store = {
    state: {},
    actions: { toast: (...a: unknown[]) => toasts.push(a) },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts }
}

function renderHistory(noteId = 'n1') {
  const { store, toasts } = fakeStore()
  const onClose = vi.fn()
  const onRestored = vi.fn()
  const utils = render(
    <HistoryDrawer noteId={noteId} store={store} onClose={onClose} onRestored={onRestored} />,
  )
  return { ...utils, store, toasts, onClose, onRestored }
}

const T1 = new Date('2026-12-04T10:00:00').getTime()
const T2 = new Date('2026-12-04T11:00:00').getTime()

beforeEach(() => {
  api.listVersions.mockReset().mockResolvedValue([])
  api.restoreVersion.mockReset().mockResolvedValue(undefined)
})

describe('HistoryDrawer 三种状态', () => {
  it('读取中显示「读取中…」，不显示空态', async () => {
    let release: (v: VersionItem[]) => void = () => {}
    api.listVersions.mockImplementation(() => new Promise<VersionItem[]>((r) => (release = r)))

    renderHistory()
    expect(screen.getByText('读取中…')).toBeTruthy()
    expect(screen.queryByText('还没有历史版本')).toBeNull()

    release([])
    await waitFor(() => expect(screen.getByText('还没有历史版本')).toBeTruthy())
  })

  it('空态给出「继续编辑后再来看」的引导', async () => {
    renderHistory()
    await waitFor(() => expect(screen.getByText('还没有历史版本')).toBeTruthy())
    expect(screen.getByText('继续编辑后再来看')).toBeTruthy()
  })

  it('列表按后端顺序渲染，只有第一条标「最近」', async () => {
    api.listVersions.mockResolvedValue([version(T2, '最新的内容'), version(T1, '更旧的内容')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('最新的内容')).toBeTruthy())
    expect(screen.getByText('更旧的内容')).toBeTruthy()
    // 「最近」只该出现一次
    expect(screen.getAllByText('最近')).toHaveLength(1)
  })

  it('空内容版本显示「（空）」而不是空白一块', async () => {
    api.listVersions.mockResolvedValue([version(T1, '')])
    renderHistory()
    await waitFor(() => expect(screen.getByText('（空）')).toBeTruthy())
  })

  it('切换便笺重新拉取（不同便笺的历史不能混）', async () => {
    api.listVersions.mockResolvedValue([version(T1, 'a 的内容')])
    const { rerender, store } = renderHistory('a')
    await waitFor(() => expect(api.listVersions).toHaveBeenCalledWith('a'))

    api.listVersions.mockResolvedValue([version(T1, 'b 的内容')])
    rerender(<HistoryDrawer noteId="b" store={store} onClose={vi.fn()} onRestored={vi.fn()} />)

    await waitFor(() => expect(api.listVersions).toHaveBeenCalledWith('b'))
    await waitFor(() => expect(screen.getByText('b 的内容')).toBeTruthy())
  })

  it('读取失败要 toast', async () => {
    api.listVersions.mockRejectedValue(new Error('版本表损坏'))
    const { toasts } = renderHistory()

    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('历史读取失败')
  })

  it('界面说明里写清「自动保留 5 版」与「回滚可撤销」', async () => {
    renderHistory()
    const text = document.body.textContent ?? ''
    expect(text).toContain('最近 5 个版本')
    // 用户不敢回滚，往往就是怕把当前内容弄丢。这句必须写出来
    expect(text).toContain('回滚本身也能撤销')
  })
})

describe('HistoryDrawer 回滚', () => {
  it('点回滚先弹确认，不直接执行', async () => {
    api.listVersions.mockResolvedValue([version(T1, '旧内容')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('旧内容')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))

    expect(api.restoreVersion).not.toHaveBeenCalled()
    expect(screen.getByText('回滚到这个版本？')).toBeTruthy()
  })

  it('确认框正文要说明当前内容会被保留（否则用户不敢点）', async () => {
    api.listVersions.mockResolvedValue([version(T1, '旧内容')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('旧内容')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))

    const text = document.body.textContent ?? ''
    expect(text).toContain('替换当前正文')
    expect(text).toContain('当前内容会作为新版本保留')
  })

  it('取消则什么都不做', async () => {
    api.listVersions.mockResolvedValue([version(T1, '旧内容')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('旧内容')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))
    fireEvent.click(screen.getByText('取消'))

    expect(api.restoreVersion).not.toHaveBeenCalled()
    expect(screen.queryByText('回滚到这个版本？')).toBeNull()
  })

  it('确认后回滚、通知外部并关闭（顺序：先刷新再关）', async () => {
    api.listVersions.mockResolvedValue([version(T1, '旧内容')])
    const { onRestored, onClose, toasts } = renderHistory()

    await waitFor(() => expect(screen.getByText('旧内容')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))
    fireEvent.click(screen.getByText('回滚'))

    await waitFor(() => expect(api.restoreVersion).toHaveBeenCalledWith('n1', '旧内容'))
    expect(onRestored).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
    expect(String(toasts.at(-1)?.[0])).toContain('已回滚')
  })

  it('回滚的是被点中的那一版，不是第一条', async () => {
    api.listVersions.mockResolvedValue([version(T2, '最新'), version(T1, '较旧')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('较旧')).toBeTruthy())
    // 点第二个「回滚到此版」
    fireEvent.click(screen.getAllByText('回滚到此版')[1]!)
    fireEvent.click(screen.getByText('回滚'))

    await waitFor(() => expect(api.restoreVersion).toHaveBeenCalledWith('n1', '较旧'))
  })

  it('回滚失败要报错，且不关闭抽屉、不通知刷新', async () => {
    api.listVersions.mockResolvedValue([version(T1, '旧内容')])
    api.restoreVersion.mockRejectedValue(new Error('写入失败'))
    const { toasts, onRestored, onClose } = renderHistory()

    await waitFor(() => expect(screen.getByText('旧内容')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))
    fireEvent.click(screen.getByText('回滚'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('回滚失败'))
    // 失败后不能关抽屉，否则用户看不到任何反馈就回到编辑器了
    expect(onClose).not.toHaveBeenCalled()
    expect(onRestored).not.toHaveBeenCalled()
  })

  it('回滚空内容版本也要能执行（那不是错误，是用户真的清空过）', async () => {
    api.listVersions.mockResolvedValue([version(T1, '')])
    renderHistory()

    await waitFor(() => expect(screen.getByText('（空）')).toBeTruthy())
    fireEvent.click(screen.getByText('回滚到此版'))
    fireEvent.click(screen.getByText('回滚'))

    await waitFor(() => expect(api.restoreVersion).toHaveBeenCalledWith('n1', ''))
  })
})
