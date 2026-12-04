import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    /* 两种环境混跑：
     *  - 纯逻辑测试（src/lib、storeReducer）默认用 node，快且不需要 DOM
     *  - 组件/hook 测试在文件顶部写一行 `// @vitest-environment jsdom` 覆盖，
     *    比拆两份 config 省事，也不会让纯逻辑测试被 jsdom 拖慢。
     */
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'text'],
      /* 统计口径分两层：
       *
       *  1. 纯逻辑层（lib）必须 100%，用 glob 阈值硬卡 —— 改一行就得配测试。
       *  2. hooks 与组件只统计、不卡门槛。它们真正跑起来依赖 WebView2 的真实 IPC、
       *     定时器和窗口事件，完整覆盖归 e2e（.shots/e2e.mjs，32 条断言）。
       *     单测这边只覆盖「不依赖后端也能验证的交互」，硬凑到 100% 只会变成
       *     测 mock 的调用顺序，反而给假信心。
       *
       * 注意 vitest 的行为：glob 阈值匹配到的文件仍会计入全局阈值。所以
       * 不能「全局 100 + 组件也 include」——那样 CI 必挂。这里只给 lib 设
       * glob 阈值，顶层不设，各组互相独立。
       */
      include: [
        'src/lib/text.ts',
        'src/lib/remind.ts',
        'src/lib/autosave.ts',
        'src/lib/remindQuick.ts',
        'src/lib/sublabel.ts',
        'src/hooks/**/*.ts',
        'src/components/**/*.tsx',
      ],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/test-setup.ts'],
      thresholds: {
        'src/lib/text.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/remind.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/autosave.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/remindQuick.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/sublabel.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
      },
    },
  },
})
