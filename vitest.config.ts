import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'text'],
      /* 只统计「纯逻辑层」。
       *
       * 不含 useStore.ts 的 hook 主体：那部分由 useEffect / useCallback 组成，
       * 必须在 React 渲染环境里才能执行，属于 e2e 的职责。硬塞进单元测试
       * 会让覆盖率数字好看，但测的是 mock 之间的调用顺序，不是真实行为。
       *
       * 不含 api.ts：它只是 invoke 的名字映射，测它等于测字符串。
       */
      include: [
        'src/lib/text.ts',
        'src/lib/remind.ts',
        'src/lib/autosave.ts',
        'src/lib/remindQuick.ts',
        'src/lib/sublabel.ts',
      ],
      thresholds: {
        statements: 100,
        branches: 95,
        functions: 100,
        lines: 100,
      },
    },
  },
})
