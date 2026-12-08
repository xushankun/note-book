/** 测试环境补丁。只有 jsdom 环境才需要，node 环境跑这里会直接报错，
 *  所以下面每一项都先判断是否存在。
 *
 *  为什么需要这些：
 *  - jsdom 没有 matchMedia，而 useStore 的主题逻辑第一句就调它
 *  - ResizeObserver 在 jsdom 里不存在
 *  - **pointer capture 在 jsdom 里也没实现**（28.1.0 实测 undefined），
 *    而 Sidebar 拖拽调宽用到了 setPointerCapture。缺了它是会抛
 *    `TypeError: e.currentTarget.setPointerCapture is not a function`。
 *  - RTL 的自动 cleanup 依赖 globals:true（我们在 vitest 里没开 globals），
 *    所以必须手动注册，否则上一个用例的 DOM 会留在 document 里，
 *    下一个用例 getByText 直接报「找到多个元素」。
 */

import { afterEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(() => {
  cleanup()
})

if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia
  }

  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof window.ResizeObserver
  }

  /* jsdom 没有实现 pointer capture（W3C Pointer Events 扩展），
   * 但真实 WebView2 里有。补成 no-op：它的语义是「鼠标移出元素后仍收事件」，
   * 在 jsdom 里没有真实布局，这个语义无从体现，补空实现即可。
   *
   * 注意：不补的话，Sidebar 的 onPointerDown 会在最后一行抛错。那时
   * dragging.current 已经被置为 true，后续 pointerMove 照样生效，
   * 测试看起来是绿的 —— 属于「靠异常前的副作用侥幸通过」，非常脆。
   * 这个坑在 CI 上才暴露（vitest 把未捕获异常记为失败），本地只是没报。 */
  const el = window.Element.prototype as unknown as Record<string, unknown>
  if (typeof el.setPointerCapture !== 'function') {
    el.setPointerCapture = function () {}
  }
  if (typeof el.releasePointerCapture !== 'function') {
    el.releasePointerCapture = function () {}
  }
  if (typeof el.hasPointerCapture !== 'function') {
    el.hasPointerCapture = function () {
      return false
    }
  }

  /* 方向键导航会调 scrollIntoView 把选中行带进视野。jsdom 同样没有实现它
   * （没有布局，滚动本身也无意义），补成 no-op。
   *
   * 不补的代价：键盘导航一按就抛 TypeError，而列表切换的副作用已经发生，
   * 测试会以「看起来只错了一半」的方式失败 —— 和 pointer capture 同一个坑。 */
  if (typeof el.scrollIntoView !== 'function') {
    el.scrollIntoView = function () {}
  }

  // Tauri 的 IPC 在测试里不存在。默认给一个会抛错的 stub，
  // 让「忘了 mock 却意外调用了后端」的测试立刻失败，而不是静默拿到 undefined。
  const g = globalThis as unknown as { __TAURI_INTERNALS__?: unknown }
  if (!g.__TAURI_INTERNALS__) {
    g.__TAURI_INTERNALS__ = {
      invoke: () => {
        throw new Error('测试里调用了未 mock 的 Tauri 命令')
      },
    }
  }
}
