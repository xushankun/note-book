/** 字体标识 → CSS font-family 的翻译层。
 *
 *  这里最容易出的错是**静默回退**：自导入字体没被正确翻译时，
 *  浏览器不报错，直接用系统字体 —— 界面看起来就是「设置没生效」。
 *  所以断言要精确到"栈里第一个是不是那个 family"，而不是只检查非空。
 */

import { describe, expect, it } from 'vitest'
import {
  CUSTOM_PREFIX,
  FONT_STACKS,
  customFamilyName,
  customFontId,
  customFontValue,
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
