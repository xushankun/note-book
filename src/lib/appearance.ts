/** 外观（主题 / 字号 / 字体）在多窗口之间的同步。
 *
 *  为什么需要单独一层：主题一直由 `useStore` 写在 `document.documentElement`
 *  上，那是**主窗**的 document。贴纸窗是独立的 WebView2 + 独立 document，
 *  它自己的 `<html>` 上只有 `sticker.html` 里写死的 `data-theme="dark"`：
 *  深色用户看不出问题，浅色用户每次贴出来都是一块深色板子。
 *
 *  修法分两半：
 *    1. 贴纸窗启动时自己读一次设置并应用（`applyAppearance`）；
 *    2. 主窗改了设置就广播，贴纸窗收到后重新应用（`EVENT_APPEARANCE_CHANGED`）。
 *
 *  两半都走同一个 `appearanceOf` / `applyAppearance`，判断只有一处 ——
 *  否则「启动时用一套规则、改设置时用另一套」这种分叉迟早会出现。
 */

import { fontStackFor } from './fonts'
import type { Settings } from '../types'

/** 主窗改了外观设置。载荷是变化后的三个字段，不广播整份 Settings ——
 *  贴纸窗只关心这三项，传别的进去只会诱使以后有人在这里读业务配置。 */
export const EVENT_APPEARANCE_CHANGED = 'app://appearance'

/** 外观设置里贴纸窗真正用得到的那几项。 */
export interface Appearance {
  theme: 'light' | 'dark'
  fontSize: string
  /** 已解析成可直接写进 CSS 的字体栈，而不是设置里的标识。
   *  解析放在这里做，是为了让两个窗口都对「同一个字体标识」给出同一答案 ——
   *  否则主窗与贴纸窗可能各自翻译出不同的栈。 */
  fontFamily: string
}

/**
 * 把设置 + 系统偏好折算成**确定**的亮/暗。
 *
 *  单独抽出来是因为两个窗口都要算这一步：主窗的主题 effect 和贴纸窗的
 *  外观应用。`theme === 'system'` 时把 `matchMedia` 的判断留在这一个函数里，
 *  而不是让两个调用方各写一遍 —— 那正是「贴纸窗漏掉了整个判断」的由来。
 */
export function resolveTheme(mode: string, prefersDark: boolean): 'light' | 'dark' {
  const dark = mode === 'dark' || (mode === 'system' && prefersDark)
  return dark ? 'dark' : 'light'
}

/**
 * 把设置 + 系统偏好折算成完整外观。
 */
export function resolveAppearance(
  settings: Pick<Settings, 'theme' | 'fontSize' | 'fontFamily'>,
  prefersDark: boolean,
): Appearance {
  return {
    theme: resolveTheme(settings.theme, prefersDark),
    fontSize: settings.fontSize,
    fontFamily: fontStackFor(settings.fontFamily),
  }
}

/** 系统当前是否偏好深色。拿不到 `matchMedia` 时按浅色处理（与浏览器默认一致）。 */
export function prefersDarkNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

/**
 * 把外观写到 html 根节点。**幂等**：重复调用只是把同样的值再写一遍。
 *
 * 三处必须同时写，缺一个都会露馅：
 *  - `data-theme` 切 CSS 变量表（index.css 的 `[data-theme='dark']`）
 *  - `data-size` 切字号档位
 *  - `--font-ui` 覆盖 `body` 的 `font-family`；不写就一直是系统字体，
 *    用户选了霞鹜文楷，贴纸里还是宋体。
 */
export function applyAppearance(root: HTMLElement, a: Appearance): void {
  root.dataset.theme = a.theme
  root.dataset.size = a.fontSize
  root.style.setProperty('--font-ui', a.fontFamily)
  // 贴纸正文用 --font-body 的地方与主窗一致；两个变量一起设，
  // 免得将来主窗把「界面字体」和「正文字体」拆开时贴纸漏掉一边。
  root.style.setProperty('--font-body', a.fontFamily)
}
