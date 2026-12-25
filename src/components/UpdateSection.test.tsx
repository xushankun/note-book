// @vitest-environment jsdom
/** UpdateSection 更新区块。
 *
 * 这个组件最要紧的不是「按钮能不能点」，而是几条**不能出错的状态规则**：
 *
 *  1. 已下载但没装的包，关掉应用再打开必须还在 —— 否则用户白下载一次
 *  2. 「暂不更新」绝不能删掉安装包 —— 那是「稍后」不是「放弃」
 *  3. 已经是最新时要清掉更旧的残留缓存 —— 否则可能被误装成降级
 *  4. 下载失败不能把界面卡在「下载中」，要能重试
 *  5. 安装失败不能假装成功（进程没退出，用户还在旧版本上）
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateSection, QUIT_DELAY_MS } from './UpdateSection'
import type { Store } from '../hooks/useStore'
import type { PendingUpdate, UpdateCheck } from '../types'

const api = vi.hoisted(() => ({
  checkUpdate: vi.fn(),
  pendingUpdate: vi.fn(),
  downloadUpdate: vi.fn(),
  installUpdate: vi.fn(),
  installerAlive: vi.fn(),
  discardUpdate: vi.fn(),
  quitForUpdate: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

/** 下载进度回调的入参形状。测试里要手动「喂」事件，所以单独命名。 */
type ProgressHandler = (e: { payload: { downloaded: number; total: number } }) => void

// 参数类型写死成组件真实调用时的形状，而不是 unknown[]：
// 后者会让 mock.calls 的元素类型变成 []，测试里取 calls[0][1] 就过不了 tsc。
const listenMock = vi.hoisted(() =>
  vi.fn(async (_name: string, _handler: ProgressHandler) => () => {}),
)
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, handler: ProgressHandler) => listenMock(name, handler),
}))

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

const checkResult = (over: Partial<UpdateCheck> = {}): UpdateCheck => ({
  available: true,
  current: '0.1.1',
  latest: '0.1.2',
  notes: '### 改了什么\n\n- 修了搜索框残留空格',
  url: 'https://example.com/note-book_0.1.2_x64-setup.exe',
  size: 2 * 1024 * 1024,
  sha256: 'a'.repeat(64),
  downloaded: false,
  ...over,
})

const pending = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({
  version: '0.1.2',
  installer: 'C:/data/updates/note-book_0.1.2_x64-setup.exe',
  size: 2 * 1024 * 1024,
  sha256: 'a'.repeat(64),
  notes: '### 改了什么\n\n- 修了搜索框残留空格',
  downloadedAt: 1_700_000_000_000,
  ...over,
})

function renderSection(
  current = '0.1.1',
  flushPending: () => Promise<boolean> = vi.fn().mockResolvedValue(true),
) {
  const { store, toasts } = fakeStore()
  const r = render(
    <UpdateSection store={store} currentVersion={current} flushPending={flushPending} />,
  )
  return { ...r, toasts, flushPending }
}

beforeEach(() => {
  api.checkUpdate.mockReset()
  api.pendingUpdate.mockReset().mockResolvedValue(null)
  api.downloadUpdate.mockReset()
  api.installUpdate.mockReset().mockResolvedValue(undefined)
  // 默认「安装器还活着」。绝大多数用例走的是正常更新路径，
  // 探到 false 会中止退出，不设默认值会让它们全部失败。
  api.installerAlive.mockReset().mockResolvedValue(true)
  api.discardUpdate.mockReset().mockResolvedValue(undefined)
  api.quitForUpdate.mockReset().mockResolvedValue(undefined)
  // mockReset 会连实现一起清掉，必须重新给返回值。
  // 若只 reset 不给实现，listen() 返回 undefined，
  // 组件里的 `.then()` 就永远不 resolve，表现为「测试超时」——
  // 看起来像组件死循环，实际是 mock 配置漏了一行。
  listenMock.mockReset().mockResolvedValue(() => {})
})

describe('UpdateSection 初始状态', () => {
  it('展示当前版本号', async () => {
    renderSection('0.1.1')
    expect(screen.getByText('v0.1.1')).toBeTruthy()
    await waitFor(() => expect(api.pendingUpdate).toHaveBeenCalled())
  })

  it('磁盘上有已下载的更新时直接进入待安装态', async () => {
    // 这条是核心：用户昨天下了关掉应用，今天打开设置要能直接装
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection()

    await waitFor(() => expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy())
    expect(screen.getByText('立即更新')).toBeTruthy()
    expect(screen.getByText('暂不更新')).toBeTruthy()
  })

  it('读缓存失败时静默降级，不把抽屉搞崩', async () => {
    api.pendingUpdate.mockRejectedValue(new Error('目录不可读'))
    renderSection()
    // 没有待安装面板，但「检查更新」按钮仍在
    await waitFor(() => expect(screen.getByText('检查更新')).toBeTruthy())
    expect(screen.queryByText('立即更新')).toBeNull()
  })

  it('订阅下载进度事件，卸载时解绑', async () => {
    const un = vi.fn()
    listenMock.mockResolvedValue(un)
    const { unmount } = renderSection()
    await waitFor(() => expect(listenMock).toHaveBeenCalled())

    // 事件名必须是后端那个常量，写错就永远收不到进度
    expect(listenMock.mock.calls[0]![0]).toBe('update://progress')

    unmount()
    expect(un).toHaveBeenCalled()
  })
})

describe('UpdateSection 检查更新', () => {
  it('已是最新时显示当前版本', async () => {
    api.checkUpdate.mockResolvedValue(checkResult({ available: false, latest: '0.1.1' }))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    // 状态副行承担「已是最新」这句话；不再额外弹一个面板 ——
    // 一次检查只该多出一个结果，不该把版面撑成两段。
    await waitFor(() => expect(screen.getByText('已是最新版本')).toBeTruthy())
    // 版本号仍在标题行里（当前版本 prop 默认 0.1.1）
    expect(screen.getAllByText('v0.1.1').length).toBeGreaterThan(0)
  })

  it('磁盘上残留比当前更旧的缓存时，挂载即丢弃、不进待安装态', async () => {
    // 磁盘上躺着一个 0.1.0 的包，而当前已经是 0.1.1。
    // 不清理的话，那个包既占地方，也会让界面显示一个根本不该装的版本。
    //
    // 这条以前是「先显示立即更新、点检查更新后再清」。现在改成挂载时
    // 直接丢弃：既然缓存版本 <= 当前版本，它就没有任何存在意义，
    // 让用户在那一瞬间看到「立即更新」本身就是错的。
    api.pendingUpdate.mockResolvedValue(pending({ version: '0.1.0' }))
    renderSection()

    await waitFor(() => expect(api.discardUpdate).toHaveBeenCalled())
    // 不该出现待安装面板
    expect(screen.queryByText(/v0\.1\.0 已下载/)).toBeNull()
    expect(screen.queryByText('立即更新')).toBeNull()
  })

  it('缓存版本比当前版本新时才进入待安装态', async () => {
    // 反过来：真正「下了还没装」的包必须留着，否则用户白下载 2.6MB
    api.pendingUpdate.mockResolvedValue(pending({ version: '0.1.2' }))
    renderSection()

    await waitFor(() => expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy())
    expect(api.discardUpdate).not.toHaveBeenCalled()
  })

  it('发现新版本时显示版本号、体积与更新日志', async () => {
    api.checkUpdate.mockResolvedValue(checkResult())
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    await waitFor(() => expect(screen.getByText('有新版')).toBeTruthy())
    expect(screen.getByText('v0.1.2')).toBeTruthy()
    expect(screen.getByText(/2\.0 MB/)).toBeTruthy()
    // 日志里的 ### 标题与 - 列表要被解析出来，不能连标记一起显示
    expect(screen.getByText('改了什么')).toBeTruthy()
    expect(screen.getByText('修了搜索框残留空格')).toBeTruthy()
    expect(screen.queryByText(/^### /)).toBeNull()
  })

  it('新版本没有更新日志时给出说明而不是空白', async () => {
    api.checkUpdate.mockResolvedValue(checkResult({ notes: '' }))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    await waitFor(() => expect(screen.getByText('这个版本没有附更新说明。')).toBeTruthy())
  })

  it('检查失败要显示原因，而不是停在「检查中」', async () => {
    api.checkUpdate.mockRejectedValue(new Error('网络超时。请检查网络后重试'))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    await waitFor(() => expect(screen.getByText('检查更新失败')).toBeTruthy())
    expect(screen.getByText(/网络超时/)).toBeTruthy()
    // 必须回到可再次点击的状态
    expect(screen.getByText('检查更新')).toBeTruthy()
  })

  it('远端有新版但本地已缓存同一版本时直接进待安装态', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.checkUpdate.mockResolvedValue(checkResult({ downloaded: true }))
    renderSection()

    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())
    fireEvent.click(screen.getByText('检查更新'))

    // 不该让用户再点一次「下载」
    await waitFor(() => expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy())
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })

  it('检查中按钮禁用，避免连点发出多个请求', async () => {
    let resolve!: (v: UpdateCheck) => void
    api.checkUpdate.mockImplementation(() => new Promise((r) => (resolve = r)))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    const btn = screen.getByText('检查中…').closest('button')!
    expect(btn.disabled).toBe(true)

    resolve(checkResult())
    await waitFor(() => expect(screen.getByText('有新版')).toBeTruthy())
  })
})

describe('UpdateSection 下载', () => {
  it('下载成功后进入待安装态，并把日志存下来', async () => {
    api.checkUpdate.mockResolvedValue(checkResult())
    api.downloadUpdate.mockResolvedValue(pending())
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))
    await waitFor(() => expect(screen.getByText('下载更新')).toBeTruthy())

    fireEvent.click(screen.getByText('下载更新'))

    await waitFor(() => expect(api.downloadUpdate).toHaveBeenCalled())
    const arg = api.downloadUpdate.mock.calls[0]![0]
    expect(arg.version).toBe('0.1.2')
    expect(arg.notes).toContain('修了搜索框残留空格')

    await waitFor(() => expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy())
  })

  it('下载失败回到可重试态，并保留日志', async () => {
    api.checkUpdate.mockResolvedValue(checkResult())
    api.downloadUpdate.mockRejectedValue(new Error('安装包校验失败：期望 aa，实际 bb'))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))
    await waitFor(() => expect(screen.getByText('下载更新')).toBeTruthy())

    fireEvent.click(screen.getByText('下载更新'))

    await waitFor(() => expect(screen.getByText(/安装包校验失败/)).toBeTruthy())
    // 不能卡在「正在下载」，必须能重新点
    expect(screen.getByText('下载更新')).toBeTruthy()
  })

  it('下载中显示进度百分比', async () => {
    api.checkUpdate.mockResolvedValue(checkResult())
    let finish!: (p: PendingUpdate) => void
    api.downloadUpdate.mockImplementation(() => new Promise((r) => (finish = r)))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))
    await waitFor(() => expect(screen.getByText('下载更新')).toBeTruthy())

    fireEvent.click(screen.getByText('下载更新'))
    await waitFor(() => expect(screen.getByText('正在下载 v0.1.2')).toBeTruthy())

    const cb = listenMock.mock.calls[0]![1]
    cb({ payload: { downloaded: 1024 * 1024, total: 2 * 1024 * 1024 } })

    await waitFor(() => expect(screen.getByText(/50%/)).toBeTruthy())

    finish(pending())
    await waitFor(() => expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy())
  })

  it('总长度未知时按不确定进度处理，不显示 NaN', async () => {
    api.checkUpdate.mockResolvedValue(checkResult())
    api.downloadUpdate.mockImplementation(() => new Promise(() => {}))
    renderSection()
    fireEvent.click(screen.getByText('检查更新'))
    await waitFor(() => expect(screen.getByText('下载更新')).toBeTruthy())
    fireEvent.click(screen.getByText('下载更新'))

    const cb = listenMock.mock.calls[0]![1]
    cb({ payload: { downloaded: 512 * 1024, total: 0 } })

    await waitFor(() => expect(screen.getByText(/0\.5 MB \/ 0\.0 MB/)).toBeTruthy())
    expect(screen.queryByText(/NaN/)).toBeNull()
  })
})

describe('UpdateSection 待安装', () => {
  it('「暂不更新」只改界面，绝不删除安装包', async () => {
    // 这是需求里最明确的一条：暂不更新 ≠ 放弃更新，缓存必须保留
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection()
    await waitFor(() => expect(screen.getByText('暂不更新')).toBeTruthy())

    fireEvent.click(screen.getByText('暂不更新'))

    expect(api.discardUpdate).not.toHaveBeenCalled()
    // 仍在待安装态，随时能点立即更新
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())
    expect(screen.getByText(/v0\.1\.2 已就绪/)).toBeTruthy()
  })

  it('「立即更新」先启动安装器再退出进程', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))
    await waitFor(() => expect(api.installUpdate).toHaveBeenCalled())

    // 退出必须是延后一点点的：立刻退会让「正在安装」的提示来不及渲染。
    // 这里用真实定时器等它到点 —— 不要用 fakeTimers：
    // 它会把 waitFor 内部的轮询定时器一起冻住，被测组件本身没毛病也会超时。
    expect(api.quitForUpdate).not.toHaveBeenCalled()
    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
  })

  it('退出前先落盘，再退出进程', async () => {
    // 这条路径的窗口很小，但丢内容不可恢复：quit_for_update 直接 exit(0)。
    // 断言顺序，因为反过来的话内容已经随进程一起没了。
    const order: string[] = []
    const flushPending = vi.fn().mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection('0.1.1', flushPending)
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))
    await waitFor(() => expect(api.installUpdate).toHaveBeenCalled())
    api.quitForUpdate.mockImplementation(async () => {
      order.push('quit')
    })

    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    expect(order).toEqual(['flush', 'quit'])
  })

  it('落盘失败也照样退出 —— 安装器已在覆盖 exe，卡住更糟', async () => {
    const flushPending = vi.fn().mockRejectedValue(new Error('磁盘已满'))
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection('0.1.1', flushPending)
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    expect(flushPending).toHaveBeenCalled()
  })

  it('flush 返回 false（重试耗尽）也照样退出 —— 安装器已在覆盖 exe，不能卡住', async () => {
    const flushPending = vi.fn().mockResolvedValue(false)
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection('0.1.1', flushPending)
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    expect(flushPending).toHaveBeenCalled()
  })

  it('安装失败回到待安装态并报错，不假装成功', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.installUpdate.mockRejectedValue(new Error('无法启动安装程序：拒绝访问'))
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(screen.getByText(/无法启动安装程序/)).toBeTruthy())
    expect(api.quitForUpdate).not.toHaveBeenCalled()
    // 还能重试
    expect(screen.getByText('立即更新')).toBeTruthy()
  })

  /* ---------- 被安全软件拦下 ----------
   *
   * 背景：360 这类安全软件会把「未签名的安装包去替换程序自身 exe」判为可疑，
   * 表现是安装器刚被拉起就被终止。
   *
   * 原来的处理是照常 exit(0) —— 用户看到「点了更新，程序凭空消失」，
   * 硬盘上什么都没变，也没法重试，因为窗口已经没了。这几条守的是
   * 新行为：探到安装器已死就留在原地，并说清原因。
   */
  it('安装器刚启动就退出时，不退出应用，停留在可重试状态', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    // 探到安装器已经死了 = 多半被安全软件拦了
    api.installerAlive.mockResolvedValue(false)
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(screen.getByText('安装被拦下了')).toBeTruthy(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    // 最关键的一条：进程必须还在。退出就等于把用户扔在空桌面上。
    expect(api.quitForUpdate).not.toHaveBeenCalled()
    // 说清原因，并给出可操作的去处
    expect(screen.getByText(/未签名的安装包替换程序文件/)).toBeTruthy()
    expect(screen.getByText('重试安装')).toBeTruthy()
  })

  it('被拦后点「重试安装」会重新拉起安装器', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.installerAlive.mockResolvedValue(false)
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))
    await waitFor(() => expect(screen.getByText('重试安装')).toBeTruthy(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    expect(api.installUpdate).toHaveBeenCalledTimes(1)

    // 用户在安全软件里放行后回来重试
    fireEvent.click(screen.getByText('重试安装'))
    await waitFor(() => expect(api.installUpdate).toHaveBeenCalledTimes(2))
    // 第二次点击也会再排一个 QUIT_DELAY_MS 定时器。必须等它把 installerAlive
    // 再探一次并回到 blocked，否则它悬到下一个用例：beforeEach 的 mockReset
    // 会令 quitForUpdate 变成 undefined，触发 Unhandled Rejection；
    // 或者提前调用 quitForUpdate 造成后续断言假绿。
    await waitFor(() => expect(api.installerAlive).toHaveBeenCalledTimes(2), {
      timeout: QUIT_DELAY_MS + 1500,
    })
    expect(api.quitForUpdate).not.toHaveBeenCalled()
  })

  it('探不到安装器状态时按原逻辑退出（不因为探测失败就卡住）', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    // null = 没启动过或句柄失效，无从判断 → 不能因此阻止退出
    api.installerAlive.mockResolvedValue(null)
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
  })

  it('探测本身抛错也不阻止退出', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.installerAlive.mockRejectedValue(new Error('IPC 断了'))
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())

    fireEvent.click(screen.getByText('立即更新'))

    await waitFor(() => expect(api.quitForUpdate).toHaveBeenCalled(), {
      timeout: QUIT_DELAY_MS + 1500,
    })
  })

  it('「删除安装包」会真的清掉缓存并退回可下载态', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.checkUpdate.mockResolvedValue(checkResult())
    renderSection()
    await waitFor(() => expect(screen.getByText('删除安装包')).toBeTruthy())

    fireEvent.click(screen.getByText('删除安装包'))

    await waitFor(() => expect(api.discardUpdate).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText('立即更新')).toBeNull())
  })

  it('删除失败要把错误说出来', async () => {
    api.pendingUpdate.mockResolvedValue(pending())
    api.discardUpdate.mockRejectedValue(new Error('文件被占用'))
    const { toasts } = renderSection()
    await waitFor(() => expect(screen.getByText('删除安装包')).toBeTruthy())

    fireEvent.click(screen.getByText('删除安装包'))

    await waitFor(() => expect(toasts.some((t) => String(t[0]).includes('删除失败'))).toBe(true))
  })

  it('待安装态也展示存下来的更新日志', async () => {
    // 昨天下的包、今天才决定装，用户仍然需要知道这次改了什么
    api.pendingUpdate.mockResolvedValue(pending())
    renderSection()
    await waitFor(() => expect(screen.getByText('改了什么')).toBeTruthy())
  })

  it('缓存里没有日志时不显示日志区域', async () => {
    api.pendingUpdate.mockResolvedValue(pending({ notes: '' }))
    renderSection()
    await waitFor(() => expect(screen.getByText('立即更新')).toBeTruthy())
    expect(screen.queryByText('改了什么')).toBeNull()
  })
})

describe('UpdateSection 边界', () => {
  it('卸载后迟到的响应不再写入（避免 React 警告与状态错乱）', async () => {
    let resolve!: (v: UpdateCheck) => void
    api.checkUpdate.mockImplementation(() => new Promise((r) => (resolve = r)))
    const { unmount } = renderSection()
    fireEvent.click(screen.getByText('检查更新'))

    unmount()
    // 此时组件已卸载，resolve 不应抛错也不应写状态
    expect(() => resolve(checkResult())).not.toThrow()
  })

  it('currentVersion 为 null 时显示占位而不是 undefined', async () => {
    const { store } = fakeStore()
    render(
      <UpdateSection
        store={store}
        currentVersion={null}
        flushPending={vi.fn().mockResolvedValue(true)}
      />,
    )
    expect(screen.getByText('—')).toBeTruthy()
    await waitFor(() => expect(api.pendingUpdate).toHaveBeenCalled())
  })

  /* v0.4.1：这段「值得等」的说明收进了圆感叹号 —— 它属于读一次就够的
     信息，平铺在版本行下面每次都占两行，还抢「检查更新」按钮的注意力。 */
  it('双重校验的说明收在提示图标里，悬停才出现', async () => {
    const { container } = renderSection()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.mouseOver(container.querySelector('.tip-i')!)
    expect(screen.getByRole('tooltip').textContent).toContain('SHA256 与数字签名双重校验')
    await waitFor(() => expect(api.pendingUpdate).toHaveBeenCalled())
  })
})
