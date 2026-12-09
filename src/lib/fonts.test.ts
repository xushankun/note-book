/** 字体标识 → CSS font-family 的翻译层。
 *
 *  这里最容易出的错是**静默回退**：自导入字体没被正确翻译时，
 *  浏览器不报错，直接用系统字体 —— 界面看起来就是「设置没生效」。
 *  所以断言要精确到"栈里第一个是不是那个 family"，而不是只检查非空。
 */

import { describe, expect, it } from 'vitest'
import {
  CUSTOM_PREFIX,
  FONT_OPTIONS,
  FONT_STACKS,
  customFamilyName,
  customFontId,
  customFontValue,
  familiesOf,
  fontStackFor,
  formatHint,
  isCustomFont,
} from './fonts'

describe('自导入字体的标识约定', () => {
  it('前缀拼装与拆解互逆', () => {
    expect(customFontValue('f123')).toBe('custom:f123')
    expect(customFontId(customFontValue('f123'))).toBe('f123')
  })

  it('能认出自导入字体，认不出预设', () => {
    expect(isCustomFont('custom:f1')).toBe(true)
    for (const k of Object.keys(FONT_STACKS)) {
      expect(isCustomFont(k)).toBe(false)
    }
  })

  it('空值与 undefined 不算自导入', () => {
    // 老 settings 里没有这个字段时会是 undefined，不能当成自定义字体
    expect(isCustomFont(undefined)).toBe(false)
    expect(isCustomFont(null)).toBe(false)
    expect(isCustomFont('')).toBe(false)
  })

  it('前缀常量与实现一致（防止一边改了另一边没改）', () => {
    expect(CUSTOM_PREFIX).toBe('custom:')
  })
})

describe('fontStackFor', () => {
  it('预设映射到对应的栈', () => {
    expect(fontStackFor('yahei')).toBe(FONT_STACKS['yahei'])
    expect(fontStackFor('kaiti')).toBe(FONT_STACKS['kaiti'])
  })

  it('自导入字体排在栈首，并以系统字体兜底', () => {
    const stack = fontStackFor('custom:f42')
    // 必须是第一项：排后面就永远轮不到它
    expect(stack.startsWith(`'${customFamilyName('f42')}'`)).toBe(true)
    // 缺字时要能落到系统字体，不能出现豆腐块
    expect(stack).toContain(FONT_STACKS['system']!)
  })

  it('未知标识退回系统字体，而不是返回 undefined', () => {
    // 直接查 FONT_STACKS 会得到 undefined，写进 CSS 就是无效声明，
    // 表现为"字体设置完全不起作用"。
    expect(fontStackFor('不存在的字体')).toBe(FONT_STACKS['system'])
    expect(fontStackFor(undefined)).toBe(FONT_STACKS['system'])
    expect(fontStackFor('')).toBe(FONT_STACKS['system'])
  })

  it('注册用的 family 名带前缀，避免与系统同名字体冲突', () => {
    // 不加前缀的话，用户装了同名系统字体时浏览器可能用错那个，
    // 表现成"有时生效有时不生效"。
    expect(customFamilyName('f1')).toBe('nb-custom-f1')
    expect(customFamilyName('f1')).not.toBe('f1')
  })
})

describe('formatHint', () => {
  it('各扩展名映射到 CSS format 关键字', () => {
    expect(formatHint('woff2')).toBe('woff2')
    expect(formatHint('woff')).toBe('woff')
    expect(formatHint('ttf')).toBe('truetype')
    expect(formatHint('otf')).toBe('opentype')
  })

  it('大小写不敏感（后端存的是小写，但不该依赖这点）', () => {
    expect(formatHint('TTF')).toBe('truetype')
    expect(formatHint('Woff2')).toBe('woff2')
  })

  it('.ttc 字体集合按 truetype 处理', () => {
    expect(formatHint('ttc')).toBe('truetype')
  })

  it('未知扩展名兜底成 truetype，而不是空串', () => {
    // 空串会拼出 format('') 这种非法语法，整个 src 描述失效
    expect(formatHint('xyz')).toBe('truetype')
  })
})

/* ---------- familiesOf ----------
 *
 *  它是「探测本机有没有这个字体」的前半步：探测要逐个族名去测，
 *  而栈是带引号、逗号、通用族的 CSS 字符串。
 *  这里最容易错的是**没丢掉通用族** —— 留着 sans-serif 的话，
 *  「从前往后找第一个可用字体」永远在最后命中，测不出回退。
 */

describe('familiesOf：把 CSS 字体栈拆成族名', () => {
  it('拆开带引号的字体名', () => {
    expect(familiesOf("'Source Han Sans SC', 'Noto Sans SC', 'Microsoft YaHei'")).toEqual([
      'Source Han Sans SC',
      'Noto Sans SC',
      'Microsoft YaHei',
    ])
  })

  it('双引号与单引号一视同仁', () => {
    expect(familiesOf('"LXGW WenKai", KaiTi')).toEqual(['LXGW WenKai', 'KaiTi'])
  })

  it('丢掉通用族：它们是兜底项，不代表某一款具体字体', () => {
    const out = familiesOf("'Microsoft YaHei', system-ui, sans-serif")
    expect(out).toEqual(['Microsoft YaHei'])
    expect(out).not.toContain('sans-serif')
    expect(out).not.toContain('system-ui')
  })

  it('-apple-system 也当通用族丢掉', () => {
    // Windows 上它不解析成任何具体字体，若当一个「族」去测，
    // 会得到「本机已装」的错误结论
    expect(familiesOf('system-ui, -apple-system, sans-serif')).toEqual([])
  })

  it('容忍多余空格与空项', () => {
    expect(familiesOf("  'A' ,, 'B'  ,")).toEqual(['A', 'B'])
  })

  it('能拆开真实预设的每一个栈，且不残留引号逗号', () => {
    for (const [k, stack] of Object.entries(FONT_STACKS)) {
      const list = familiesOf(stack)
      expect(list.length, `${k} 至少拆出一项`).toBeGreaterThan(0)
      for (const n of list) {
        expect(n, `${k} 拆出了脏名字 ${n}`).not.toMatch(/['",]/)
      }
    }
  })

  it('空串与纯通用族返回空数组，而不是 [""]', () => {
    // 返回 [""] 的话，探测会拿空名字去测量，结果必然"未安装"——
    // 于是每一档预设都被报成没装
    expect(familiesOf('')).toEqual([])
    expect(familiesOf('sans-serif')).toEqual([])
  })
})

describe('FONT_OPTIONS 的 optional 标记', () => {
  it('只有 Windows 不预装的那几档带 optional', () => {
    const optional = FONT_OPTIONS.filter((o) => o.optional).map((o) => o.v)
    // 这三档是 Windows 自带的，标了就是多余探测
    expect(optional).not.toContain('system')
    expect(optional).not.toContain('yahei')
    expect(optional).not.toContain('dengxian')
    expect(optional.sort()).toEqual(['kaiti', 'source'])
  })

  it('带 optional 的档位在 FONT_STACKS 里都有对应栈', () => {
    // 少了栈，presetAvailable 会拿不到 families，静默返回 null ——
    // 提示永远不出现，等于这个功能没做
    for (const o of FONT_OPTIONS.filter((x) => x.optional)) {
      expect(FONT_STACKS[o.v], `${o.v} 缺少字体栈`).toBeTruthy()
    }
  })
})
