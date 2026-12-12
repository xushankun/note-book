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
       *  2. 其余（hooks / 组件 / App）只统计、不卡门槛。它们真正跑起来依赖
       *     WebView2 的真实 IPC、定时器和窗口事件，完整覆盖归 e2e
       *     （.shots/e2e.mjs 68 条、verify-v032.mjs 52 条、probe-sticker.mjs 30 条）。单测这边只覆盖「不依赖后端也能验证
       *     的交互」，硬凑到 100% 只会变成测 mock 的调用顺序，反而给假信心。
       *
       * 必须把 App.tsx 也列进来，否则「全 src 覆盖率」是假的 —— 那 754 行
       * 正是快捷键分发、撤销、托盘事件、拖放导入的主要逻辑，漏掉它会让
       * 数字虚高十几个点。
       *
       * 同理 lib 下每个文件都要列全：version.ts 长期只测不统计，等于用
       * 一个不参与分母的测试撑「lib 层 100%」的门面。fonts.ts 是纯常量，
       * 列进来成本为零，但能防住以后往里加逻辑却忘了配测试。
       *
       * api.ts 也是同一个毛病（2026-12-08 补，第六次）：它有 58 个命令封装、
       * 244 行，一直不在分母里，于是「lib 层 100%」是在**没有它**的情况下
       * 算出来的。补上 api.test.ts 后它才真正进入统计 —— 那份测试钉死的是
       * 「命令名与参数键是否和后端对得上」，属于跨语言契约，不是凑数。
       *
       * 排除 types.ts 与 main.tsx：前者是纯类型声明（没有可执行语句），
       * 后者只有三行挂载代码。把它们算进分母没有信息量。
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
        'src/lib/version.ts',
        'src/lib/fonts.ts',
        /* 字体安装探测。逻辑短但判定条件刁（栈解析 / 通用族剔除 /
         * 拿不到 canvas 时返回 null 而不是 false），判错会直接给用户
         * 一条假警告，所以按 lib 层的口径卡 100%。
         * 真实的像素测量路径 jsdom 测不了，由 .shots/verify-v032.mjs
         * 在 WebView2 里验。 */
        'src/lib/fontDetect.ts',
        'src/lib/fontLoader.ts',
        'src/lib/api.ts',
        /* 贴纸窗 label 的编解码。与 Rust 侧 window_policy 一一对应，
         * 编错会让贴纸去查一条不存在的便笺（表现为整窗空白），
         * 所以按 lib 层口径卡满。 */
        'src/lib/stickerLabel.ts',
        /* 跨窗口外观换算。两个窗口必须对「system 折算成什么」给出同一答案，
         * 判错的表现是「浅色用户贴出来是深色块」——只发生在另一个 document 上，
         * 主窗的测试永远看不出来，所以按 lib 层口径卡满。 */
        'src/lib/appearance.ts',
        /* 变高列表的几何：前缀和 / 可视窗口 / 插入点反查。
         * 纯函数，拖动命中与虚拟滚动共用一份，算错会让落点越拖越偏，
         * 所以按 lib 层口径卡满。 */
        'src/lib/listWindow.ts',
        /* M-06「找回成功」的判定器（30 秒窗口 / 结果集归属 / 一次只算一次）。
         * 三条规则写错任何一条，指标会失真但**不会报错** —— 只能靠单测钉。
         * 特别注意：不列进来就等于它在「lib 层 100%」的分母之外，
         * 这种"看起来达标"的口径正是这份配置注释里记过好几遍的老毛病。 */
        'src/lib/recall.ts',
        /* 统计文案的六个分支（找回率有/无、周留存三态、活跃天数为 0）。
         * 写错了只显示一句误导的话，不报错。 */
        'src/lib/usageText.ts',
        'src/hooks/**/*.ts',
        'src/components/**/*.tsx',
        'src/App.tsx',
      ],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/test-setup.ts',
        'src/main.tsx',
        'src/types.ts',
      ],
      thresholds: {
        'src/lib/text.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/remind.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/autosave.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/remindQuick.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/sublabel.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/version.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/fonts.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        /* 字体探测。判错会直接给用户一条假警告（"你装的字体没装"），
         * 所以按 lib 层的口径卡满 —— 包括那条"拿不到 canvas 上下文
         * 就返回 null"的兜底分支，它已经用 mock 测过。 */
        'src/lib/fontDetect.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        /* 字体加载器。分支多（空数据 / 解码失败 / 重入 / 已注册），
         * 正是那种"看起来都跑过了、其实关键分支没测"的地方。
         * 尤其重入那条：没有它测着，重复读文件的问题会一直潜伏。 */
        'src/lib/fontLoader.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/api.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        'src/lib/stickerLabel.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        'src/lib/appearance.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        'src/lib/listWindow.ts': { statements: 100, branches: 95, functions: 100, lines: 100 },
        /* 这两条是 v0.5.0 新增的统计逻辑，同样按 lib 层口径卡满 ——
         * 它们算的是「产品有没有用」的指标，错了不会崩，只会给出一份假结论。 */
        'src/lib/recall.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        'src/lib/usageText.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  },
})
