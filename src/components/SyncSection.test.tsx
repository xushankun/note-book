// @vitest-environment jsdom
/** SyncSection：GitHub 登录与同步的设置区。
 *
 *  登录改成后端后台轮询后，前端只做两件事：读 github_status 展示状态、
 *  监听 github://login 终态事件刷新。这里守住：
 *   - 等待界面完全由 status.pending 驱动（重开设置页能恢复）
 *   - 同步前必须先 flushPending
 *   - 失败信息只显示一处
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncSection } from './SyncSection'
import type { Store } from '../hooks/useStore'
import type { SyncStatus } from '../types'

const api = vi.hoisted(() => ({
  githubStatus: vi.fn(),
  githubLoginStart: vi.fn(),
  githubOpenLoginPage: vi.fn(),
  githubLoginCancel: vi.fn(),
  githubLogout: vi.fn(),
  syncSetClientId: vi.fn(),
  syncListRepos: vi.fn(),
  syncCreateRepo: vi.fn(),
  syncBindRepo: vi.fn(),
  syncSetAuto: vi.fn(),
  syncNow: vi.fn(),
  syncListSnapshots: vi.fn(),
  syncRestoreSnapshot: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const bus = vi.hoisted(() => {
  const map: Record<string, Array<(e: { payload: unknown }) => void>> = {}
  return { map }
})
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    ;(bus.map[name] ??= []).push(cb)
    return () => {
      const arr = bus.map[name]
      if (!arr) return
      const i = arr.indexOf(cb)
      if (i >= 0) arr.splice(i, 1)
    }
  }),
}))

async function emit(name: string, payload: unknown) {
  await act(async () => {
    for (const cb of [...(bus.map[name] ?? [])]) cb({ payload })
  })
}

const baseStatus = (over: Partial<SyncStatus> = {}): SyncStatus => ({
  configured: true,
  clientIdFromConfig: false,
  loggedIn: false,
  user: null,
  repo: null,
  auto: true,
  syncing: false,
  lastSyncAt: null,
  lastResult: null,
  lastError: null,
  lastMessage: null,
  pending: null,
  noteCount: 3,
  ...over,
})

const alice = { login: 'alice', id: 1, name: 'Alice' }
const repo = { owner: 'alice', name: 'notes', defaultBranch: 'main' }
const pendingLogin = () => ({
  userCode: 'ABCD-1234',
  verificationUri: 'https://github.com/login/device',
  expiresAt: Date.now() + 600_000,
})

function fakeStore() {
  const toasts: unknown[][] = []
  const store = {
    state: {},
    actions: {
      toast: (...a: unknown[]) => toasts.push(a),
    },
  } as unknown as Store
  return { store, toasts }
}

function renderSection(
  flushPending = vi.fn().mockResolvedValue(undefined),
  onRestoreBusyChange?: (busy: boolean) => void,
  onRestoreRefresh?: () => void | Promise<void>,
) {
  const { store, toasts } = fakeStore()
  const utils = render(
    <SyncSection
      store={store}
      flushPending={flushPending}
      onRestoreBusyChange={onRestoreBusyChange}
      onRestoreRefresh={onRestoreRefresh}
    />,
  )
  return { ...utils, toasts, flushPending }
}

afterEach(() => {
  vi.restoreAllMocks()
})

beforeEach(() => {
  for (const k of Object.keys(bus.map)) delete bus.map[k]
  api.githubStatus.mockReset().mockResolvedValue(baseStatus())
  api.githubLoginStart.mockReset().mockResolvedValue({
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    expiresIn: 900,
    interval: 5,
  })
  api.githubOpenLoginPage.mockReset().mockResolvedValue(undefined)
  api.githubLoginCancel.mockReset().mockResolvedValue(undefined)
  api.githubLogout.mockReset().mockResolvedValue(undefined)
  api.syncSetClientId.mockReset().mockResolvedValue(undefined)
  api.syncListRepos.mockReset().mockResolvedValue([])
  api.syncCreateRepo.mockReset()
  api.syncBindRepo.mockReset()
  api.syncSetAuto.mockReset().mockResolvedValue(undefined)
  api.syncNow.mockReset()
  api.syncListSnapshots.mockReset().mockResolvedValue([])
  api.syncRestoreSnapshot.mockReset()
})

describe('SyncSection 未配置 client_id', () => {
  it('显示输入框，保存后重新读取状态', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus({ configured: false }))
      .mockResolvedValueOnce(baseStatus({ configured: true }))
    renderSection()
    const input = await screen.findByLabelText('GitHub OAuth App Client ID')
    fireEvent.change(input, { target: { value: ' Iv1.abc ' } })
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => expect(api.syncSetClientId).toHaveBeenCalledWith('Iv1.abc'))
    await waitFor(() => expect(screen.getByRole('button', { name: '登录 GitHub' })).toBeTruthy())
  })
})

describe('SyncSection 登录等待态', () => {
  it('点登录后显示后端返回的设备码，并支持重新打开浏览器', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus())
      .mockResolvedValueOnce(baseStatus({ pending: pendingLogin() }))
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '登录 GitHub' }))
    await waitFor(() => expect(api.githubLoginStart).toHaveBeenCalled())
    expect(await screen.findByText('ABCD-1234')).toBeTruthy()
    expect(screen.getByText(/已复制到剪贴板/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在浏览器中打开' }))
    await waitFor(() => expect(api.githubOpenLoginPage).toHaveBeenCalled())
  })

  it('重新打开设置页时能从 status.pending 恢复等待界面，不用重新点登录', async () => {
    api.githubStatus.mockResolvedValue(baseStatus({ pending: pendingLogin() }))
    renderSection()
    expect(await screen.findByText('ABCD-1234')).toBeTruthy()
    expect(screen.getByText(/还剩/)).toBeTruthy()
    expect(api.githubLoginStart).not.toHaveBeenCalled()
  })

  it('取消登录调用后端并回到登录按钮', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus({ pending: pendingLogin() }))
      .mockResolvedValueOnce(baseStatus())
    renderSection()
    await screen.findByText('ABCD-1234')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(api.githubLoginCancel).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: '登录 GitHub' })).toBeTruthy())
  })

  it('后台授权成功事件：toast 并刷新为已登录', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus({ pending: pendingLogin() }))
      .mockResolvedValueOnce(baseStatus({ loggedIn: true, user: alice, repo }))
    const { toasts } = renderSection()
    await screen.findByText('ABCD-1234')
    await emit('github://login', { status: 'authorized', user: alice })
    await waitFor(() => expect(screen.getByText('@alice')).toBeTruthy())
    expect(String(toasts.at(-1)?.[0])).toContain('已登录 GitHub')
    expect(String(toasts.at(-1)?.[1])).toContain('@alice')
  })

  it.each([
    [{ status: 'denied' }, '已取消 GitHub 授权'],
    [{ status: 'expired' }, '登录码已过期，请重新登录'],
    [{ status: 'error', message: '网络超时' }, '网络超时'],
  ])('登录终态事件 %o 显示错误并刷新', async (payload, text) => {
    api.githubStatus.mockResolvedValue(baseStatus({ pending: pendingLogin() }))
    renderSection()
    await screen.findByText('ABCD-1234')
    await emit('github://login', payload)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(text))
  })

  it('登录请求失败要显示错误', async () => {
    api.githubLoginStart.mockRejectedValue('连接 GitHub 超时')
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '登录 GitHub' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('连接 GitHub 超时'))
  })
})

describe('SyncSection 仓库绑定', () => {
  it('列出私有仓库并绑定选中的那个', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus({ loggedIn: true, user: alice }))
      .mockResolvedValueOnce(baseStatus({ loggedIn: true, user: alice, repo }))
    api.syncListRepos.mockResolvedValue([repo, { owner: 'alice', name: 'other', defaultBranch: 'trunk' }])
    api.syncBindRepo.mockResolvedValue(repo)
    renderSection()
    fireEvent.click(await screen.findByText('选择已有私有仓库'))
    const row = await screen.findByText('alice/notes')
    fireEvent.click(row.closest('button')!)
    await waitFor(() => expect(api.syncBindRepo).toHaveBeenCalledWith('alice', 'notes'))
    await waitFor(() => expect(screen.getByText(/alice\/notes · 分支 main/)).toBeTruthy())
  })

  it('没有私有仓库时说明可以新建', async () => {
    api.githubStatus.mockResolvedValue(baseStatus({ loggedIn: true, user: alice }))
    api.syncListRepos.mockResolvedValue([])
    renderSection()
    fireEvent.click(await screen.findByText('选择已有私有仓库'))
    await waitFor(() => expect(screen.getByText('没有找到私有仓库')).toBeTruthy())
  })

  it('新建私有仓库使用输入的名字并绑定', async () => {
    api.githubStatus
      .mockResolvedValueOnce(baseStatus({ loggedIn: true, user: alice }))
      .mockResolvedValueOnce(baseStatus({ loggedIn: true, user: alice, repo }))
    api.syncCreateRepo.mockResolvedValue(repo)
    const { toasts } = renderSection()
    const input = await screen.findByLabelText('新建私有仓库名')
    fireEvent.change(input, { target: { value: 'my-notes' } })
    fireEvent.click(screen.getByText('新建私有仓库'))
    await waitFor(() => expect(api.syncCreateRepo).toHaveBeenCalledWith('my-notes'))
    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('已创建私有仓库 alice/notes'))
  })
})

describe('SyncSection 已绑定仓库', () => {
  const bound = baseStatus({
    loggedIn: true,
    user: alice,
    repo,
    lastSyncAt: Date.now() - 60_000,
    lastResult: 'ok',
    lastMessage: '已同步：本地更新 1 条，已推送到 GitHub',
  })

  it('立即同步：先 flushPending 再 syncNow，并提示结果', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncNow.mockResolvedValue({
      pulled: 1,
      pushed: true,
      totalNotes: 2,
      commit: 'c1',
      message: '已同步：本地更新 1 条，已推送到 GitHub',
    })
    const { toasts, flushPending } = renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '立即同步' }))
    await waitFor(() => expect(api.syncNow).toHaveBeenCalled())
    expect(flushPending).toHaveBeenCalled()
    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('同步完成'))
  })

  it('同步失败显示错误，不弹成功提示', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncNow.mockRejectedValue('GitHub 登录已失效，请重新登录')
    const { toasts } = renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '立即同步' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('登录已失效'))
    expect(toasts.length).toBe(0)
  })

  it('自动同步是真正的 switch，点击写回后端', async () => {
    api.githubStatus
      .mockResolvedValueOnce(bound)
      .mockResolvedValueOnce({ ...bound, auto: false })
    renderSection()
    const sw = await screen.findByRole('switch', { name: '自动同步' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(sw)
    await waitFor(() => expect(api.syncSetAuto).toHaveBeenCalledWith(false))
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: '自动同步' }).getAttribute('aria-checked')).toBe('false'),
    )
  })

  it('状态行显示上次同步的结果文案', async () => {
    api.githubStatus.mockResolvedValue(bound)
    renderSection()
    await waitFor(() => expect(screen.getByText(/已同步：本地更新 1 条/)).toBeTruthy())
  })

  it('上次同步失败只显示一个错误条，并说明上次同步失败', async () => {
    api.githubStatus.mockResolvedValue(
      baseStatus({
        loggedIn: true,
        user: alice,
        repo,
        lastSyncAt: Date.now() - 60_000,
        lastResult: 'error',
        lastError: '网络超时',
      }),
    )
    renderSection()
    await waitFor(() => expect(screen.getByText(/上次同步失败/)).toBeTruthy())
    const alerts = screen.getAllByRole('alert').filter((el) => el.textContent?.includes('网络超时'))
    expect(alerts).toHaveLength(1)
  })

  it('从云端恢复：列出历史版本，确认后先 flushPending 再恢复并提示本地备份', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncListSnapshots.mockResolvedValue([
      {
        sha: 'abc1234def5678',
        shortSha: 'abc1234',
        message: '便笺同步：2 条',
        dateMs: Date.now() - 3_600_000,
      },
    ])
    api.syncRestoreSnapshot.mockResolvedValue({
      backupPath: 'C:/data/notes-before-restore-20261222-140000.nbbackup',
      noteCount: 2,
      commit: 'new1',
      message: '已从历史版本恢复：2 条便笺（abc1234）',
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { toasts, flushPending } = renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '从云端恢复…' }))
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)
    await waitFor(() => expect(api.syncRestoreSnapshot).toHaveBeenCalledWith('abc1234def5678'))
    expect(flushPending).toHaveBeenCalled()
    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('已从云端恢复'))
    expect(String(toasts.at(-1)?.[1])).toContain('notes-before-restore-20261222-140000.nbbackup')
  })

  it('从云端恢复：确认框点取消时不调用恢复', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '从云端恢复…' }))
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)
    expect(window.confirm).toHaveBeenCalled()
    expect(api.syncRestoreSnapshot).not.toHaveBeenCalled()
  })

  it('从云端恢复期间通知 App 锁住编辑，结束后解除锁', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    let release!: (v: never) => void
    api.syncRestoreSnapshot.mockImplementation(() => new Promise((r) => { release = r as never }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const busy = vi.fn()
    renderSection(vi.fn().mockResolvedValue(undefined), busy)
    fireEvent.click(await screen.findByRole('button', { name: '从云端恢复…' }))
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)
    await waitFor(() => expect(busy).toHaveBeenCalledWith(true))
    expect(busy).toHaveBeenCalledTimes(1)
    release({
      backupPath: 'C:/data/pre.nbbackup',
      noteCount: 2,
      commit: 'new1',
      message: '已从历史版本恢复：2 条便笺（abc1234）',
    } as never)
    await waitFor(() => expect(busy).toHaveBeenLastCalledWith(false))
    expect(busy.mock.calls).toEqual([[true], [false]])
  })

  it('云恢复在解除遮罩前先等 App 重载当前便笺', async () => {
    // 顺序必须是：锁编辑 → flush → 恢复 → SyncSection 刷新状态 → App 重载界面 → 解除锁。
    // 若先解除锁再重载，遮罩消失到编辑区换正文之间用户一敲键盘，旧草稿就会写回新库。
    api.githubStatus.mockResolvedValue(bound)
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    const order: string[] = []
    const flushPending = vi.fn(async () => {
      order.push('flush')
    })
    api.syncRestoreSnapshot.mockImplementation(async () => {
      order.push('restore')
      return {
        backupPath: 'C:/data/pre.nbbackup',
        noteCount: 2,
        commit: 'new1',
        message: '已从历史版本恢复：2 条便笺（abc1234）',
      }
    })
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r
    })
    const onRestoreRefresh = vi.fn(async () => {
      order.push('app-refresh')
      await refreshGate
    })
    const busy = vi.fn((on: boolean) => order.push(`busy:${String(on)}`))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderSection(flushPending, busy, onRestoreRefresh)

    fireEvent.click(await screen.findByRole('button', { name: '从云端恢复…' }))
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)

    await waitFor(() => expect(onRestoreRefresh).toHaveBeenCalled())
    expect(api.syncRestoreSnapshot).toHaveBeenCalledWith('abc1234def5678')
    expect(order).toEqual(['busy:true', 'flush', 'restore', 'app-refresh'])
    // App 还没重载完，遮罩必须还锁着，成功提示也先别弹
    expect(busy.mock.calls).toEqual([[true]])
    expect(screen.getByRole('button', { name: '收起历史版本' })).toBeTruthy()

    releaseRefresh()
    await waitFor(() => expect(busy).toHaveBeenLastCalledWith(false))
    expect(order).toEqual(['busy:true', 'flush', 'restore', 'app-refresh', 'busy:false'])
  })

  it('云恢复后 App 重载失败：仍解除遮罩并显示错误，不弹成功提示', async () => {
    api.githubStatus.mockResolvedValue(bound)
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    api.syncRestoreSnapshot.mockResolvedValue({
      backupPath: 'C:/data/pre.nbbackup',
      noteCount: 2,
      commit: 'new1',
      message: '已从历史版本恢复：2 条便笺（abc1234）',
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const busy = vi.fn()
    const onRestoreRefresh = vi.fn().mockRejectedValue(new Error('刷新界面失败'))
    const { toasts } = renderSection(vi.fn().mockResolvedValue(undefined), busy, onRestoreRefresh)

    fireEvent.click(await screen.findByRole('button', { name: '从云端恢复…' }))
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('刷新界面失败'))
    expect(busy.mock.calls).toEqual([[true], [false]])
    expect(toasts).toHaveLength(0)
  })

  it('退出登录在底部，点击后回到登录按钮', async () => {
    api.githubStatus
      .mockResolvedValueOnce(bound)
      .mockResolvedValueOnce(baseStatus())
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: '退出登录' }))
    await waitFor(() => expect(api.githubLogout).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: '登录 GitHub' })).toBeTruthy())
  })
})
