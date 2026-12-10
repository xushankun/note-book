// @vitest-environment jsdom
/** 跨窗口外观换算与落地。
 *
 *  这几条盯的是「两个窗口必须给出同一个答案」：亮暗折算、字号档位、
 *  字体标识翻译成字体栈。曾经贴纸窗整段缺失，浅色用户贴出来是深色块 ——
 *  那种 bug 从主窗的测试里永远看不出来，因为它只发生在另一个 document 上。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyAppearance,
  prefersDarkNow,
  resolveAppearance,
  resolveTheme,
} from './appearance'

/** 造一个假的 matchMedia，用来控制「系统偏好」。 */
function withPrefersDark(dark: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((q: string) => ({
      matches: dark && q.includes('prefers-color-scheme: dark'),
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
}

beforeEach(() => {
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-size')
  document.documentElement.style.removeProperty('--font-ui')
  document.documentElement.style.removeProperty('--font-body')
})

describe('resolveTheme', () => {
  it('dark 恒为 dark，不看系统', () => {
    expect(resolveTheme('dark', false)).toBe('dark')
    expect(resolveTheme('dark', true)).toBe('dark')
  })

  it('light 恒为 light', () => {
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('light', false)).toBe('light')
  })

  it('system 跟随系统偏好', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })

  it('认不出的值按浅色处理（不是抛错）', () => {
    // 老版本若存过别的字符串，最坏应是「看起来是浅色」，不是白屏
    expect(resolveTheme('', true)).toBe('light')
    expect(resolveTheme('DARK', true)).toBe('light')
  })
})

describe('resolveAppearance', () => {
  it('把三项一次算清，字体标识翻成字体栈', () => {
    const a = resolveAppearance(
      { theme: 'dark', fontSize: 'lg', fontFamily: 'kaiti' },
      false,
    )
    expect(a.theme).toBe('dark')
    expect(a.fontSize).toBe('lg')
    // 具体栈内容归 fonts.ts 管，这里只要它非空且不是裸标识
    expect(a.fontFamily.length).toBeGreaterThan(0)
    expect(a.fontFamily).not.toBe('kaiti')
  })

  it('system 主题按传入的偏好折算', () => {
    const base = { theme: 'system' as const, fontSize: 'md' as const, fontFamily: 'system' }
    expect(resolveAppearance(base, true).theme).toBe('dark')
    expect(resolveAppearance(base, false).theme).toBe('light')
  })

  it('自定义字体翻成带前缀的 family 名', () => {
    const a = resolveAppearance(
      { theme: 'light', fontSize: 'md', fontFamily: 'custom:abc123' },
      false,
    )
    expect(a.fontFamily).toContain('nb-custom-abc123')
  })
})
describe('prefersDarkNow', () => {
  it('系统深色时返回 true', () => {
    withPrefersDark(true)
    expect(prefersDarkNow()).toBe(true)
  })

  it('系统浅色时返回 false', () => {
    withPrefersDark(false)
    expect(prefersDarkNow()).toBe(false)
  })

  it('没有 matchMedia 时按浅色处理', () => {
    // jsdom 正常有，但打包环境/极端情况下可能缺
    vi.stubGlobal('matchMedia', undefined)
    expect(prefersDarkNow()).toBe(false)
  })
})

describe('applyAppearance', () => {
  it('三处一起写：theme / size / 字体变量', () => {
    applyAppearance(document.documentElement, {
      theme: 'light',
      fontSize: 'sm',
      fontFamily: "'X', sans-serif",
    })
    const el = document.documentElement
    expect(el.dataset.theme).toBe('light')
    expect(el.dataset.size).toBe('sm')
    expect(el.style.getPropertyValue('--font-ui')).toBe("'X', sans-serif")
    // 正文变量也要设：主窗将来把界面/正文字体拆开时，贴纸不会漏一半
    expect(el.style.getPropertyValue('--font-body')).toBe("'X', sans-serif")
  })

  it('幂等：同样的值再写一次结果不变', () => {
    const a = { theme: 'dark' as const, fontSize: 'md', fontFamily: 'system-ui' }
    applyAppearance(document.documentElement, a)
    applyAppearance(document.documentElement, a)
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.size).toBe('md')
  })

  it('主题切换会覆盖上一个值（贴纸跟着主窗变的关键）', () => {
    const el = document.documentElement
    applyAppearance(el, { theme: 'dark', fontSize: 'md', fontFamily: 'system-ui' })
    expect(el.dataset.theme).toBe('dark')
    applyAppearance(el, { theme: 'light', fontSize: 'md', fontFamily: 'system-ui' })
    expect(el.dataset.theme).toBe('light')
  })
})
