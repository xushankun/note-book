/** 主装配。键盘、选中、删除撤销、提醒、托盘事件都集中在这里。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api } from './lib/api'
import { extractTitle } from './lib/text'
import { EVENT_CAPTURE } from './types'
import type { ColorKey, Note } from './types'
import { useStore } from './hooks/useStore'
import { useAutosave } from './hooks/useAutosave'
import { useReminders } from './hooks/useReminders'
import { TitleBar } from './components/TitleBar'
import { Sidebar } from './components/Sidebar'
import { Editor } from './components/Editor'
import { CaptureOverlay } from './components/CaptureOverlay'
import { SettingsDrawer } from './components/SettingsDrawer'
import { TrashDrawer } from './components/TrashDrawer'
import { HistoryDrawer } from './components/HistoryDrawer'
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
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number } | null>(null)
  const [remindAnchor, setRemindAnchor] = useState<{ x: number; y: number; w: number } | null>(null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; title: string } | null>(null)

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
      void api.frontendReady().catch(() => {})
    }, 40)
    return () => clearTimeout(t)
  }, [state.loading])

  /* ---------- 搜索/筛选后，让编辑区跟随结果 ----------
   * 若当前打开的便笺已不在筛选结果里（比如搜「金桥」后结果只剩另一条），
   * 编辑区还停在旧便笺会让用户以为「搜到的东西和正文对不上」。
   * 这里自动切到结果第一条；结果为空时清空编辑区。 */
  const filterKey = `${state.query}\u0000${state.filterColor ?? ''}`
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
    // 只在筛选条件变化时跑，避免用户点选后被强行拉回
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, state.notes.length, state.loading])

  /* ---------- 选中便笺 ---------- */
  const select = useCallback(
    async (id: string) => {
      if (id === currentId) return
      await autosave.flush()
      actions.setSwitching(true)
      try {
        const note = await api.getNote(id)
        actions.setCurrent(note)
      } catch (e) {
        actions.toast('读取失败', String(e))
      } finally {
        actions.setSwitching(false)
      }
    },
    [actions, autosave, currentId],
  )

  /* ---------- 删除 ---------- */
  const doDelete = useCallback(
    async (id: string, title: string) => {
      try {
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
    [actions, currentId, state.notes],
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
        void (async () => {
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
        })()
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
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions, autosave, state.undo, undoDelete])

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
      await win.hide()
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
      />

      <Editor
        store={store}
        autosave={autosave}
        draft={draft}
        setDraft={setDraft}
        onTogglePin={() => void togglePin()}
        onPickColor={(c) => void pickColor(c)}
        onRemind={(r) => setRemindAnchor({ x: r.x, y: r.bottom, w: r.width })}
        onHistory={() => setHistoryOpen(true)}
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
        shiftLeft={settingsOpen || trashOpen || historyOpen}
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
    </div>
  )
}

export type { Note }
