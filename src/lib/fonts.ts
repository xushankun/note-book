/**
 * 字体栈：设置里存的是标识，这里映射成完整的 CSS font-family。
 *
 * **v0.6.0 起移除了「自导入字体」整条路径**（原 872 行：`fontDetect` 探测、
 * `fontLoader` 注册 FontFace、`fonts.rs` 落盘、设置页的导入/删除/未安装提示）。
 *
 * 理由记在这里，免得下次又有人觉得"加个字体导入不费事"：
 *
 *  1. **它让产品往错误的方向长**。红线 5 是「不改设置也能用完」，而字体的整套
 *     设计（探测本机缺哪个 → 提示去下载 → 导入文件 → 50MB 校验 → 未加载标记）
 *     都在要求用户先配置。一个记事本为什么要求用户装字体？
 *  2. **成本与差异化功能相当，但价值不对等**。那 872 行源码 + 68 条测试，
 *     和贴纸窗（961 行，产品的真正卖点）是一个量级。
 *  3. **唯一真实用户从未用过**：`fontFamily = system`，字体目录都不存在。
 *
 * 保留的部分成本几乎为零：预设就是几个 CSS 值，浏览器找不到时静默回退到
 * 系统字体。**不探测、不提示、不要求安装** —— 选错了也只是"看起来没变化"，
 * 不会报错，也不会挡住记事。
 */

export const FONT_STACKS: Record<string, string> = {
  /** 系统默认。Windows 上是 Segoe UI + 微软雅黑，与系统 UI 完全一致 */
  system:
    "system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei', 'PingFang SC', sans-serif",

  /** 微软雅黑。Windows 自带，字形比系统默认更"实"，适合长时间阅读 */
  yahei:
    "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif",

  /** 思源黑体 / Noto Sans SC。开源免费，需自行安装；未装则回退系统字体 */
  source:
    "'Source Han Sans SC', 'Noto Sans SC', 'Source Han Sans CN', 'Microsoft YaHei', system-ui, sans-serif",

  /** 霞鹜文楷。手写感强，适合随笔；未装则回退系统字体 */
  kaiti:
    "'LXGW WenKai', 'LXGW WenKai Screen', 'KaiTi', 'STKaiti', 'Microsoft YaHei', serif",

  /** 等线。Win10/11 自带，比雅黑细一档，行距显松 */
  dengxian:
    "'DengXian', 'Microsoft YaHei', system-ui, sans-serif",
}

/**
 * 设置面板里展示的名字与说明。顺序即展示顺序。
 *
 * `hint` 只写**字体本身的特征**，不写安装状态：写死成「需自行安装」的话，
 * 用户装完之后这句话就成了假消息。而既然不再探测，就不该在界面上对
 * "本机有没有装"下任何结论 —— 说了也验不了。
 */
export const FONT_OPTIONS: Array<{ v: string; label: string; hint: string }> = [
  { v: 'system', label: '系统默认', hint: '与 Windows 界面一致' },
  { v: 'yahei', label: '微软雅黑', hint: '自带 · 字形饱满' },
  { v: 'dengxian', label: '等线', hint: '自带 · 笔画偏细' },
  { v: 'source', label: '思源黑体', hint: '开源 · 字形均匀' },
  { v: 'kaiti', label: '霞鹜文楷', hint: '开源 · 手写感' },
]

/** 等宽字体栈。快捷键标签、路径、代码用，不跟用户设置走。 */
export const FONT_MONO =
  "ui-monospace, 'Cascadia Code', 'Cascadia Mono', Consolas, 'Courier New', monospace"

/**
 * 把字体标识翻译成可直接写进 CSS 的 font-family 值。
 *
 * 这是**唯一**该用来取字体栈的出口：未知标识一律回退系统栈，
 * 不抛错、不空串 —— 一个认不出的字体名不该让界面变成默认 serif。
 */
export function fontStackFor(family: string | undefined): string {
  return FONT_STACKS[family ?? 'system'] ?? FONT_STACKS['system']!
}
