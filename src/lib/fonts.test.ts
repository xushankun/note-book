/**
 * 字体栈与预设。
 *
 * v0.6.0 删掉自导入后，这里只剩两件事要守：
 *  1. **5 个预设都有兜底**：栈尾必须落到通用族，否则用户没装那款字体时
 *     界面会变成浏览器默认的 serif（中文环境下常表现为宋体），
 *     比"回退到系统字体"难看得多；
 *  2. **认不出的标识一律回退 system**：数据库里可能留着旧版本的 `custom:xxx`，
 *     不能让一个已经不存在的字体名把界面变样。
 */

import { describe, expect, it } from 'vitest'
import { FONT_MONO, FONT_OPTIONS, FONT_STACKS, fontStackFor } from './fonts'

const GENERIC = ['sans-serif', 'serif', 'monospace', 'system-ui']

describe('FONT_STACKS', () => {
  it('每个预设都有兜底通用族（没装时不会掉到浏览器默认 serif）', () => {
    for (const [key, stack] of Object.entries(FONT_STACKS)) {
      expect(
        GENERIC.some((g) => stack.includes(g)),
        `${key} 的栈缺少通用族兜底：${stack}`,
      ).toBe(true)
    }
  })

  it('system 一定存在且带 sans-serif 兜底（多处依赖它做最终回退）', () => {
    expect(FONT_STACKS['system']).toBeTruthy()
    expect(FONT_STACKS['system']).toContain('sans-serif')
  })
})

describe('FONT_OPTIONS', () => {
  it('每个选项都能在 FONT_STACKS 里找到对应栈（否则选中后静默无效）', () => {
    for (const o of FONT_OPTIONS) {
      expect(FONT_STACKS[o.v], `选项 ${o.v} 没有对应字体栈`).toBeTruthy()
    }
  })

  it('选项与栈一一对应，没有多余的孤儿栈', () => {
    expect(FONT_OPTIONS.map((o) => o.v).sort()).toEqual(Object.keys(FONT_STACKS).sort())
  })

  it('默认项是 system（老配置缺字段时落到它）', () => {
    expect(FONT_OPTIONS[0]?.v).toBe('system')
  })

  it('每项都有展示名与特征说明', () => {
    for (const o of FONT_OPTIONS) {
      expect(o.label.length).toBeGreaterThan(0)
      expect(o.hint.length).toBeGreaterThan(0)
    }
  })
})

describe('fontStackFor', () => {
  it('已知标识返回对应栈', () => {
    expect(fontStackFor('kaiti')).toBe(FONT_STACKS['kaiti'])
  })

  it('undefined 回退 system', () => {
    expect(fontStackFor(undefined)).toBe(FONT_STACKS['system'])
  })

  it('认不出的标识回退 system（旧数据里的 custom:xxx 会走到这里）', () => {
    expect(fontStackFor('custom:f1700000000')).toBe(FONT_STACKS['system'])
    expect(fontStackFor('')).toBe(FONT_STACKS['system'])
  })
})

describe('FONT_MONO', () => {
  it('是等宽栈，且不受用户的字体设置影响', () => {
    expect(FONT_MONO).toContain('monospace')
    expect(FONT_MONO).not.toBe(FONT_STACKS['system'])
  })
})
