// @vitest-environment jsdom
/** useReminders 的调度行为测试。
 *
 *  这个 hook 此前零覆盖。它的风险点不在于「算得对不对」（那部分在
 *  lib/remind.ts，已有 100% 测试），而在于调度时序：
 *   - 首启 3 秒内不该轮询（会和首屏加载抢资源）
 *   - 同一条提醒不能重复弹（firedRef 去重）
 *   - 超时太久只能标 missed，不能弹窗打扰
 *   - 系统通知被拒时要降级成应用内 toast，不能什么都不显示
 *
 *  这些都是纯函数覆盖不到的，也正是用户最容易感受到的地方。
 */

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReminders } from './useReminders'
import { LATE_OK_MS } from '../lib/remind'
import type { Store } from './useStore'
import type { Note } from '../types'

const dueReminders = vi.fn()
const markReminderFired = vi.fn()
const markReminderMissed = vi.fn()
const blinkTray = vi.fn()
const getNote = vi.fn()

vi.mock('../lib/api', () => ({
  api: {
    dueReminders: (...a: unknown[]) => dueReminders(...a),
    markReminderFired: (...a: unknown[]) => markReminderFired(...a),
    markReminderMissed: (...a: unknown[]) => markReminderMissed(...a),
    blinkTray: () => blinkTray(),
    getNote: (...a: unknown[]) => getNote(...a),
  },
}))

/* 系统通知单独 mock：默认「拒绝授权」，这样默认路径走的就是降级分支，
 * 也就是真实用户没给通知权限时遇到的那条路。 */
const isPermissionGranted = vi.fn()
const requestPermission = vi.fn()
const sendNotification = vi.fn()
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: () => isPermissionGranted(),
  requestPermission: () => requestPermission(),
  sendNotification: (a: unknown) => sendNotification(a),
}))

const note = (over: Partial<Note> = {}): Note => ({
  id: 'n1',
  title: '开会',
  content: '带上笔记本',
  color: null,
  pinned: false,
  remindAt: Date.now(),
  remindState: 'pending',
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...over,
})

function fakeStore(over: Partial<Store['state']> = {}) {
  const toasts: unknown[][] = []
  const currents: unknown[] = []
  const undos: unknown[] = []
  const store = {
    state: {
      loading: false,
      current: null,
      ...over,
    },
    actions: {
      toast: (...a: unknown[]) => toasts.push(a),
      setUndo: (...a: unknown[]) => undos.push(a),
      reload: () => Promise.resolve(),
      setCurrent: (...a: unknown[]) => currents.push(a),
    },
    dispatch: () => {},
  } as unknown as Store
  return { store, toasts, currents, undos }
}

/** 推进假时钟并跑完期间产生的 promise 链。 */
async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  dueReminders.mockReset().mockResolvedValue([])
  markReminderFired.mockReset().mockResolvedValue(undefined)
  blinkTray.mockReset().mockResolvedValue(undefined)
  markReminderMissed.mockReset().mockResolvedValue(undefined)
  getNote.mockReset().mockResolvedValue(null)
  isPermissionGranted.mockReset().mockResolvedValue(false)
  requestPermission.mockReset().mockResolvedValue('denied')
  sendNotification.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useReminders', () => {
  it('首启 3 秒内不轮询，避免和首屏抢资源', async () => {
    const { store } = fakeStore()
    renderHook(() => useReminders(store, () => {}))

    await tick(2900)
    expect(dueReminders).not.toHaveBeenCalled()

    // 3 秒后 ready，下一次 tick 才会真正查
    await tick(200)
    await tick(20_000)
    expect(dueReminders).toHaveBeenCalled()
  })

  it('到点且未超时的提醒会被标记已提醒', async () => {
    const { store } = fakeStore()
    const n = note({ remindAt: Date.now() - 1000 })
    dueReminders.mockResolvedValue([n])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(markReminderFired).toHaveBeenCalledWith('n1')
    expect(markReminderMissed).not.toHaveBeenCalled()
    // 通知可能被静默拦截，托盘闪烁是第二条可见信号 —— 这条路径必须有人触发
    expect(blinkTray).toHaveBeenCalled()
  })

  /* 提醒 ≠ 删除。这条盯的是一个真实缺陷：
   *
   * 这里曾经调 `setUndo({ id, title })`，看着像"给用户一个回到该便笺的入口"。
   * 但 `undo` 状态唯一的渲染点是底部那条撤销条，文案硬编码为「已删除「xxx」」，
   * 按钮执行 restoreNote。于是提醒一响，用户看到「已删除「便笺标题」」——
   * toast 关闭后、undo 清空前有约 2.6 秒会露出这条假消息。
   *
   * 断言"从未被调用"而不是"调用了什么"：这条路径的正确行为是彻底不碰它。 */
  it('提醒触发不碰 undo（否则底部会误显示「已删除」）', async () => {
    const { store, undos } = fakeStore()
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() - 1000 })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(markReminderFired).toHaveBeenCalled()
    expect(undos).toHaveLength(0)
  })

  it('超时超过 30 分钟的提醒只标错过，不弹窗打扰', async () => {
    const { store, toasts } = fakeStore()
    const n = note({ remindAt: Date.now() - LATE_OK_MS - 60_000 })
    dueReminders.mockResolvedValue([n])
    // 错过的不闪：用户没被提醒过，红色闪一下只会让他以为「刚才怎么了」
    blinkTray.mockClear()

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(markReminderMissed).toHaveBeenCalledWith('n1')
    expect(markReminderFired).not.toHaveBeenCalled()
    // 仍然要给一个 toast 告知，但文案是「已错过」而不是弹提醒
    expect(toasts.some((t) => String(t[0]).includes('错过'))).toBe(true)
    expect(sendNotification).not.toHaveBeenCalled()
    expect(blinkTray).not.toHaveBeenCalled()
  })

  it('系统通知无权限时降级成应用内 toast，不能静默', async () => {
    const { store, toasts } = fakeStore()
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() - 1000 })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(sendNotification).not.toHaveBeenCalled()
    // 降级路径必须让用户看见
    expect(toasts.length).toBeGreaterThan(0)
    expect(String(toasts[0]?.[0])).toContain('提醒')
  })

  it('有通知权限时走系统通知，且带上「原定 HH:mm」', async () => {
    const { store, toasts } = fakeStore()
    isPermissionGranted.mockResolvedValue(true)
    const at = Date.now() - 5 * 60_000
    dueReminders.mockResolvedValue([note({ remindAt: at })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(sendNotification).toHaveBeenCalledTimes(1)
    const arg = sendNotification.mock.calls[0]?.[0] as { title: string; body: string }
    expect(arg.title).toContain('原定')
    // 正文优先用标题
    expect(arg.body).toBe('开会')
    // 有系统通知时不该再弹应用内 toast
    expect(toasts).toHaveLength(0)
  })

  it('迟到不足一分钟不加「原定」后缀（正常触发不该有噪声）', async () => {
    const { store } = fakeStore()
    isPermissionGranted.mockResolvedValue(true)
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    const arg = sendNotification.mock.calls[0]?.[0] as { title: string }
    expect(arg.title).not.toContain('原定')
  })

  it('同一条提醒只处理一次，后续轮询不重复弹', async () => {
    const { store } = fakeStore()
    isPermissionGranted.mockResolvedValue(true)
    const n = note({ remindAt: Date.now() - 1000 })
    // 后端每次都返回同一条（真实场景：标记有延迟）
    dueReminders.mockResolvedValue([n])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)
    await tick(20_000)
    await tick(20_000)

    expect(sendNotification).toHaveBeenCalledTimes(1)
    expect(markReminderFired).toHaveBeenCalledTimes(1)
  })

  it('多条同时到点时逐条处理', async () => {
    const { store } = fakeStore()
    isPermissionGranted.mockResolvedValue(true)
    dueReminders.mockResolvedValue([
      note({ id: 'n1', title: 'A', remindAt: Date.now() - 1000 }),
      note({ id: 'n2', title: 'B', remindAt: Date.now() - 1000 }),
    ])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(markReminderFired).toHaveBeenCalledWith('n1')
    expect(markReminderFired).toHaveBeenCalledWith('n2')
    expect(sendNotification).toHaveBeenCalledTimes(2)
  })

  it('有到点提醒时会刷新列表，并回填当前正在看的那条', async () => {
    const { store, currents } = fakeStore()
    isPermissionGranted.mockResolvedValue(true)
    const n = note({ remindAt: Date.now() - 1000 })
    dueReminders.mockResolvedValue([n])
    getNote.mockResolvedValue({ ...n, remindState: 'fired' })

    renderHook(() => useReminders({ ...store, state: { ...store.state, current: n } } as Store, () => {}))
    await tick(3100)
    await tick(20_000)

    // 当前便笺状态变了，必须重新拉一次，否则界面还显示「提醒 10:30」
    expect(getNote).toHaveBeenCalledWith('n1')
    expect(currents.length).toBeGreaterThan(0)
  })

  it('轮询失败静默，不打扰用户', async () => {
    const { store, toasts } = fakeStore()
    dueReminders.mockRejectedValue(new Error('数据库锁了'))

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)
    await tick(20_000)

    expect(toasts).toHaveLength(0)
    // 失败后还要继续轮询，不能一次失败就停摆
    expect(dueReminders.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('卸载后停止轮询，不再请求后端', async () => {
    const { store } = fakeStore()
    const { unmount } = renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)
    const before = dueReminders.mock.calls.length

    unmount()
    await tick(60_000)

    expect(dueReminders.mock.calls.length).toBe(before)
  })
})

describe('useReminders 通知模块异常', () => {
  it('通知模块抛异常时降级为 toast，不让提醒消失', async () => {
    // 未签名的应用调用通知插件可能直接抛错（权限被系统拒绝得更彻底）
    const { store, toasts } = fakeStore()
    isPermissionGranted.mockRejectedValue(new Error('plugin not available'))
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() - 1000 })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(sendNotification).not.toHaveBeenCalled()
    // 关键：异常路径也必须让用户看见，而不是静默丢掉这条提醒
    expect(toasts.length).toBeGreaterThan(0)
    expect(String(toasts[0]?.[0])).toContain('提醒')
  })

  it('一开始没权限、请求后授权了，就走系统通知', async () => {
    const { store, toasts } = fakeStore()
    isPermissionGranted.mockResolvedValue(false)
    requestPermission.mockResolvedValue('granted')
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() - 1000 })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    expect(requestPermission).toHaveBeenCalled()
    expect(sendNotification).toHaveBeenCalledTimes(1)
    // 拿到权限就不必再弹应用内 toast
    expect(toasts).toHaveLength(0)
  })

  it('同一轮里即使通知全失败，也仍然标记为已提醒（避免下次重复弹）', async () => {
    const { store } = fakeStore()
    isPermissionGranted.mockRejectedValue(new Error('boom'))
    dueReminders.mockResolvedValue([note({ remindAt: Date.now() - 1000 })])

    renderHook(() => useReminders(store, () => {}))
    await tick(3100)
    await tick(20_000)

    // 不标记的话，这条提醒每 20 秒会再弹一次
    expect(markReminderFired).toHaveBeenCalledWith('n1')
  })
})
