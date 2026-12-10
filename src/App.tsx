/** 主装配。键盘、选中、删除撤销、提醒、托盘事件都集中在这里。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { api } from './lib/api'
import { extractTitle } from './lib/text'
import { perfMark } from './lib/perf'
import {
  EVENT_CAPTURE,
  EVENT_NOTE_CHANGED,
  EVENT_OPEN_NOTE,
  EVENT_QUIT_REQUESTED,
} from './types'
import type { ColorKey, Note } from './types'
import { useStore } from './hooks/useStore'
import { useAutosave } from './hooks/useAutosave'
import { useActiveNoteSync } from './hooks/useActiveNoteSync'
import { useReminders } from './hooks/useReminders'
import { TitleBar } from './components/TitleBar'
import { Sidebar } from './components/Sidebar'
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

  const [capture, setCapture] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [todosOpen, setTodosOpen] = useState(false)
  /** 待办抽屉点了某一行 → 正文滚过去。
   *
   *  存对象而不是行号：连点同一条时行号没变，effect 不会重跑，
   *  但用户是「又想看一次」，应该再滚一次。新对象 = 新引用 = 必触发。 */
  const [jump, setJump] = useState<{ line: number } | null>(null)
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null)
  const [remindAnchor, setRemindAnchor] = useState<{ x: number; y: number; w: number } | null>(null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; title: string } | null>(null)
  const [dragOver, setDragOver] = useState(false)

  const [draft, setDraft] = useState('')
  const draftRef = useRef('')
  draftRef.current = draft

  const currentId = state.current?.id ?? null
  const autosave = useAutosave(store, currentId, () => draftRef.current)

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
      // 失败不能挡切换 —— 清理是收尾动作，清不掉最多多一条空便笺。
      const prevId = currentId
      if (prevId && state.settings.dropEmptyDraft) {
        const prevContent = draftRef.current
        if (!prevContent.trim()) {
          try {
            await api.dropEmptyDrafts(id)
          } catch {
            /* 清理失败不打断切换 */
          }
        }
      }

      actions.setSwitching(true)
      try {
        const note = await api.getNote(id)
        actions.setCurrent(note)
        await actions.reload()
      } catch (e) {
        actions.toast('读取失败', String(e))
      } finally {
        actions.setSwitching(false)
        // 到此遮罩撤掉、正文已就位，用户看到的切换才算结束
        perfMark('switch:end')
      }
    },
    [actions, autosave, currentId, state.settings.dropEmptyDraft],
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

  /* ---------- 新建 ----------
   * Ctrl+N 和底部「新建」按钮走同一条路，所以抽成一个函数：
   * 两处各写一遍的话，"新建失败怎么提示"迟早会不一致。
   */
  const createNew = useCallback(async () => {
    try {
      // allowEmpty: 新建就是要一条空白便笺 —— 不给 true 的话后端会
      // 以「内容为空」拒绝，这个快捷键从上线起一直是坏的。
      const n = await api.createNote('', null, true)
      await actions.reload()
      const full = await api.getNote(n.id)
      actions.setCurrent(full)
      setTimeout(() => document.getElementById('edBody')?.focus(), 60)
    } catch (err) {
      actions.toast('新建失败', String(err))
    }
  }, [actions])

  /* ---------- 删除 ---------- */
  const doDelete = useCallback(
    async (id: string, title: string) => {
      try {
        // 先落盘再删。
        //
        // 删除时后端会把「库里那一版」存进历史版本，供恢复。但如果用户
        // 刚敲完字、600ms 防抖还没到，库里那一版缺最后几秒的内容 ——
        // 存进历史的也是缺的，回收站恢复出来照样少一截。
        // 这行和 `select` 里的 flush 是同一个理由。
        await autosave.flush()
        await api.deleteNote(id)
        actions.setUndo({ id, title })
        await actions.reload()
        const rest = state.notes.filter((n) => n.id !== id)
        if (id === currentId) {
          const next = rest[0]
          if (next) {
            const full = await api.getNote(next.id)
            actions.setCurrent(full)
          } else {
            actions.setCurrent(null)
          }
        }
        const info = await api.appInfo()
        actions.setInfo(info)
      } catch (e) {
        actions.toast('删除失败', String(e))
      }
    },
    [actions, autosave, currentId, state.notes],
  )

  /* ---------- 撤销删除 ---------- */
  const undoDelete = useCallback(async () => {
    const u = state.undo
    if (!u) return
    try {
      await api.restoreNote(u.id)
      actions.setUndo(null)
      await actions.reload()
      const info = await api.appInfo()
      actions.setInfo(info)
      actions.toast('已恢复')
      await select(u.id)
    } catch (e) {
      actions.toast('恢复失败', String(e))
    }
  }, [actions, select, state.undo])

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

  /* ---------- 拖放导入的执行 ---------- */
  const importDropped = useCallback(
    async (paths: string[]) => {
      // 先在本地按扩展名过一遍，把明显不收的先摘出去。
      // 全交给后端也能work，但"拖了 3 个文件、只有 1 个是 txt"这种情况
      // 后端返回一堆错误串，提示会很长；能提前说清就说清。
      const ok = paths.filter((p) => /\.(txt|md)$/i.test(p))
      const skipped = paths.length - ok.length

      if (ok.length === 0) {
        actions.toast('没有可导入的文件', '只支持 .txt 和 .md')
        return
      }

      try {
        const rep = await api.importFiles(ok)
        await actions.reload()

        // 导入完直接打开最后一条 —— 用户拖文件的目的是看内容，
        // 让他再去列表里找一遍是多余的一步。
        const last = rep.imported[rep.imported.length - 1]
        if (last) {
          const full = await api.getNote(last.id)
          actions.setCurrent(full)
        }

        // 提示分三种情况，别让用户从"什么都没发生"里猜结果
        const n = rep.imported.length
        if (n > 0 && rep.errors.length === 0 && skipped === 0) {
          actions.toast(`已导入 ${n} 条`)
        } else if (n > 0) {
          actions.toast(`已导入 ${n} 条`, [...rep.errors, skipped > 0 ? `跳过 ${skipped} 个非 txt/md 文件` : ''].filter(Boolean).join('；'))
        } else {
          actions.toast('没有导入成功', [...rep.errors, skipped > 0 ? `跳过 ${skipped} 个非 txt/md 文件` : ''].filter(Boolean).join('；'))
        }
      } catch (e) {
        actions.toast('导入失败', String(e))
      }
    },
    [actions],
  )

  /* ---------- 键盘 ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey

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

        const items = Array.from(document.querySelectorAll<HTMLElement>('.list .item'))

        if (e.key === 'Enter') {
          if (!inSearch && !items.includes(ae as HTMLElement)) return
          e.preventDefault()
          // 搜索框里回车 = 选中第一条并开始编辑，这是最常见的动作
          if (inSearch && items.length) {
            const id = items[0]?.dataset.id
            if (id && id !== currentId) void select(id)
          }
          document.querySelector<HTMLTextAreaElement>('.ed-body')?.focus()
          return
        }

        if (!items.length) return
        e.preventDefault()

        const cur = items.indexOf(ae as HTMLElement)
        const step = e.key === 'ArrowDown' ? 1 : -1
        const next =
          cur === -1
            ? items[step === 1 ? 0 : items.length - 1]
            : items[Math.min(items.length - 1, Math.max(0, cur + step))]
        if (!next) return

        next.focus()
        // block: 'nearest' —— 只在看不见时才滚，不会每次移动都把列表拽到中间
        next.scrollIntoView({ block: 'nearest' })
        const id = next.dataset.id
        if (id && id !== currentId) void select(id)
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
    state.notes,
    state.undo,
    todosOpen,
    trashOpen,
    undoDelete,
  ])

  /* ---------- 托盘「退出应用」----------
   *
   * 后端不直接退出，而是发这个事件让前端先落盘 —— 防抖是 600ms 的，
   * 用户敲完字立刻点退出，最后几个字只在内存里。直接 `app.exit(0)`
   * 就是静默丢数据，而且和「恢复备份前不 flush」是同一类问题。
   *
   * 落盘失败时不退：把窗口叫到前台并提示导出。宁可让用户多点一次，
   * 也不能在他不知情的情况下把内容扔掉。（PRD FR-13.6）
   *
   * 后端另有 3 秒兜底：这里若卡死或还没挂上监听，会强制退出。
   */
  useEffect(() => {
    let alive = true
    const un = listen(EVENT_QUIT_REQUESTED, () => {
      if (!alive) return
      void (async () => {
        try {
          await autosave.flush()
          await api.exitApp()
        } catch (e) {
          if (!alive) return
          actions.toast('内容还没写进磁盘，已取消退出', String(e))
          const w = getCurrentWindow()
          await w.show()
          await w.setFocus()
        }
      })()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [autosave, actions])

  /* ---------- 托盘「快速记录」事件 ---------- */
  useEffect(() => {
    let alive = true
    const un = listen(EVENT_CAPTURE, () => {
      if (alive) setCapture(true)
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [])

  /* ---------- 拖放导入 txt / md ----------
   *
   * 用 Tauri 的原生 DragDropEvent 而不是 HTML5 的 ondrop：Tauri 窗口默认
   * 由系统接管拖放，HTML5 那套 DataTransfer 拿不到真实文件路径（而且
   * 为了拿到路径得关掉原生拖放，连标题栏拖拽都会受影响）。
   *
   * 三个状态对应三件事：
   *   enter → 亮遮罩，告诉用户"松手就导入"
   *   leave → 收起遮罩（拖到窗口外又回来了，不能一直亮着）
   *   drop  → 收起遮罩，交给后端
   */
  useEffect(() => {
    let alive = true
    let un: (() => void) | null = null

    void (async () => {
      const stop = await getCurrentWebview().onDragDropEvent((e) => {
        if (!alive) return
        const p = e.payload
        if (p.type === 'enter') {
          setDragOver(true)
          return
        }
        if (p.type === 'leave') {
          setDragOver(false)
          return
        }
        if (p.type !== 'drop') return

        setDragOver(false)
        // 先按扩展名分拣：拖进来一个文件夹/图片时，让用户当场看到
        // "这个不会被导入"，而不是等后端逐个报错。
        const files = p.paths
        if (files.length === 0) return
        void importDropped(files)
      })
      if (!alive) {
        stop()
        return
      }
      un = stop
    })()

    return () => {
      alive = false
      un?.()
    }
  }, [importDropped])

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
              数据文件通常位于 %LOCALAPPDATA%\com.shankun.notesbook\ 下。若反复出现，请先备份该目录再重装。
            </div>
          </div>
        </div>
      </div>
    )
  }

  const ctxItems: CtxItem[] = ctx
    ? [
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
        onSelect={(id) => void select(id)}
        onCapture={() => setCapture(true)}
        onSettings={() => setSettingsOpen(true)}
        onTrash={() => setTrashOpen(true)}
        onRowMenu={(id, x, y) => setCtx({ id, x, y })}
        onNew={() => void createNew()}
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
        jump={jump}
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
          onJumpToLine={(line) => {
            // 先关抽屉：跳过去就是要看正文，抽屉还压着右边没意义
            setTodosOpen(false)
            setJump({ line })
          }}
          onCopy={(text) => {
            // 复制失败不弹「复制失败」：剪贴板被拒（焦点丢失、无权限）
            // 是个没有补救动作的错误，说不说都得靠用户手动选中。
            // 成功才给反馈，静默失败是这里唯一合理的选择。
            void navigator.clipboard
              .writeText(text)
              .then(() => actions.toast('已复制', text.length > 40 ? `${text.slice(0, 40)}…` : text))
              .catch(() => {})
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
            void (async () => {
              if (!ctx) return
              try {
                await api.setColor(ctx.id, c)
                await actions.reload()
                if (ctx.id === currentId) {
                  const full = await api.getNote(ctx.id)
                  actions.setCurrent(full)
                }
              } catch (e) {
                actions.toast('设置颜色失败', String(e))
              }
            })()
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
