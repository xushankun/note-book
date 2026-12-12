/** 全局状态：一个 reducer 管所有数据，避免多份 useState 互相不同步。 */

import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'
import type {
  AppInfo,
  ColorKey,
  FontEntry,
  FontSize,
  Note,
  NoteSummary,
  Settings,
  ThemeMode,
} from '../types'
import { api } from '../lib/api'
import { prefersDarkNow, resolveTheme } from '../lib/appearance'
import { fontStackFor } from '../lib/fonts'
import { useFontLoader } from '../lib/fontLoader'

export type FilterColor = ColorKey | 'none' | null

export interface State {
  /* 数据 */
  notes: NoteSummary[]
  current: Note | null
  settings: Settings
  info: AppInfo | null
  trash: NoteSummary[]
  /** 用户自导入的字体（不含内置预设）。首启装载，导入/删除后同步。 */
  fonts: FontEntry[]

  /* 查询与筛选 */
  query: string
  filterColor: FilterColor
  /** 只看设了提醒的便笺。PRD FR-09.7；纯展示过滤，不改查询。 */
  onlyRemind: boolean

  /* UI */
  loading: boolean // 首次加载
  switching: boolean // 切换便笺中（读正文）
  saveState: 'idle' | 'saving' | 'saved' | 'fail'
  lastSavedAt: number
  saveError: string | null
  toast: { id: number; title: string; body?: string } | null
  undo: { id: string; title: string } | null
  fatal: string | null
}

type Action =
  | { type: 'boot'; notes: NoteSummary[]; settings: Settings; info: AppInfo }
  | { type: 'fatal'; error: string }
  | { type: 'notes'; notes: NoteSummary[] }
  | { type: 'current'; note: Note | null }
  | { type: 'switching'; on: boolean }
  | { type: 'patchCurrent'; patch: Partial<Note> }
  | { type: 'saveState'; state: State['saveState']; error?: string | null; at?: number }
  | { type: 'query'; query: string }
  | { type: 'filterColor'; color: FilterColor }
  | { type: 'onlyRemind'; on: boolean }
  | { type: 'settings'; settings: Settings }
  | { type: 'info'; info: AppInfo }
  | { type: 'trash'; items: NoteSummary[] }
  | { type: 'fonts'; items: FontEntry[] }
  | { type: 'toast'; title: string; body?: string }
  | { type: 'closeToast' }
  | { type: 'undo'; note: { id: string; title: string } | null }

/** 导出供测试使用：reducer 是纯函数，不该藏在 hook 内部。 */
export type { Action as StoreAction }

export const INITIAL: State = {
  notes: [],
  current: null,
  settings: {
    theme: 'system',
    fontSize: 'md',
    fontFamily: 'system',
    sidebarWidth: 258,
    closeToTrayHintShown: false,
    globalShortcut: 'Ctrl+Alt+N',
    firstRunTipShown: false,
    usageStatsEnabled: true,
  },
  info: null,
  trash: [],
  fonts: [],
  query: '',
  filterColor: null,
  onlyRemind: false,
  loading: true,
  switching: false,
  saveState: 'idle',
  lastSavedAt: 0,
  saveError: null,
  toast: null,
  undo: null,
  fatal: null,
}

let toastSeq = 0

/** 导出供测试：状态迁移是纯函数，值得单独验证。 */
export function storeReducer(s: State, a: Action): State {
  switch (a.type) {
    case 'boot':
      return { ...s, loading: false, notes: a.notes, settings: a.settings, info: a.info, fatal: null }
    case 'fatal':
      return { ...s, loading: false, fatal: a.error }
    case 'notes':
      return { ...s, notes: a.notes }
    case 'current':
      return { ...s, current: a.note }
    case 'switching':
      return { ...s, switching: a.on }
    case 'patchCurrent':
      return s.current ? { ...s, current: { ...s.current, ...a.patch } } : s
    case 'saveState':
      return {
        ...s,
        saveState: a.state,
        saveError: a.error ?? null,
        lastSavedAt: a.at ?? s.lastSavedAt,
      }
    case 'query':
      return { ...s, query: a.query }
    case 'filterColor':
      return { ...s, filterColor: a.color }
    case 'onlyRemind':
      return { ...s, onlyRemind: a.on }
    case 'settings':
      return { ...s, settings: a.settings }
    case 'info':
      return { ...s, info: a.info }
    case 'trash':
      return { ...s, trash: a.items }
    case 'fonts':
      return { ...s, fonts: a.items }
    case 'toast':
      return { ...s, toast: { id: ++toastSeq, title: a.title, body: a.body } }
    case 'closeToast':
      return { ...s, toast: null }
    case 'undo':
      return { ...s, undo: a.note }
    default:
      return s
  }
}

export function useStore() {
  const [state, dispatch] = useReducer(storeReducer, INITIAL)

  /* ---------- 自导入字体 ----------
   *
   * 这里是「注册字体」的唯一入口：列表从后端拉来，交给加载器注册成
   * FontFace。返回的 ready 是 Set，它的**引用**变化才代表"有新字体就绪"，
   * 下面的字体 effect 靠这个引用变化重新应用一次栈。
   */
  const fontLoader = useFontLoader(state.fonts)
  const { ready: fontsReady, register: registerFont, forget: forgetFont } = fontLoader

  /** 拉一次字体列表。首启、导入、删除后都走这里，避免三处各写一份。 */
  const reloadFonts = useCallback(async () => {
    try {
      dispatch({ type: 'fonts', items: await api.listFonts() })
    } catch {
      // 字体列表读不到不该阻塞主流程：退化成"只有内置预设"仍可正常记事。
      // 这里刻意不 toast —— 用户打开应用是为了记事，不是来排查字体目录。
    }
  }, [])

  /* ---------- 首启 ---------- */
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        // 字体列表和便笺数据并行拉：字体注册是异步的（要等文件解码），
        // 串行会让首屏多等一个来回。
        const [settings, info, fonts] = await Promise.all([
          api.getSettings(),
          api.appInfo(),
          api.listFonts().catch(() => [] as FontEntry[]),
        ])
        const notes = await api.listNotes('', null, false)
        if (!alive) return
        dispatch({ type: 'fonts', items: fonts })
        dispatch({ type: 'boot', notes, settings, info })
        // 首屏选中第一条，避免右侧空白
        if (notes.length > 0 && notes[0]) {
          const full = await api.getNote(notes[0].id)
          if (alive) dispatch({ type: 'current', note: full })
        }
      } catch (e) {
        if (alive) dispatch({ type: 'fatal', error: String(e) })
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  /* ---------- 查询/筛选变更时重拉列表 ---------- */
  const reqSeq = useRef(0)
  const reload = useCallback(async () => {
    const my = ++reqSeq.current
    try {
      const all = await api.listNotes(state.query, state.filterColor, false)
      // 「只看有提醒」在客户端过滤：后端查询不变，不为一次点击加一个命令参数。
      // 已触发与已错过的也算「有提醒」—— 用户找的是「我给它设过提醒的那几条」，
      // 而不是「还没响的」。
      const notes = state.onlyRemind ? all.filter((n) => n.remindAt !== null) : all
      // 丢弃过期响应，避免快速输入时列表闪回旧结果
      if (my === reqSeq.current) dispatch({ type: 'notes', notes })
    } catch (e) {
      dispatch({ type: 'toast', title: '列表加载失败', body: String(e) })
    }
  }, [state.query, state.filterColor, state.onlyRemind])

  useEffect(() => {
    if (state.loading || state.fatal) return
    // 搜索输入防抖。
    //
    // 原来每敲一个字都直接重拉一次列表：SQL 是 `content LIKE '%q%'` 全表扫，
    // 几千条时单次 300ms 以上（实测 5009 条时 371ms），连续输入就会明显卡。
    // 用户感知变成「打字在等查询」，而不是「列表在跟着我」。
    //
    // 清空时不等（延迟 0）：那是"我要看全部"，应该立刻响应。
    // 筛选色点也不等：它是一次点击，不是连续输入。
    const delay = state.query ? 140 : 0
    const t = setTimeout(() => void reload(), delay)
    return () => clearTimeout(t)
  }, [reload, state.loading, state.fatal, state.query])

  /* ---------- 主题 ----------
   *
   * 亮暗的判定走 lib/appearance.ts 的 resolveAppearance，与贴纸窗共用一份规则。
   * 各写一份的下场是真实的：贴纸窗原来根本没有这段逻辑，`sticker.html` 里
   * 写死 `data-theme="dark"`，浅色用户每贴一张就得到一块深色板子。
   */
  useEffect(() => {
    const root = document.documentElement
    const apply = (mode: ThemeMode) => {
      root.dataset.theme = resolveTheme(mode, prefersDarkNow())
    }
    apply(state.settings.theme)

    if (state.settings.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => apply('system')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [state.settings.theme])

  /* ---------- 字号 ---------- */
  useEffect(() => {
    document.documentElement.dataset.size = state.settings.fontSize
  }, [state.settings.fontSize])

  /* ---------- 字体 ----------
   *
   * 存的是标识，这里映射成完整字体栈。
   *
   * 每个栈都以系统字体打头做兜底：用户没装「霞鹜文楷」时，
   * 浏览器会往后找，最终落到 system-ui —— 至少是正常可读的中文，
   * 而不是变成方框或默认宋体。这比"检测不到就弹提示"更省事：
   * 一个便笺工具不该因为字体没装就打断用户。
   *
   * 自导入字体走 `custom:<id>`，映射成注册时用的 family 名
   * （见 lib/fonts.ts 的 fontStackFor）。这里必须用 fontStackFor
   * 而不是直接查 FONT_STACKS：后者对自定义字体返回 undefined，
   * 会静默退回系统字体 —— 那正是「导入成功但看起来没变」的成因。
   *
   * 只在根节点设 --font-ui 和 --font-body，body 与 .ed-body 各自引用，
   * 这样「界面字体」和「正文字体」将来要分开也很容易。
   */
  useEffect(() => {
    const stack = fontStackFor(state.settings.fontFamily)
    document.documentElement.style.setProperty('--font-ui', stack)
    document.documentElement.style.setProperty('--font-body', stack)
    // ready 进依赖：字体异步加载完的那一刻要重新应用一次，
    // 否则用户选中的自定义字体永远停在「还没就绪」时的回退栈上。
  }, [state.settings.fontFamily, fontsReady])

  /* ---------- 侧栏宽 ---------- */
  useEffect(() => {
    document.documentElement.style.setProperty('--sidebar-w', `${state.settings.sidebarWidth}px`)
  }, [state.settings.sidebarWidth])

  /* ---------- toast 自动关闭 ---------- */
  useEffect(() => {
    if (!state.toast) return
    const t = setTimeout(() => dispatch({ type: 'closeToast' }), 3400)
    return () => clearTimeout(t)
  }, [state.toast])

  /* ---------- 撤销条 ---------- */
  useEffect(() => {
    if (!state.undo) return
    const t = setTimeout(() => dispatch({ type: 'undo', note: null }), 6000)
    return () => clearTimeout(t)
  }, [state.undo])

  const actions = useMemo(
    () => ({
      setQuery: (query: string) => dispatch({ type: 'query', query }),
      setFilterColor: (color: FilterColor) => dispatch({ type: 'filterColor', color }),
      setOnlyRemind: (on: boolean) => dispatch({ type: 'onlyRemind', on }),
      toast: (title: string, body?: string) => dispatch({ type: 'toast', title, body }),
      closeToast: () => dispatch({ type: 'closeToast' }),
      setUndo: (note: { id: string; title: string } | null) => dispatch({ type: 'undo', note }),
      reload,
      setNotes: (notes: NoteSummary[]) => dispatch({ type: 'notes', notes }),
      setCurrent: (note: Note | null) => dispatch({ type: 'current', note }),
      setSwitching: (on: boolean) => dispatch({ type: 'switching', on }),
      patchCurrent: (patch: Partial<Note>) => dispatch({ type: 'patchCurrent', patch }),
      saveState: (st: State['saveState'], error?: string | null, at?: number) =>
        dispatch({ type: 'saveState', state: st, error, at }),
      setSettings: (settings: Settings) => dispatch({ type: 'settings', settings }),
      setInfo: (info: AppInfo) => dispatch({ type: 'info', info }),
      setTrash: (items: NoteSummary[]) => dispatch({ type: 'trash', items }),
      setFonts: (items: FontEntry[]) => dispatch({ type: 'fonts', items }),
      /**
       * 导入字体：后端落盘 → 刷新列表 → **立刻注册**。
       *
       * 注册必须在这里做而不是等列表 effect：用户点完「导入」就要看到
       * 这个字体出现在下拉框里并且能选中生效，等下一轮 effect 才注册
       * 会让「选中了但没变化」这件事出现一个可感知的窗口。
       */
      importFont: async (path: string) => {
        const entry = await api.importFont(path)
        await reloadFonts()
        await registerFont(entry.id, entry.ext)
        return entry
      },
      removeFont: async (id: string) => {
        await api.removeFont(id)
        forgetFont(id)
        await reloadFonts()
      },
      /** 首启之外的补拉（比如备份恢复后字体目录被换掉）。 */
      reloadFonts,
      setFatal: (error: string) => dispatch({ type: 'fatal', error }),
    }),
    // registerFont/forgetFont/reloadFonts 都是稳定引用（useCallback 或纯闭包），
    // 放进来是为了满足 lint 的完整性检查，不会造成额外重渲染。
    [reload, reloadFonts, registerFont, forgetFont],
  )

  return { state, actions, dispatch, fontsReady }
}

export type Store = ReturnType<typeof useStore>
export type { FontSize }
