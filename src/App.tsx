/** 主装配。键盘、选中、删除撤销、托盘事件都集中在这里。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api } from './lib/api'
import { perfMark } from './lib/perf'
import {
  EVENT_HIDE_REQUESTED,
  EVENT_NOTE_CHANGED,
  EVENT_OPEN_NOTE,
  EVENT_SYNC_DONE,
} from './types'
import type { ColorKey, Note, SyncDone } from './types'
import { useStore } from './hooks/useStore'
import { useAutosave } from './hooks/useAutosave'
import { useActiveNoteSync } from './hooks/useActiveNoteSync'
import { useImportDrop } from './hooks/useImportDrop'
import { useTrayEvents } from './hooks/useTrayEvents'
import { useNoteDeletion } from './hooks/useNoteDeletion'
import { useNoteColor } from './hooks/useNoteColor'
import { useSelection } from './hooks/useSelection'
import { useCtxMenu } from './hooks/useCtxMenu'
import { resolveHotkey } from './lib/hotkeys'
import { TitleBar } from './components/TitleBar'
import { Sidebar, type SidebarControl } from './components/Sidebar'
import { Editor } from './components/Editor'
import { CaptureOverlay } from './components/CaptureOverlay'
import { SettingsDrawer } from './components/SettingsDrawer'
import { TrashDrawer } from './components/TrashDrawer'
import { TodoDrawer } from './components/TodoDrawer'
import { IconImport } from './components/icons'
import {
  Confirm,
  ContextMenu,
  ToastWrap,
  UndoBar,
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
  const [todosOpen, setTodosOpen] = useState(false)
  /** 云端恢复进行中：锁住编辑器和快捷键，避免恢复覆盖窗口里继续打字。 */
  const [cloudRestoring, setCloudRestoring] = useState(false)
  /* frontendReady 要等关闭/隐藏监听注册落地后再调：Rust 在此之前对关窗/隐藏
   * 只能走兜底路径。这两个状态在下面监听 effect 的 Promise 落地后置 true。 */
  const [closeListenerReady, setCloseListenerReady] = useState(false)
  const [hideListenerReady, setHideListenerReady] = useState(false)
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; title: string } | null>(null)

  const [draft, setDraft] = useState('')
  const draftRef = useRef('')
  draftRef.current = draft

  /* 批量整理。补的是 PRD RK-02（全册最高风险 16 分）缺失的缓解措施：
   * 搜索只能"找到"，不能帮用户"减量"。 */
  const selection = useSelection()
  const [bulkConfirm, setBulkConfirm] = useState(false)

  const currentId = state.current?.id ?? null
  const autosave = useAutosave(store, currentId)
  // 右键菜单改色：改的是当前条时先落盘，再只 patch 颜色，避免回读覆盖脏草稿。
  const applyColor = useNoteColor(store, currentId, autosave.flush)

  /* ---------- 正文同步 ---------- */
  useEffect(() => {
    setDraft(state.current?.content ?? '')
    draftRef.current = state.current?.content ?? ''
  }, [state.current?.id, state.current?.content])

  /* ---------- 首屏就绪后显示窗口 ---------- */
  useEffect(() => {
    if (state.loading || !closeListenerReady || !hideListenerReady) return
    const t = setTimeout(() => {
      // 打点放在 frontendReady 之前：这一步之后窗口才会显示，
      // 所以它就是「界面可用」的时间点。
      perfMark('ready')
      void api.frontendReady().catch(() => {})
    }, 40)
    return () => clearTimeout(t)
  }, [state.loading, closeListenerReady, hideListenerReady])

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
  const filterKey = `${state.query}\u0000${state.filterColor ?? ''}`
  const listIdKey = state.notes.map((n) => n.id).join('\u0000')
  useEffect(() => {
    if (state.loading || state.fatal) return
    const list = state.notes
    if (list.length === 0) {
      if (!state.current) return
      // 清空编辑区也是一次「切走」：pending 还在就清掉正文，用户会以为内容没了。
      void (async () => {
        try {
          if (!(await autosave.flush())) {
            actions.toast('切换已取消', '当前内容还没写进磁盘，请稍后重试')
            return
          }
          actions.setCurrent(null)
        } catch {
          /* 切换失败不打断搜索 */
        }
      })()
      return
    }
    const stillThere = state.current && list.some((n) => n.id === state.current?.id)
    if (stillThere) return
    const first = list[0]
    if (!first) return
    void (async () => {
      try {
        // 自动跟随列表切换同样会丢未落盘内容：flush 失败就停在原地并提示。
        if (!(await autosave.flush())) {
          actions.toast('切换已取消', '当前内容还没写进磁盘，请稍后重试')
          return
        }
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
      // 没落盘就切走，等于把刚打的字留在旧便笺的 pending 里、界面却已换了一条。
      // flush 报 false（重试耗尽）必须中止切换，而不是继续。
      if (!(await autosave.flush())) {
        actions.toast('切换已取消', '当前内容还没写进磁盘，请稍后重试')
        return
      }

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
    isDirty: autosave.isDirty,
    onFlushFailure: async () => {
      const text = draftRef.current
      if (text.trim() === '') return
      try {
        const rescued = await api.createNote(text, null, true)
        autosave.discard()
        actions.setQuery('')
        actions.setFilterColor(null)
        await actions.reload()
        actions.setCurrent(rescued)
        actions.toast('已另存未保存的内容', '保存失败；原内容已另存为新便笺，请检查磁盘后重试')
      } catch {
        /* 另存也失败：保持 pending 原状，后续仍可手动重试 */
      }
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
      // sync 来源由下面的 sync://done 统一处理：一次同步可能改动上百条，
      // 每条都 reload 一次列表会白做上百次查询。
      if (ev.payload.source === 'main' || ev.payload.source === 'sync') return
      void actions.reload()
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [actions])

  /* ---------- 同步/云恢复后 → 刷新界面 ----------
   *
   * 普通同步（sync://done）与云端恢复共用同一份刷新逻辑：
   * - 当前便笺被另一台设备删除时先处理 removedIds：有未落盘草稿就另存为新便笺，
   *   否则丢弃 pending 并清空编辑区（否则旧 id 会让后续保存一直失败）；
   * - 设置可能被远端/快照改过（主题/字号），重拉并 setSettings；
   * - 列表总是重读；当前便笺只有在列表里仍存在、且编辑器没有未落盘输入时才重载，
   *   避免冲掉用户刚打的字；云恢复时整库已被快照覆盖，会带 forceReloadCurrent 丢弃
   *   残留 pending 并强制重载，绝不能让旧草稿写回新库；
   * - 云恢复通过 throwOnError 走会抛错的路径：SyncSection 据此显示错误、不弹成功提示。
   *   失败时先 discard + 清空编辑区，保证旧草稿不会再被保存回新库。
   *
   * 刷新后直接用 setNotes（会推进 useStore 的请求序号）落列表，不再走会吞掉
   * listNotes 错误的 actions.reload：恢复失败必须让 SyncSection 看见错误；同时
   * 作废恢复前还在飞的旧列表响应，避免迟到的旧列表把当前便笺带偏。
   *
   * 用 ref 取最新值：监听只订阅一次，且云恢复回调也能读到最新 currentId/筛选条件。
   */
  const latestRef = useRef({
    currentId,
    actions,
    autosave,
    draft: draftRef.current,
    query: state.query,
    filterColor: state.filterColor,
  })
  latestRef.current = {
    currentId,
    actions,
    autosave,
    draft: draftRef.current,
    query: state.query,
    filterColor: state.filterColor,
  }
  const refreshAfterSync = useCallback(
    async (
      payload: {
        settingsChanged?: boolean
        removedIds?: string[]
        /** 云恢复会整库覆盖：无论编辑器是否还有残留脏标记都强制重载当前条。 */
        forceReloadCurrent?: boolean
        /** 云恢复由 SyncSection await 并显示错误：失败必须向上抛，不能在 App 吞掉。 */
        throwOnError?: boolean
      } = {},
    ) => {
      const {
        currentId: id,
        actions: act,
        autosave: save,
        draft: draftText,
        query,
        filterColor,
      } = latestRef.current
      const removed = id != null && (payload.removedIds ?? []).includes(id)
      /** 当前条被删除但编辑器里有未落盘内容时另存出来的新便笺。 */
      let revived: Note | null = null
      try {
        if (removed) {
          // 当前便笺被另一台设备删除（或墓碑生效）。
          // 如果编辑器里有未落盘内容，不能让它反复 flush 不存在的 id 而把所有操作卡住：
          // 内容还是用户的，另存为一条新便笺再放弃旧 pending，之后照常同步。
          if (save.isDirty() && draftText.trim() !== '') {
            revived = await api.createNote(draftText, null, true)
            save.discard()
            act.setCurrent(revived)
            act.toast('已保留未保存的修改', '原便笺已在其它设备删除，未落盘的正文已另存为新便笺')
          } else {
            save.discard()
            act.setCurrent(null)
            draftRef.current = ''
            setDraft('')
          }
        }
        // 云恢复前已经 flush 过；若遮罩生效的瞬间仍残留 pending，也不能让它写回新库。
        // 不限定 id：当前条为空时也可能残留上一份 pending。
        if (payload.forceReloadCurrent) save.discard()
        if (payload.settingsChanged !== false) {
          const settings = await api.getSettings()
          act.setSettings(settings)
        }
        // 普通同步沿用原 reload 的失败提示，避免列表静默停在旧数据；
        // 云恢复则原样抛给 SyncSection 显示错误（由它决定遮罩与提示）。
        const notes = await api.listNotes(query, filterColor, false).catch((e) => {
          if (!payload.throwOnError) act.toast('列表加载失败', String(e))
          throw e
        })
        act.setNotes(notes)
        if (removed) {
          // 关键：刷新后不再补一个 setCurrent(null)。列表非空时应显式选中最新第一条
          // （与自动跟随一致），否则它会和自动跟随异步选出的第一条互相覆盖，
          // 最终停在列表有内容但编辑区空白的竞态里。
          const keepRevived = revived != null && notes.some((n) => n.id === revived?.id)
          if (!keepRevived) {
            const target = notes[0]?.id ?? null
            if (target) {
              const fresh = await api.getNote(target)
              act.setCurrent(fresh)
            } else {
              act.setCurrent(null)
            }
          }
        } else {
          const stillListed = id != null && notes.some((n) => n.id === id)
          const shouldReloadCurrent =
            payload.forceReloadCurrent || (id != null && !save.isDirty())
          if (shouldReloadCurrent) {
            // 当前 id 已不在恢复/同步后的列表里（或被筛选掉）时选最新第一条：
            // 不能停在「列表有内容但编辑区空白」。
            const target = stillListed ? id : notes[0]?.id ?? null
            if (target) {
              const fresh = await api.getNote(target)
              act.setCurrent(fresh)
            } else {
              act.setCurrent(null)
            }
          }
        }
      } catch (e) {
        if (payload.throwOnError) {
          // 库已经恢复成功但界面刷新失败：旧草稿绝不能留到下一次自动保存写回新库。
          // 先丢弃 pending 并清空编辑区，再把错误原样抛给 SyncSection 显示。
          save.discard()
          act.setCurrent(null)
          draftRef.current = ''
          setDraft('')
          throw e
        }
        /* 普通同步刷新失败不打断：下一次保存或同步会再刷新 */
      }
    },
    [],
  )
  useEffect(() => {
    let alive = true
    const un = listen<SyncDone>(EVENT_SYNC_DONE, (ev) => {
      if (!alive) return
      // 云恢复自己会 await onRestoreRefresh；这里再刷一次会让恢复重复刷新，
      // 两次异步刷新还可能互相覆盖当前便笺。source:'restore' 只由 SyncSection 驱动。
      if (ev.payload.source === 'restore') return
      void refreshAfterSync(ev.payload)
    })
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [refreshAfterSync])

  /* ---------- 整库恢复后重新从数据库读取整个界面状态 ----------
   * 只刷新列表不够：备份里的设置与当前便笺正文也可能跟现在不同。
   * 如果编辑区仍拿着旧草稿，下一次自动保存会把它写回刚恢复的库。
   * 所以设置、列表、当前便笺都按「恢复后的库」重新读一遍，并清掉旧撤销条。 */
  const afterRestore = useCallback(async () => {
    try {
      const [settings, notes] = await Promise.all([
        api.getSettings(),
        api.listNotes(state.query, state.filterColor, false),
      ])
      actions.setSettings(settings)
      const keepCurrent = currentId != null && notes.some((n) => n.id === currentId)
      const targetId = keepCurrent ? currentId : notes[0]?.id ?? null
      const fresh = targetId ? await api.getNote(targetId) : null
      actions.setCurrent(fresh)
      actions.setUndo(null)
      await actions.reload()
    } catch (e) {
      // 库已经恢复成功，不能把「刷新界面失败」说成「恢复失败」。
      actions.toast('恢复成功，但刷新界面失败', `${String(e)}。请重启应用后再继续使用`)
    }
  }, [actions, currentId, state.filterColor, state.query])

  /* ---------- 自动同步定时器 ----------
   *
   * 节流在 Rust 侧（last_attempt_at，至少间隔 5 分钟）；这里每 60 秒问一次，
   * 启动后 5 秒先问一次（等首屏加载完）。未开启 / 未登录 / 未绑定仓库时
   * 后端直接返回 null，不会发任何网络请求。
   */
  useEffect(() => {
    const kick = () => {
      void api.syncMaybe().catch(() => {})
    }
    const first = window.setTimeout(kick, 5000)
    const timer = window.setInterval(kick, 60_000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [])

  /* ---------- 新建 ----------
   * Ctrl+N 和底部「新建」按钮走同一条路，所以抽成一个函数：
   * 两处各写一遍的话，"新建失败怎么提示"迟早会不一致。
   */
  const createNew = useCallback(async () => {
    try {
      // 新建会立刻切到新便笺；与 select 同一条底线：先确认旧内容已经落盘。
      if (!(await autosave.flush())) {
        actions.toast('新建已取消', '当前内容还没写进磁盘，请稍后重试')
        return
      }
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
  }, [actions, autosave])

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
      // flush 失败还继续删，等于把没落盘的最后一段直接送进回收站（历史版本也没有它）。
      if (!(await autosave.flush())) {
        actions.toast('批量删除已取消', '当前内容还没写进磁盘，请稍后重试')
        return
      }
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

  /* ---------- 拖放导入 ---------- */
  // 逻辑全在 useImportDrop 里（有单测）：遮罩的亮/灭、扩展名分拣、导入后的提示。
  const dragOver = useImportDrop(store)

  /* ---------- 键盘 ----------
   *
   * 决策在 `lib/hotkeys.ts`（纯函数，可穷举测试），这里只把意图变成动作。
   * 那段逻辑原来有 175 行、8 类分支，每条 if 背后都是一次真实事故，
   * 但此前只能靠"渲染整个 App、摆好状态、派发事件"来验证。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ae = document.activeElement as HTMLElement | null
      const intent = resolveHotkey(e, {
        selectionActive: selection.active,
        selectionCount: selection.count,
        modalOpen: !!(
          capture || confirmDel || bulkConfirm || ctx || settingsOpen || trashOpen || cloudRestoring
        ),
        todosOpen,
        hasCurrent: !!currentId,
        tag: ae?.tagName ?? null,
        isContentEditable: !!ae?.isContentEditable,
        inSearch: !!ae?.closest('.search-wrap'),
        inList: !!ae?.closest('.list'),
        ids: state.notes.map((n) => n.id),
        // 导航基准是"焦点所在行"，不是当前打开的便笺 —— 见 lib/hotkeys.ts 的说明
        focusedId: ae?.dataset.id ?? null,
        currentId,
        canUndo: !!state.undo,
      })
      if (intent.kind === 'none') return
      e.preventDefault()

      switch (intent.kind) {
        case 'exitSelection':
          selection.exit()
          break
        case 'bulkDelete':
          setBulkConfirm(true)
          break
        case 'capture':
          setCapture(true)
          break
        case 'focusSearch': {
          const inp = document.querySelector<HTMLInputElement>('.search-wrap input')
          inp?.focus()
          inp?.select()
          break
        }
        case 'new':
          void createNew()
          break
        case 'flush':
          void autosave.flush()
          break
        case 'undo':
          void undoDelete()
          break
        case 'select':
          if (intent.id !== currentId) void select(intent.id)
          /* 焦点交给列表自己处理：目标行可能还在窗口之外、根本没有 DOM。
           * 它会先把那一行滚进来，等渲染出来之后再聚焦 —— 比在外面轮询
           * 「等元素出现」可靠得多。 */
          if (intent.reveal) listCtl.current?.reveal(intent.id, true)
          break
        case 'edit':
          if (intent.id && intent.id !== currentId) void select(intent.id)
          document.querySelector<HTMLTextAreaElement>('.ed-body')?.focus()
          break
        case 'deleteCurrent': {
          const t = state.notes.find((n) => n.id === currentId)
          setConfirmDel({ id: currentId!, title: t?.title || '未命名' })
          break
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    actions,
    autosave,
    bulkConfirm,
    capture,
    cloudRestoring,
    confirmDel,
    createNew,
    currentId,
    ctx,
    select,
    selection,
    settingsOpen,
    state.notes,
    state.undo,
    todosOpen,
    trashOpen,
    undoDelete,
  ])

  /* ---------- 托盘事件 ---------- */
  // 退出前落盘、失败则取消退出；「记一条」打开浮层。逻辑在 useTrayEvents（有单测）。
  const openCapture = useCallback(() => setCapture(true), [])
  useTrayEvents(store, autosave, openCapture)

  /* ---------- 关闭/隐藏到托盘前落盘 ----------
   * 窗口位置/尺寸的持久化由 Rust 侧 on_window_event 负责（客户区口径），
   * 前端不再重复上报，避免两个写入口互相覆盖。
   *
   * 三条入口共用这一条路径：标题栏 ×、窗口关闭请求（onCloseRequested）、
   * Rust 托盘左键/全局热键发来的 app://hide-requested。先确认内容已落盘，
   * 失败就保持窗口可见并提示 —— 绝不能让窗口消失让用户以为已经保存。 */
  const closeToTray = useCallback(async () => {
    let saved = false
    try {
      saved = await autosave.flush()
    } catch {
      saved = false
    }
    if (!saved) {
      actions.toast('已取消关闭', '当前内容还没写进磁盘，请稍后重试')
      return
    }
    // 走命令而不是 win.hide()：隐藏之后要让贴纸知道「主窗不在了」。
    // 直接 hide 的话，WebView2 不会触发 visibilitychange，
    // 贴纸会永远停在「主窗正在编辑」的只读态。见 api.hideMainWindow 的注释。
    await api.hideMainWindow()
  }, [actions, autosave])

  /* 两个监听都只用 ref 取最新 closeToTray，effect 自身依赖 [] 只注册一次。
   * 不能把 closeToTray 放进依赖：它依赖 actions/autosave，而 actions 随查询变化、
   * autosave 对象也会随渲染更新；那样每敲一个字就会解绑再重绑，中间的空窗里
   * 关窗/隐藏事件会丢，只能靠 Rust 兜底。 */
  const closeToTrayRef = useRef(closeToTray)
  closeToTrayRef.current = closeToTray

  useEffect(() => {
    let alive = true
    const win = getCurrentWindow()
    const un = win.onCloseRequested(async (e) => {
      e.preventDefault()
      await closeToTrayRef.current()
    })
    // 注册 Promise 落地（无论成功失败）才算监听就绪：失败也不能让首屏永远不显示，
    // Rust 在此之前对关闭/隐藏仍有兜底。
    void Promise.resolve(un).then(
      () => {
        if (alive) setCloseListenerReady(true)
      },
      () => {
        if (alive) setCloseListenerReady(true)
      },
    )
    return () => {
      alive = false
      void Promise.resolve(un).then((f) => f()).catch(() => {})
    }
  }, [])

  // Rust 把托盘左键/全局热键的隐藏改成发事件：同样先落盘再隐藏。
  useEffect(() => {
    let alive = true
    const un = listen(EVENT_HIDE_REQUESTED, () => {
      if (alive) void closeToTrayRef.current()
    })
    void un.then(
      () => {
        if (alive) setHideListenerReady(true)
      },
      () => {
        if (alive) setHideListenerReady(true)
      },
    )
    return () => {
      alive = false
      void un.then((f) => f()).catch(() => {})
    }
  }, [])

  /* ---------- 渲染 ---------- */
  if (state.fatal) {
    return (
      <div className="app" style={{ gridTemplateColumns: '1fr', gridTemplateRows: '34px 1fr' }}>
        <TitleBar onClose={closeToTray} />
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

  /* 右键菜单的动作都在 useCtxMenu 里（有独立依赖、可单独断言）。
   * saveAs 用注入而不是让 hook 自己 import 对话框：那样单测就得 mock 整个模块。 */
  const buildCtxItems = useCtxMenu({
    store,
    currentId,
    onEnterSelection: (id) => selection.enter(id),
    onRequestDelete: (id, title) => setConfirmDel({ id, title }),
    close: () => setCtx(null),
    saveAs: saveDialog,
    flush: autosave.flush,
  })

  const ctxItems = ctx ? buildCtxItems(ctx) : []

  return (
    <div className="app">
      <TitleBar onClose={closeToTray} />

      <Sidebar
        store={store}
        control={listCtl}
        onSelect={(id) => void select(id)}
        onCapture={() => setCapture(true)}
        onSettings={() => setSettingsOpen(true)}
        onTrash={() => setTrashOpen(true)}
        onRowMenu={(id, x, y) => setCtx({ id, x, y })}
        onNew={() => void createNew()}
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
        readOnly={cloudRestoring}
        highlightQuery={state.query}
        onTogglePin={() => void togglePin()}
        onPickColor={(c) => void pickColor(c)}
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
          onAfterRestore={afterRestore}
          onCloudRestoreBusy={setCloudRestoring}
          // 云恢复覆盖整库：等 App 按恢复后的库强制重载当前便笺与设置，再解除遮罩。
          onRestoreRefresh={() =>
            refreshAfterSync({
              settingsChanged: true,
              forceReloadCurrent: true,
              throwOnError: true,
            })
          }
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

      {/* 历史版本界面在 v0.6.0 移除，后端链路在 v0.7.1 一并删掉
          （见 PRD 16.2 与 docs/release-notes）。
          删的理由：它是「大段内容被改坏」的第三道防线，前两道（撤销条 6 秒、
          回收站 30 天）已经覆盖绝大多数场景，而这道从未被真正用过
          （真实库 18 个版本、单条最多 4 版，从未触及当时 5 版的上限）。
          `versions` 表与存量数据仍留在库里，需要时可查 sqlite 直接读。 */}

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
        shiftLeft={settingsOpen || trashOpen || todosOpen}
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
      {cloudRestoring && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center',
            background: 'rgba(0,0,0,0.28)', color: 'var(--text, #fff)', fontSize: 14,
          }}
        >
          <div style={{ padding: '14px 20px', borderRadius: 10, background: 'var(--panel, #222)' }}>
            正在从云端恢复，请不要编辑或关闭应用…
          </div>
        </div>
      )}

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
