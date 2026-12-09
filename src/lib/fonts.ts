/** 字体栈。设置里存的是标识，这里映射成完整 CSS font-family。
 *
 *  **预设为什么只是字体栈**：
 *  它们引用的是用户机器上**可能已经装着**的字体。没装时浏览器静默回退
 *  到系统字体 ——不报错、不提示，看起来就是"设置没生效"。所以从 v0.3.2
 *  起补了「自导入」这条路径（见下方 `custom:` 前缀与 lib/fontLoader.ts）：
 *  用户把自己的字体文件交进来，注册成真正的 `FontFace`，
 *  这时"选的字体确实在用"才有保证。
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

/* ---------- 自导入字体 ---------- */

/** 自导入字体在 `FontFamily` 里的前缀。
 *
 *  用一个可辨识的前缀而不是裸 id：`system` 之类预设名和字体 id 混在
 *  同一个字段里，光靠"不在 FONT_STACKS 里"来判断是否自定义太脆 ——
 *  预设增删一次就可能把某个 id 误判成预设。
 */
export const CUSTOM_PREFIX = 'custom:'

export function isCustomFont(f: string | undefined | null): boolean {
  return !!f && f.startsWith(CUSTOM_PREFIX)
}

export function customFontId(f: string): string {
  return f.slice(CUSTOM_PREFIX.length)
}

export function customFontValue(id: string): string {
  return `${CUSTOM_PREFIX}${id}`
}

/** 注册到 document.fonts 时用的 family 名。
 *
 *  加前缀是为了不和用户已装的同名系统字体打架：`FontFace` 注册的名字
 *  若与系统字体同名，浏览器行为是"两者都能匹配"，最终用哪个不确定 ——
 *  表现为"同一个设置，有时生效有时不生效"。
 */
export function customFamilyName(id: string): string {
  return `nb-custom-${id}`
}

/** 把字体标识翻译成可直接写进 CSS 的 font-family 值。
 *
 *  这是**唯一**应该用来取字体栈的出口：`FONT_STACKS[family]` 只认预设，
 *  自导入的字体会拿到 undefined 然后静默回退系统字体 —— 那正是
 *  「导入成功但看起来没变」的成因。
 */
export function fontStackFor(family: string | undefined): string {
  if (isCustomFont(family)) {
    // 自导入字体后面仍挂系统栈兜底：字体文件只覆盖它包含的字形，
    // 缺字时浏览器按栈往后找，不会出现豆腐块。
    return `'${customFamilyName(customFontId(family!))}', ${FONT_STACKS['system']}`
  }
  return FONT_STACKS[family ?? 'system'] ?? FONT_STACKS['system']!
}

/** 后端扩展名 → FontFace 的 format 提示。
 *
 *  format 只是给浏览器的**优化提示**，写错不会导致失败（浏览器会自己嗅探），
 *  但写对能让它在解码前就跳过不支持的源。
 */
export function formatHint(ext: string): string {
  const m: Record<string, string> = {
    woff2: 'woff2',
    woff: 'woff',
    ttf: 'truetype',
    otf: 'opentype',
    // .ttc 是字体集合，CSS 层面仍按 truetype 处理（字体名决定取哪一款）
    ttc: 'truetype',
  }
  return m[ext.toLowerCase()] ?? 'truetype'
}
