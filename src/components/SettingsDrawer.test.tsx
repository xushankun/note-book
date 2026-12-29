// @vitest-environment jsdom
/** SettingsDrawer 设置抽屉。
 *
 *  这是唯一会「覆盖整个数据库」的入口（从备份恢复），所以二次确认与
 *  「恢复前自动备份」的提示必须真的出现 —— 失败一次就可能让用户丢掉
 *  全部便笺。
 *
 *  v0.4.1 删掉了「行为」整组（开机自启 / 丢弃空白草稿）：前者不需要，
 *  后者按默认值一直开着就是对的，不该让人去关它。它曾经是唯一
 *  「往系统里写东西」的开关，相关断言随整组一起删除。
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
  // GitHub 同步区挂载时会读状态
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
  syncMaybe: vi.fn(),
  syncListSnapshots: vi.fn(),
  syncRestoreSnapshot: vi.fn(),
  // 自导入字体
  listFonts: vi.fn(),
  importFont: vi.fn(),
  readFont: vi.fn(),
  removeFont: vi.fn(),
  // 更新相关：设置页里的 UpdateSection 一挂载就会调 pendingUpdate，
  // 缺了会直接抛 "not a function" 把整个抽屉的测试都带崩。
  pendingUpdate: vi.fn(),
  checkUpdate: vi.fn(),
  downloadUpdate: vi.fn(),
  installUpdate: vi.fn(),
  installerAlive: vi.fn(),
  discardUpdate: vi.fn(),
  quitForUpdate: vi.fn(),
  // 批量整理（设置页本身不用，但 mock 要与真实 api 形状一致，
  // 否则 src/lib/api.test.ts 的契约断言和这里的 mock 会漂移）
  deleteNotes: vi.fn(),
  setColorMany: vi.fn(),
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
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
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

interface FontOpts {
  fonts?: Array<{ id: string; name: string; ext: string; size: number; addedAt: number }>
  ready?: string[]
}

function fakeStore(s: Settings = settings(), fontOpts: FontOpts = {}) {
  const toasts: unknown[][] = []
  const setSettings = vi.fn()
  const setInfo = vi.fn()
  const importFont = api.importFont
  const removeFontFn = api.removeFont
  const store = {
    state: {
      settings: s,
      info: info(),
      fonts: fontOpts.fonts ?? [],
    },
    actions: {
      setSettings,
      setInfo,
      toast: (...a: unknown[]) => toasts.push(a),
      importFont: async (path: string) => {
        const e = await importFont(path)
        return e
      },
      removeFont: async (id: string) => {
        await removeFontFn(id)
      },
    },
    fontsReady: new Set(fontOpts.ready ?? []),
    dispatch: vi.fn(),
  } as unknown as Store
  return { store, toasts, setSettings, setInfo }
}

function renderSettings(
  s: Settings = settings(),
  flushPending: () => Promise<boolean> = vi.fn().mockResolvedValue(true),
  fontOpts: FontOpts = {},
) {
  const { store, toasts, setSettings, setInfo } = fakeStore(s, fontOpts)
  const onClose = vi.fn()
  const onRestored = vi.fn()
  const onAfterRestore = vi.fn()
  const utils = render(
    <SettingsDrawer
      store={store}
      onClose={onClose}
      onRestored={onRestored}
      onAfterRestore={onAfterRestore}
      flushPending={flushPending}
    />,
  )
  return { ...utils, toasts, setSettings, setInfo, onClose, onRestored, onAfterRestore, flushPending }
}

beforeEach(() => {
  api.updateSettings.mockReset().mockResolvedValue(null)
  api.getSettings.mockReset().mockResolvedValue(settings())
  api.exportAll.mockReset().mockResolvedValue(12)
  api.backupDatabase.mockReset().mockResolvedValue({ path: 'D:/b.nbbackup', noteCount: 12, sizeBytes: 24 * 1024, integrityOk: true })
  api.restoreBackup.mockReset().mockResolvedValue({ noteCount: 12, autoBackup: 'D:/data/pre-restore.nbbackup' })
  api.githubStatus.mockReset().mockResolvedValue({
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
    noteCount: 12,
  })
  api.appInfo.mockReset().mockResolvedValue(info())
  api.revealDataDir.mockReset().mockResolvedValue(undefined)
  // 默认「磁盘上没有已下载的更新」——绝大多数用例都不关心更新功能，
  // 不设这个默认值会让 UpdateSection 的挂载请求变成 undefined.then 报错
  api.pendingUpdate.mockReset().mockResolvedValue(null)
  api.checkUpdate.mockReset()
  api.downloadUpdate.mockReset()
  api.installUpdate.mockReset().mockResolvedValue(undefined)
  api.installerAlive.mockReset().mockResolvedValue(true)
  api.discardUpdate.mockReset().mockResolvedValue(undefined)
  api.quitForUpdate.mockReset().mockResolvedValue(undefined)
  api.listFonts.mockReset().mockResolvedValue([])
  api.importFont.mockReset()
  api.readFont.mockReset()
  api.removeFont.mockReset().mockResolvedValue(undefined)
  dlg.save.mockReset().mockResolvedValue('D:/b.nbbackup')
  dlg.open.mockReset().mockResolvedValue('D:/dir')
  vi.spyOn(window, 'confirm').mockReset()
})

describe('SettingsDrawer 外观', () => {
  it('打开时刷新一次应用信息（条数可能已变）', async () => {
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

describe('SettingsDrawer 导出', () => {
  it('选目录后导出，toast 带条数与目录', async () => {
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为'))

    await waitFor(() => expect(api.exportAll).toHaveBeenCalledWith('D:/dir'))
    expect(String(toasts.at(-1)?.[0])).toContain('已导出 12 条')
    expect(String(toasts.at(-1)?.[1])).toBe('D:/dir')
  })

  it('用户取消选目录则什么都不做', async () => {
    dlg.open.mockResolvedValue(null)
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为'))

    await waitFor(() => expect(dlg.open).toHaveBeenCalled())
    expect(api.exportAll).not.toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
  })

  it('导出失败要报错', async () => {
    api.exportAll.mockRejectedValue(new Error('没有写权限'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByText('导出为'))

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
    const { setInfo, onRestored, onAfterRestore, toasts } = renderSettings()

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledWith('D:/dir'))
    expect(setInfo).toHaveBeenCalled()
    expect(onAfterRestore).toHaveBeenCalled()
    expect(onRestored).not.toHaveBeenCalled()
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

  it('恢复失败要报错，且不调 onAfterRestore（否则界面会以为成功了）', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.restoreBackup.mockRejectedValue(new Error('备份文件损坏'))
    const { toasts, onAfterRestore } = renderSettings()

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('恢复失败'))
    expect(onAfterRestore).not.toHaveBeenCalled()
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
      return true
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
    const flushPending = vi.fn().mockResolvedValue(true)
    renderSettings(settings(), flushPending)

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(window.confirm).toHaveBeenCalled())
    expect(flushPending).not.toHaveBeenCalled()
    expect(api.restoreBackup).not.toHaveBeenCalled()
  })

  it('没选文件时不 flush', async () => {
    dlg.open.mockResolvedValue(null)
    const flushPending = vi.fn().mockResolvedValue(true)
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

  it('flush 返回 false（重试耗尽）时中止恢复并说明原因，不覆盖数据库', async () => {
    // 真实 useAutosave.flush 失败时不再抛异常，而是返回 false；
    // 这条守的是恢复路径真的会看这个返回值，而不是把它当成功继续。
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const flushPending = vi.fn().mockResolvedValue(false)
    const { toasts, onAfterRestore } = renderSettings(settings(), flushPending)

    fireEvent.click(screen.getByText('从备份恢复'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('恢复已取消'))
    expect(api.restoreBackup).not.toHaveBeenCalled()
    expect(onAfterRestore).not.toHaveBeenCalled()
  })

  it('同步前 flush 返回 false 时中止同步，并在同步区显示原因', async () => {
    api.githubStatus.mockResolvedValue({
      configured: true,
      clientIdFromConfig: false,
      loggedIn: true,
      user: { login: 'someone', id: 1, name: null },
      repo: { owner: 'me', name: 'notes', defaultBranch: 'main' },
      auto: true,
      syncing: false,
      lastSyncAt: null,
      lastResult: null,
      lastError: null,
      lastMessage: null,
      pending: null,
      noteCount: 12,
    })
    const flushPending = vi.fn().mockResolvedValue(false)
    renderSettings(settings(), flushPending)

    fireEvent.click(await screen.findByText('立即同步'))

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('当前内容还没写进磁盘'))
    expect(flushPending).toHaveBeenCalled()
    expect(api.syncNow).not.toHaveBeenCalled()
  })
})

describe('SettingsDrawer 数据目录与 WAL', () => {
  it('打开数据目录', async () => {
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByTitle('打开数据目录'))

    await waitFor(() => expect(api.revealDataDir).toHaveBeenCalled())
    expect(toasts).toHaveLength(0)
  })

  it('打开目录失败要报错', async () => {
    api.revealDataDir.mockRejectedValue(new Error('没有权限'))
    const { toasts } = renderSettings()
    fireEvent.click(screen.getByTitle('打开数据目录'))

    await waitFor(() => expect(String(toasts.at(-1)?.[0])).toContain('无法打开目录'))
  })

  it('展示便笺条数与数据库路径', () => {
    renderSettings()
    expect(screen.getByText('12 条')).toBeTruthy()
    expect(screen.getByText('D:/data/notes.db')).toBeTruthy()
  })
})

describe('SettingsDrawer 关闭', () => {
  it('点「完成」先通知外部刷新列表再关闭（恢复后全量刷新另有 onAfterRestore）', () => {
    const { onRestored, onAfterRestore, onClose } = renderSettings()
    fireEvent.click(screen.getByText('完成'))

    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(onAfterRestore).not.toHaveBeenCalled()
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
   * 把「导出/备份」这类常用操作埋在中间。折成 <details> 后默认收起。
   *
   * 精简后只剩「快捷键一览」一个折叠块（原来还有「为什么还有个合并目录」
   * 与「数据存在哪」两条，都随对应控件一起删了），所以判据从「至少 2 个」
   * 改成「存在的都必须收起」—— 数量会随功能增减变，收起是一贯要求。 */
  it('长说明默认折叠，不占满屏', () => {
    const { container } = renderSettings()
    const details = Array.from(container.querySelectorAll('details.sec-note'))
    expect(details.length).toBeGreaterThanOrEqual(1)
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
  it('当前生效的快捷键就在输入框里，不再额外占一行', () => {
    renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N') as HTMLInputElement
    expect(input.value).toBe('Ctrl+Alt+N')
  })

  /* v0.4.1：三行解释（修饰键要求、被占用怎么办、清空即关闭）收进圆感叹号。
     这组真正要操作的只有输入框和「应用」，说明按需展开。
     按分组标题定位而不是取第一个 .tip-i —— 设置里现在有多处圆感叹号，
     「取第一个」会随上面新增一个而悄悄指到别人身上。 */
  it('冗长说明收进圆感叹号，悬停才出现', () => {
    const { container } = renderSettings()
    expect(screen.queryByRole('tooltip')).toBeNull()
    const secT = [...container.querySelectorAll('.sec-t')].find((n) =>
      (n.textContent || '').includes('全局快捷键'),
    )
    fireEvent.mouseOver(secT!.querySelector('.tip-i')!)
    expect(screen.getByRole('tooltip').textContent).toContain('修饰键')
  })

  /* 「字体」这一行的说明也收进了圆感叹号。
   *
   * 它原来是 desc：「同时作用于界面与正文」。右侧下拉框 max-width 230px，
   * 抽屉 400px，留给左侧只有 110px —— 那句话刚好折成两行，左侧文字块
   * 比右侧控件高，一行里两个元素就对不齐了（实测 descLines=2）。
   * 这条守的是「说明既还在、又不再占版面」。 */
  it('字体说明挂在标签后的圆感叹号上，不再单独占一行', () => {
    const { container } = renderSettings()
    const row = [...container.querySelectorAll('.row')].find(
      (r) => (r.querySelector('.lbl')?.textContent || '').includes('字体'),
    )
    expect(row).toBeTruthy()
    // 左侧只剩标签本身，没有第二行说明
    expect(row!.querySelector('.desc')).toBeNull()
    fireEvent.mouseOver(row!.querySelector('.lbl .tip-i')!)
    expect(screen.getByRole('tooltip').textContent).toContain('同时作用于界面与正文')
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

  it('失焦不会隐式保存（只有「应用」/ Enter 才保存）', async () => {
    const { toasts } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N')

    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    fireEvent.blur(input)
    await Promise.resolve()

    expect(api.updateSettings).not.toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
  })

  it('按 Enter 保存快捷键', async () => {
    const { toasts } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N')

    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ globalShortcut: 'Ctrl+Shift+Space' }),
      ),
    )
    await waitFor(() => expect(toasts.length).toBeGreaterThan(0))
    expect(String(toasts[0]?.[0])).toContain('Ctrl+Shift+Space')
  })

  it('Esc 恢复旧值、阻止冒泡不关抽屉，也不保存', () => {
    const { toasts, onClose } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N') as HTMLInputElement

    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    expect(input.value).toBe('Ctrl+Shift+Space')
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(input.value).toBe('Ctrl+Alt+N')
    expect(api.updateSettings).not.toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
    // 事件不能冒泡到外层 Drawer 的 document Esc 监听，否则用户只是想撤销输入却关了设置页
    expect(onClose).not.toHaveBeenCalled()
  })

  it('改动草稿后直接点「完成」不会偷偷保存', () => {
    const { onClose } = renderSettings(settings({ globalShortcut: 'Ctrl+Alt+N' }))
    const input = screen.getByPlaceholderText('例如 Ctrl+Alt+N')

    fireEvent.change(input, { target: { value: 'Ctrl+Shift+Space' } })
    fireEvent.click(screen.getByText('完成'))

    expect(api.updateSettings).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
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
})
