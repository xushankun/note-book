// @vitest-environment jsdom
/** 首帧主题是 CSP 收紧后从内联脚本搬出来的入口模块：先于设置到达决定主题。
 *  它不在 app/component 树里，很容易漏进覆盖率分母；这里把亮/暗两支钉住。 */
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  document.documentElement.removeAttribute('data-theme')
})

function preferDark(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches } as MediaQueryList)
}

describe('boot-theme 首帧主题', () => {
  it('系统偏爱深色时写入 dark', async () => {
    preferDark(true)
    await import('./boot-theme')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('系统偏爱浅色时写入 light', async () => {
    preferDark(false)
    await import('./boot-theme')
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})
