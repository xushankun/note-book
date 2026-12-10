// @vitest-environment jsdom
/** 贴纸窗的外观。
 *
 *  盯两件事：
 *   1. 启动时按设置应用（不是写死的深色）
 *   2. 主窗改了设置 → 这个窗口跟着变
 *  以及字段缺失时的降级 —— 外观数据坏掉不该让贴纸变成错误页。
 */

import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appearanceFrom, useStickerAppearance } from './useStickerAppearance'

const api = vi.hoisted(() => ({
  stickerAppearance: vi.fn(),
}))
vi.mock('../lib/api', () => ({ api }))

const handlers = vi.hoisted(() => new Map<string, (ev: unknown) => void>())
vi.mock('@tauri-apps/api/event', () => ({
  listen: (name: string, cb: (ev: unknown) => void) => {
    handlers.set(name, cb)
    return Promise.resolve(vi.fn())
  },
}))

/** 造一个假的 matchMedia，控制系统偏好。 */
function withPrefersDark(dark: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((q: string) => ({
      matches: dark && q.includes('prefers-color-scheme: dark'),
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-size')
  document.documentElement.style.removeProperty('--font-ui')
  withPrefersDark(false)
  api.stickerAppearance.mockResolvedValue({ theme: 'light', fontSize: 'md', fontFamily: 'system' })
})

describe('appearanceFrom', () => {
  it('正常字段直接采纳', () => {
    const a = appearanceFrom({ theme: 'dark', fontSize: 'lg', fontFamily: 'kaiti' })
    expect(a.theme).toBe('dark')
    expect(a.fontSize).toBe('lg')
  })

  it('null 时退回按系统偏好猜（不抛错）', () => {
    withPrefersDark(true)
    const a = appearanceFrom(null)
    expect(a.theme).toBe('dark')
    expect(a.fontSize).toBe('md')
  })

  it('认不出的 theme 按 system 处理', () => {
    withPrefersDark(true)
    expect(appearanceFrom({ theme: 'neon' }).theme).toBe('dark')
  })

  it('缺 fontSize / fontFamily 时给可用默认值', () => {
    const a = appearanceFrom({ theme: 'light' })
    expect(a.fontSize).toBe('md')
    expect(a.fontFamily.length).toBeGreaterThan(0)
  })
})

describe('useStickerAppearance', () => {
  it('启动时把设置里的主题写到根节点', async () => {
    api.stickerAppearance.mockResolvedValue({ theme: 'light', fontSize: 'md', fontFamily: 'system' })
    const { result } = renderHook(() => useStickerAppearance())

    await waitFor(() => expect(result.current).toBe(true))
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.size).toBe('md')
  })

  it('深色设置也能正确应用（不是只认浅色）', async () => {
    api.stickerAppearance.mockResolvedValue({ theme: 'dark', fontSize: 'lg', fontFamily: 'system' })
    const { result } = renderHook(() => useStickerAppearance())

    await waitFor(() => expect(result.current).toBe(true))
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.size).toBe('lg')
  })

  it('设置读失败也标记已就位（否则窗口永远不显示）', async () => {
    api.stickerAppearance.mockRejectedValue(new Error('IPC 挂了'))
    const { result } = renderHook(() => useStickerAppearance())

    // 这条最要紧：抛错时若不置 true，sticker_ready 永远不发，
    // 用户看到的是「点了贴到桌面，什么都没有」。
    await waitFor(() => expect(result.current).toBe(true))
  })

  it('主窗改了设置 → 跟着变', async () => {
    const { result } = renderHook(() => useStickerAppearance())
    await waitFor(() => expect(result.current).toBe(true))
    expect(document.documentElement.dataset.theme).toBe('light')

    const cb = handlers.get('app://appearance')!
    expect(cb).toBeTypeOf('function')

    await waitFor(async () => {
      cb({ payload: { theme: 'dark', fontSize: 'sm', fontFamily: 'yahei' } })
    })

    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'))
    expect(document.documentElement.dataset.size).toBe('sm')
  })

  it('事件载荷缺字段时不让界面崩（退回默认）', async () => {
    const { result } = renderHook(() => useStickerAppearance())
    await waitFor(() => expect(result.current).toBe(true))

    const cb = handlers.get('app://appearance')!
    await waitFor(async () => {
      cb({ payload: {} })
    })

    // 系统浅色 → 退回 light；不该出现 undefined 之类的脏值
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'))
    expect(document.documentElement.dataset.size).toBe('md')
  })
})
