/** 字体栈。设置里存的是标识，这里映射成完整 CSS font-family。
 *
 *  **预设为什么只是字体栈**：
 *  它们引用的是用户机器上**可能已经装着**的字体。没装时浏览器静默回退
 *  到系统字体 ——不报错、不提示，看起来就是"设置没生效"。所以从 v0.3.2
 *  起补了「自导入」这条路径（见下方 `custom:` 前缀与 lib/fontLoader.ts）：
 *  用户把自己的字体文件交进来，注册成真正的 `FontFace`，
 *  这时"选的字体确实在用"才有保证。
 *
 *  从 v0.3.3 起再加一层：预设里那些 Windows 不预装的（思源黑体、霞鹜文楷），
 *  设置页会真的探测本机有没有，没有就当场说「已回退到系统字体」并给出装法，
 *  而不是只在下拉里写一句「需自行安装」等用户自己去发现没生效。
 *
 *  **每个栈都留了兜底**：
 *  用户没装前面那个，浏览器往后找，最终落到系统 UI 字体。
 *  兜底本身照旧保留 —— 提提示是为了让用户知情，不是为了让他没法记事。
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

/** 设置面板里展示的名字与说明。顺序即展示顺序。
 *
 *  `optional` 标记「不保证本机有」的那几档：Windows 不预装思源黑体与霞鹜文楷，
 *  选中它们时浏览器会静默回退。有这个标记，设置页才能去探测安装状态、
 *  并在真的回退时把话说清楚（见 lib/fontDetect.ts）。
 *  雅黑/等线/系统默认是 Windows 自带的，不需要探测 —— 探了也只是白花时间，
 *  而且万一探错（画布测量在极老环境下拿不到上下文）会误报一个不存在的问题。
 *
 *  `hint` 只写**字体本身的特征**，不写安装状态。状态由探测结果追加
 *  （见 SettingsDrawer 里的 tail 计算）：写死成「需自行安装」的话，
 *  用户装完之后这句话就成了假消息。
 *  这也顺带避免了一个显示问题：hint 为空时内置的「思源黑体」与
 *  已导入同名字体在下拉里完全无法区分。
 */
export const FONT_OPTIONS: Array<{
  v: string
  label: string
  hint: string
  optional?: boolean
}> = [
  { v: 'system', label: '系统默认', hint: '与 Windows 界面一致' },
  { v: 'yahei', label: '微软雅黑', hint: '自带 · 字形饱满' },
  { v: 'dengxian', label: '等线', hint: '自带 · 笔画偏细' },
  { v: 'source', label: '思源黑体', hint: '开源 · 字形均匀', optional: true },
  { v: 'kaiti', label: '霞鹜文楷', hint: '开源 · 手写感', optional: true },
]

/** CSS 的通用族名。它们永远「可用」，不算某一款具体字体。 */
const GENERIC_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-monospace',
  // -apple-system 是 macOS 的别名，在 Windows 上不解析成任何具体字体。
  // 当成通用族处理，免得探测时把它报成"本机已装"。
  '-apple-system',
])

/** 把 CSS font-family 栈拆成族名列表：去引号、去空项、**丢掉通用族**。
 *
 *  为什么必须丢通用族：判断「本机实际用哪一款渲染」是从头找第一个能用的。
 *  栈尾的 `sans-serif` 永远能用，留着它只会让查找永远在最后一项命中，
 *  测不出前面几款是否真的回退了。
 */
export function familiesOf(stack: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote = ''

  const flush = () => {
    const name = buf.trim()
    buf = ''
    if (!name) return
    if (GENERIC_FAMILIES.has(name.toLowerCase())) return
    out.push(name)
  }

  for (const ch of stack) {
    if (quote) {
      if (ch === quote) quote = ''
      else buf += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ',') {
      flush()
    } else {
      buf += ch
    }
  }
  flush()
  return out
}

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
