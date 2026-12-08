/** 全局状态：一个 reducer 管所有数据，避免多份 useState 互相不同步。 */

import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'
import type {
  AppInfo,
  ColorKey,
  FontSize,
  Note,
  NoteSummary,
  Settings,
  ThemeMode,
} from '../types'
import { api } from '../lib/api'

export type FilterColor = ColorKey | 'none' | null

export interface State {
  /* 数据 */
  notes: NoteSummary[]
  current: Note | null
  settings: Settings
  info: AppInfo | null
  trash: NoteSummary[]

  /* 查询与筛选 */
  query: string
  filterColor: FilterColor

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
  | { type: 'settings'; settings: Settings }
  | { type: 'info'; info: AppInfo }
  | { type: 'trash'; items: NoteSummary[] }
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
    sidebarWidth: 258,
    autostart: false,
    closeToTrayHintShown: false,
    globalShortcut: 'Ctrl+Alt+N',
    dropEmptyDraft: true,
  },
  info: null,
  trash: [],
  query: '',
  filterColor: null,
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
    case 'settings':
      return { ...s, settings: a.settings }
    case 'info':
      return { ...s, info: a.info }
    case 'trash':
      return { ...s, trash: a.items }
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

  /* ---------- 首启 ---------- */
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [settings, info] = await Promise.all([api.getSettings(), api.appInfo()])
        const notes = await api.listNotes('', null, false)
        if (!alive) return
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
      const notes = await api.listNotes(state.query, state.filterColor, false)
      // 丢弃过期响应，避免快速输入时列表闪回旧结果
      if (my === reqSeq.current) dispatch({ type: 'notes', notes })
    } catch (e) {
      dispatch({ type: 'toast', title: '列表加载失败', body: String(e) })
    }
  }, [state.query, state.filterColor])

  useEffect(() => {
    if (state.loading || state.fatal) return
    void reload()
  }, [reload, state.loading, state.fatal])

  /* ---------- 主题 ---------- */
  useEffect(() => {
    const root = document.documentElement
    const apply = (mode: ThemeMode) => {
      const dark =
        mode === 'dark' ||
        (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      root.dataset.theme = dark ? 'dark' : 'light'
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
      setFatal: (error: string) => dispatch({ type: 'fatal', error }),
    }),
    [reload],
  )

  return { state, actions, dispatch }
}

export type Store = ReturnType<typeof useStore>
export type { FontSize }
