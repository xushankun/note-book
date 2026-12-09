/** 探测本机到底有没有某个字体。
 *
 *  为什么需要：预设字体栈是"从前往后找第一个能用的"。用户选了「霞鹜文楷」
 *  而本机没装，浏览器一声不响地落到栈尾的系统字体上 —— 界面照常可读，
 *  用户看到的是「设置点了没反应」。这条路径上没有任何报错可抓，
 *  只能主动去测。
 *
 *  **怎么测**：同一段文字，用「目标字体」和「一定不存在的哨兵字体」各画一次，
 *  比较像素宽度。若两者一致，说明目标字体那一笔根本没被用上 ——
 *  浏览器把它们都交给了同一个兜底字体。
 *
 *  为什么对照的是哨兵而不是直接比较"和系统字体是否相同"：
 *  有些字体（尤其等宽、或字形极接近系统默认的）宽度可能碰巧与系统字体相同，
 *  拿系统字体当基准会误判成"没装"。哨兵一定不存在，它的渲染结果就是
 *  "兜底字体"的渲染结果 —— 只要目标字体真的被用上，宽度就必然与哨兵不同。
 *
 *  为什么不用 `document.fonts.check()`：它只回答「这段 CSS 对应的字能不能渲染」，
 *  对本地未注册的字体一律返回 true（因为它认为兜底字体就能渲染），
 *  永远测不出"其实回退了"。
 *
 *  为什么不用 `queryLocalFonts()`：需要额外权限，且 WebView2 上行为不稳定。
 */

import { FONT_STACKS, FONT_OPTIONS, familiesOf } from './fonts'

/** 一定不存在的字体名。带一串随机字符，避免与任何真实字体撞名。
 *
 *  **不要加引号**：这里只存裸名字，拼接 font 简写时统一加引号（见 widthOf）。
 */
const SENTINEL = 'nb-missing-font-@@-detect'

/** 测量用的字号。48px 而不是 12px：亚像素差异在小字号下会被抹平。 */
const PROBE_SIZE = 48

/** 用来测量的字符串。
 *
 *  不能用 `'mmmmmmmmmm'` 这种：中文全角字的字宽在所有中文字体里几乎相同，
 *  测不出差异。用中英混排，既覆盖中文也不放过"只装了拉丁字库"的半残字体。
 *  尾部带标点，让字宽差异更容易累积出来。
 */
const PROBE_TEXT = '便笺记事 WWW iii 0123，。'

/** 缓存下来的测量上下文。
 *
 *  **只缓存成功的那一个**。早期版本把失败（null）也缓存了，后果是：
 *  一旦某次拿不到上下文（首帧渲染、画布被临时占用、测试里换了桩），
 *  这个模块就永久认定「测不了」，字体提示再也不会出现 —— 而且没有任何
 *  迹象说明它是被一次瞬时故障卡住的。缓存 null 没有收益（失败路径本来就
 *  不常见，重试一次 canvas 的成本可以忽略），风险却不小。
 */
let ctx: CanvasRenderingContext2D | null = null

/** 取测量用的 2D 上下文。拿不到返回 null，且**不缓存这次失败**。 */
function measureCtx(): CanvasRenderingContext2D | null {
  if (ctx) return ctx
  try {
    const c = document.createElement('canvas')
    ctx = c.getContext('2d')
  } catch {
    // 极端环境下构造 canvas 就抛（禁用 canvas 等）。
    // 返回 null 让调用方退化成"不表态"，而不是把每一款字体都报成未安装。
    return null
  }
  return ctx
}

/** 清空上下文缓存。**只给测试用** —— 模块级缓存会跨用例残留，
 *  上一个用例装的假 canvas 会让下一个用例测不到真实分支。 */
export function __resetMeasureCtxForTests(): void {
  ctx = null
}

/** 按给定的族名列表量一段文字的宽度。
 *
 *  **每个族名都必须加引号**，这一条是真机踩出来的：
 *  哨兵名里带 `@@`，而 CSS font-family 的裸标识符不允许这种字符 ——
 *  不加引号时整条 `font` 简写会被浏览器**静默拒绝**，`g.font` 保持上一次
 *  的值（默认 `10px sans-serif`）。于是「目标字体」和「哨兵」两次测量
 *  其实量的是同一个默认字体，宽度完全一致 —— 结果是把**每一款**字体
 *  都判成「本机没有」，连 Windows 自带的微软雅黑也不例外。
 *
 *  单测里的假 canvas 不会拒绝任何赋值，所以这个坑只有真机跑才会暴露。
 *
 *  @returns `NaN` 表示这次测量不可信（没有上下文，或 font 简写被拒绝）
 */
function widthOf(families: string[]): number {
  const g = measureCtx()
  if (!g) return NaN

  g.font = `${PROBE_SIZE}px ${families.map((f) => `'${f}'`).join(', ')}`

  // 验证简写真的被接受了。font 简写解析失败时浏览器既不抛也不报警，
  // 只是保持原值 —— 用字号当探针：若读到的不是我们要的值，
  // 说明这次赋值没生效，量出来的宽度没有意义，宁可返回 NaN 不表态。
  if (!g.font.startsWith(`${PROBE_SIZE}px`)) return NaN

  return g.measureText(PROBE_TEXT).width
}

/** 这一款字体本机有没有。
 *
 *  @param family 单个字体名（不带引号），比如 `LXGW WenKai`
 *  @returns `null` 表示测不了（拿不到 canvas 上下文），调用方不该据此报警。
 */
export function hasLocalFont(family: string): boolean | null {
  const base = widthOf([SENTINEL])
  // NaN 只可能来自「没有上下文」或「简写被拒绝」，两次 widthOf 用的是
  // 同一个上下文和同样的写法，所以判一次就够。
  if (Number.isNaN(base)) return null
  const withTarget = widthOf([family, SENTINEL])

  // 浮点误差：不同平台的字形量化方式不同，差 0.5px 以内视为相同
  return Math.abs(withTarget - base) > 0.5
}

/** 一档预设在本机是否**真的会生效**。
 *
 *  判定方式是「栈里第一个本机装了的字体是不是栈首那个」——
 *  用户选的是栈首，若栈首没装，实际生效的是后面某一款，
 *  视觉上就不是他选的那个。
 *
 *  @returns `null` 表示这档不需要/无法判定（非可选预设，或探测不可用）。
 */
export function presetAvailable(key: string): boolean | null {
  const opt = FONT_OPTIONS.find((o) => o.v === key)
  if (!opt?.optional) return null // 自带字体，不探测

  // 这里不判 `FONT_STACKS[key]` 是否存在、`families` 是否为空：
  // 两者都是编译期常量，缺一项属于「写代码时漏了」，不是运行期状况。
  // 那种不变量由 fonts.test.ts 的「带 optional 的档位都有对应栈」兜住 ——
  // 放在这里只会多出一条永远走不到、却要算进覆盖率的分支。
  const families = familiesOf(FONT_STACKS[key]!)

  // 栈首是这一档的「主名」，它没装就等于回退了
  return hasLocalFont(families[0]!)
}

/** 会被探测的预设 key（即 `optional` 的那些）。设置页用它在挂载时批量跑一次。 */
export function detectablePresets(): string[] {
  return FONT_OPTIONS.filter((o) => o.optional).map((o) => o.v)
}

/** 给出这一档未安装时的补救说法。
 *
 *  只说「未安装」不够 —— 用户下一步会问「那我装哪个」。下载页写在这里，
 *  比让他自己搜省一步；装完导进来（或装到系统里）都能生效。
 */
export const PRESET_HELP: Record<string, { font: string; url: string; tip: string }> = {
  source: {
    font: '思源黑体',
    url: 'https://github.com/adobe-fonts/source-han-sans/releases',
    tip: '下载后可直接用下面的「导入字体」，不必装进系统',
  },
  kaiti: {
    font: '霞鹜文楷',
    url: 'https://github.com/lxgw/LxgwWenKai/releases',
    tip: '下载后可直接用下面的「导入字体」，不必装进系统',
  },
}

/** 把探测器挂到 window 上，供 CDP（真机核对 / 手动排查）直接调用。
 *
 *  为什么必须挂真实函数，而不是让核对脚本自己抄一遍测量逻辑：
 *  抄过，然后踩了。源码里「族名一律加引号」的修复没有同步到脚本里那份
 *  拷贝，脚本仍把带 `@@` 的哨兵名当裸标识符写进 font 简写，被浏览器
 *  静默丢弃，两次测量都落在默认字体上。结果是在产品代码已经修好之后，
 *  核对脚本继续报「微软雅黑未安装」——验的是一个不存在的问题。
 *
 *  所以核对脚本要调的就是这里。约定与 perf.ts 的 `window.__perf` 一致：
 *  只读、不参与业务判断、失败绝不影响功能。
 *
 *  用 `globalThis` 而不是 `window`：这个模块在单测里也会被 node 环境加载，
 *  `window` 在那儿不存在，就得加一道 `typeof window === 'undefined'` 的
 *  守卫 —— 那个分支在浏览器里永远为假，白占一条覆盖不到的分支额度。
 *  `globalThis` 两边都有，直接挂上即可；node 里多个属性也无害。
 */
function attach(): void {
  ;(globalThis as unknown as { __nbHasLocalFont?: typeof hasLocalFont }).__nbHasLocalFont =
    hasLocalFont
}

attach()
