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
  sidebarWidth: 258,
  autostart: false,
  closeToTrayHintShown: false,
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

function renderSettings(s: Settings = settings()) {
  const { store, toasts, setSettings, setInfo } = fakeStore(s)
  const onClose = vi.fn()
  const onRestored = vi.fn()
  const utils = render(<SettingsDrawer store={store} onClose={onClose} onRestored={onRestored} />)
  return { ...utils, toasts, setSettings, setInfo, onClose, onRestored }
}

beforeEach(() => {
  api.updateSettings.mockReset().mockResolvedValue(null)
  api.getSettings.mockReset().mockResolvedValue(settings())
  api.exportAll.mockReset().mockResolvedValue(12)
  api.backupDatabase.mockReset().mockResolvedValue({ path: 'D:/b.nbbackup', noteCount: 12, sizeBytes: 24 * 1024, integrityOk: true })
  api.restoreBackup.mockReset().mockResolvedValue({ noteCount: 12, autoBackup: 'D:/data/pre-restore.nbbackup' })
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
    expect(String(toasts[0]?.[0])).toContain('自启未生效')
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
})

describe('SettingsDrawer 不承诺没做的功能', () => {
  /* 回归测试：设置页曾经写着「Ctrl+Alt+N 任意界面下唤出输入框」，
   * 但全局快捷键从来没实现（缺 tauri-plugin-global-shortcut）。
   * 用户按了没反应，还以为是坏了。本文件头的原则是「不隐藏降级」。
   *
   * 等真接上插件、功能可用了，把这几条一起改掉 —— 那时该断言的是
   * 快捷键真的能唤起浮层（那属于 e2e）。 */
  it('不再宣称支持全局快捷键', () => {
    const { container } = renderSettings()
    expect(container.textContent).not.toContain('Ctrl+Alt+N')
    expect(container.textContent).not.toContain('任意界面下唤出')
  })

  it('如实标出全局记录不可用，并指出可用的替代路径', () => {
    renderSettings()
    expect(screen.getByText('暂不可用')).toBeTruthy()
    // 替代路径要写出来，否则用户只知道「不行」不知道「该怎么办」
    expect(screen.getByText(/托盘菜单「记一条」/)).toBeTruthy()
  })

  it('Ctrl+K / Ctrl+F / Ctrl+N 这三条真实可用的仍然列出', () => {
    const { container } = renderSettings()
    const keys = Array.from(container.querySelectorAll('.val')).map((e) => e.textContent?.replace(/\s/g, ''))
    expect(keys).toContain('CtrlK')
    expect(keys).toContain('CtrlF')
    expect(keys).toContain('CtrlN')
  })
})
