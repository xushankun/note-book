/** 主装配。键盘、选中、删除撤销、提醒、托盘事件都集中在这里。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { api } from './lib/api'
import { extractTitle } from './lib/text'
import { createRecallMark } from './lib/recall'
import { perfMark } from './lib/perf'
import {
  EVENT_NOTE_CHANGED,
  EVENT_OPEN_NOTE,
} from './types'
import type { ColorKey, Note } from './types'
import { useStore } from './hooks/useStore'
import { useAutosave } from './hooks/useAutosave'
import { useActiveNoteSync } from './hooks/useActiveNoteSync'
import { useImportDrop } from './hooks/useImportDrop'
import { useTrayEvents } from './hooks/useTrayEvents'
import { useNoteDeletion } from './hooks/useNoteDeletion'
import { useNoteColor } from './hooks/useNoteColor'
import { useReminders } from './hooks/useReminders'
import { useSelection } from './hooks/useSelection'
import { TitleBar } from './components/TitleBar'
import { Sidebar, type SidebarControl } from './components/Sidebar'
import { FirstRunTip } from './components/FirstRunTip'
import { Editor } from './components/Editor'
import { CaptureOverlay } from './components/CaptureOverlay'
import { SettingsDrawer } from './components/SettingsDrawer'
import { TrashDrawer } from './components/TrashDrawer'
import { HistoryDrawer } from './components/HistoryDrawer'
import { TodoDrawer } from './components/TodoDrawer'
import { IconImport } from './components/icons'
import {
  Confirm,
  ContextMenu,
  RemindPop,
  ToastWrap,
  UndoBar,
  type CtxItem,
} from './components/Overlays'

export default function App() {
  const store = useStore()
  const { state, actions } = store
  /* 列表的命令式入口。键盘导航要把目标行滚进视野并聚焦，而窗口化之后
   * 那一行可能还没有 DOM —— 只能交给列表自己处理（见 SidebarControl）。 */
  const listCtl = useRef<SidebarControl | null>(null)

  const [capture, setCapture] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [todosOpen, setTodosOpen] = useState(false)
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null)
  const [remindAnchor, setRemindAnchor] = useState<{ x: number; y: number; w: number } | null>(null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; title: string } | null>(null)

  const [draft, setDraft] = useState('')
  const draftRef = useRef('')
  draftRef.current = draft

  /* M-06「找回成功」的判定器。惰性建一次，跨渲染保持。
   * 规则（30 秒窗口 / 结果集归属 / 一次只算一次）全在 lib/recall.ts，有单测。 */
  const recallRef = useRef<ReturnType<typeof createRecallMark> | null>(null)
  if (!recallRef.current) recallRef.current = createRecallMark()
  const recallMark = recallRef.current

  /* 批量整理。补的是 PRD RK-02（全册最高风险 16 分）缺失的缓解措施：
   * 搜索只能"找到"，不能帮用户"减量"。 */
  const selection = useSelection()
  const [bulkConfirm, setBulkConfirm] = useState(false)

  const currentId = state.current?.id ?? null
  const autosave = useAutosave(store, currentId, () => draftRef.current)
  // 右键菜单改色：改的是当前条时要回读正文，否则工具栏颜色点会停在旧值。
  const applyColor = useNoteColor(store, currentId)

  /* ---------- 正文同步 ---------- */
  useEffect(() => {
    setDraft(state.current?.content ?? '')
    draftRef.current = state.current?.content ?? ''
  }, [state.current?.id, state.current?.content])

  /* ---------- 首屏就绪后显示窗口 ---------- */
  useEffect(() => {
    if (state.loading) return
    const t = setTimeout(() => {
      // 打点放在 frontendReady 之前：这一步之后窗口才会显示，
      // 所以它就是「界面可用」的时间点。
      perfMark('ready')
      void api.frontendReady().catch(() => {})
    }, 40)
    return () => clearTimeout(t)
  }, [state.loading])

  /* ---------- 让编辑区跟随列表 ----------
   * 若当前打开的便笺已不在列表结果里，编辑区还停在旧便笺会让用户以为
   * 「列表里的东西和正文对不上」。这里自动切到结果第一条；结果为空时清空编辑区。
   *
   * **依赖为什么是 id 签名而不是条数**：原先用 `state.notes.length`，
   * 只要条数不变就完全不重跑。恢复备份正好踩中这个坑 —— 整库被换掉、
   * 条数常常恰好相同，于是编辑区仍停在一个新库里**不存在的 id** 上，
   * 用户接着编辑、保存时才报「未找到」，或者内容写进一条幽灵记录。
   * 换成 id 拼接后，任何「换了一批便笺」的变化都会被发现
   * （恢复备份、拖放导入、删除、撤销删除都覆盖到）。
   *
   * 不会因此把用户点选强行拉回：下面 `stillThere` 一旦命中就 return，
   * 只要当前便笺还在列表里，重跑多少次都不动它。
   */
  const filterKey = `${state.query}\u0000${state.filterColor ?? ''}\u0000${state.onlyRemind ? '1' : '0'}`
  const listIdKey = state.notes.map((n) => n.id).join('\u0000')
  useEffect(() => {
    if (state.loading || state.fatal) return
    const list = state.notes
    if (list.length === 0) {
      if (state.current) actions.setCurrent(null)
      return
    }
    const stillThere = state.current && list.some((n) => n.id === state.current?.id)
    if (stillThere) return
    const first = list[0]
    if (!first) return
    void (async () => {
      try {
        await autosave.flush()
        const note = await api.getNote(first.id)
        actions.setCurrent(note)
      } catch {
        /* 切换失败不打断搜索 */
      }
    })()
    // filterKey / listIdKey 已完整表达「要不要重跑」，其余有意不列入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, listIdKey, state.loading])

  /* ---------- 选中便笺 ---------- */
  const select = useCallback(
    async (id: string) => {
      if (id === currentId) return
      perfMark('switch:start')
      await autosave.flush()

      // 切走前把「开了白纸但一个字没写」的草稿清掉。
      //
      // 为什么在这里清而不是新建时就拦：Ctrl+N 必须真的建出一条记录，
      // 否则没地方可写（见 db::create 的注释）。而"用户到底会不会写"
      // 只能等到他离开这条时才看得出来。
      //
      // 曾经这是一个开关（丢弃空白草稿），默认开。它没有任何反面场景：
      // 一条只有标题栏的空便笺对谁都没用，留着只会在列表里堆垃圾。
      // v0.4.1 起恒开，设置里不再出现。
      //
      // 失败不能挡切换 —— 清理是收尾动作，清不掉最多多一条空便笺。
      const prevId = currentId
      if (prevId && !draftRef.current.trim()) {
        try {
          await api.dropEmptyDrafts(id)
        } catch {
          /* 清理失败不打断切换 */
        }
      }

      actions.setSwitching(true)
      try {
        const note = await api.getNote(id)
        actions.setCurrent(note)
        await actions.reload()

        /* M-06 的分子：这次打开是不是「刚搜出来的结果之一」、且在 30 秒内。
         *
         * 口径写在 lib/recall.ts 里（纯函数、有单测），这里只负责把两边的
         * 时间点喂进去。写成内联 if 的话，「30 秒」「结果集合」「只能算一次」
         * 这三条规则会散在组件里，改一处忘一处。
         *
         * 只在选中路径上报，不在 reload / 键盘导航里补报：用户从别处
         * （托盘、贴纸、Ctrl+N）打开一条，本来就不是"搜回来的"。
         */
        if (recallMark.consume(id)) void api.recordUsage('searchFollowedOpen').catch(() => {})
      } catch (e) {
        actions.toast('读取失败', String(e))
      } finally {
        actions.setSwitching(false)
        // 到此遮罩撤掉、正文已就位，用户看到的切换才算结束
        perfMark('switch:end')
      }
    },
    [actions, autosave, currentId],
  )

  /* ---------- 告诉后端「主窗正在看哪条」 ----------
   *
   * 贴纸窗据此在只读 / 可写之间切换。逻辑全在 useActiveNoteSync 里（有单测），
   * 因为「主窗被收进托盘后要解锁」这件事比看上去麻烦：WebView2 藏起来时
   * 不触发 visibilitychange，只能由后端发事件通知。详见那个文件的注释。
   */
  useActiveNoteSync({
    currentId,
    flush: autosave.flush,
    getDraft: () => draftRef.current,
    // 藏起来/被盖住期间贴纸可能改过这条，回来时以库里的为准。
    // 走 patchCurrent 而不是 setDraft：编辑器与 store 一起更新，
    // 否则下一次自动保存会用旧的 draft 把贴纸的改动盖回去。
    onExternalChange: (content) => {
      actions.patchCurrent({ content, updatedAt: Date.now() })
    },
  })

  /* ---------- 贴纸要求「在主窗打开这条」 ---------- */
  useEffect(() => {
    let alive = true
    const un = listen<{ noteId: string }>(EVENT_OPEN_NOTE, (ev) => {
      if (!alive) return
      void select(ev.payload.noteId)
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [select])

  /* ---------- 别处改了正文 → 刷新列表 ----------
   *
   * 贴纸窗勾待办会写正文，主窗右侧列表里的「2 项待办」计数得跟着变。
   * 必须比 source：主窗自己保存时也会收到这条事件（后端统一广播），
   * 不做比对就会在自己每次自动保存后额外重载一次列表。
   *
   * 这里**不重新加载正在编辑的正文** —— 贴纸窗能在写的时候，
   * 一定是主窗没在看这条（见后端 can_write 的约束），所以主窗的
   * 草稿不可能和它冲突。真去重载反而会把用户还没保存的字冲掉。
   */
  useEffect(() => {
    let alive = true
    const un = listen<{ noteId: string; source: string }>(EVENT_NOTE_CHANGED, (ev) => {
      if (!alive) return
      if (ev.payload.source === 'main') return
      void actions.reload()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [actions])

  /* ---------- 首启引导条 ----------
   * 关掉即写进 settings，之后永不再现。先改本地状态让它立刻消失，
   * 再落盘 —— 反过来会让用户点了 × 之后还得等一次 IO 才看到它走。
   */
  const dismissFirstRunTip = useCallback(() => {
    const next = { ...state.settings, firstRunTipShown: true }
    actions.setSettings(next)
    void api.updateSettings(next).catch(() => {
      /* 落盘失败不提示：下次启动会再看到一次引导，代价远小于一次报错 */
    })
  }, [state.settings, actions])

  /* ---------- 本地使用统计（PRD NFR-11） ----------
   *
   * 两个 effect 分工：
   *   1. 搜索**次数**：按 query 变化计，延迟 160ms（略大于 useStore 的 140ms
   *      防抖），保证连续输入只记一次 —— 否则「一次搜索」会被记成七八次，
   *      M-06 的分母直接失真；
   *   2. 搜索**结果集**：用 state.notes 标记。query 非空时 notes 就是当前
   *      结果集，所以「结果集最后一次更新后的 30 秒」是它最准确的定义。
   *      列表因编辑而刷新时会续上窗口 —— 这对分子是宽松的，但方向没错：
   *      用户确实是在搜索上下文里打开了结果。
   *
   * 上报全部 catch 掉：统计不该成为任何操作的失败点。
   */
  useEffect(() => {
    if (!state.query.trim()) return
    const t = setTimeout(() => {
      void api.recordUsage('search').catch(() => {})
    }, 160)
    return () => clearTimeout(t)
  }, [state.query])

  useEffect(() => {
    if (!state.query.trim()) {
      recallMark.clear()
      return
    }
    recallMark.mark(state.notes.map((n) => n.id))
  }, [state.query, state.notes, recallMark])

  /* ---------- 新建 ----------
   * Ctrl+N 和底部「新建」按钮走同一条路，所以抽成一个函数：
   * 两处各写一遍的话，"新建失败怎么提示"迟早会不一致。
   */
  const createNew = useCallback(async () => {
    try {
      // allowEmpty: 新建就是要一条空白便笺 —— 不给 true 的话后端会
      // 以「内容为空」拒绝，这个快捷键从上线起一直是坏的。
      const n = await api.createNote('', null, true)
      // 统计：新建次数与活跃日。失败静默 —— 统计不该成为新建的失败点。
      void api.recordUsage('recordCreated').catch(() => {})
      await actions.reload()
      const full = await api.getNote(n.id)
      actions.setCurrent(full)
      setTimeout(() => document.getElementById('edBody')?.focus(), 60)
    } catch (err) {
      actions.toast('新建失败', String(err))
    }
  }, [actions])

  /* ---------- 删除 / 撤销 ---------- */
  const { doDelete, undoDelete } = useNoteDeletion(store, autosave.flush, currentId, select)

  /* ---------- 工具条动作 ---------- */
  const togglePin = useCallback(async () => {
    if (!currentId) return
    try {
      const pinned = await api.togglePin(currentId)
      actions.patchCurrent({ pinned })
      await actions.reload()
    } catch (e) {
      actions.toast('操作失败', String(e))
    }
  }, [actions, currentId])

  const pickColor = useCallback(
    async (c: ColorKey | null) => {
      if (!currentId) return
      try {
        await api.setColor(currentId, c)
        actions.patchCurrent({ color: c })
        await actions.reload()
      } catch (e) {
        actions.toast('设置颜色失败', String(e))
      }
    },
    [actions, currentId],
  )

  /* ---------- 批量整理 ----------
   *
   * 三件事都刻意做成"一次事务"：后端 delete_notes / set_color_many 都是
   * 单事务命令。逐条调用会在中途失败时留下一半改了一半没改的状态，
   * 而用户看不出到底成了几条。
   */

  /** 选中的 id 与当前列表求交，保证不会把"已不在列表里"的 id 发上去。 */
  const pickedIds = useCallback(
    () => state.notes.filter((n) => selection.ids.has(n.id)).map((n) => n.id),
    [state.notes, selection.ids],
  )

  /** 批量移到回收站。先 flush，否则正在编辑的那条会丢最后一段文字。 */
  const bulkDelete = useCallback(async () => {
    const ids = pickedIds()
    if (ids.length === 0) return
    try {
      await autosave.flush()
      const moved = await api.deleteNotes(ids)
      selection.exit()
      // 当前正在看的那条被删了，右侧要清空 —— 否则用户对着一张已进回收站的
      // 便笺继续打字，下一次自动保存会失败并弹一个看不懂的「未找到」。
      if (currentId && ids.includes(currentId)) actions.setCurrent(null)
      await actions.reload()
      void api.appInfo().then((i) => actions.setInfo(i)).catch(() => {})
      actions.toast('已移到回收站', `${moved} 条，可在回收站恢复`)
    } catch (e) {
      actions.toast('批量删除失败', String(e))
    }
  }, [pickedIds, autosave, selection, currentId, actions])

  /** 批量改色。不退出选择模式：用户常常要边看边调，退出等于逼他重新选一遍。 */
  const bulkColor = useCallback(
    async (c: ColorKey | null) => {
      const ids = pickedIds()
      if (ids.length === 0) return
      try {
        const n = await api.setColorMany(ids, c)
        await actions.reload()
        // 当前便笺也在选中里时，编辑区顶部的颜色点要跟着变
        if (currentId && ids.includes(currentId)) actions.patchCurrent({ color: c })
        actions.toast(c ? '已改色' : '已清除颜色', `${n} 条`)
      } catch (e) {
        actions.toast('批量改色失败', String(e))
      }
    },
    [pickedIds, currentId, actions],
  )

  /* 列表刷新后剔除失效 id。不做的话「已选 N 条」会虚高 —— 批量删除提交时
   * 后端会静默跳过不存在的 id，用户会觉得"明明选了 5 条却只删了 3 条"。 */
  useEffect(() => {
    if (!selection.active) return
    selection.prune(state.notes.map((n) => n.id))
  }, [selection, state.notes])

  const setReminder = useCallback(
    async (ts: number | null) => {
      if (!currentId) return
      setRemindAnchor(null)
      try {
        if (ts === null) {
          await api.clearReminder(currentId)
          actions.patchCurrent({ remindAt: null, remindState: 'none' })
        } else {
          await api.setReminder(currentId, ts)
          actions.patchCurrent({ remindAt: ts, remindState: 'pending' })
        }
        await actions.reload()
      } catch (e) {
        actions.toast('提醒设置失败', String(e))
      }
    },
    [actions, currentId],
  )

  /* ---------- 拖放导入 ---------- */
  // 逻辑全在 useImportDrop 里（有单测）：遮罩的亮/灭、扩展名分拣、导入后的提示。
  const dragOver = useImportDrop(store)

  /* ---------- 键盘 ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey

      /* 选择模式是一个「模态」：Esc 退出、Del 走批量确认。
       *
       * 必须放在所有快捷键之前 —— 尤其是 Del。选择模式下按 Del 的意图是
       * 「删掉我勾的这几条」，而下面那段 Del 处理的是「删掉当前打开的那一条」。
       * 不先拦下来，用户在整理时按一下 Del 会悄无声息地删掉一条他根本没勾的便笺。
       */
      if (selection.active) {
        if (e.key === 'Escape') {
          e.preventDefault()
          selection.exit()
          return
        }
        if (e.key === 'Delete') {
          e.preventDefault()
          if (selection.count > 0) setBulkConfirm(true)
          return
        }
        // 选择模式下不接管方向键：用户可能还在滚动列表看要勾哪些
      }

      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCapture(true)
        return
      }
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        const inp = document.querySelector<HTMLInputElement>('.search-wrap input')
        inp?.focus()
        inp?.select()
        return
      }
      if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        void createNew()
        return
      }
      if (mod && e.key.toLowerCase() === 's') {
        // 用户肌肉记忆会按 Ctrl S，接了它别让保存对话框弹出来
        e.preventDefault()
        void autosave.flush()
        return
      }
      if (mod && e.key.toLowerCase() === 'z' && state.undo && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault()
        void undoDelete()
        return
      }

      /* ---------- 列表键盘导航（PRD FR-04 规则 7）----------
       *
       * 目标只有一个：不碰鼠标能走完「搜索 → 选中 → 改 → 落盘」。
       * 以前列表只能用鼠标点，用久了会有明显的「离开键盘」的断裂感。
       *
       * 三条边界，每条都对应一个真实的误触：
       *   1. 正文里按 ↑↓ 是移动光标 —— 绝不能接管，否则打字时跳条。
       *   2. 搜索框里按 ↓ 应当进入列表 —— 这正是键盘流的入口，
       *      所以 INPUT 只在搜索框里放行。
       *   3. 模态弹层开着时（确认框/右键菜单/设置/回收站/历史版本/浮层）
       *      方向键属于那一层。
       *
       * 待办抽屉刻意**不**列进去：它停在右侧（宽 min(400px, 92vw)），
       * 正文和列表左半边仍然看得见、点得到，性质是侧栏而不是模态层。
       * 之前照着其他抽屉的写法把它一起挡了，结果一旦打开待办抽屉，
       * 搜索框按 ↓、回车进正文、方向键换条全部失效 —— 而这个抽屉
       * 恰恰是「一边看待办一边改正文」时开着的，等于在最需要的场景里失灵。
       */
      if (
        !mod &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')
      ) {
        const ae = document.activeElement as HTMLElement | null
        const tag = ae?.tagName
        const inSearch = !!ae?.closest('.search-wrap')

        if (ae?.isContentEditable) return
        if (tag === 'TEXTAREA') return
        if (tag === 'INPUT' && !inSearch) return
        // 注意这里没有 todosOpen：待办抽屉是侧栏不是模态层，见上面的说明
        if (capture || confirmDel || ctx || settingsOpen || trashOpen || historyOpen) return

        /* 顺序以 state.notes 为准，不再从 DOM 里刮出来。
         *
         * 列表窗口化之后 DOM 里只有视口附近的行，按 DOM 顺序找「下一行」
         * 会在窗口边界处停住 —— 下面明明还有几百条，方向键却说「到底了」。
         * 数据顺序就是用户看到的顺序，而且与渲染与否无关。 */
        const list = state.notes

        if (e.key === 'Enter') {
          if (!inSearch && !ae?.closest('.list')) return
          e.preventDefault()
          // 搜索框里回车 = 选中第一条并开始编辑，这是最常见的动作
          if (inSearch && list.length) {
            const id = list[0]!.id
            if (id !== currentId) void select(id)
          }
          document.querySelector<HTMLTextAreaElement>('.ed-body')?.focus()
          return
        }

        if (!list.length) return
        e.preventDefault()

        const cur = list.findIndex((n) => n.id === ae?.dataset.id)
        const step = e.key === 'ArrowDown' ? 1 : -1
        const nextIndex =
          cur === -1
            ? (step === 1 ? 0 : list.length - 1)
            : Math.min(list.length - 1, Math.max(0, cur + step))
        const nextId = list[nextIndex]!.id
        if (nextId !== currentId) void select(nextId)
        /* 焦点交给列表自己去处理：目标行可能还在窗口之外、根本没有 DOM。
         * 它会先把那一行滚进来，等渲染出来之后再聚焦 —— 比在外面轮询
         * 「等元素出现」可靠得多。 */
        listCtl.current?.reveal(nextId, true)
        return
      }

      /* ---------- Del 删除当前选中 ----------
       *
       * 这条最容易出错的地方不是删除本身，而是"什么情况下不该删"：
       *   1. 光标在正文/搜索框里 —— 用户按 Delete 是要删一个字，
       *      绝不能把整条便笺删了。这是数据丢失级事故。
       *   2. 有弹层开着（确认框、右键菜单、抽屉、快速记录浮层）——
       *      此时按 Delete 的意图属于那一层，不该穿透到底下的列表。
       *   3. 没有选中任何便笺 —— 无事可做。
       *
       * 只在真正命中时 preventDefault：否则会连带吃掉浏览器的默认行为。
       */
      if (e.key === 'Delete') {
        // 带修饰键的 Delete 不接管（Alt+Del 之类另有含义）
        if (mod || e.altKey || e.shiftKey) return
        const ae = document.activeElement as HTMLElement | null
        const tag = ae?.tagName
        // 输入类元素里一律不接管
        if (tag === 'TEXTAREA' || tag === 'INPUT' || ae?.isContentEditable) return
        // 弹层开着时不接管。
        //
        // todosOpen 在这里**要挡**，和上面方向键的处理刻意不同：
        // Delete 是删除整条便笺，代价不可逆（虽然有撤销条兜底）。
        // 待办抽屉开着时按 Delete 的意图最多是删一个待办项，绝不会是想删整条
        // 便笺；退一步说，就算用户真想删，按了没反应也只是多按一次，
        // 而误删一条正在写的便笺是实打实的损失。两个方向的代价不对称，
        // 所以宁可少接管。
        if (capture || confirmDel || ctx || settingsOpen || trashOpen || historyOpen || todosOpen) return
        if (!currentId) return

        e.preventDefault()
        const t = state.notes.find((n) => n.id === currentId)
        setConfirmDel({ id: currentId, title: t?.title || '未命名' })
        return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    actions,
    autosave,
    capture,
    confirmDel,
    createNew,
    currentId,
    ctx,
    select,
    historyOpen,
    settingsOpen,
    selection,
    state.notes,
    state.undo,
    todosOpen,
    trashOpen,
    undoDelete,
  ])

  /* ---------- 托盘事件 ---------- */
  // 退出前落盘、失败则取消退出；「记一条」打开浮层。逻辑在 useTrayEvents（有单测）。
  const openCapture = useCallback(() => setCapture(true), [])
  useTrayEvents(store, autosave.flush, openCapture)

  /* ---------- 提醒轮询 ---------- */
  useReminders(store, (id) => void select(id))

  /* ---------- 关窗前落盘 ----------
   * 窗口位置/尺寸的持久化由 Rust 侧 on_window_event 负责（客户区口径），
   * 前端不再重复上报，避免两个写入口互相覆盖。 */
  useEffect(() => {
    const win = getCurrentWindow()
    const un = win.onCloseRequested(async (e) => {
      e.preventDefault()
      await autosave.flush()
      // 走命令而不是 win.hide()：隐藏之后要让贴纸知道「主窗不在了」。
      // 直接 hide 的话，WebView2 不会触发 visibilitychange，
      // 贴纸会永远停在「主窗正在编辑」的只读态。见 api.hideMainWindow 的注释。
      await api.hideMainWindow()
    })
    return () => {
      void un.then((f) => f())
    }
  }, [autosave])

  /* ---------- 渲染 ---------- */
  if (state.fatal) {
    return (
      <div className="app" style={{ gridTemplateColumns: '1fr', gridTemplateRows: '34px 1fr' }}>
        <TitleBar />
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}>
          <div style={{ maxWidth: 460 }}>
            <div style={{ fontSize: 15, marginBottom: 8 }}>应用没能启动</div>
            <div className="note-box" style={{ fontSize: 12 }}>
              {state.fatal}
            </div>
            <div className="desc" style={{ marginTop: 12, fontSize: 12, color: 'var(--text-3)' }}>
              {/* 路径必须写对。这里一度写的是 %LOCALAPPDATA%\com.shankun.notesbook\，
                  那是 WebView2 的缓存目录（EBWebView），里面没有 notes.db。
                  用户按提示去备份，备份的是缓存，真正的便笺一条没捞出来 ——
                  崩溃时给出的指引错了，比不给指引更坏。
                  真实路径见 core/db.rs 的 data_dir()：%LOCALAPPDATA%\NotesBook\。
                  能拿到 AppInfo 就显示实际路径，拿不到（boot 中途失败）才用默认文案。 */}
              {state.info?.dbPath
                ? `数据文件位于 ${state.info.dbPath}。若反复出现，请先备份该目录再重装。`
                : '数据文件位于 %LOCALAPPDATA%\\NotesBook\\notes.db。若反复出现，请先备份该目录再重装。'}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const ctxItems: CtxItem[] = ctx
    ? [
        {
          key: 'multi',
          label: '多选',
          hint: '',
          onClick: () => {
            /* 进入选择模式并先选中这一条。
             * 从右键进来而不是在界面上再摆一个常驻按钮：整理是低频动作，
             * 常驻入口会白占版面；而右键是"我要对这条做点什么"的自然起点。 */
            selection.enter(ctx.id)
            setCtx(null)
          },
        },
        {
          key: 'pin',
          label: state.notes.find((n) => n.id === ctx.id)?.pinned ? '取消置顶' : '置顶',
          onClick: () => {
            void (async () => {
              try {
                await api.togglePin(ctx.id)
                await actions.reload()
                if (ctx.id === currentId) {
                  const full = await api.getNote(ctx.id)
                  actions.setCurrent(full)
                }
              } catch (e) {
                actions.toast('操作失败', String(e))
              }
            })()
          },
        },
        {
          key: 'copy',
          label: '复制正文',
          onClick: () => {
            void (async () => {
              const n = await api.getNote(ctx.id)
              if (n) {
                await navigator.clipboard.writeText(n.content)
                actions.toast('已复制')
              }
            })()
          },
        },
        {
          key: 'txt',
          label: '另存为 TXT',
          onClick: () => {
            void (async () => {
              try {
                // 先取内容再弹框：文件名要用标题，取不到就没法给出
                // 一个像样的默认名。顺带在取消保存时也白拿了一次数据。
                const n = await api.getNote(ctx.id)
                if (!n) return
                const base = (n.title.trim() || '未命名')
                  // 文件名里不能出现 \ / : * ? " < > |
                  .replace(/[\\/:*?"<>|]/g, '_')
                  .slice(0, 60)
                const path = await saveDialog({
                  title: '另存为 TXT',
                  defaultPath: `${base}.txt`,
                  filters: [{ name: '纯文本', extensions: ['txt'] }],
                })
                if (!path || typeof path !== 'string') return
                await api.exportNoteTxt(ctx.id, path)
                actions.toast('已保存', path)
              } catch (e) {
                actions.toast('保存失败', String(e))
              }
            })()
          },
        },
        {
          key: 'sticker',
          label: '贴到桌面',
          onClick: () => {
            void (async () => {
              try {
                await api.openSticker(ctx.id)
              } catch (e) {
                // 上限已满、便笺在回收站等都在这里返回可读的原因，
                // 原样展示比换一句「操作失败」有用
                actions.toast('贴到桌面失败', String(e))
              }
            })()
          },
        },
        {
          key: 'del',
          label: '删除',
          danger: true,
          hint: 'Del',
          onClick: () => setConfirmDel({ id: ctx.id, title: extractTitle(state.notes.find((n) => n.id === ctx.id)?.title ?? '') || '未命名' }),
        },
      ]
    : []

  return (
    <div className="app">
      <TitleBar />

      <Sidebar
        store={store}
        control={listCtl}
        onSelect={(id) => void select(id)}
        onCapture={() => setCapture(true)}
        onSettings={() => setSettingsOpen(true)}
        onTrash={() => setTrashOpen(true)}
        onRowMenu={(id, x, y) => setCtx({ id, x, y })}
        onNew={() => void createNew()}
        topSlot={
          state.settings.firstRunTipShown ? null : (
            <FirstRunTip
              shortcut={state.settings.globalShortcut}
              onDismiss={dismissFirstRunTip}
            />
          )
        }
        selection={selection}
        onRowSelect={(id, shift) => {
          // Shift 连选需要知道「上一次点的是哪条」，锚点取集合里的第一条：
          // 用户通常先点起点、再按住 Shift 点终点，此时第一条就是起点。
          const anchor = selection.ids.values().next().value ?? null
          if (shift) selection.toggleRange(anchor, id, state.notes.map((n) => n.id))
          else selection.toggle(id)
        }}
        onBulkDelete={() => {
          if (selection.count > 0) setBulkConfirm(true)
        }}
        onBulkColor={(c) => void bulkColor(c)}
      />

      <Editor
        store={store}
        autosave={autosave}
        draft={draft}
        setDraft={setDraft}
        highlightQuery={state.query}
        onTogglePin={() => void togglePin()}
        onPickColor={(c) => void pickColor(c)}
        onRemind={(r) => setRemindAnchor({ x: r.x, y: r.bottom, w: r.width })}
        onHistory={() => setHistoryOpen(true)}
        onToggleTodos={() => setTodosOpen((v) => !v)}
        todosOpen={todosOpen}
        onDelete={() => {
          if (!currentId) return
          const t = state.notes.find((n) => n.id === currentId)
          setConfirmDel({ id: currentId, title: t?.title || '未命名' })
        }}
      />

      <CaptureOverlay
        open={capture}
        onClose={() => setCapture(false)}
        store={store}
        onCreated={(id) => void select(id)}
      />

      {settingsOpen && (
        <SettingsDrawer
          store={store}
          onClose={() => setSettingsOpen(false)}
          // flush 必须发生在 restoreBackup 之前：它换掉整个库。
          // 顺序反了就等于没做 —— 内容早已随旧库一起被替换掉。
          flushPending={() => autosave.flush()}
          onRestored={() => void actions.reload()}
        />
      )}

      {trashOpen && (
        <TrashDrawer
          store={store}
          onClose={() => setTrashOpen(false)}
          onChanged={() => {
            void actions.reload()
            void api.appInfo().then((i) => actions.setInfo(i)).catch(() => {})
          }}
        />
      )}

      {todosOpen && currentId && (
        <TodoDrawer
          draft={draft}
          onChange={(next) => {
            setDraft(next)
            autosave.onChange(next)
            actions.patchCurrent({ content: next })
          }}
          onClose={() => setTodosOpen(false)}
        />
      )}

      {historyOpen && currentId && (
        <HistoryDrawer
          noteId={currentId}
          store={store}
          onClose={() => setHistoryOpen(false)}
          onRestored={() => {
            void (async () => {
              const n = await api.getNote(currentId)
              actions.setCurrent(n)
              await actions.reload()
            })()
          }}
        />
      )}

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          items={ctxItems}
          color={state.notes.find((n) => n.id === ctx.id)?.color ?? null}
          onColor={(c) => {
            // 逻辑在 useNoteColor 里（有单测）：改的是当前条时要回读正文。
            if (ctx) void applyColor(ctx.id, c)
          }}
          onClose={() => setCtx(null)}
        />
      )}

      {remindAnchor && (
        <RemindPop
          anchor={remindAnchor}
          current={state.current?.remindAt ?? null}
          onPick={(ts) => void setReminder(ts)}
          onClose={() => setRemindAnchor(null)}
        />
      )}

      {confirmDel && (
        <Confirm
          title={`删除「${confirmDel.title}」？`}
          body="会移到回收站，可以恢复。"
          ok="删除"
          onOk={() => {
            const c = confirmDel
            setConfirmDel(null)
            void doDelete(c.id, c.title)
          }}
          onCancel={() => setConfirmDel(null)}
        />
      )}

      {/* 批量删除的二次确认。
          单条删除都问了，一次删多条更该问 —— 这是本产品里影响面最大的操作。
          文案写「可恢复」而不是「不可恢复」：进回收站确实能恢复，如实说比吓人更有效。 */}
      {bulkConfirm && (
        <Confirm
          title={`删除选中的 ${selection.count} 条？`}
          body="会移到回收站，可以恢复。"
          ok="删除"
          onOk={() => {
            setBulkConfirm(false)
            void bulkDelete()
          }}
          onCancel={() => setBulkConfirm(false)}
        />
      )}

      <ToastWrap
        toast={state.toast}
        shiftLeft={settingsOpen || trashOpen || historyOpen || todosOpen}
      />

      {state.undo && !state.toast && (
        <UndoBar
          label={`已删除「${state.undo.title}」`}
          action="撤销"
          onAction={() => void undoDelete()}
          onDismiss={() => actions.setUndo(null)}
        />
      )}

      {state.switching && <div style={{ position: 'fixed', inset: 0, zIndex: 30 }} />}

      {/* 拖放遮罩：只在文件悬停在窗口上时出现。
          用 pointer-events:none 是关键 —— 遮罩本身不能挡住 drop 事件，
          否则"看着亮着、松手却没反应"。 */}
      {dragOver && (
        <div className="drop-mask" aria-hidden>
          <div className="drop-card">
            <IconImport />
            <div className="drop-title">松手导入</div>
            <div className="drop-sub">支持 .txt 和 .md，一个文件一条便笺</div>
          </div>
        </div>
      )}
    </div>
  )
}

export type { Note }
