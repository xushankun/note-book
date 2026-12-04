/** 测试环境补丁。只有 jsdom 环境才需要，node 环境跑这里会直接报错，
 *  所以下面每一项都先判断是否存在。
 *
 *  为什么需要这些：
 *  - jsdom 没有 matchMedia，而 useStore 的主题逻辑第一句就调它
 *  - ResizeObserver 在 jsdom 里不存在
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
