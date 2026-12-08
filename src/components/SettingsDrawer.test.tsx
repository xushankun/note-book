// @vitest-environment jsdom
/** SettingsDrawer 设置抽屉。
 *
 *  这是唯一会「覆盖整个数据库」的入口（从备份恢复），也是唯一会
 *  「往系统里写东西」的入口（开机自启）。两类操作都不是普通界面交互：
 *
 *   - 恢复：失败一次就可能让用户丢掉全部便笺，所以二次确认与
 *     「恢复前自动备份」的提示必须真的出现
 *   - 自启：写入可能被组策略拦截，此时必须如实告诉用户
 *     「设置存了但自启没生效」，并把开关回填成真实状态。
 *     假装成功是最糟的处理 —— 用户下次开机发现没启动，也不知道为什么。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsDrawer } from './SettingsDrawer'
import type { Store } from '../hooks/useStore'
import type { AppInfo, Settings } from '../types'

const api = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  getSettings: vi.fn(),
  exportAll: vi.fn(),
  backupDatabase: vi.fn(),
  restoreBackup: vi.fn(),
  backupStatus: vi.fn(),
  appInfo: vi.fn(),
  revealDataDir: vi.fn(),
  checkpointWal: vi.fn(),
  // 更新相关：设置页里的 UpdateSection 一挂载就会调 pendingUpdate，
  // 缺了会直接抛 "not a function" 把整个抽屉的测试都带崩。
  pendingUpdate: vi.fn(),
  checkUpdate: vi.fn(),
  downloadUpdate: vi.fn(),
  installUpdate: vi.fn(),
  discardUpdate: vi.fn(),
  quitForUpdate: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

// UpdateSection 订阅下载进度事件。jsdom 里没有 Tauri 的 IPC，
// 这里给一个永远解绑的空实现，让 listen 能正常 resolve。
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}))

const dlg = vi.hoisted(() => ({
  save: vi.fn(),
  open: vi.fn(),
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...a: unknown[]) => dlg.save(...a),
  open: (...a: unknown[]) => dlg.open(...a),
}))

const settings = (over: Partial<Settings> = {}): Settings => ({
  theme: 'system',
  fontSize: 'md',
  fontFamily: 'system',
  sidebarWidth: 258,
  autostart: false,
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
  dropEmptyDraft: true,
  ...over,
})

const info = (over: Partial<AppInfo> = {}): AppInfo => ({
  version: '0.1.1',
  dataDir: 'D:/data',
  dbPath: 'D:/data/notes.db',
  noteCount: 12,
  trashCount: 2,
  ...over,
})

function fakeStore(s: Settings = settings()) {
  const toasts: unknown[][] = []
  const setSettings = vi.fn()
  const setInfo = vi.fn()
  const store = {
    state: { settings: s, info: info() },
    actions: {
      setSettings,
      setInfo,
      toast: (...a: unknown[]) => toasts.push(a),
    },
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts, setSettings, setInfo }
}

function renderSettings(s: Settings = settings(), flushPending: () => Promise<void> = vi.fn().mockResolvedValue(undefined)) {
  const { store, toasts, setSettings, setInfo } = fakeStore(s)
  const onClose = vi.fn()
  const onRestored = vi.fn()
  const utils = render(
    <SettingsDrawer
      store={store}
      onClose={onClose}
      onRestored={onRestored}
      flushPending={flushPending}
    />,
  )
  return { ...utils, toasts, setSettings, setInfo, onClose, onRestored, flushPending }
}

beforeEach(() => {
  api.updateSettings.mockReset().mockResolvedValue(null)
  api.getSettings.mockReset().mockResolvedValue(settings())
  api.exportAll.mockReset().mockResolvedValue(12)
  api.backupDatabase.mockReset().mockResolvedValue({ path: 'D:/b.nbbackup', noteCount: 12, sizeBytes: 24 * 1024, integrityOk: true })
  api.restoreBackup.mockReset().mockResolvedValue({ noteCount: 12, autoBackup: 'D:/data/pre-restore.nbbackup' })
  api.backupStatus.mockReset().mockResolvedValue({
    dir: 'D:/data/backups',
    count: 0,
    latestPath: null,
    latestName: null,
    latestSize: null,
    latestAt: null,
  })
  api.appInfo.mockReset().mockResolvedValue(info())
  api.revealDataDir.mockReset().mockResolvedValue(undefined)
  api.checkpointWal.mockReset().mockResolvedValue(undefined)
  // 默认「磁盘上没有已下载的更新」——绝大多数用例都不关心更新功能，
  // 不设这个默认值会让 UpdateSection 的挂载请求变成 undefined.then 报错
  api.pendingUpdate.mockReset().mockResolvedValue(null)
  api.checkUpdate.mockReset()
  api.downloadUpdate.mockReset()
  api.installUpdate.mockReset().mockResolvedValue(undefined)
  api.discardUpdate.mockReset().mockResolvedValue(undefined)
  api.quitForUpdate.mockReset().mockResolvedValue(undefined)
  dlg.save.mockReset().mockResolvedValue('D:/b.nbbackup')
  dlg.open.mockReset().mockResolvedValue('D:/dir')
  vi.spyOn(window, 'confirm').mockReset()
})

describe('SettingsDrawer 外观', () => {
  it('打开时刷新一次数据统计（条数可能已变）', async () => {
    const { setInfo } = renderSettings()
    await waitFor(() => expect(api.appInfo).toHaveBeenCalled())
    expect(setInfo).toHaveBeenCalled()
  })

  it('当前主题与字号各自只有一项处于选中态', () => {
    const { container } = renderSettings(settings({ theme: 'dark', fontSize: 'lg' }))
    const segs = container.querySelectorAll('.seg')
    // 主题段：深色选中
    expect(segs[0]?.querySelector('.on')?.textContent).toBe('深色')
    // 字号段：大选中
    expect(segs[1]?.querySelector('.on')?.textContent).toBe('大')
  })

  it('切主题会先本地更新再落盘（不等待后端，界面即时响应）', () => {
    const { setSettings } = renderSettings(settings({ theme: 'system' }))
    fireEvent.click(screen.getByText('深色'))

    // 立刻本地更新
    expect(setSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark' }))
    // 同时写盘
    expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark' }))
  })

  it('切字号只改字号，不动主题', () => {
    const { setSettings } = renderSettings(settings({ theme: 'dark', fontSize: 'md' }))
    fireEvent.click(screen.getByText('大'))

    const merged = setSettings.mock.calls[0]?.[0] as Settings
    expect(merged.fontSize).toBe('lg')
    expect(merged.theme).toBe('dark')
  })

  it('落盘失败要明确报「未保存」，不能静默', async () => {
    api.updateSettings.mockRejectedValue(new Error('磁盘满'))
    const { toasts } = renderSettings()

    fireEvent.click(screen.getByText('浅色'))
    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('未保存')
  })
})

describe('SettingsDrawer 开机自启', () => {
  it('关闭时按钮显示「已关闭」并带 ghost 样式', () => {
    const { container } = renderSettings(settings({ autostart: false }))
    const btn = screen.getByText('已关闭')
    expect(btn.className).toContain('ghost')
    expect(container.textContent).toContain('已关闭')
  })

  it('点一下切换成开启', () => {
    const { setSettings } = renderSettings(settings({ autostart: false }))
    fireEvent.click(screen.getByText('已关闭'))

    expect(setSettings).toHaveBeenCalledWith(expect.objectContaining({ autostart: true }))
    expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ autostart: true }))
  })

  it('后端警告自启没写成时，如实提示并把开关回填成真实状态', async () => {
    // 关键场景：设置本身存了，但写注册表被组策略拦了
    api.updateSettings.mockResolvedValue('写入注册表被组策略阻止')
    api.getSettings.mockResolvedValue(settings({ autostart: false }))
    const { toasts, setSettings } = renderSettings()

    fireEvent.click(screen.getByText('已关闭'))

    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    // 文案从「自启未生效」改成「有一项未生效」：警告来源现在不止自启，
    // 全局快捷键被占用也走这条路径，标题不该写死成自启
    expect(String(toasts[0]?.[0])).toContain('未生效')
    expect(String(toasts[0]?.[1])).toContain('组策略')

    // 必须回读真实状态：开关不能停在用户点的「开启」，否则界面与系统不一致
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled())
    const last = setSettings.mock.calls.at(-1)?.[0] as Settings
    expect(last.autostart).toBe(false)
  })

  it('没有警告时不回读状态（省一次 IPC）', async () => {
    renderSettings()
    fireEvent.click(screen.getByText('已关闭'))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled())
    expect(api.getSettings).not.toHaveBeenCalled()
  })
})

describe('SettingsDrawer 导出', () => {
  it('选目录后导出，toast 带条数与目录', async () => {
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为 Markdown'))

    await waitFor(() => expect(api.exportAll).toHaveBeenCalledWith('D:/dir'))
    expect(String(toasts.at(-1)?.[0])).toContain('已导出 12 条')
    expect(String(toasts.at(-1)?.[1])).toBe('D:/dir')
  })

  it('用户取消选目录则什么都不做', async () => {
    dlg.open.mockResolvedValue(null)
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为 Markdown'))

    await waitFor(() => expect(dlg.open).toHaveBeenCalled())
    expect(api.exportAll).not.toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
  })

  it('导出失败要报错', async () => {
    api.exportAll.mockRejectedValue(new Error('没有写权限'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为 Markdown'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('导出失败'))
  })
})

describe('SettingsDrawer 自动备份可见性', () => {
  const withLatest = {
    dir: 'D:/data/backups',
    count: 3,
    latestPath: 'D:/data/backups/notes-20261208-090000.nbbackup',
    latestName: 'notes-20261208-090000.nbbackup',
    latestSize: 20480,
    latestAt: Date.now() - 2 * 3_600_000,
  }

  it('没有任何备份时说明它会自动做，不吓唬用户', async () => {
    renderSettings()
    await waitFor(() => expect(api.backupStatus).toHaveBeenCalled())
    expect(screen.getByText(/启动后会自动备份一份/)).toBeTruthy()
    expect(screen.queryByText('用最近备份恢复')).toBeNull()
  })

  it('有备份时显示「多久以前 · 体积 · 份数」', async () => {
    api.backupStatus.mockResolvedValue(withLatest)
    renderSettings()
    await waitFor(() => expect(screen.getByText('用最近备份恢复')).toBeTruthy())
    expect(screen.getByText(/2 小时前 · 20 KB · 共 3 份/)).toBeTruthy()
  })

  it('一键恢复：先落盘、再覆盖，并走同一个二次确认', async () => {
    // 与「从备份恢复」同一条数据路径，顺序错了一样是静默丢内容，
    // 所以这里也断言顺序而不是「调用过」。
    api.backupStatus.mockResolvedValue(withLatest)
    const order: string[] = []
    const flushPending = vi.fn().mockImplementation(async () => {
      order.push('flush')
    })
    api.restoreBackup.mockImplementation(async () => {
      order.push('restore')
      return { noteCount: 9, autoBackup: 'D:/data/pre.nbbackup', sourceCount: 9 }
    })
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)

    const { onRestored } = renderSettings(settings(), flushPending)
    fireEvent.click(await screen.findByText('用最近备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledWith(withLatest.latestPath))
    expect(order).toEqual(['flush', 'restore'])
    expect(onRestored).toHaveBeenCalled()
    yes.mockRestore()
  })

  it('取消确认则不落盘也不覆盖', async () => {
    api.backupStatus.mockResolvedValue(withLatest)
    const flushPending = vi.fn().mockResolvedValue(undefined)
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(false)

    renderSettings(settings(), flushPending)
    fireEvent.click(await screen.findByText('用最近备份恢复'))

    expect(flushPending).not.toHaveBeenCalled()
    expect(api.restoreBackup).not.toHaveBeenCalled()
    yes.mockRestore()
  })
})

describe('SettingsDrawer 整库备份', () => {
  it('默认文件名带时间戳与 .nbbackup 后缀', async () => {
    renderSettings()
    fireEvent.click(screen.getByText('整库备份'))

    await waitFor(() => expect(dlg.save).toHaveBeenCalled())
    const opts = dlg.save.mock.calls[0]?.[0] as { defaultPath: string; filters: { extensions: string[] }[] }
    expect(opts.defaultPath).toMatch(/便笺备份.*\.nbbackup$/)
    expect(opts.filters[0]?.extensions).toEqual(['nbbackup'])
  })

  it('成功时提示条数与体积', async () => {
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('整库备份'))

    await waitFor(() => expect(api.backupDatabase).toHaveBeenCalledWith('D:/b.nbbackup'))
    expect(String(toasts.at(-1)?.[0])).toContain('备份完成')
    expect(String(toasts.at(-1)?.[1])).toContain('12 条')
    expect(String(toasts.at(-1)?.[1])).toContain('24 KB')
  })

  it('校验未通过时要额外警告，不能只说「备份完成」', async () => {
    api.backupDatabase.mockResolvedValue({
      path: 'D:/b.nbbackup',
      noteCount: 12,
      sizeBytes: 1024,
      integrityOk: false,
    })
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('整库备份'))

    await waitFor(() => expect(toasts.length).toBeGreaterThanOrEqual(2))
    // 第一条如实说明校验没过
    expect(String(toasts[0]?.[0])).toContain('校验未通过')
    // 第二条给出可操作建议
    expect(String(toasts[1]?.[0])).toContain('校验失败')
    expect(String(toasts[1]?.[1])).toContain('重新备份')
  })

  it('取消保存对话框则不备份', async () => {
    dlg.save.mockResolvedValue(null)
    renderSettings()
    fireEvent.click(screen.getByText('整库备份'))

    await waitFor(() => expect(dlg.save).toHaveBeenCalled())
    expect(api.backupDatabase).not.toHaveBeenCalled()
  })

  it('备份失败要报错', async () => {
    api.backupDatabase.mockRejectedValue(new Error('磁盘只读'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('整库备份'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('备份失败'))
  })
})

describe('SettingsDrawer 从备份恢复', () => {
  it('必须有二次确认，且说明会自动备份当前数据', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderSettings()
    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(window.confirm).toHaveBeenCalled())
    const msg = (window.confirm as unknown as { mock: { calls: string[][] } }).mock.calls[0]?.[0] ?? ''
    expect(msg).toContain('覆盖当前所有便笺')
    // 用户最担心的是「恢复后原来的没了」，这句必须写出来
    expect(msg).toContain('自动把当前数据备份')
    // 用户在确认框点取消 → 绝不能执行
    expect(api.restoreBackup).not.toHaveBeenCalled()
  })

  it('确认后执行恢复，刷新统计并通知外部', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { setInfo, onRestored, toasts } = renderSettings()

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledWith('D:/dir'))
    expect(setInfo).toHaveBeenCalled()
    expect(onRestored).toHaveBeenCalled()
    expect(String(toasts.at(-1)?.[0])).toContain('已恢复 12 条')
    // 提示里要给出自动备份的文件名，用户才知道怎么退回
    expect(String(toasts.at(-1)?.[1])).toContain('pre-restore.nbbackup')
  })

  it('取消选文件则连确认框都不弹', async () => {
    dlg.open.mockResolvedValue(null)
    renderSettings()
    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(dlg.open).toHaveBeenCalled())
    expect(window.confirm).not.toHaveBeenCalled()
    expect(api.restoreBackup).not.toHaveBeenCalled()
  })

  it('恢复失败要报错，且不调 onRestored（否则列表会以为成功了）', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.restoreBackup.mockRejectedValue(new Error('备份文件损坏'))
    const { toasts, onRestored } = renderSettings()

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('恢复失败'))
    expect(onRestored).not.toHaveBeenCalled()
  })

  /* ---------- 落盘顺序（防静默丢数据）----------
   *
   * 这几条的背景：用户敲完字、600ms 防抖还没到就点恢复，那段文字只在内存里。
   * `restore_backup` 是**整库文件替换**、不做合并，连恢复前自动生成的
   * 那份备份也不包含它 —— 丢了就再也找不回来。
   *
   * 所以这里断言的不是「flush 被调用过」，而是**它在 restoreBackup 之前**。
   * 顺序反了等于没做：内容早已随旧库一起被替换掉了。
   */
  it('覆盖数据库前必须先 flush 未落盘内容', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const order: string[] = []
    const flushPending = vi.fn().mockImplementation(async () => {
      order.push('flush')
    })
    api.restoreBackup.mockImplementation(async () => {
      order.push('restore')
      return { noteCount: 12, autoBackup: 'D:/data/pre-restore.nbbackup' }
    })

    renderSettings(settings(), flushPending)
    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalled())
    expect(flushPending).toHaveBeenCalled()
    expect(order).toEqual(['flush', 'restore'])
  })

  it('用户取消确认时不 flush（不打扰落盘队列）', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const flushPending = vi.fn().mockResolvedValue(undefined)
    renderSettings(settings(), flushPending)

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(window.confirm).toHaveBeenCalled())
    expect(flushPending).not.toHaveBeenCalled()
    expect(api.restoreBackup).not.toHaveBeenCalled()
  })

  it('没选文件时不 flush', async () => {
    dlg.open.mockResolvedValue(null)
    const flushPending = vi.fn().mockResolvedValue(undefined)
    renderSettings(settings(), flushPending)

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(dlg.open).toHaveBeenCalled())
    expect(flushPending).not.toHaveBeenCalled()
  })

  it('flush 失败就不该继续覆盖数据库', async () => {
    // 冲不出队列说明内存里还有没存下的字。此时覆盖等于直接烧掉它。
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const flushPending = vi.fn().mockRejectedValue(new Error('磁盘已满'))
    const { toasts } = renderSettings(settings(), flushPending)

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('恢复失败'))
    expect(api.restoreBackup).not.toHaveBeenCalled()
  })
})

describe('SettingsDrawer 数据目录与 WAL', () => {
  it('打开数据目录', async () => {
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('打开数据目录'))

    await waitFor(() => expect(api.revealDataDir).toHaveBeenCalled())
    expect(toasts).toHaveLength(0)
  })

  it('打开目录失败要报错', async () => {
    api.revealDataDir.mockRejectedValue(new Error('没有权限'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('打开数据目录'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('无法打开目录'))
  })

  it('合并 WAL 后自动打开目录（省一步操作）', async () => {
    renderSettings()
    fireEvent.click(screen.getByText('合并后打开数据目录'))

    await waitFor(() => expect(api.checkpointWal).toHaveBeenCalled())
    // 合并完立刻打开目录，用户下一步就是拷文件
    await waitFor(() => expect(api.revealDataDir).toHaveBeenCalled())
  })

  it('合并失败要报错，且不打开目录（数据不完整，别让用户去拷）', async () => {
    api.checkpointWal.mockRejectedValue(new Error('忙'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('合并后打开数据目录'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('合并失败'))
    expect(api.revealDataDir).not.toHaveBeenCalled()
  })

  it('展示便笺条数与数据库路径', () => {
    renderSettings()
    expect(screen.getByText('12 条')).toBeTruthy()
    expect(screen.getByText('D:/data/notes.db')).toBeTruthy()
  })
})

describe('SettingsDrawer 关闭', () => {
  it('点「完成」先通知外部刷新再关闭', () => {
    const { onRestored, onClose } = renderSettings()
    fireEvent.click(screen.getByText('完成'))

    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  /* 「完成」按钮必须在抽屉底部固定条里，不能跟着内容滚。
   *
   * 设置页高约 1400px、视口 568px，按钮原来放在 drawer-body 末尾 ——
   * 滚到中间时它早已在屏幕外，想关掉只能按 Esc 或点遮罩。
   * 这条测试钉住两件事：它在 .drawer-foot 里，且有 .block（撑满 + 居中）。
   */
  it('「完成」放在固定底栏，并撑满可用宽度', () => {
    renderSettings()
    const btn = screen.getByText('完成')
    expect(btn.closest('.drawer-foot')).toBeTruthy()
    // 不能落在滚动区里，否则又变成"滚下去就找不到了"
    expect(btn.closest('.drawer-body')).toBeNull()
    // .btn 是 inline-flex，只有 .block 才能让它吃 width:100% 并居中
    expect(btn.className).toContain('block')
  })

  /* 长说明折叠起来：设置页曾因为两段 100 多字的说明撑到 1400px 高，
   * 把「导出/备份」这类常用操作埋在中间。折成 <details> 后默认收起。 */
  it('长说明默认折叠，不占满屏', () => {
    const { container } = renderSettings()
    const details = Array.from(container.querySelectorAll('details.sec-note'))
    expect(details.length).toBeGreaterThanOrEqual(2)
    for (const d of details) {
      expect((d as HTMLDetailsElement).open).toBe(false)
    }
  })
})

describe('SettingsDrawer 全局快捷键', () => {
  /* 历史：设置页曾经写着「Ctrl+Alt+N 任意界面下唤出」，但插件从没接上，
   * 用户按了没反应。现在真的接了（tauri-plugin-global-shortcut），
   * 断言随之反向 —— 从"不许出现"变成"必须能配置"。
   *
   * 真正按下能唤出窗口属于系统级行为，只能 e2e 验，这里守的是界面契约：
   * 有输入框、有应用按钮、默认值明确、失败要如实提示。 */
  it('显示当前生效的全局快捷键', () => {
    const { container } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    expect(container.textContent).toContain('Ctrl+Alt+N')
  })

  it('提供可编辑的输入框和「应用」按钮', () => {
    renderSettings()
    expect(screen.getByPlaceholderText('例如 Ctrl+Alt+N')).toBeTruthy()
    expect(screen.getByText('应用')).toBeTruthy()
  })

  it('改键后调后端并给出成功提示', async () => {
    const { toasts } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N')

    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    fireEvent.click(screen.getByText('应用'))

    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ globalShortcut: 'Ctrl+Shift+Space' }),
      ),
    )
    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('Ctrl+Shift+Space')
  })

  /* 被别的软件占用是这个功能最常见的失败，必须如实说清并退回旧键，
     否则用户以为改好了、按了却没反应。 */
  it('注册失败时如实提示，并把输入框退回真实生效的值', async () => {
    api.updateSettings.mockResolvedValue('「Ctrl+Shift+Space」注册失败，可能已被其他软件占用')
    api.getSettings.mockResolvedValue(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const { toasts } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))

    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    fireEvent.click(screen.getByText('应用'))

    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('未生效')
    expect(String(toasts[0]?.[1])).toContain('占用')
    await waitFor(() => expect(input.value).toBe('Ctrl+Alt+N'))
  })

  it('清空则关闭全局快捷键', async () => {
    const { toasts } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N')

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByText('应用'))

    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ globalShortcut: '' }),
      ),
    )
    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('已关闭')
  })

  it('Ctrl+K / Ctrl+F / Ctrl+N / Del 这几条应用内快捷键都列出', () => {
    const { container } = renderSettings()
    const keys = Array.from(container.querySelectorAll('.val')).map((e) => e.textContent?.replace(/\s/g, ''))
    expect(keys).toContain('CtrlK')
    expect(keys).toContain('CtrlF')
    expect(keys).toContain('CtrlN')
    expect(keys).toContain('Del')
  })
})

/** 「关于」与「更新」合并后的约束。
 *
 * 合并的理由是「它们回答同一类问题」，但那也带来一个新风险：
 * 两个区块各自都写过版本号，一旦并到一组里就会变成紧挨着两行同一个数字。
 * 这条测试守的就是这个 —— 版本号在一屏里只该出现一次。
 */
describe('SettingsDrawer 关于与更新', () => {
  it('合并成一个分区，不再有独立的「关于」「更新」两个标题', () => {
    const { container } = renderSettings()
    const titles = Array.from(container.querySelectorAll('.sec-t')).map((e) => e.textContent?.trim())
    expect(titles).toContain('关于与更新')
    expect(titles).not.toContain('关于')
    expect(titles).not.toContain('更新')
    // 合并的本意是少一条分隔线、少一个标题，标题数不能反而变多
    expect(titles.filter((t) => t === '关于与更新')).toHaveLength(1)
  })

  it('版本号只出现一次（合并后最容易犯的重复）', () => {
    const { container } = renderSettings()
    const text = container.textContent ?? ''
    // fakeStore 里的 info().version 是 0.1.1
    const hits = text.match(/0\.1\.1/g) ?? []
    expect(hits.length).toBe(1)
  })

  it('仍然保留「数据不上传」这条说明（合并不能把隐私说明弄丢）', () => {
    const { container } = renderSettings()
    expect(container.textContent).toMatch(/数据不离开这台电脑/)
    expect(screen.getByText(/数据存在哪、会不会上传/)).toBeTruthy()
  })
})
