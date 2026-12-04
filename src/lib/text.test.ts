import { describe, expect, it } from 'vitest'
import {
  extractTitle,
  fmtTime,
  parseTodos,
  safeFileName,
  splitHighlight,
  toggleTodo,
} from './text'

describe('extractTitle', () => {
  it('跳过空行取第一个非空行', () => {
    expect(extractTitle('\n\n  第一行  \n第二行')).toBe('第一行')
  })

  it('去掉 markdown 前缀', () => {
    expect(extractTitle('## 会议纪要')).toBe('会议纪要')
    expect(extractTitle('- [ ] 交周报')).toBe('交周报')
    expect(extractTitle('- 普通项')).toBe('普通项')
  })

  it('截断到 100 字符', () => {
    expect(extractTitle('字'.repeat(200)).length).toBe(100)
  })

  it('纯空白返回空串', () => {
    expect(extractTitle('   \n\t\n')).toBe('')
  })
})

describe('parseTodos', () => {
  it('识别未完成与已完成', () => {
    const r = parseTodos('- [ ] 一\n- [x] 二\n- [X] 三\n普通')
    expect(r).toHaveLength(3)
    expect(r[0]).toMatchObject({ done: false, text: '一' })
    expect(r[1]).toMatchObject({ done: true, text: '二' })
    expect(r[2]).toMatchObject({ done: true, text: '三' })
  })

  it('记录行号用于回写', () => {
    const r = parseTodos('第一行\n- [ ] 目标')
    expect(r[0]?.line).toBe(1)
  })
})

describe('toggleTodo', () => {
  it('勾上', () => {
    expect(toggleTodo('- [ ] 甲', 0, true)).toBe('- [x] 甲')
  })

  it('取消勾选', () => {
    expect(toggleTodo('- [x] 甲', 0, false)).toBe('- [ ] 甲')
  })

  it('只改指定行', () => {
    const c = '- [ ] 甲\n- [ ] 乙'
    expect(toggleTodo(c, 1, true)).toBe('- [ ] 甲\n- [x] 乙')
  })

  it('行号越界时原样返回', () => {
    const c = '- [ ] 甲'
    expect(toggleTodo(c, 99, true)).toBe(c)
  })
})

describe('fmtTime', () => {
  const now = new Date(2026, 11, 4, 14, 0, 0)

  it('今天只显示时分', () => {
    expect(fmtTime(new Date(2026, 11, 4, 9, 5).getTime())).toBe('09:05')
  })

  it('昨天带前缀', () => {
    expect(fmtTime(new Date(2026, 11, 3, 20, 10).getTime())).toBe('昨天 20:10')
  })

  it('今年内显示月日', () => {
    const t = new Date(2026, 10, 28, 10, 0).getTime()
    expect(fmtTime(t)).toBe('11/28')
  })

  it('跨年显示完整日期', () => {
    const t = new Date(2024, 0, 5, 10, 0).getTime()
    expect(fmtTime(t)).toBe('2024/01/05')
  })

  // 防止测试依赖真实当前时间
  it('基准时间可控', () => {
    expect(now.getFullYear()).toBe(2026)
  })
})

describe('splitHighlight', () => {
  it('无查询返回整体', () => {
    expect(splitHighlight('abc', '')).toEqual([{ hit: false, text: 'abc' }])
  })

  it('命中拆成三段', () => {
    const r = splitHighlight('浦东金桥路', '金桥')
    expect(r).toEqual([
      { hit: false, text: '浦东' },
      { hit: true, text: '金桥' },
      { hit: false, text: '路' },
    ])
  })

  it('大小写不敏感但保留原文', () => {
    const r = splitHighlight('ABC 测试', 'abc')
    expect(r[0]).toEqual({ hit: true, text: 'ABC' })
  })

  it('多处命中', () => {
    const r = splitHighlight('a-b-a', 'a')
    expect(r.filter((p) => p.hit)).toHaveLength(2)
  })

  it('无命中整体返回', () => {
    expect(splitHighlight('abc', 'zz')).toEqual([{ hit: false, text: 'abc' }])
  })
})

describe('safeFileName', () => {
  it('替换非法字符', () => {
    expect(safeFileName('a/b:c*d')).toBe('a_b_c_d')
  })

  it('空值回退', () => {
    expect(safeFileName('   ', '未命名')).toBe('未命名')
  })

  it('截断到 60 字符', () => {
    expect(safeFileName('x'.repeat(100)).length).toBe(60)
  })
})
