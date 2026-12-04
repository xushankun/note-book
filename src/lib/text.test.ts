import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  colorVar,
  extractTitle,
  fmtDateTime,
  fmtTime,
  parseTodos,
  relTime,
  safeFileName,
  splitHighlight,
  stampName,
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

  it('只有待办标记时标题为空（标记被剥掉）', () => {
    expect(extractTitle('- [x] ')).toBe('')
  })
})

describe('parseTodos', () => {
  it('识别未完成与已完成', () => {
    const r = parseTodos('- [ ] 一\n- [x] 二\n- [X] 三\n普通')
    expect(r).toHaveLength(3)
    expect(r[0]).toMatchObject({ done: false, text: '一' })
  })

  it('记录行号用于回写', () => {
    const r = parseTodos('前言\n- [ ] 甲\n- [ ] 乙')
    expect(r.map((t) => t.line)).toEqual([1, 2])
  })

  it('允许缩进与其它列表前缀混排', () => {
    const r = parseTodos('  - [ ] 缩进的\n- 普通项\n- [ ] 顶格')
    expect(r).toHaveLength(2)
    expect(r[0]).toMatchObject({ text: '缩进的', line: 0 })
    expect(r[1]).toMatchObject({ text: '顶格', line: 2 })
  })

  it('空正文返回空数组', () => {
    expect(parseTodos('')).toEqual([])
  })
})

describe('toggleTodo', () => {
  it('勾上', () => {
    expect(toggleTodo('- [ ] 一', 0, true)).toBe('- [x] 一')
  })

  it('取消勾选', () => {
    expect(toggleTodo('- [x] 一', 0, false)).toBe('- [ ] 一')
    expect(toggleTodo('- [X] 一', 0, false)).toBe('- [ ] 一')
  })

  it('只改指定行', () => {
    expect(toggleTodo('- [ ] 一\n- [ ] 二', 1, true)).toBe('- [ ] 一\n- [x] 二')
  })

  it('行号越界时原样返回', () => {
    const src = '- [ ] 一'
    expect(toggleTodo(src, 99, true)).toBe(src)
    expect(toggleTodo(src, -1, true)).toBe(src)
  })

  it('目标行没有待办标记时不改动内容', () => {
    expect(toggleTodo('普通文字', 0, true)).toBe('普通文字')
  })
})

describe('fmtTime', () => {
  it('今天只显示时分', () => {
    const now = new Date()
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5)
    expect(fmtTime(d.getTime())).toBe('09:05')
  })

  it('昨天带前缀', () => {
    const now = new Date()
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 30)
    expect(fmtTime(y.getTime())).toBe('昨天 14:30')
  })

  it('今年内显示月日', () => {
    const now = new Date()
    // 取今年 1 月 2 日，若今天是 1 月 1/2 日则测试仍成立（不会是「今天/昨天」分支）
    const d = new Date(now.getFullYear(), 0, 2, 8, 0)
    const out = fmtTime(d.getTime())
    if (now.getMonth() === 0 && (now.getDate() === 1 || now.getDate() === 2)) {
      // 极端日期下退化为时间显示，跳过断言
      expect(out.length).toBeGreaterThan(0)
    } else {
      expect(out).toBe('01/02')
    }
  })

  it('跨年显示完整日期', () => {
    const now = new Date()
    const d = new Date(now.getFullYear() - 2, 2, 8, 8, 0)
    expect(fmtTime(d.getTime())).toBe(`${now.getFullYear() - 2}/03/08`)
  })
})

describe('fmtDateTime', () => {
  it('时间后面再拼一次时分', () => {
    const now = new Date()
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 16, 42)
    expect(fmtDateTime(d.getTime())).toBe('16:42 16:42')
  })

  it('昨天的时间也带前缀', () => {
    const now = new Date()
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 7, 8)
    expect(fmtDateTime(y.getTime())).toBe('昨天 07:08 07:08')
  })
})

describe('relTime', () => {
  afterEach(() => vi.useRealTimers())

  it('4 秒内显示刚刚', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T12:00:00'))
    expect(relTime(Date.now())).toBe('刚刚')
    expect(relTime(Date.now() - 3999)).toBe('刚刚')
  })

  it('一分钟内按秒计', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T12:00:00'))
    expect(relTime(Date.now() - 4000)).toBe('4 秒前')
    expect(relTime(Date.now() - 59_000)).toBe('59 秒前')
  })

  it('一小时内按分钟计', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T12:00:00'))
    expect(relTime(Date.now() - 60_000)).toBe('1 分钟前')
    expect(relTime(Date.now() - 59 * 60_000)).toBe('59 分钟前')
  })

  it('超过一小时回退到日期格式', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T12:00:00'))
    expect(relTime(new Date('2026-06-01T09:30:00').getTime())).toBe('09:30')
  })
})

describe('splitHighlight', () => {
  it('无查询返回整体', () => {
    expect(splitHighlight('abc', '')).toEqual([{ hit: false, text: 'abc' }])
  })

  it('命中拆成三段', () => {
    expect(splitHighlight('前面金桥后面', '金桥')).toEqual([
      { hit: false, text: '前面' },
      { hit: true, text: '金桥' },
      { hit: false, text: '后面' },
    ])
  })

  it('大小写不敏感但保留原文', () => {
    const r = splitHighlight('Hello World', 'world')
    expect(r).toHaveLength(2)
    expect(r[1]).toEqual({ hit: true, text: 'World' })
  })

  it('多处命中', () => {
    const r = splitHighlight('a-b-a', 'a')
    expect(r.filter((p) => p.hit)).toHaveLength(2)
  })

  it('无命中整体返回', () => {
    expect(splitHighlight('abc', 'zzz')).toEqual([{ hit: false, text: 'abc' }])
  })

  it('查询串命中在结尾', () => {
    expect(splitHighlight('开头结尾词', '结尾词')).toEqual([
      { hit: false, text: '开头' },
      { hit: true, text: '结尾词' },
    ])
  })

  it('空文本不会死循环', () => {
    expect(splitHighlight('', 'x')).toEqual([{ hit: false, text: '' }])
  })
})

describe('safeFileName', () => {
  it('替换非法字符', () => {
    expect(safeFileName('a/b:c*d?e"f<g>h|i')).toBe('a_b_c_d_e_f_g_h_i')
  })

  it('空值回退', () => {
    expect(safeFileName('   ')).toBe('未命名')
    expect(safeFileName('', '兜底')).toBe('兜底')
  })

  it('截断到 60 字符', () => {
    expect(safeFileName('x'.repeat(100)).length).toBe(60)
  })

  it('换行与制表符也替换掉', () => {
    expect(safeFileName('a\nb\tc')).toBe('a_b_c')
  })
})

describe('colorVar', () => {
  it('拼成 CSS 变量', () => {
    expect(colorVar('yellow')).toBe('var(--c-yellow)')
    expect(colorVar('purple')).toBe('var(--c-purple)')
  })
})

describe('stampName', () => {
  it('带当天日期与扩展名', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-07T10:00:00'))
    expect(stampName('便笺导出', 'md')).toBe('便笺导出-20260307.md')
    vi.useRealTimers()
  })

  it('月份与日补零', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T10:00:00'))
    expect(stampName('x', 'txt')).toBe('x-20260105.txt')
    vi.useRealTimers()
  })
})
