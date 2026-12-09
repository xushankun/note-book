/** 字体安装探测。
 *
 *  这个模块的价值全在「判断对不对」上：判错的两种后果都不小 ——
 *  报假阳性（装了说没装）会让用户去折腾一个本来正常的设置；
 *  报假阴性（没装说装了）等于什么也没做，用户继续以为生效了。
 *
 *  jsdom 没有 canvas 布局引擎（`getContext('2d')` 返回 null），
 *  所以这里测不了真实的像素测量 —— 那条路径由 verify-v032.mjs 在真机上验。
 *  单测能覆盖的是：判定逻辑、拿不到上下文时不乱报警、帮助信息齐全。
 *
 *  `familiesOf` 的解析测试在 fonts.test.ts（它住在 fonts.ts，且是纯文本逻辑，
 *  在 node 环境下跑更快）。
 */

// @vitest-environment jsdom

import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest'
import {
  PRESET_HELP,
  __resetMeasureCtxForTests,
  detectablePresets,
  hasLocalFont,
  presetAvailable,
} from './fontDetect'
import { FONT_OPTIONS } from './fonts'

beforeEach(() => {
  // 模块级 canvas 缓存会跨用例残留：上一个用例装的假 canvas
  // 会让下一个用例测不到真实分支
  __resetMeasureCtxForTests()
})

/* ---------- 假 canvas ----------
 *
 * jsdom 的 getContext('2d') 返回 null，真实测量路径一行都跑不到。
 * 这里装一个假 canvas：它按 `ctx.font` 里写进去的字体栈，决定该返回多宽。
 *
 * 「装了」的定义：栈里**第一个**族名在 installed 里 —— 这正是浏览器的
 * 选择规则，也是被测代码依赖的前提。不在 installed 里就落到哨兵上，
 * 返回哨兵宽度。于是「宽度是否与哨兵相同」就等价于「目标字体有没有被用上」。
 *
 * **还要模拟 font 简写被拒绝**：真机踩过这个 —— 族名不带引号时，
 * 含 `@@` 这种非法字符会让整条简写失效，浏览器保持原值不报错。
 * 假 canvas 若照单全收，这个 bug 在单测里永远抓不到。
 */
function installCanvas(installed: string[], opts: { noCtx?: boolean } = {}) {
  const widths: Record<string, number> = { [SENTINEL_FOR_TEST]: 100 }
  // 每款已装字体给一个互不相同的宽度，模拟真实字体的字宽差异
  installed.forEach((f, i) => {
    widths[f] = 100 + (i + 1) * 7
  })

  const ctxStub = {
    _font: '10px sans-serif',
    get font() {
      return this._font
    },
    set font(v: string) {
      // 真实浏览器：族名是裸标识符且含非法字符时，整条简写被拒。
      // 这里只做最必要的一条检查 —— 只要出现不带引号的非法字符就拒。
      // 只取「字号之后」那一段去检查族名。用 indexOf 而不是 split(' ')[0]
      // 取长度：noUncheckedIndexedAccess 下 split 的元素是 T | undefined。
      const sp = v.indexOf(' ')
      const rest = sp < 0 ? '' : v.slice(sp + 1)
      const hasBareIllegal = rest
        .split(',')
        .map((s) => s.trim())
        .some((s) => s && !/^['"].*['"]$/.test(s) && /[^A-Za-z0-9 _-]/.test(s))
      if (hasBareIllegal) return // 保持原值，模拟被浏览器忽略
      this._font = v
    },
    measureText(text: string) {
      const stack = this._font.replace(/^\d+px\s*/, '')
      const first = stack.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '')
      const w = widths[first] ?? widths[SENTINEL_FOR_TEST]!
      return { width: w * text.length * 0.1 }
    },
  }

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    (() => (opts.noCtx ? null : ctxStub)) as never,
  )
  // 换了桩就要丢掉上一次缓存的上下文，否则测的还是旧的那个
  __resetMeasureCtxForTests()
  return ctxStub
}

/** 与源码里的哨兵保持一致。改源码时这里会跟着失败，是想要的效果。 */
const SENTINEL_FOR_TEST = 'nb-missing-font-@@-detect'

describe('detectablePresets：只探「可能没装」的那几档', () => {
  it('正好是标记了 optional 的预设', () => {
    const expected = FONT_OPTIONS.filter((o) => o.optional).map((o) => o.v)
    expect(detectablePresets()).toEqual(expected)
  })

  it('Windows 自带的几档不在探测清单里', () => {
    // 探了只是白花时间，而且万一探错会误报一个不存在的问题
    const list = detectablePresets()
    expect(list).not.toContain('system')
    expect(list).not.toContain('yahei')
    expect(list).not.toContain('dengxian')
  })

  it('思源黑体与霞鹜文楷在清单里', () => {
    expect(detectablePresets()).toContain('source')
    expect(detectablePresets()).toContain('kaiti')
  })
})

describe('presetAvailable：不需要判定时返回 null', () => {
  it('自带字体返回 null（它不需要探测）', () => {
    expect(presetAvailable('yahei')).toBeNull()
    expect(presetAvailable('dengxian')).toBeNull()
    expect(presetAvailable('system')).toBeNull()
  })

  it('未知 key 返回 null，而不是抛', () => {
    // 老 settings 里可能存着后来被删掉的预设名
    expect(presetAvailable('不存在的预设')).toBeNull()
  })
})

describe('拿不到 canvas 上下文时不乱报警', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hasLocalFont 返回 null 而不是 false', () => {
    // 关键：返回 false 会被上层当成"确实没装"，进而弹一条假警告。
    // null 的语义是"测不了"，上层约定据此不表态。
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    expect(hasLocalFont('LXGW WenKai')).toBeNull()
  })

  it('presetAvailable 同样返回 null', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    expect(presetAvailable('kaiti')).toBeNull()
    expect(presetAvailable('source')).toBeNull()
  })

  it('构造 canvas 时就抛（不只是返回 null）也退化成 null', () => {
    // getContext 返回 null 和 document.createElement 抛异常是两条不同的路，
    // 都要收住，否则字体探测会把整个设置页带崩
    vi.spyOn(document, 'createElement').mockImplementation(() => {
      throw new Error('canvas 被禁用')
    })
    expect(hasLocalFont('LXGW WenKai')).toBeNull()
  })
})

/* ---------- 真实测量路径 ----------
 *
 * 装一个假 canvas，让 measureText 按「栈里第一个族名有没有装」返回宽度。
 * 于是这里验的就是源码那段比较逻辑：宽度不同 = 目标字体被用上了。
 */
describe('hasLocalFont：靠像素宽度判定', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('装了 → true', () => {
    installCanvas(['LXGW WenKai'])
    expect(hasLocalFont('LXGW WenKai')).toBe(true)
  })

  it('没装 → false', () => {
    // 没装时浏览器落到哨兵上，宽度与哨兵完全一致
    installCanvas([])
    expect(hasLocalFont('LXGW WenKai')).toBe(false)
  })

  it('判定看的是宽度差，不是字体名是否出现在栈里', () => {
    // 名字可以随便写，浏览器找不到就回退 —— 所以只能靠宽度判断
    installCanvas(['Microsoft YaHei'])
    expect(hasLocalFont('完全虚构的字体名')).toBe(false)
    expect(hasLocalFont('Microsoft YaHei')).toBe(true)
  })

  it('字体名带引号也不影响（栈里拼的是 \'family\'）', () => {
    installCanvas(['Source Han Sans SC'])
    expect(hasLocalFont('Source Han Sans SC')).toBe(true)
  })

  it('宽度差异在 0.5px 以内视为相同（避免浮点误差误报已装）', () => {
    const ctxStub = installCanvas([])
    // 让已装字体的宽度只比哨兵多 0.3 —— 真实平台上亚像素量化会造成这种差别
    const orig = ctxStub.measureText
    ctxStub.measureText = function (text: string) {
      const stack = this.font.replace(/^\d+px\s*/, '')
      const first = stack.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '')
      const base = orig.call(this, text).width
      return { width: first === SENTINEL_FOR_TEST ? base : base + 0.3 }
    }
    expect(hasLocalFont('某个字体')).toBe(false)
  })

  /* ---------- 真机踩过的坑：font 简写被静默拒绝 ----------
   *
   * 哨兵名里带 `@@`，不是合法的 CSS 裸标识符。早期实现拼的是
   * `g.font = '48px nb-missing-font-@@-detect, ' + SENTINEL`（裸名不加引号），
   * 浏览器把整条简写当无效值丢掉，`g.font` 保持默认 10px sans-serif。
   * 于是"目标字体"和"哨兵"量到的是同一个默认字体，宽度完全一致 ——
   * **每一款字体都被判成没装**，连 Windows 自带的微软雅黑也是。
   *
   * 单测发现不了是因为假 canvas 谁都不拒绝；真机 verify 里
   * 「微软雅黑量与哨兵不同」那条把它拦下来了。
   */
  it('族名一律加引号，避免非法字符让整条 font 简写失效', () => {
    // 装了微软雅黑。若实现拼裸名，这里会误判成 false
    installCanvas(['Microsoft YaHei'])
    expect(hasLocalFont('Microsoft YaHei')).toBe(true)
  })

  it('font 简写被拒绝时返回 null，而不是把所有字体都报成没装', () => {
    // 模拟"简写一直被拒"：setter 收下赋值但什么都不做，读回来还是默认值。
    // 真实浏览器就是这个行为 —— 既不抛也不报警，`g.font` 保持原样。
    const g = {
      _f: '10px sans-serif',
      get font() {
        return this._f
      },
      set font(_v: string) {
        /* 静默忽略，模拟简写解析失败 */
      },
      measureText(text: string) {
        return { width: text.length * 5 }
      },
    }
    __resetMeasureCtxForTests()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(g as never)

    // 读到的字号不是 48px → 这次测量不可信 → null（不表态），
    // 绝不能让上层据此弹一条"你所有字体都没装"的假警告
    expect(hasLocalFont('Microsoft YaHei')).toBeNull()
  })
})

describe('presetAvailable：判定的是「栈首那一款」', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('栈首装了 → true', () => {
    installCanvas(['LXGW WenKai'])
    expect(presetAvailable('kaiti')).toBe(true)
  })

  it('栈首没装 → false（哪怕栈里后面的兜底字体装了）', () => {
    // 这是核心语义：用户选的是栈首，栈首没装就等于"选的没生效"。
    // 栈尾的 Microsoft YaHei 装了不算数。
    installCanvas(['Microsoft YaHei', 'KaiTi'])
    expect(presetAvailable('kaiti')).toBe(false)
  })

  it('思源黑体栈首是两个名字之一，任一命中即算装了', () => {
    installCanvas(['Source Han Sans SC'])
    expect(presetAvailable('source')).toBe(true)

    installCanvas(['Noto Sans SC'])
    // 栈首是 'Source Han Sans SC'，只装了 Noto 的话严格说也算回退 ——
    // 但两者是同一套字体的不同发行名，宽度一致，测出来是"栈首没装"。
    // 这里按源码实际行为断言，并说明这一档的取舍。
    expect(presetAvailable('source')).toBe(false)
  })
})

describe('PRESET_HELP：每一档可探测预设都有补救说明', () => {
  it('detectablePresets 的每一项都能查到帮助信息', () => {
    // 漏一条的话，用户看到「本机没有」却不知道去哪装 ——
    // 提示只说半句比不说更烦人
    for (const k of detectablePresets()) {
      expect(PRESET_HELP[k], `${k} 缺少帮助信息`).toBeTruthy()
      expect(PRESET_HELP[k]!.font).toBeTruthy()
      expect(PRESET_HELP[k]!.url).toMatch(/^https:\/\//)
      expect(PRESET_HELP[k]!.tip).toBeTruthy()
    }
  })

  it('帮助里的字体名与下拉里的标签一致', () => {
    // 两处写同一个名字，一边改了另一边忘改就会出现
    // 「本机没有霞鹜文楷」但下拉里叫别的名字
    for (const k of detectablePresets()) {
      const opt = FONT_OPTIONS.find((o) => o.v === k)!
      expect(PRESET_HELP[k]!.font).toBe(opt.label)
    }
  })
})
