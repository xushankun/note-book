/** 字体栈。设置里存的是标识，这里映射成完整 CSS font-family。
 *
 *  **为什么只给预设、不给自由输入**：
 *  用户填的字体名如果本机没装，浏览器会静默回退到默认字体 ——
 *  不报错、不提示，看起来就是"设置没生效"。一个便笺工具不值得为
 *  "能填任意字体名"付出这个困惑成本。5 个预设覆盖了中文正文的常见需求。
 *
 *  **每个栈都留了兜底**：
 *  用户没装前面那个，浏览器往后找，最终落到系统 UI 字体。
 *  所以在没装「霞鹜文楷」的机器上选它，结果就是系统字体 —— 可读，
 *  只是没变化。比弹一个"字体未安装"的提示更省事。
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

/** 设置面板里展示的名字与说明。顺序即展示顺序。 */
export const FONT_OPTIONS: Array<{ v: string; label: string; hint: string }> = [
  { v: 'system', label: '系统默认', hint: '与 Windows 界面一致' },
  { v: 'yahei', label: '微软雅黑', hint: '自带 · 字形饱满' },
  { v: 'dengxian', label: '等线', hint: '自带 · 笔画偏细' },
  { v: 'source', label: '思源黑体', hint: '需自行安装' },
  { v: 'kaiti', label: '霞鹜文楷', hint: '需自行安装 · 手写感' },
]

/** 等宽字体栈。快捷键标签、路径、代码用，不跟用户设置走。 */
export const FONT_MONO =
  "ui-monospace, 'Cascadia Code', 'Cascadia Mono', Consolas, 'Courier New', monospace"
