// @vitest-environment jsdom
/** App 的接线测试。
 *
 *  App.tsx 不画界面细节（那归各组件自己的测试），它负责的是「把东西接起来」：
 *  快捷键分发、删除→撤销、搜索后编辑区跟随、托盘事件、关窗前落盘。
 *  这些接错一处，功能就是坏的，而且从组件层测试里看不出来。
 *
 *  策略：子组件真渲染（不 mock），因为要验证的正是「子组件的回调有没有接到
 *  正确的动作上」。所有 api 与 Tauri 边界都 mock 掉。
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import type { Store } from './hooks/useStore'
import type { AppInfo, Note, NoteSummary, Settings, SnapshotInfo } from './types'

/* ---------- mock 三个 hook ---------- */

const h = vi.hoisted(() => ({
  store: null as unknown,
  autosave: {
    onChange: vi.fn(),
    flush: vi.fn().mockResolvedValue(true),
    isDirty: vi.fn(() => false),
    discard: vi.fn(),
  },
}))

vi.mock('./hooks/useStore', () => ({
  useStore: () => h.store,
  INITIAL: {},
  storeReducer: () => ({}),
}))
vi.mock('./hooks/useAutosave', () => ({ useAutosave: () => h.autosave }))

/* ---------- mock api ---------- */

const api = vi.hoisted(() => ({
  getNote: vi.fn(),
  createNote: vi.fn(),
  deleteNote: vi.fn(),
  restoreNote: vi.fn(),
  togglePin: vi.fn(),
  setColor: vi.fn(),
  appInfo: vi.fn(),
  listNotes: vi.fn(),
  frontendReady: vi.fn(),
  listTrash: vi.fn(),
  listVersions: vi.fn(),
  restoreVersion: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  // 设置抽屉里的 UpdateSection 一挂载就会调这几个。缺了会在
  // 「点设置打开抽屉」这类与更新无关的用例里抛 not a function。
  pendingUpdate: vi.fn(async () => null),
  checkUpdate: vi.fn(),
  downloadUpdate: vi.fn(),
  installUpdate: vi.fn(),
  discardUpdate: vi.fn(),
  quitForUpdate: vi.fn(),
  exitApp: vi.fn(),
  reorderNotes: vi.fn(),
  dropEmptyDrafts: vi.fn(),
  exportNoteTxt: vi.fn(),
  importFiles: vi.fn(),
  restoreBackup: vi.fn(),
  // 桌面贴纸窗。App 挂载报告「正在看哪条」（setActiveNote）会立刻调用它，
  // 缺了会在**每一个**用例里抛 not a function —— 这也是它必须在这里的原因。
  setActiveNote: vi.fn(async () => undefined),
  // 关窗到托盘走命令而不是 window.hide()：只有后端能通知贴纸「主窗藏了」。
  // 缺了它，每一个触发关窗的用例都会抛 not a function。
  hideMainWindow: vi.fn(async () => undefined),
  listStickers: vi.fn(async () => []),
  openSticker: vi.fn(async () => undefined),
  closeSticker: vi.fn(async () => undefined),
  closeAllStickers: vi.fn(async () => undefined),
  saveStickerGeometry: vi.fn(async () => undefined),
  setStickerPinned: vi.fn(async () => undefined),
  stickerReady: vi.fn(async () => undefined),
  stickerCanWrite: vi.fn(async () => true),
  toggleStickerTodo: vi.fn(),
  showNoteInMain: vi.fn(async () => undefined),
  // 批量整理（右键「多选」进入、底部操作条触发）
  deleteNotes: vi.fn(async () => 0),
  setColorMany: vi.fn(async () => 0),
  // GitHub 同步：App 挂载后定时调 syncMaybe；设置抽屉里的 SyncSection 挂载时读状态。
  syncMaybe: vi.fn(async () => null),
  syncListSnapshots: vi.fn(async (): Promise<SnapshotInfo[]> => []),
  syncRestoreSnapshot: vi.fn(),
  githubStatus: vi.fn(async () => ({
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
    noteCount: 0,
  })),
  githubLoginStart: vi.fn(),
  githubOpenLoginPage: vi.fn(),
  githubLoginCancel: vi.fn(),
  githubLogout: vi.fn(),
}))
vi.mock('./lib/api', () => ({ api }))

/* 保存对话框：默认返回 undefined 模拟用户取消，
   用例里再按需 mockResolvedValue 出具体路径。 */
const dialog = vi.hoisted(() => ({
  save: vi.fn(async () => undefined as string | undefined),
  open: vi.fn(async () => undefined as string | undefined),
}))
vi.mock('@tauri-apps/plugin-dialog', () => dialog)

/* ---------- mock Tauri 边界 ---------- */

const tauri = vi.hoisted(() => ({
  listen: vi.fn(),
  captured: null as null | (() => void),
  /** 按事件名存回调。多个监听共存时，只留最后一个会互相覆盖。 */
  handlers: {} as Record<string, () => void>,
  onCloseRequested: vi.fn(),
  closeHandler: null as null | ((e: { preventDefault: () => void }) => void),
  /** 焦点回调：主窗回到前台时用（见 useActiveNoteSync） */
  focusHandler: null as null | ((e: { payload: boolean }) => void),
  hide: vi.fn(),
  show: vi.fn(),
  setFocus: vi.fn(),
  isMaximized: vi.fn().mockResolvedValue(false),
  onResized: vi.fn(() => Promise.resolve(() => {})),
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: (event: string, cb: () => void) => {
    tauri.handlers[event] = cb
    // 兼容既有用例：它们用 tauri.captured 触发「快速记录」
    if (event === 'tray://capture') tauri.captured = cb
    return tauri.listen(event, cb)
  },
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isMaximized: tauri.isMaximized,
    onResized: tauri.onResized,
    minimize: tauri.minimize,
    toggleMaximize: tauri.toggleMaximize,
    show: tauri.show,
    setFocus: tauri.setFocus,
    hide: tauri.hide,
    onCloseRequested: (cb: (e: { preventDefault: () => void }) => void) => {
      tauri.closeHandler = cb
      return tauri.onCloseRequested()
    },
    // 主窗「重新在前台」靠焦点判断（唤出路径太多，后端覆盖不全）。
    // 没有它，App 一挂载就抛 not a function —— 每个用例都会红。
    onFocusChanged: (cb: (e: { payload: boolean }) => void) => {
      tauri.focusHandler = cb
      return Promise.resolve(() => {})
    },
  }),
}))

/* 拖放事件：把注册进来的回调存下来，用例里手动触发
   enter / drop / leave，模拟真实的文件拖入。 */
type DropPayload =
  | { type: 'enter'; paths: string[] }
  | { type: 'over' }
  | { type: 'drop'; paths: string[] }
  | { type: 'leave' }

const webview = vi.hoisted(() => ({
  fire: null as null | ((e: { payload: DropPayload }) => void),
  off: vi.fn(),
}))

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (cb: (e: { payload: DropPayload }) => void) => {
      webview.fire = cb
      return Promise.resolve(webview.off)
    },
  }),
}))

/* ---------- 构造假 store ---------- */

const settings = (): Settings => ({
  theme: 'system',
  fontSize: 'md',
  fontFamily: 'system',
  sidebarWidth: 258,
  closeToTrayHintShown: false,
  globalShortcut: 'Ctrl+Alt+N',
})

const info = (): AppInfo => ({
  version: '0.1.1',
  dataDir: 'D:/data',
  dbPath: 'D:/data/notes.db',
  noteCount: 0,
  trashCount: 0,
})

const syncStatus = (over: Record<string, unknown> = {}) => ({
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
  noteCount: 0,
  ...over,
})

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  title: `标题 ${id}`,
  content: `正文 ${id}`,
  color: null,
  pinned: false,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

const summary = (id: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id,
  title: `标题 ${id}`,
  color: null,
  pinned: false,
  updatedAt: 1,
  deletedAt: null,
  snippet: null,
  openTodos: 0,
  ...over,
})

interface StoreOpts {
  loading?: boolean
  fatal?: string | null
  notes?: NoteSummary[]
  current?: Note | null
  query?: string
  filterColor?: null | 'none' | 'blue'
  toast?: { id: number; title: string; body?: string } | null
  undo?: { id: string; title: string } | null
  switching?: boolean
  /** 传 null 表示 boot 中途失败、还没拿到 AppInfo（fatal 页的兜底文案要靠它验证）。 */
  info?: AppInfo | null
  /** 覆盖部分设置项（主题、字号等用例需要） */
  settings?: Partial<Settings>
}

function setStore(o: StoreOpts = {}) {
  const actions = {
    setQuery: vi.fn(),
    setFilterColor: vi.fn(),
    toast: vi.fn(),
    closeToast: vi.fn(),
    setUndo: vi.fn(),
    reload: vi.fn().mockResolvedValue(undefined),
    setNotes: vi.fn(),
    setCurrent: vi.fn(),
    setSwitching: vi.fn(),
    patchCurrent: vi.fn(),
    saveState: vi.fn(),
    setSettings: vi.fn(),
    setInfo: vi.fn(),
    setTrash: vi.fn(),
    setFatal: vi.fn(),
  }
  const store = {
    state: {
      notes: o.notes ?? [],
      current: o.current ?? null,
      settings: { ...settings(), ...(o.settings ?? {}) },
      info: o.info === undefined ? info() : o.info,
      trash: [],
      query: o.query ?? '',
      filterColor: o.filterColor ?? null,
      loading: o.loading ?? false,
      switching: o.switching ?? false,
      saveState: 'idle',
      lastSavedAt: 0,
      saveError: null,
      toast: o.toast ?? null,
      undo: o.undo ?? null,
      fatal: o.fatal ?? null,
    },
    actions,
    dispatch: vi.fn(),
  } as unknown as Store
  h.store = store
  return { store, actions }
}

beforeEach(() => {
  h.autosave.flush.mockReset().mockResolvedValue(true)
  h.autosave.onChange.mockReset()
  h.autosave.isDirty.mockReset().mockReturnValue(false)
  h.autosave.discard.mockReset()
  tauri.captured = null
  tauri.handlers = {}
  tauri.closeHandler = null
  tauri.focusHandler = null
  // webview.fire 必须清掉：它是模块级变量，不清的话下个用例
  // 的 waitWebview 会立刻通过，然后拿上个用例已卸载实例的回调去 fire，
  // 表现是「单独跑过、全量跑失败」。
  webview.fire = null
  tauri.listen.mockReset().mockResolvedValue(() => {})
  tauri.onCloseRequested.mockReset().mockResolvedValue(() => {})
  tauri.hide.mockReset().mockResolvedValue(undefined)
  tauri.show.mockReset().mockResolvedValue(undefined)
  tauri.setFocus.mockReset().mockResolvedValue(undefined)
  tauri.isMaximized.mockReset().mockResolvedValue(false)
  tauri.onResized.mockReset().mockReturnValue(Promise.resolve(() => {}))

  api.getNote.mockReset().mockImplementation((id: string) => Promise.resolve(note(id)))
  api.createNote.mockReset().mockImplementation((c: string) => Promise.resolve(note('new1', { content: c })))
  api.deleteNote.mockReset().mockResolvedValue(undefined)
  api.restoreNote.mockReset().mockResolvedValue(undefined)
  api.togglePin.mockReset().mockResolvedValue(true)
  api.setColor.mockReset().mockResolvedValue(undefined)
  api.appInfo.mockReset().mockResolvedValue(info())
  api.listNotes.mockReset().mockResolvedValue([])
  api.frontendReady.mockReset().mockResolvedValue(undefined)
  api.listTrash.mockReset().mockResolvedValue([])
  api.listVersions.mockReset().mockResolvedValue([])
  api.restoreVersion.mockReset().mockResolvedValue(undefined)
  api.getSettings.mockReset().mockResolvedValue(settings())
  api.updateSettings.mockReset().mockResolvedValue(null)
  api.reorderNotes.mockReset().mockResolvedValue(undefined)
  // 默认"没什么可清"，避免每个用例都要显式 mock 一次
  api.dropEmptyDrafts.mockReset().mockResolvedValue(0)
  api.exportNoteTxt.mockReset().mockResolvedValue(undefined)
  // 默认"没导入任何东西"：绝大多数用例不关心导入，
  // 不 reset 会让上一个用例的调用记录漏到下一个（表现是 not.toHaveBeenCalled 失败）。
  api.importFiles.mockReset().mockResolvedValue({ imported: [], errors: [] })
  api.restoreBackup.mockReset().mockResolvedValue({ noteCount: 3, autoBackup: 'D:/data/pre.nbbackup' })
  api.exitApp.mockReset().mockResolvedValue(undefined)
  // 这两个在用例之间会残留调用记录：断言 not.toHaveBeenCalled 时必须从零开始
  api.hideMainWindow.mockReset().mockResolvedValue(undefined)
  api.deleteNotes.mockReset().mockResolvedValue(0)
  api.setColorMany.mockReset().mockResolvedValue(0)
  api.githubStatus.mockReset().mockResolvedValue(syncStatus())
  api.syncListSnapshots.mockReset().mockResolvedValue([])
  api.syncRestoreSnapshot.mockReset().mockResolvedValue({
    backupPath: 'C:/data/pre.nbbackup',
    noteCount: 1,
    commit: 'c1',
    message: '已从历史版本恢复',
  })
  // 保存框默认返回"用户取消"。不 reset 的话上一个用例
  // mockResolvedValue 的路径会漏到下一个用例里。
  dialog.save.mockReset().mockResolvedValue(undefined)
  dialog.open.mockReset().mockResolvedValue(undefined)

  // Clipboard：jsdom 里不存在
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  })
})

describe('App 启动态', () => {
  it('fatal 时显示错误页并给出数据目录指引，不渲染主界面', () => {
    setStore({ fatal: '数据库打不开' })
    render(<App />)

    expect(screen.getByText('应用没能启动')).toBeTruthy()
    expect(screen.getByText('数据库打不开')).toBeTruthy()
    /* 用户最需要知道的是数据在哪，别急着重装。
     * 有 AppInfo 时必须用它给的**真实路径** —— 这里曾经硬编码
     * %LOCALAPPDATA%\com.shankun.notesbook\，那是 WebView2 的缓存目录
     * （EBWebView），里面根本没有 notes.db。用户照着备份等于什么都没备份到。 */
    expect(screen.getByText(/D:\/data\/notes\.db/)).toBeTruthy()
    expect(screen.queryByText(/com\.shankun\.notesbook/)).toBeNull()
    // 主界面不该出现
    expect(screen.queryByPlaceholderText('搜索标题和正文')).toBeNull()
  })

  it('拿不到 AppInfo 时兜底文案指向 NotesBook，而不是 WebView2 缓存目录', () => {
    // boot 在 appInfo 返回之前就炸了：state.info 仍是 null，只能给静态文案
    setStore({ fatal: '数据库打不开', info: null })
    render(<App />)

    expect(screen.getByText(/LOCALAPPDATA/)).toBeTruthy()
    expect(screen.getByText(/NotesBook/)).toBeTruthy()
    // 这条是这个缺陷的回归锁：缓存目录名不能被写进指引
    expect(screen.queryByText(/com\.shankun\.notesbook/)).toBeNull()
  })

  it('首屏就绪后上报 frontendReady（Rust 侧据此显示窗口）', async () => {
    setStore({ loading: false })
    render(<App />)
    await waitFor(() => expect(api.frontendReady).toHaveBeenCalled(), { timeout: 2000 })
  })
})

describe('App 快捷键', () => {
  it('Ctrl+K 打开快速记录浮层', async () => {
    setStore()
    render(<App />)
    expect(screen.queryByPlaceholderText('记点什么…')).toBeNull()

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await waitFor(() => expect(screen.getByPlaceholderText('记点什么…')).toBeTruthy())
  })

  it('Ctrl+F 聚焦并选中搜索框', () => {
    setStore({ notes: [summary('n1')] })
    render(<App />)

    const input = screen.getByPlaceholderText('搜索标题和正文') as HTMLInputElement
    const spy = vi.spyOn(input, 'select')
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true })

    expect(document.activeElement).toBe(input)
    expect(spy).toHaveBeenCalled()
  })

  it('Ctrl+N 新建一条并切过去', async () => {
    const { actions } = setStore({ notes: [summary('n1')] })
    render(<App />)

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    // 第三个参数 true 是这个测试的重点，不是噪音：Ctrl+N 要的是空白便笺，
    // 漏传就会退回后端的「内容为空，不创建便笺」。曾因此坏过一个版本。
    await waitFor(() => expect(api.createNote).toHaveBeenCalledWith('', null, true))
    await waitFor(() => expect(actions.setCurrent).toHaveBeenCalled())
  })

  it('Ctrl+N 前 flush 返回 false 时取消新建并提示，不创建空白便笺', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore({ notes: [summary('n1')], current: note('n1') })
    render(<App />)

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('新建已取消', expect.any(String)))
    expect(api.createNote).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('Ctrl+N 失败要 toast「新建失败」', async () => {
    api.createNote.mockRejectedValue(new Error('数据库只读'))
    const { actions } = setStore({ notes: [summary('n1')] })
    render(<App />)

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    await waitFor(() => expect(actions.toast).toHaveBeenCalled())
    expect(String((actions.toast as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0])).toContain('新建失败')
  })

  it('Ctrl+S 只是落盘，不能让浏览器的保存对话框弹出来', () => {
    setStore()
    render(<App />)

    const e = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true })
    const prevented = !window.dispatchEvent(e)
    // 必须 preventDefault，否则会弹出「保存网页」
    expect(prevented).toBe(true)
    expect(h.autosave.flush).toHaveBeenCalled()
  })

  it('无删除可撤销时 Ctrl+Z 不做事', () => {
    const { actions } = setStore({ undo: null })
    render(<App />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(api.restoreNote).not.toHaveBeenCalled()
    expect(actions.toast).not.toHaveBeenCalled()
  })

  it('在正文框里按 Ctrl+Z 不触发撤销删除（要让编辑器自己的撤销生效）', () => {
    // 这条很关键：删除某条便笺后立刻在正文里改字，再按 Ctrl+Z 想撤销输入，
    // 若被 App 抢走就会把那条便笺恢复回来，用户会莫名其妙
    setStore({ current: note('n1'), notes: [summary('n1')], undo: { id: 'n9', title: '删掉的' } })
    render(<App />)

    const ta = document.getElementById('edBody') as HTMLTextAreaElement
    ta.focus()
    expect(document.activeElement).toBe(ta)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(api.restoreNote).not.toHaveBeenCalled()
  })

  it('不在输入框时 Ctrl+Z 撤销删除', async () => {
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1'),
      undo: { id: 'n9', title: '删掉的' },
    })
    render(<App />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    await waitFor(() => expect(api.restoreNote).toHaveBeenCalledWith('n9'))
    expect(actions.setUndo).toHaveBeenCalledWith(null)
  })
})

describe('App 列表键盘导航', () => {
  /* 目标是「不碰鼠标走完 搜索 → 选中 → 改 → 存」。
     最容易出错的地方和 Del 一样：不该接管的场合接了。 */

  it('搜索框里按 ↓ 选中第一条并进入列表', async () => {
    // current 故意设为 n2：select() 对「已经是当前条」会直接返回，
    // 用 n1 当 current 的话这条测试根本走不到切换逻辑。
    setStore({ current: note('n2'), notes: [summary('n1'), summary('n2')] })
    render(<App />)

    const input = screen.getByPlaceholderText('搜索标题和正文')
    input.focus()
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n1'))
    expect(document.activeElement).toBe(document.querySelector('.list .item'))
  })

  it('列表里按 ↓ 切到下一条', async () => {
    setStore({ current: note('n1'), notes: [summary('n1'), summary('n2')] })
    render(<App />)

    const items = document.querySelectorAll<HTMLElement>('.list .item')
    items[0]!.focus()
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    expect(document.activeElement).toBe(items[1])
  })

  it('已经在最后一条时按 ↓ 不越界', async () => {
    setStore({ current: note('n2'), notes: [summary('n1'), summary('n2')] })
    render(<App />)

    const items = document.querySelectorAll<HTMLElement>('.list .item')
    items[1]!.focus()
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    expect(document.activeElement).toBe(items[1])
  })

  it('光标在正文里按 ↓ 只移动光标，绝不切换便笺', () => {
    // 这条是数据安全边界：打字时按方向键跳条，会把用户正在写的内容切走
    setStore({ current: note('n1'), notes: [summary('n1'), summary('n2')] })
    render(<App />)

    const body = document.getElementById('edBody')!
    body.focus()
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    expect(api.getNote).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(body)
  })

  it('搜索框回车：选中第一条并把焦点交给正文', async () => {
    setStore({ current: note('n1'), notes: [summary('n1'), summary('n2')] })
    render(<App />)

    const input = screen.getByPlaceholderText('搜索标题和正文')
    input.focus()
    fireEvent.keyDown(window, { key: 'Enter' })

    await waitFor(() => expect(document.activeElement?.id).toBe('edBody'))
  })
})

describe('App 待办抽屉与键盘流', () => {
  /* 这几条守的是 v0.3.2 引入的一个真实缺陷：
     待办抽屉刚做出来时，照着设置/回收站/历史这几个抽屉的写法，
     把它也加进了「弹层开着就不接管方向键」的挡板。但待办抽屉是**侧栏**
     （宽 min(400px, 92vw)，只盖右边），正文和列表左半边仍然可见可点，
     性质完全不同。结果是：一旦打开待办抽屉，搜索框按 ↓ 没反应、
     回车不进正文、方向键换不了条 —— 而它恰恰是「一边看待办一边改正文」
     时开着的，等于在最需要的场景里失灵。
     端到端测试先发现了它（e2e 报「搜索框按 ↓ 进入列表」失败），
     但那是集成层、跑得慢，所以在这里补单元级断言。 */

  const withTodos = () =>
    setStore({
      current: note('n1', { content: '- [ ] 甲\n- [x] 乙' }),
      notes: [summary('n1'), summary('n2')],
    })

  it('待办抽屉打开时，搜索框按 ↓ 仍能进入列表', async () => {
    withTodos()
    const { container } = render(<App />)

    // 点工具条上的待办按钮打开抽屉
    const btn = Array.from(container.querySelectorAll('.ed-tools .icon-btn')).find((b) =>
      (b.getAttribute('title') || '').startsWith('待办'),
    )!
    fireEvent.click(btn)
    await waitFor(() => expect(document.querySelector('.todo-item')).toBeTruthy())

    const input = screen.getByPlaceholderText('搜索标题和正文')
    input.focus()
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    // 焦点必须真的进到列表行上
    await waitFor(() =>
      expect(document.activeElement?.classList.contains('item')).toBe(true),
    )
  })

  it('待办抽屉打开时，搜索框回车仍把焦点交给正文', async () => {
    withTodos()
    const { container } = render(<App />)

    const btn = Array.from(container.querySelectorAll('.ed-tools .icon-btn')).find((b) =>
      (b.getAttribute('title') || '').startsWith('待办'),
    )!
    fireEvent.click(btn)
    await waitFor(() => expect(document.querySelector('.todo-item')).toBeTruthy())

    const input = screen.getByPlaceholderText('搜索标题和正文')
    input.focus()
    fireEvent.keyDown(window, { key: 'Enter' })

    await waitFor(() => expect(document.activeElement?.id).toBe('edBody'))
  })

  it('待办抽屉打开时，Del 键仍不删整条便笺', async () => {
    // 这里刻意和上面的方向键**不对称**：方向键要放行，Delete 要挡住。
    // 理由是两个方向代价不对等 —— 放行方向键最坏是多按一次；
    // 放行 Delete 会删掉一条正在写的便笺。删一个待办项也不该用 Del。
    withTodos()
    const { container } = render(<App />)

    const btn = Array.from(container.querySelectorAll('.ed-tools .icon-btn')).find((b) =>
      (b.getAttribute('title') || '').startsWith('待办'),
    )!
    fireEvent.click(btn)
    await waitFor(() => expect(document.querySelector('.todo-item')).toBeTruthy())

    // 焦点不在输入框里（比如刚点过抽屉），此时 Del 最容易被误接管
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(window, { key: 'Delete' })

    expect(document.body.textContent).not.toContain('删除「')
    expect(api.deleteNote).not.toHaveBeenCalled()
  })
})

describe('App Del 键删除', () => {
  /* Del 键的难点全在"什么情况下不该删"。这些边界一旦漏掉，
     用户删一个字就把整条便笺弄没了 —— 属于数据丢失级事故。 */
  it('不在输入框时按 Del 弹确认框', () => {
    setStore({ current: note('n1'), notes: [summary('n1', { title: '会议' })] })
    render(<App />)

    fireEvent.keyDown(window, { key: 'Delete' })

    const text = document.body.textContent ?? ''
    expect(text).toContain('删除「会议」？')
    // 先确认再删：Del 是一键操作，误触代价太高
    expect(api.deleteNote).not.toHaveBeenCalled()
  })

  it('光标在正文里按 Del 只删字，绝不删整条便笺', () => {
    setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    const body = document.getElementById('edBody')!
    body.focus()
    expect(document.activeElement).toBe(body)

    fireEvent.keyDown(window, { key: 'Delete' })

    expect(document.body.textContent).not.toContain('删除「')
    expect(api.deleteNote).not.toHaveBeenCalled()
  })

  it('光标在搜索框里按 Del 也不该删便笺', () => {
    setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    const input = screen.getByPlaceholderText('搜索标题和正文')
    input.focus()
    fireEvent.keyDown(window, { key: 'Delete' })

    expect(document.body.textContent).not.toContain('删除「')
  })

  it('没选中任何便笺时按 Del 什么都不发生', () => {
    setStore({ current: null, notes: [] })
    render(<App />)

    fireEvent.keyDown(window, { key: 'Delete' })
    expect(document.body.textContent).not.toContain('删除「')
  })

  it('确认后真的删除，并留下撤销入口', async () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1', { title: '会议' })],
    })
    render(<App />)

    fireEvent.keyDown(window, { key: 'Delete' })
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(api.deleteNote).toHaveBeenCalledWith('n1'))
    expect(actions.setUndo).toHaveBeenCalledWith({ id: 'n1', title: '会议' })
  })

  /* 弹层开着时按 Del，意图属于那一层（比如确认框里想取消），
     不该穿透到底下的列表再弹一个确认框。 */
  it('确认框已经开着时再按 Del 不会叠出第二个确认框', () => {
    setStore({ current: note('n1'), notes: [summary('n1', { title: '会议' })] })
    render(<App />)

    fireEvent.keyDown(window, { key: 'Delete' })
    fireEvent.keyDown(window, { key: 'Delete' })

    // 只应有一个确认框（一个"删除「会议」？"标题）
    const hits = (document.body.textContent ?? '').split('删除「会议」？').length - 1
    expect(hits).toBe(1)
  })
})

describe('App 空白草稿清理', () => {
  /* 用户按 Ctrl+N 得到一张白纸，一个字没写就切走 —— 那条不该留在列表里。
     反过来，写了字就必须保留。 */
  it('从空白草稿切走时把它清掉', async () => {
    setStore({
      current: note('blank', { content: '' }),
      notes: [summary('blank'), summary('n2')],
    })
    render(<App />)

    // 点侧栏另一条。参数是"新选中的 id"：被清掉的是上一条空白草稿，
    // 而当前这条（n2）要豁免 —— 传错就会把用户刚点开的也删了。
    fireEvent.click(screen.getByText('标题 n2'))
    await waitFor(() => expect(api.dropEmptyDrafts).toHaveBeenCalledWith('n2'))
  })

  it('写了内容的便笺切走时不能清', async () => {
    setStore({
      current: note('n1', { content: '有字' }),
      notes: [summary('n1'), summary('n2')],
    })
    render(<App />)

    fireEvent.click(screen.getByText('标题 n2'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    expect(api.dropEmptyDrafts).not.toHaveBeenCalled()
  })
})

describe('App 删除与撤销', () => {
  it('点删除先弹确认框，说明可恢复（不直接删）', async () => {
    setStore({ current: note('n1'), notes: [summary('n1', { title: '会议' })] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    expect(api.deleteNote).not.toHaveBeenCalled()

    const text = document.body.textContent ?? ''
    expect(text).toContain('删除「会议」？')
    // 用户要知道这不是永久删除
    expect(text).toContain('移到回收站')
  })

  it('取消则不删', () => {
    setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('取消'))
    expect(api.deleteNote).not.toHaveBeenCalled()
  })

  it('确认后删除，并给出撤销入口', async () => {
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1', { title: '会议' })] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(api.deleteNote).toHaveBeenCalledWith('n1'))
    expect(actions.setUndo).toHaveBeenCalledWith({ id: 'n1', title: '会议' })
  })

  it('删之前必须先落盘，否则历史版本缺最后几秒', async () => {
    // 后端删除时会把「库里那一版」存成历史版本供恢复。若防抖没到就删，
    // 库里那一版是旧的 —— 存进历史、再从回收站恢复出来，都少一截。
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.deleteNote.mockImplementation(async () => {
      order.push('delete')
    })
    setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(api.deleteNote).toHaveBeenCalled())
    expect(h.autosave.flush).toHaveBeenCalled()
    expect(order).toEqual(['flush', 'delete'])
  })

  it('删掉当前便笺后自动切到下一条', async () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1'), summary('n2')],
    })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    expect(actions.setCurrent).toHaveBeenCalled()
  })

  it('删的是最后一条时清空编辑区', async () => {
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(actions.setCurrent).toHaveBeenCalledWith(null))
  })

  it('删除失败要 toast', async () => {
    api.deleteNote.mockRejectedValue(new Error('文件锁'))
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('删除（可撤销）'))
    fireEvent.click(screen.getByText('删除'))

    await waitFor(() => expect(actions.toast).toHaveBeenCalled())
  })

  it('撤销条出现时可点撤销恢复', async () => {
    setStore({
      notes: [summary('n1')],
      current: note('n1'),
      undo: { id: 'n9', title: '删掉的' },
      toast: null,
    })
    render(<App />)

    expect(screen.getByText('已删除「删掉的」')).toBeTruthy()
    fireEvent.click(screen.getByText('撤销'))
    await waitFor(() => expect(api.restoreNote).toHaveBeenCalledWith('n9'))
  })

  it('有 toast 时撤消条让位（两个浮层不叠一起）', () => {
    setStore({
      notes: [summary('n1')],
      current: note('n1'),
      undo: { id: 'n9', title: '删掉的' },
      toast: { id: 1, title: '已复制' },
    })
    render(<App />)

    expect(screen.queryByText('已删除「删掉的」')).toBeNull()
    expect(screen.getByText('已复制')).toBeTruthy()
  })
})

describe('App 选中与搜索跟随', () => {
  it('点侧栏另一条会 flush 上一份再切换', async () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })],
    })
    render(<App />)

    fireEvent.click(screen.getByText('乙'))
    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))

    // 切之前必须先落盘，否则刚打的字丢掉
    expect(h.autosave.flush).toHaveBeenCalled()
    expect(actions.setSwitching).toHaveBeenCalledWith(true)
    expect(actions.setSwitching).toHaveBeenCalledWith(false)
  })

  it('flush 返回 false 时中止切换并提示，不加载目标便笺', async () => {
    // 真实 useAutosave.flush 失败时返回 false 而不是抛异常：若 select 不看
    // 返回值，就会把没落盘的内容留在旧便笺的 pending 里、界面却换了一条。
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })],
    })
    render(<App />)

    fireEvent.click(screen.getByText('乙'))

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('切换已取消', expect.any(String)))
    expect(api.getNote).not.toHaveBeenCalledWith('n2')
    expect(actions.setSwitching).not.toHaveBeenCalledWith(true)
  })

  it('点当前这条不重复加载', async () => {
    setStore({ current: note('n1'), notes: [summary('n1', { title: '甲' })] })
    render(<App />)

    fireEvent.click(screen.getByText('甲'))
    expect(api.getNote).not.toHaveBeenCalled()
  })

  it('读取失败时 toast 且退出切换态（不能卡在半透明遮罩里）', async () => {
    api.getNote.mockRejectedValue(new Error('读不到'))
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })],
    })
    render(<App />)

    fireEvent.click(screen.getByText('乙'))
    await waitFor(() => expect(actions.toast).toHaveBeenCalled())
    expect(actions.setSwitching).toHaveBeenLastCalledWith(false)
  })

  it('搜索后当前便笺不在结果里时，自动切到结果第一条', async () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n2', { title: '乙' })],
      query: '乙',
    })
    render(<App />)

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    expect(actions.setCurrent).toHaveBeenCalled()
  })

  it('搜索结果为空时清空编辑区（否则正文与列表对不上）', async () => {
    const { actions } = setStore({ current: note('n1'), notes: [], query: '找不到' })
    render(<App />)

    await waitFor(() => expect(actions.setCurrent).toHaveBeenCalledWith(null))
  })

  it('搜索结果为空但 flush 返回 false 时不清空编辑区，并提示原因', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore({ current: note('n1'), notes: [], query: '找不到' })
    render(<App />)

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('切换已取消', expect.any(String)))
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('当前便笺仍在结果里时不动（用户点选后别被强行拉回）', () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1'), summary('n2')],
      query: '标题',
    })
    render(<App />)
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  /* ---------- 列表被整体换掉时，编辑区也必须跟上 ----------
   *
   * 原先这里用 `state.notes.length` 当依赖，条数不变就完全不重跑。
   * 恢复备份正好踩中：整库被换成另一批便笺、条数常常恰好相同，
   * 于是编辑区停在一个新库里**不存在的 id** 上 ——
   * 用户接着编辑，保存时报「未找到」，或者内容写进一条幽灵记录。
   */
  it('条数相同但换了一批便笺时，编辑区切到新的第一条', async () => {
    const { store, actions } = setStore({
      current: note('old'),
      notes: [summary('old')],
    })
    const { rerender } = render(<App />)
    // 首次挂载时 current 还在列表里，不该动
    expect(actions.setCurrent).not.toHaveBeenCalled()

    // 模拟「恢复备份」：整库换成另一条，**条数仍是 1**
    ;(store as { state: { notes: unknown[]; current: unknown } }).state.notes = [summary('fresh')]
    ;(store as { state: { notes: unknown[]; current: unknown } }).state.current = note('old')
    rerender(<App />)

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('fresh'))
    expect(actions.setCurrent).toHaveBeenCalled()
  })

  it('列表变化触发自动跟随切换时，flush 失败也中止并提示', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore({ notes: [summary('n1')], current: note('n9') })
    render(<App />)

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('切换已取消', expect.any(String)))
    expect(api.getNote).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('只是内容变了、id 没变时不动（避免打字过程中被重置）', async () => {
    const { store, actions } = setStore({
      current: note('n1'),
      notes: [summary('n1')],
    })
    const { rerender } = render(<App />)

    // updatedAt 变了但 id 集合没变 —— 这是正常编辑的产物
    ;(store as { state: { notes: unknown[] } }).state.notes = [
      summary('n1', { updatedAt: 999 }),
    ]
    rerender(<App />)

    // 给 flush 留出微任务时间，确认确实没走切换分支
    await Promise.resolve()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })
})

describe('App 工具条动作', () => {
  it('置顶回到真实状态（以后端返回为准，不信本地猜测）', async () => {
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('置顶'))
    await waitFor(() => expect(api.togglePin).toHaveBeenCalledWith('n1'))
    expect(actions.patchCurrent).toHaveBeenCalledWith({ pinned: true })
  })

  it('没有当前便笺时工具条动作不调后端', async () => {
    setStore({ current: null })
    render(<App />)

    // 空状态下编辑区不渲染工具条，这里直接验证不会崩
    expect(screen.getByText(/左侧选一条便笺/)).toBeTruthy()
    expect(api.togglePin).not.toHaveBeenCalled()
  })
})

describe('App 右键菜单与抽屉', () => {
  it('右键列表行打开菜单，四项动作都在', async () => {
    setStore({ notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('乙'))
    fireEvent.contextMenu(row!, { clientX: 100, clientY: 200 })

    await waitFor(() => expect(screen.getByText('复制正文')).toBeTruthy())
    expect(screen.getByText('另存为 TXT')).toBeTruthy()
    expect(screen.getByText('置顶')).toBeTruthy()
    expect(screen.getByText('删除')).toBeTruthy()
  })

  it('已置顶的行，菜单显示「取消置顶」', async () => {
    setStore({ notes: [summary('n1', { title: '甲', pinned: true })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })

    await waitFor(() => expect(screen.getByText('取消置顶')).toBeTruthy())
  })

  it('菜单里点「复制正文」把正文写进剪贴板', async () => {
    const { actions } = setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('复制正文')).toBeTruthy())

    fireEvent.click(screen.getByText('复制正文'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('正文 n1'))
    expect(actions.toast).toHaveBeenCalledWith('已复制')
  })

  it('右键复制当前条前先 flush，再读库拿到落盘后的最新正文', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.getNote.mockImplementation(async () => {
      order.push('get')
      return note('n1', { content: '落盘后的最新正文' })
    })
    setStore({ notes: [summary('n1', { title: '甲' })], current: note('n1') })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('复制正文')).toBeTruthy())
    fireEvent.click(screen.getByText('复制正文'))

    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('落盘后的最新正文'),
    )
    expect(order).toEqual(['flush', 'get'])
  })

  /* ---------- 另存为 TXT ----------
   *
   * 纯文本导出的价值全在「选中的那条」和「默认文件名」上：
   * 取错 id 会导出别人，文件名没取标题则一百条都叫「未命名.txt」。
   * 后端有渲染测试覆盖 BOM/CRLF，这里只管接线。
   */
  it('点「另存为 TXT」弹保存框，默认文件名用便笺标题', async () => {
    api.getNote.mockResolvedValue(note('n1', { title: '周会记录', content: '周会记录\n决议若干' }))
    api.exportNoteTxt.mockResolvedValue(undefined)
    dialog.save.mockResolvedValue('D:/out/周会记录.txt')
    const { actions } = setStore({ notes: [summary('n1', { title: '周会记录' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('周会记录'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('另存为 TXT')).toBeTruthy())

    fireEvent.click(screen.getByText('另存为 TXT'))
    await waitFor(() =>
      expect(dialog.save).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: '周会记录.txt', filters: [{ name: '纯文本', extensions: ['txt'] }] }),
      ),
    )
    await waitFor(() => expect(api.exportNoteTxt).toHaveBeenCalledWith('n1', 'D:/out/周会记录.txt'))
    expect(actions.toast).toHaveBeenCalledWith('已保存', 'D:/out/周会记录.txt')
  })

  it('标题里的非法文件名字符被替换掉（否则 Windows 直接报错）', async () => {
    api.getNote.mockResolvedValue(note('n1', { title: '报告/初稿:版本2' }))
    api.exportNoteTxt.mockResolvedValue(undefined)
    dialog.save.mockResolvedValue('D:/out/x.txt')
    setStore({ notes: [summary('n1', { title: '报告' })] })
    const { container } = render(<App />)

    const row = container.querySelector('.item')
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('另存为 TXT')).toBeTruthy())

    fireEvent.click(screen.getByText('另存为 TXT'))
    await waitFor(() => expect(dialog.save).toHaveBeenCalled())
    const arg = (dialog.save.mock.calls.at(-1) as unknown as [{ defaultPath: string }])[0]
    expect(arg.defaultPath).toBe('报告_初稿_版本2.txt')
    expect(arg.defaultPath).not.toMatch(/[\\/:*?"<>|]/)
  })

  it('用户取消保存框时什么都不写，也不弹失败提示', async () => {
    api.getNote.mockResolvedValue(note('n1'))
    dialog.save.mockResolvedValue(undefined)
    const { actions } = setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = container.querySelector('.item')
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('另存为 TXT')).toBeTruthy())

    fireEvent.click(screen.getByText('另存为 TXT'))
    await waitFor(() => expect(dialog.save).toHaveBeenCalled())
    expect(api.exportNoteTxt).not.toHaveBeenCalled()
    expect(actions.toast).not.toHaveBeenCalled()
  })

  it('写文件失败要 toast「保存失败」并带上原因', async () => {
    api.getNote.mockResolvedValue(note('n1'))
    api.exportNoteTxt.mockRejectedValue(new Error('磁盘已满'))
    dialog.save.mockResolvedValue('D:/out/x.txt')
    const { actions } = setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = container.querySelector('.item')
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('另存为 TXT')).toBeTruthy())

    fireEvent.click(screen.getByText('另存为 TXT'))
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('保存失败', expect.stringContaining('磁盘已满')))
  })

  it('菜单里点「删除」弹确认框，且标题取便笺名', async () => {
    setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('删除')).toBeTruthy())

    fireEvent.click(screen.getByText('删除'))
    await waitFor(() => expect(screen.getByText('删除「甲」？')).toBeTruthy())
  })

  it('点设置在侧栏能打开设置抽屉', async () => {
    setStore({ notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('设置'))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy())
  })

  it('点设置能打开抽屉，且「从备份恢复」真的是先 flush 再覆盖', async () => {
    // 这一条测的是 **App 传给 SettingsDrawer 的 `beforeRestore` 到底是不是
    // `autosave.flush`**。
    //
    // SettingsDrawer.test.tsx 已经证明「抽屉会在覆盖之前调用 beforeRestore」，
    // 但那用的是 spy —— 只能证明抽屉守约，证明不了 App 传进去的不是空函数。
    // 一旦有人把接线写成 `beforeRestore={() => {}}`，那 42 条照样全绿，
    // 而线上依然静默丢数据。所以这里从点「设置」一路点到「从备份恢复」。
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.restoreBackup.mockImplementation(async () => {
      order.push('restore')
      return { noteCount: 3, autoBackup: 'D:/data/pre.nbbackup' }
    })
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
    dialog.open.mockResolvedValue('D:/data/x.nbbackup')
    setStore({ notes: [summary('n1')] })
    render(<App />)

    // 挂载时「编辑区跟随列表」的 effect 会因为 current 为空而自动选中
    // 第一条，那里也 flush 一次。它属于启动流程，与本用例要验的
    // 「覆盖数据库前 flush」不是一回事 —— 等它落定后再开始记录，
    // 否则 order 里会多出一个不相干的 flush，把断言变成靠数个数。
    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n1'))
    order.length = 0

    fireEvent.click(screen.getByTitle('设置'))
    fireEvent.click(await screen.findByText('从备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledWith('D:/data/x.nbbackup'))
    expect(order).toEqual(['flush', 'restore'])
    yes.mockRestore()
  })

  it('「从备份恢复」时 flush 返回 false 则不调 restoreBackup 并提示', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
    dialog.open.mockResolvedValue('D:/data/x.nbbackup')
    const { actions } = setStore({ notes: [summary('n1')], current: note('n1') })
    render(<App />)

    fireEvent.click(screen.getByTitle('设置'))
    fireEvent.click(await screen.findByText('从备份恢复'))

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('恢复已取消', expect.any(String)))
    expect(api.restoreBackup).not.toHaveBeenCalled()
    yes.mockRestore()
  })

  it('整库恢复成功后按新库重读设置、列表和当前正文，替换旧编辑器状态', async () => {
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
    dialog.open.mockResolvedValue('D:/data/x.nbbackup')
    api.listNotes.mockResolvedValue([summary('n1'), summary('n2')])
    api.getSettings.mockResolvedValue({ ...settings(), theme: 'dark', fontSize: 'lg' })
    api.getNote.mockResolvedValue(note('n1', { content: '恢复后的新正文' }))
    const { actions } = setStore({
      notes: [summary('n1'), summary('n2')],
      current: note('n1', { content: '恢复前的旧正文' }),
    })
    render(<App />)

    fireEvent.click(screen.getByTitle('设置'))
    fireEvent.click(await screen.findByText('从备份恢复'))

    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledWith('D:/data/x.nbbackup'))
    await waitFor(() =>
      expect(actions.setCurrent).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', content: '恢复后的新正文' })),
    )
    expect(actions.setSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark', fontSize: 'lg' }))
    expect(actions.reload).toHaveBeenCalled()
    expect(actions.setUndo).toHaveBeenCalledWith(null)
    yes.mockRestore()
  })

  it('同步删除了当前便笺但草稿未落盘时，把草稿另存为新便笺，不卡死编辑器', async () => {
    h.autosave.isDirty.mockReturnValue(true)
    api.listNotes.mockResolvedValue([summary('new1', { title: '标题 new1' })])
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1', { content: '用户刚改的内容' }),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))
    await waitFor(() => expect(screen.getByDisplayValue('用户刚改的内容')).toBeTruthy())

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({ payload: { pulled: 0, pushed: false, settingsChanged: false, message: '', removedIds: ['n1'] } })
    })

    await waitFor(() => expect(api.createNote).toHaveBeenCalledWith('用户刚改的内容', null, true))
    expect(h.autosave.discard).toHaveBeenCalled()
    expect(actions.setCurrent).toHaveBeenCalledWith(expect.objectContaining({ id: 'new1' }))
    expect(actions.setNotes).toHaveBeenCalledWith([expect.objectContaining({ id: 'new1' })])
    expect(actions.toast).toHaveBeenCalledWith('已保留未保存的修改', expect.any(String))
  })

  it('同步完成事件：按新库重读设置、列表和当前便笺', async () => {
    api.getSettings.mockResolvedValue({ ...settings(), theme: 'dark', fontSize: 'lg' })
    api.listNotes.mockResolvedValue([summary('n1')])
    api.getNote.mockResolvedValue(note('n1', { content: '远端新正文' }))
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1', { content: '旧正文' }),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({ payload: { pulled: 1, pushed: false, settingsChanged: true, message: '', removedIds: [] } })
    })

    await waitFor(() =>
      expect(actions.setCurrent).toHaveBeenCalledWith(expect.objectContaining({ content: '远端新正文' })),
    )
    expect(actions.setSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark' }))
    expect(actions.setNotes).toHaveBeenCalledWith([expect.objectContaining({ id: 'n1' })])
    expect(api.listNotes).toHaveBeenCalledWith('', null, false)
    expect(api.getNote).toHaveBeenCalledWith('n1')
  })

  it('忽略 source:restore 的 sync://done：云恢复只由 onRestoreRefresh 刷新一次', async () => {
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1'),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))
    api.getSettings.mockClear()
    api.listNotes.mockClear()
    api.getNote.mockClear()
    actions.setCurrent.mockClear()
    actions.setSettings.mockClear()
    actions.setNotes.mockClear()

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({
        payload: {
          pulled: 2,
          pushed: false,
          settingsChanged: true,
          message: '',
          removedIds: [],
          source: 'restore',
        },
      })
      await Promise.resolve()
    })

    expect(api.getSettings).not.toHaveBeenCalled()
    expect(api.listNotes).not.toHaveBeenCalled()
    expect(api.getNote).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
    expect(actions.setSettings).not.toHaveBeenCalled()
    expect(actions.setNotes).not.toHaveBeenCalled()
    expect(actions.toast).not.toHaveBeenCalled()
  })

  it('普通同步删除当前便笺后选中同步列表的最新第一条（不停在空白编辑区）', async () => {
    api.listNotes.mockResolvedValue([summary('n2', { title: '乙' })])
    api.getNote.mockResolvedValue(note('n2', { content: '乙正文' }))
    const { actions } = setStore({
      notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })],
      current: note('n1', { content: '甲正文' }),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({
        payload: {
          pulled: 0,
          pushed: false,
          settingsChanged: false,
          message: '',
          removedIds: ['n1'],
        },
      })
    })

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    await waitFor(() =>
      expect(actions.setCurrent).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 'n2', content: '乙正文' }),
      ),
    )
    expect(actions.setNotes).toHaveBeenCalledWith([expect.objectContaining({ id: 'n2' })])
    expect(h.autosave.discard).toHaveBeenCalled()
  })

  it('普通同步时当前便笺有未落盘输入则只刷新列表，不重载正文', async () => {
    h.autosave.isDirty.mockReturnValue(true)
    api.listNotes.mockResolvedValue([summary('n1')])
    api.getNote.mockResolvedValue(note('n1', { content: '远端正文' }))
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1', { content: '本地草稿' }),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({
        payload: {
          pulled: 0,
          pushed: false,
          settingsChanged: false,
          message: '',
          removedIds: [],
        },
      })
    })

    await waitFor(() =>
      expect(actions.setNotes).toHaveBeenCalledWith([expect.objectContaining({ id: 'n1' })]),
    )
    expect(api.getNote).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('普通同步列表刷新失败时提示「列表加载失败」，不把错误抛成未处理拒绝', async () => {
    api.listNotes.mockRejectedValue(new Error('查询超时'))
    const { actions } = setStore({
      notes: [summary('n1')],
      current: note('n1'),
    })
    render(<App />)
    await waitFor(() => expect(tauri.handlers['sync://done']).toBeTypeOf('function'))

    const handler = tauri.handlers['sync://done'] as unknown as (e: { payload: unknown }) => void
    await act(async () => {
      handler({
        payload: {
          pulled: 0,
          pushed: false,
          settingsChanged: false,
          message: '',
          removedIds: [],
        },
      })
    })

    await waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('列表加载失败', expect.stringContaining('查询超时')),
    )
    expect(actions.setNotes).not.toHaveBeenCalled()
    expect(actions.setCurrent).not.toHaveBeenCalled()
  })

  it('云端恢复：遮罩要等 App 重载当前便笺后才解除', async () => {
    const order: string[] = []
    let releaseNote!: (n: Note) => void
    const noteGate = new Promise<Note>((r) => {
      releaseNote = r
    })
    api.githubStatus.mockResolvedValue(
      syncStatus({
        loggedIn: true,
        user: { login: 'alice', id: 1, name: 'Alice' },
        repo: { owner: 'alice', name: 'notes', defaultBranch: 'main' },
      }),
    )
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    api.syncRestoreSnapshot.mockImplementation(async () => {
      order.push('restore')
      return {
        backupPath: 'C:/data/pre.nbbackup',
        noteCount: 1,
        commit: 'new1',
        message: '已从历史版本恢复',
      }
    })
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.getSettings.mockResolvedValue({ ...settings(), theme: 'dark' })
    api.listNotes.mockResolvedValue([summary('n1', { title: '甲' })])
    api.getNote.mockImplementation(() => {
      order.push('getNote')
      return noteGate
    })
    h.autosave.isDirty.mockReturnValue(true)
    h.autosave.discard.mockImplementation(() => {
      order.push('discard')
    })
    const { actions } = setStore({
      notes: [summary('n1', { title: '甲' })],
      current: note('n1', { content: '旧正文' }),
    })
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<App />)

    fireEvent.click(screen.getByTitle('设置'))
    fireEvent.click((await screen.findByText('从云端恢复…')).closest('button')!)
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n1'))
    // 当前便笺还没重载完：遮罩必须还在，旧草稿此时不能写回刚恢复的库
    expect(screen.getByText(/正在从云端恢复/)).toBeTruthy()
    expect(order).toEqual(['flush', 'restore', 'discard', 'getNote'])
    expect(actions.setCurrent).not.toHaveBeenCalled()

    await act(async () => {
      releaseNote(note('n1', { content: '云端恢复后的正文' }))
    })
    await waitFor(() =>
      expect(actions.setCurrent).toHaveBeenCalledWith(
        expect.objectContaining({ content: '云端恢复后的正文' }),
      ),
    )
    await waitFor(() => expect(screen.queryByText(/正在从云端恢复/)).toBeNull())
    expect(actions.setSettings).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark' }))
    expect(actions.setNotes).toHaveBeenCalledWith([expect.objectContaining({ id: 'n1' })])
    yes.mockRestore()
  })

  it('云端恢复：当前便笺不在恢复后的列表时选中最新第一条，不停在空白编辑区', async () => {
    api.githubStatus.mockResolvedValue(
      syncStatus({
        loggedIn: true,
        user: { login: 'alice', id: 1, name: 'Alice' },
        repo: { owner: 'alice', name: 'notes', defaultBranch: 'main' },
      }),
    )
    api.syncListSnapshots.mockResolvedValue([
      { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
    ])
    api.syncRestoreSnapshot.mockResolvedValue({
      backupPath: 'C:/data/pre.nbbackup',
      noteCount: 2,
      commit: 'new1',
      message: '已从历史版本恢复',
    })
    api.listNotes.mockResolvedValue([summary('n2', { title: '乙' }), summary('n3', { title: '丙' })])
    api.getNote.mockImplementation(async (id: string) => note(id, { content: `恢复后的 ${id}` }))
    const { actions } = setStore({
      notes: [summary('n1', { title: '甲' })],
      current: note('n1', { content: '旧正文' }),
    })
    const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<App />)

    fireEvent.click(screen.getByTitle('设置'))
    fireEvent.click((await screen.findByText('从云端恢复…')).closest('button')!)
    const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
    fireEvent.click(item.closest('button')!)

    await waitFor(() => expect(api.getNote).toHaveBeenCalledWith('n2'))
    await waitFor(() =>
      expect(actions.setCurrent).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'n2', content: '恢复后的 n2' }),
      ),
    )
    await waitFor(() => expect(screen.queryByText(/正在从云端恢复/)).toBeNull())
    expect(actions.setCurrent).not.toHaveBeenCalledWith(null)
    expect(actions.setNotes).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'n2' }),
      expect.objectContaining({ id: 'n3' }),
    ])
    expect(actions.toast).toHaveBeenCalledWith('已从云端恢复', expect.any(String))
    yes.mockRestore()
  })

  it.each([
    ['getSettings', () => api.getSettings.mockRejectedValue(new Error('读取设置失败')), '读取设置失败'],
    ['listNotes', () => api.listNotes.mockRejectedValue(new Error('读取列表失败')), '读取列表失败'],
    [
      'getNote',
      () => {
        api.listNotes.mockResolvedValue([summary('n1', { title: '甲' })])
        api.getNote.mockRejectedValue(new Error('读取正文失败'))
      },
      '读取正文失败',
    ],
  ])(
    '云端恢复刷新在 %s 失败：解除遮罩、显示错误、不弹成功提示、清空旧草稿',
    async (_name, arrange, errText) => {
      api.githubStatus.mockResolvedValue(
        syncStatus({
          loggedIn: true,
          user: { login: 'alice', id: 1, name: 'Alice' },
          repo: { owner: 'alice', name: 'notes', defaultBranch: 'main' },
        }),
      )
      api.syncListSnapshots.mockResolvedValue([
        { sha: 'abc1234def5678', shortSha: 'abc1234', message: '便笺同步：2 条', dateMs: Date.now() - 3_600_000 },
      ])
      api.syncRestoreSnapshot.mockResolvedValue({
        backupPath: 'C:/data/pre.nbbackup',
        noteCount: 2,
        commit: 'new1',
        message: '已从历史版本恢复',
      })
      arrange()
      h.autosave.isDirty.mockReturnValue(true)
      const { actions } = setStore({
        notes: [summary('n1', { title: '甲' })],
        current: note('n1', { content: '旧正文' }),
      })
      const yes = vi.spyOn(window, 'confirm').mockReturnValue(true)
      render(<App />)
      await waitFor(() => expect(screen.getByDisplayValue('旧正文')).toBeTruthy())

      fireEvent.click(screen.getByTitle('设置'))
      fireEvent.click((await screen.findByText('从云端恢复…')).closest('button')!)
      const item = await screen.findByText(/abc1234 · 便笺同步：2 条/)
      fireEvent.click(item.closest('button')!)

      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(errText))
      await waitFor(() => expect(screen.queryByText(/正在从云端恢复/)).toBeNull())
      expect(actions.toast).not.toHaveBeenCalled()
      expect(h.autosave.discard).toHaveBeenCalled()
      expect(actions.setCurrent).toHaveBeenLastCalledWith(null)
      expect((document.getElementById('edBody') as HTMLTextAreaElement | null)?.value ?? '').toBe('')
      expect(screen.queryByDisplayValue('旧正文')).toBeNull()
      expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy()
      yes.mockRestore()
    },
  )

  it('点回收站能打开回收站抽屉', async () => {
    setStore({ notes: [summary('n1')] })
    render(<App />)

    fireEvent.click(screen.getByTitle('回收站'))
    await waitFor(() => expect(screen.getByRole('dialog', { name: '回收站' })).toBeTruthy())
  })

})

describe('App 托盘与关窗', () => {
  it('托盘「退出应用」必须先落盘再退出', async () => {
    // 断言顺序而不是「flush 被调用过」：反过来的话内容已经随进程一起没了，
    // 调用过也算丢数据。
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.exitApp.mockImplementation(async () => {
      order.push('exit')
    })
    setStore()
    render(<App />)

    await waitFor(() => expect(tauri.handlers['tray://quit-requested']).toBeTypeOf('function'))
    act(() => tauri.handlers['tray://quit-requested']?.())

    await waitFor(() => expect(api.exitApp).toHaveBeenCalled())
    expect(order).toEqual(['flush', 'exit'])
  })

  it('flush 返回 false（保存失败重试耗尽）时不退出，把窗口叫回来并提示', async () => {
    // PRD FR-13.6：落盘失败要阻止退出。真实 useAutosave.flush 失败时不是抛异常，
    // 而是返回 false —— 只靠 catch 的旧写法在这里会照样 exitApp，把内容一起带走。
    h.autosave.flush.mockResolvedValue(false)
    h.autosave.isDirty.mockReturnValue(true)
    const { actions } = setStore()
    render(<App />)

    await waitFor(() => expect(tauri.handlers['tray://quit-requested']).toBeTypeOf('function'))
    act(() => tauri.handlers['tray://quit-requested']?.())

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith(expect.stringContaining('已取消退出'), expect.anything()))
    expect(api.exitApp).not.toHaveBeenCalled()
    expect(tauri.show).toHaveBeenCalled()
    expect(tauri.setFocus).toHaveBeenCalled()
  })

  it('flush 抛异常的旧语义也仍取消退出（保留 catch 路径）', async () => {
    h.autosave.flush.mockRejectedValue(new Error('磁盘已满'))
    const { actions } = setStore()
    render(<App />)

    await waitFor(() => expect(tauri.handlers['tray://quit-requested']).toBeTypeOf('function'))
    act(() => tauri.handlers['tray://quit-requested']?.())

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith(expect.stringContaining('已取消退出'), expect.anything()))
    expect(api.exitApp).not.toHaveBeenCalled()
    expect(tauri.show).toHaveBeenCalled()
  })

  it('托盘「记一条」事件会打开快速记录浮层', async () => {
    setStore()
    render(<App />)

    expect(tauri.captured).toBeTypeOf('function')
    act(() => tauri.captured?.())
    await waitFor(() => expect(screen.getByPlaceholderText('记点什么…')).toBeTruthy())
  })

  it('关窗时先落盘再隐藏（不是退出程序）', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.hideMainWindow.mockImplementation(async () => {
      order.push('hide')
    })
    setStore()
    render(<App />)

    expect(tauri.closeHandler).toBeTypeOf('function')
    const prevented = vi.fn()
    await act(async () => {
      await tauri.closeHandler?.({ preventDefault: prevented })
    })

    // 必须拦住默认的「真关窗」，否则后台落盘就断了
    expect(prevented).toHaveBeenCalled()
    expect(h.autosave.flush).toHaveBeenCalled()
    // 走命令而不是 window.hide()：后端才知道主窗不在屏幕上了，
    // 只有它能通知贴纸解锁。这条是「贴纸永远只读」那个 bug 的回归钉子。
    expect(api.hideMainWindow).toHaveBeenCalled()
    expect(tauri.hide).not.toHaveBeenCalled()
    expect(order).toEqual(['flush', 'hide'])
  })

  it('关窗收进托盘前 flush 返回 false 则不隐藏窗口，并提示原因', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore()
    render(<App />)

    const prevented = vi.fn()
    await act(async () => {
      await tauri.closeHandler?.({ preventDefault: prevented })
    })

    expect(prevented).toHaveBeenCalled()
    expect(api.hideMainWindow).not.toHaveBeenCalled()
    expect(actions.toast).toHaveBeenCalledWith('已取消关闭', expect.any(String))
  })

  it('标题栏 × 与关窗共用统一 close：先 flush 再 hide', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.hideMainWindow.mockImplementation(async () => {
      order.push('hide')
    })
    setStore()
    render(<App />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    await waitFor(() => expect(api.hideMainWindow).toHaveBeenCalled())
    expect(order).toEqual(['flush', 'hide'])
    expect(tauri.hide).not.toHaveBeenCalled()
  })

  it('标题栏 × 在 flush 失败时不隐藏窗口，并提示「已取消关闭」', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore()
    render(<App />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('已取消关闭', expect.any(String)))
    expect(api.hideMainWindow).not.toHaveBeenCalled()
  })

  it('fatal 页的标题栏关闭也走同一落盘闸门', async () => {
    setStore({ fatal: '数据库打不开' })
    render(<App />)
    fireEvent.click(screen.getByTitle('关闭到托盘'))
    await waitFor(() => expect(api.hideMainWindow).toHaveBeenCalled())
    expect(h.autosave.flush).toHaveBeenCalled()
    expect(tauri.hide).not.toHaveBeenCalled()
  })

  it('收到 app://hide-requested（托盘左键/全局热键）同样先落盘再隐藏', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.hideMainWindow.mockImplementation(async () => {
      order.push('hide')
    })
    setStore()
    render(<App />)
    await waitFor(() => expect(tauri.handlers['app://hide-requested']).toBeTypeOf('function'))
    act(() => tauri.handlers['app://hide-requested']?.())
    await waitFor(() => expect(api.hideMainWindow).toHaveBeenCalled())
    expect(order).toEqual(['flush', 'hide'])
  })

  it('收到 app://hide-requested 时 flush 失败：提示并保持显示', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore()
    render(<App />)
    await waitFor(() => expect(tauri.handlers['app://hide-requested']).toBeTypeOf('function'))
    act(() => tauri.handlers['app://hide-requested']?.())
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('已取消关闭', expect.any(String)))
    expect(api.hideMainWindow).not.toHaveBeenCalled()
  })

  it('输入/重渲染不会重复注册关窗与隐藏监听，事件仍只处理一次', async () => {
    const { actions } = setStore({ notes: [summary('n1')], current: note('n1') })
    const { rerender } = render(<App />)
    const hideRegistrations = () =>
      tauri.listen.mock.calls.filter((c) => c[0] === 'app://hide-requested').length
    expect(tauri.onCloseRequested).toHaveBeenCalledTimes(1)
    expect(hideRegistrations()).toBe(1)

    // 模拟真实 useAutosave 每次渲染返回新对象：旧实现把 autosave 放进依赖，
    // 每敲一个字都会重挂监听，中间空窗里到达的关窗/隐藏事件会丢。
    for (let i = 0; i < 3; i++) {
      h.autosave = { ...h.autosave, onChange: vi.fn() }
      await act(async () => {
        rerender(<App />)
        await Promise.resolve()
      })
    }
    expect(tauri.onCloseRequested).toHaveBeenCalledTimes(1)
    expect(hideRegistrations()).toBe(1)

    act(() => tauri.handlers['app://hide-requested']?.())
    await waitFor(() => expect(api.hideMainWindow).toHaveBeenCalledTimes(1))
    expect(h.autosave.flush).toHaveBeenCalledTimes(1)
    expect(actions.toast).not.toHaveBeenCalled()
  })

  it('frontendReady 等关闭/隐藏监听注册落地且 loading 结束后才调用', async () => {
    let resolveClose!: (un: () => void) => void
    let resolveHide!: (un: () => void) => void
    tauri.onCloseRequested.mockImplementation(
      () => new Promise<() => void>((r) => (resolveClose = r)),
    )
    tauri.listen.mockImplementation((event: string) => {
      if (event === 'app://hide-requested') {
        return new Promise<() => void>((r) => (resolveHide = r))
      }
      return Promise.resolve(() => {})
    })
    const { store } = setStore({ loading: true })
    const { rerender } = render(<App />)

    // 注册 Promise 还没落地：不能上报就绪
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(api.frontendReady).not.toHaveBeenCalled()

    await act(async () => {
      resolveClose(() => {})
      resolveHide(() => {})
      await Promise.resolve()
    })
    // 监听就绪但 loading 仍为 true：继续等首屏加载完成
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })
    expect(api.frontendReady).not.toHaveBeenCalled()

    ;(store as unknown as { state: { loading: boolean } }).state.loading = false
    await act(async () => {
      rerender(<App />)
    })
    await waitFor(() => expect(api.frontendReady).toHaveBeenCalled(), { timeout: 1000 })
  })
})

describe('App 切换遮罩', () => {
  it('switching 时覆盖一层遮罩，防止切换期间误点', () => {
    setStore({ current: note('n1'), notes: [summary('n1')], switching: true })
    const { container } = render(<App />)
    // 遮罩是 position:fixed inset:0 的那个 div
    const overlay = Array.from(container.querySelectorAll('div')).find(
      (d) => d.style.position === 'fixed' && d.style.inset === '0px',
    )
    expect(overlay).toBeTruthy()
  })
})

describe('App 右键菜单改色', () => {
  it('点色块先 flush 再设置颜色；当前便笺只 patch 颜色，不 getNote 覆盖正文', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.setColor.mockImplementation(async () => {
      order.push('setColor')
    })
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    // Editor 工具栏也有 title="蓝" 的色点，限定在 .ctx 里取菜单的那个
    const menuBlue = () => container.querySelector('.ctx [title="蓝"]') as HTMLElement
    await waitFor(() => expect(menuBlue()).toBeTruthy())

    fireEvent.click(menuBlue())
    await waitFor(() => expect(api.setColor).toHaveBeenCalledWith('n1', 'blue'))
    expect(order).toEqual(['flush', 'setColor'])
    expect(actions.reload).toHaveBeenCalled()
    // 只 patch 颜色，正文留在编辑器草稿里：回读整条会冲掉未落盘输入
    expect(actions.patchCurrent).toHaveBeenCalledWith({ color: 'blue' })
    expect(api.getNote).not.toHaveBeenCalled()
  })

  it('改色前 flush 失败：提示并中止，不改库也不 patch', async () => {
    h.autosave.flush.mockResolvedValue(false)
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    const menuBlue = () => container.querySelector('.ctx [title="蓝"]') as HTMLElement
    await waitFor(() => expect(menuBlue()).toBeTruthy())
    fireEvent.click(menuBlue())

    await waitFor(() =>
      expect(actions.toast).toHaveBeenCalledWith('改色已取消', expect.any(String)),
    )
    expect(api.setColor).not.toHaveBeenCalled()
    expect(actions.patchCurrent).not.toHaveBeenCalled()
  })

  it('改色失败要 toast', async () => {
    api.setColor.mockRejectedValue(new Error('数据库忙'))
    const { actions } = setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    const menuBlue = () => container.querySelector('.ctx [title="蓝"]') as HTMLElement
    await waitFor(() => expect(menuBlue()).toBeTruthy())
    fireEvent.click(menuBlue())

    await waitFor(() => expect(actions.toast).toHaveBeenCalled())
    expect(String((actions.toast as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0])).toContain('颜色')
  })

  it('菜单里「置顶」对非当前便笺也生效（只刷新列表，不换正文）', async () => {
    const { actions } = setStore({
      current: note('n1'),
      notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })],
    })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('乙'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('置顶')).toBeTruthy())

    fireEvent.click(screen.getByText('置顶'))
    await waitFor(() => expect(api.togglePin).toHaveBeenCalledWith('n2'))
    expect(actions.reload).toHaveBeenCalled()
  })

  it('菜单里置顶当前便笺：先 flush，只 patch pinned，不回读正文', async () => {
    const order: string[] = []
    h.autosave.flush.mockImplementation(async () => {
      order.push('flush')
      return true
    })
    api.togglePin.mockImplementation(async () => {
      order.push('pin')
      return true
    })
    const { actions } = setStore({ current: note('n1'), notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    const row = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('甲'))
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('置顶')).toBeTruthy())

    fireEvent.click(screen.getByText('置顶'))
    await waitFor(() => expect(api.togglePin).toHaveBeenCalledWith('n1'))
    await waitFor(() => expect(actions.patchCurrent).toHaveBeenCalledWith({ pinned: true }))
    expect(order).toEqual(['flush', 'pin'])
    expect(api.getNote).not.toHaveBeenCalled()
  })
})



describe('拖放导入 txt / md', () => {
  /** 等拖放回调注册好（它是异步注册的）。 */
  const waitWebview = () => waitFor(() => expect(webview.fire).toBeTruthy())

  it('拖入时显示遮罩，移出后收起', async () => {
    setStore({ notes: [] })
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'enter', paths: ['C:/a.txt'] } }))
    await waitFor(() => expect(screen.getByText('松手导入')).toBeTruthy())

    act(() => webview.fire!({ payload: { type: 'leave' } }))
    await waitFor(() => expect(screen.queryByText('松手导入')).toBeNull())
  })

  it('放下 txt/md 后调用导入并刷新列表', async () => {
    const { actions } = setStore({ notes: [] })
    api.importFiles.mockResolvedValue({
      imported: [{ name: 'a.txt', id: 'new1', title: '第一条', chars: 3 }],
      errors: [],
    })
    api.getNote.mockResolvedValue(note('new1', { title: '第一条' }))
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'drop', paths: ['C:/a.txt', 'C:/b.md'] } }))
    await waitFor(() => expect(api.importFiles).toHaveBeenCalledWith(['C:/a.txt', 'C:/b.md']))

    // 导入后必须刷新列表，否则新便笺要等下次操作才出现
    await waitFor(() => expect(actions.reload).toHaveBeenCalled())
    // 并直接把新导入的那条打开
    expect(api.getNote).toHaveBeenCalledWith('new1')
  })

  it('混入非 txt/md 时不把它们交给后端，且提示跳过数量', async () => {
    setStore({ notes: [] })
    api.importFiles.mockResolvedValue({
      imported: [{ name: 'a.txt', id: 'n1', title: 'x', chars: 1 }],
      errors: [],
    })
    api.getNote.mockResolvedValue(note('n1', { title: 'x' }))
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'drop', paths: ['C:/a.txt', 'C:/p.png'] } }))
    // 图片在本地就被筛掉了，不该出现在传给后端的路径里
    await waitFor(() => expect(api.importFiles).toHaveBeenCalledWith(['C:/a.txt']))
  })

  it('全是非支持格式时不调用后端，只提示', async () => {
    const { actions } = setStore({ notes: [] })
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'drop', paths: ['C:/x.png', 'C:/y.pdf'] } }))
    // toast 由 store 驱动，mock 里只是 spy，所以断言调用而不是屏幕文本
    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('没有可导入的文件', '只支持 .txt 和 .md'))
    expect(api.importFiles).not.toHaveBeenCalled()
  })

  it('后端部分失败时仍然刷新列表', async () => {
    const { actions } = setStore({ notes: [] })
    api.importFiles.mockResolvedValue({
      imported: [{ name: 'a.txt', id: 'n1', title: 'x', chars: 1 }],
      errors: ['b.exe：只支持 .txt 和 .md 文件'],
    })
    api.getNote.mockResolvedValue(note('n1', { title: 'x' }))
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'drop', paths: ['C:/a.txt'] } }))
    await waitFor(() => expect(actions.reload).toHaveBeenCalled())
  })

  it('导入抛错时提示失败，不刷新列表', async () => {
    const { actions } = setStore({ notes: [] })
    api.importFiles.mockRejectedValue('磁盘满了')
    render(<App />)
    await waitWebview()

    act(() => webview.fire!({ payload: { type: 'drop', paths: ['C:/a.txt'] } }))
    await waitFor(() => expect(api.importFiles).toHaveBeenCalled())
    expect(actions.reload).not.toHaveBeenCalled()
  })

  it('useEffect 卸载时会注销监听', async () => {
    setStore({ notes: [] })
    const { unmount } = render(<App />)
    await waitWebview()
    unmount()
    expect(webview.off).toHaveBeenCalled()
  })
})

/* ================= 批量整理 =================
 *
 * 测的重点不是像素，而是**几个不能错的承诺**：
 *   选择模式下点击不打开便笺、删除必须二次确认、删除后退出模式。
 */

describe('App 批量整理', () => {
  /** 打开右键菜单 → 点「多选」，进入选择模式。 */
  async function enterSelection(container: HTMLElement, title: string) {
    const row = Array.from(container.querySelectorAll('.item')).find((b) =>
      b.textContent?.includes(title),
    )
    fireEvent.contextMenu(row!, { clientX: 10, clientY: 10 })
    await waitFor(() => expect(screen.getByText('多选')).toBeTruthy())
    fireEvent.click(screen.getByText('多选'))
  }

  it('右键「多选」进入选择模式，并先把这一条选上', async () => {
    setStore({ notes: [summary('n1', { title: '甲' })] })
    const { container } = render(<App />)

    await enterSelection(container, '甲')
    await waitFor(() => expect(screen.getByText('已选 1 条')).toBeTruthy())
  })

  it('选择模式下点行只勾选，不会切换正文', async () => {
    setStore({ notes: [summary('n1', { title: '甲' }), summary('n2', { title: '乙' })] })
    api.getNote.mockResolvedValue(note('n2', { title: '乙', content: '乙正文' }))
    const { container } = render(<App />)

    await enterSelection(container, '甲')
    const row2 = Array.from(container.querySelectorAll('.item')).find((b) => b.textContent?.includes('乙'))
    fireEvent.click(row2!)

    // 点的是"乙"，已选应变成 2 条；若误当成打开，会去调 getNote 并把正文切成乙
    await waitFor(() => expect(screen.getByText('已选 2 条')).toBeTruthy())
  })

  it('批量删除必须先确认，确认前不发命令', async () => {
    api.deleteNotes.mockResolvedValue(2)
    setStore({ notes: [summary('n1'), summary('n2')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByTitle('移到回收站（可恢复）'))

    await waitFor(() => expect(screen.getByText(/删除选中的 2 条/)).toBeTruthy())
    expect(api.deleteNotes).not.toHaveBeenCalled()
  })

  it('确认后一次性提交全部 id 并退出选择模式', async () => {
    api.deleteNotes.mockResolvedValue(2)
    setStore({ notes: [summary('n1'), summary('n2')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByTitle('移到回收站（可恢复）'))
    await waitFor(() => expect(screen.getByText(/删除选中的 2 条/)).toBeTruthy())

    const confirm = container.querySelector('.confirm') as HTMLElement
    fireEvent.click(within(confirm).getByText('删除'))

    // 一次命令带全部 id，而不是循环调 deleteNote 两次
    await waitFor(() => expect(api.deleteNotes).toHaveBeenCalledWith(['n1', 'n2']))
    expect(api.deleteNote).not.toHaveBeenCalled()
    // 删完要退出模式，否则用户面对一个空的选择条
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 条/)).toBeNull())
  })

  it('批量改色把选中的 id 与颜色一起提交，且留在选择模式里继续调', async () => {
    api.setColorMany.mockResolvedValue(1)
    setStore({ notes: [summary('n1')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.click(screen.getByLabelText('标为绿'))

    await waitFor(() => expect(api.setColorMany).toHaveBeenCalledWith(['n1'], 'green'))
    // 改色是"边看边调"的动作，不该因为改了一次就把选中清掉
    expect(screen.getByText('已选 1 条')).toBeTruthy()
  })

  it('Esc 退出选择模式', async () => {
    setStore({ notes: [summary('n1')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    await waitFor(() => expect(screen.getByText('已选 1 条')).toBeTruthy())

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText(/已选 \d+ 条/)).toBeNull())
  })

  it('选择模式下按 Delete 走批量确认，而不是删掉当前打开的那一条', async () => {
    setStore({ notes: [summary('n1'), summary('n2')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.keyDown(document, { key: 'Delete' })

    // 出现的是批量确认，单条删除的 confirmDel 不应该被触发
    await waitFor(() => expect(screen.getByText(/删除选中的/)).toBeTruthy())
  })

  it('批量删除前 flush 返回 false 时中止，不发 deleteNotes 也不退出选择模式', async () => {
    h.autosave.flush.mockResolvedValue(false)
    api.deleteNotes.mockResolvedValue(2)
    const { actions } = setStore({ notes: [summary('n1'), summary('n2')], current: note('n1') })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByTitle('移到回收站（可恢复）'))
    await waitFor(() => expect(screen.getByText(/删除选中的 2 条/)).toBeTruthy())

    const confirm = container.querySelector('.confirm') as HTMLElement
    fireEvent.click(within(confirm).getByText('删除'))

    await waitFor(() => expect(actions.toast).toHaveBeenCalledWith('批量删除已取消', expect.any(String)))
    expect(api.deleteNotes).not.toHaveBeenCalled()
    expect(screen.getByText('已选 2 条')).toBeTruthy()
  })

  it('批量删除确认框打开后，快捷键不会穿透到底下的主界面', async () => {
    setStore({ notes: [summary('n1'), summary('n2')] })
    const { container } = render(<App />)

    await enterSelection(container, '标题')
    fireEvent.click(screen.getByText('全选'))
    fireEvent.click(screen.getByTitle('移到回收站（可恢复）'))
    await waitFor(() => expect(screen.getByText(/删除选中的 2 条/)).toBeTruthy())

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.queryByPlaceholderText('记点什么…')).toBeNull()
    expect(api.createNote).not.toHaveBeenCalled()
  })
})
