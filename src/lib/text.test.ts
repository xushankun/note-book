import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  autoFormatTodo,
  colorVar,
  continueTodoOnEnter,
  extractTitle,
  fmtAge,
  fmtDateTime,
  fmtTime,
  makeLineTodo,
  parseTodos,
  relTime,
  stampNow,
  safeFileName,
  splitHighlight,
  stampName,
  toggleTodo,
  toggleTodoAtCaret,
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
  /* 旧的实现是「fmtTime + 再拼一次时分」，今天的时间因此变成
     `16:42 16:42`、昨天的变成 `昨天 07:08 07:08`。当时那条测试把这个重复
     直接写成了预期，错误就被「固定」下来了 —— 提醒浮层每一行都带着
     一截多余的时刻。现在时分只出现一次，跨天才带日期前缀。 */
  it('今天只输出一次时分，不重复', () => {
    const now = new Date()
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 16, 42)
    expect(fmtDateTime(d.getTime())).toBe('16:42')
  })

  it('昨天带日期前缀，时分只出现一次', () => {
    const now = new Date()
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 7, 8)
    expect(fmtDateTime(y.getTime())).toBe('昨天 07:08')
  })

  it('今年更早的日期带月日，时分只出现一次', () => {
    const now = new Date()
    const d = new Date(now.getFullYear(), 2, 8, 9, 5)
    expect(fmtDateTime(d.getTime())).toBe('03/08 09:05')
  })

  it('往年的日期带完整年份', () => {
    const now = new Date()
    const d = new Date(now.getFullYear() - 1, 2, 8, 9, 5)
    expect(fmtDateTime(d.getTime())).toBe(`${now.getFullYear() - 1}/03/08 09:05`)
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

describe('makeLineTodo（Ctrl+Enter）', () => {
  it('把光标所在行的文字变成待办正文', () => {
    const c = '第一行'
    const r = makeLineTodo(c, c.length)
    expect(r?.content).toBe('- [ ] 第一行')
    // 插了 6 个字符，光标跟着右移，仍停在原文末尾
    expect(r?.caret).toBe(r!.content.length)
  })

  it('光标在行中间也不影响正文，光标停在原字符之后', () => {
    const c = 'abcdef'
    const r = makeLineTodo(c, 2)
    expect(r?.content).toBe('- [ ] abcdef')
    expect(r?.caret).toBe(8)
  })

  it('保留原有缩进', () => {
    const c = '  待办一'
    const r = makeLineTodo(c, c.length)
    expect(r?.content).toBe('  - [ ] 待办一')
    expect(r?.caret).toBe(r!.content.length)
  })

  it('空行也能直接变出待办，光标落在前缀之后', () => {
    const r = makeLineTodo('', 0)
    expect(r?.content).toBe('- [ ] ')
    expect(r?.caret).toBe(6)
  })

  it('多行时只改光标所在那一行', () => {
    const c = 'a\nb\nc'
    // caret=3 落在第二行（'b'）行尾
    expect(makeLineTodo(c, 3)?.content).toBe('a\n- [ ] b\nc')
    expect(makeLineTodo(c, 0)?.content).toBe('- [ ] a\nb\nc')
  })

  it('首行是空行时，caret=0 改的是首行而不是第二行', () => {
    // lineBounds 里 lastIndexOf 容易被写成 Math.max(0, caret-1)，
    // 那样 caret=0 会在 content[0] 这个 '\n' 上命中，start 变 1，
    // 于是「在空的第 1 行按 Ctrl+Enter」改到了第 2 行
    expect(makeLineTodo('\nx', 0)?.content).toBe('- [ ] \nx')
  })

  it('已经是待办的行返回 null（不重复加前缀）', () => {
    // null = 「这里不需要我动手」，调用方放行，不吞掉按键
    expect(makeLineTodo('- [ ] 已有事项', 10)).toBeNull()
    expect(makeLineTodo('- [x] 做完了', 8)).toBeNull()
    expect(makeLineTodo('  * [ ] 缩进待办', 12)).toBeNull()
  })

  /* ---------- 选区 / 多行 ----------
   *
   * 用户的原始诉求：「选中文本时加待办应该算一个 item」。
   * 第一版只读 selectionStart，选了五行只改第一行 —— 漏改。
   * 下面这组守住「选区内每一行都改造」。 */

  it('选中多行时每一行都变成待办', () => {
    const c = 'aaa\nbbb\nccc'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.content).toBe('- [ ] aaa\n- [ ] bbb\n- [ ] ccc')
  })

  it('选区的起止落在行中间时，仍然整行改造', () => {
    // 从 aaa 的第 2 个字符选到 ccc 的第 2 个字符，三行都在选区内
    const c = 'aaa\nbbb\nccc'
    const r = makeLineTodo(c, 1, 10)
    expect(r?.content).toBe('- [ ] aaa\n- [ ] bbb\n- [ ] ccc')
  })

  it('已经是待办的行跳过，不重复加前缀也不清勾选状态', () => {
    const c = 'aaa\n- [x] 已完成\nccc'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.content).toBe('- [ ] aaa\n- [x] 已完成\n- [ ] ccc')
  })

  it('反向选区（从下往上选）结果一样', () => {
    const c = 'aaa\nbbb\nccc'
    // selectionStart 在后、selectionEnd 在前
    expect(makeLineTodo(c, c.length, 0)?.content).toBe('- [ ] aaa\n- [ ] bbb\n- [ ] ccc')
  })

  it('选到行尾的空行不新增空待办', () => {
    // 用户常把最后一行的换行也一起选中
    const c = 'aaa\n'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.content).toBe('- [ ] aaa\n')
  })

  it('选区中间的空行也跳过，不凭空多出一条空待办', () => {
    // 段落之间留空行是很常见的写法。给中间空行补前缀的话，
    // 选中三段文字会得到四条待办 —— 其中一条是空壳
    const c = 'aaa\n\nccc'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.content).toBe('- [ ] aaa\n\n- [ ] ccc')
  })

  it('只有空白字符的行同样跳过（不是只有严格空行才跳过）', () => {
    // 有人习惯给空行留两个空格保持缩进，视觉上跟空行一样
    const c = 'aaa\n  \nccc'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.content).toBe('- [ ] aaa\n  \n- [ ] ccc')
  })

  it('单行是空行时仍要造出空待办（与多行选区相反的需求）', () => {
    // 这条和上两条是刻意相反的行为，放在一起是为了让后来改动的人
    // 看见「为什么这里要按 hasSelection 分叉」
    expect(makeLineTodo('\n\nx', 0)?.content).toBe('- [ ] \n\nx')
  })

  it('选区里全是待办时返回 null', () => {
    const c = '- [ ] a\n- [x] b'
    expect(makeLineTodo(c, 0, c.length)).toBeNull()
  })

  it('多行改造后光标落在整段末尾，选区能框住改造结果', () => {
    const c = 'aaa\nbbb'
    const r = makeLineTodo(c, 0, c.length)
    expect(r?.caret).toBe(r!.content.length)
  })

  it('选区只覆盖一行时等同于单行改造', () => {
    const c = 'aaa\nbbb\nccc'
    // 只选中第二行的 bbb（4..7）
    const r = makeLineTodo(c, 4, 7)
    expect(r?.content).toBe('aaa\n- [ ] bbb\nccc')
  })
})

describe('continueTodoOnEnter（行尾 Enter 续写）', () => {
  it('有内容的待办行尾续写一条', () => {
    const c = '- [ ] 买牛奶'
    const r = continueTodoOnEnter(c, c.length)
    expect(r?.content).toBe('- [ ] 买牛奶\n- [ ] ')
    expect(r?.caret).toBe(r!.content.length)
  })

  it('已完成待办的续写是未完成状态', () => {
    const c = '- [x] 已完成'
    expect(continueTodoOnEnter(c, c.length)?.content).toBe('- [x] 已完成\n- [ ] ')
  })

  it('保留缩进', () => {
    const c = '    - [ ] 子项'
    expect(continueTodoOnEnter(c, c.length)?.content).toBe('    - [ ] 子项\n    - [ ] ')
  })

  it('光标不在行尾时不动，交给默认换行', () => {
    const c = '- [ ] 买牛奶'
    expect(continueTodoOnEnter(c, 5)).toBeNull()
  })

  it('普通文本行不动', () => {
    const c = '普通一行'
    expect(continueTodoOnEnter(c, c.length)).toBeNull()
  })

  it('空待办上按 Enter 删掉这一行并上移光标', () => {
    const c = 'a\n- [ ] \nb'
    const r = continueTodoOnEnter(c, 8)
    expect(r?.content).toBe('a\nb')
    expect(r?.caret).toBe(2)
  })

  it('中间空待办不会被上下行粘连', () => {
    const c = 'a\n- [ ]\nb'
    // '-' 在 2，' ]' 收尾在 6，行尾（'\n' 之前）是 7
    expect(continueTodoOnEnter(c, 7)?.content).toBe('a\nb')
  })

  it('末行空待办删除后回到上一行行尾', () => {
    const c = 'a\n- [ ] '
    const r = continueTodoOnEnter(c, c.length)
    expect(r?.content).toBe('a')
    expect(r?.caret).toBe(1)
  })

  it('整篇只有一个空待办时删成空正文', () => {
    const c = '- [ ] '
    const r = continueTodoOnEnter(c, c.length)
    expect(r?.content).toBe('')
    expect(r?.caret).toBe(0)
  })

  it('只有空白的待办也视为空', () => {
    const c = '- [ ]   '
    expect(continueTodoOnEnter(c, c.length)?.content).toBe('')
  })
})

describe('toggleTodoAtCaret（Ctrl+D）', () => {
  it('未完成变完成', () => {
    const c = '- [ ] 买牛奶'
    const r = toggleTodoAtCaret(c, 8)
    expect(r?.content).toBe('- [x] 买牛奶')
  })

  it('完成变未完成', () => {
    const c = '- [x] 买牛奶'
    expect(toggleTodoAtCaret(c, 0)?.content).toBe('- [ ] 买牛奶')
  })

  it('大写 X 也能取消', () => {
    const c = '- [X] 买牛奶'
    expect(toggleTodoAtCaret(c, 0)?.content).toBe('- [ ] 买牛奶')
  })

  it('非待办行返回 null', () => {
    expect(toggleTodoAtCaret('普通一行', 2)).toBeNull()
  })

  it('光标停在前一行时切换后一行', () => {
    const c = '- [ ] 甲\n- [ ] 乙'
    // 光标在第 1 行末尾（index 5，正好是 '甲' 之后）
    expect(toggleTodoAtCaret(c, 5)?.content).toBe('- [x] 甲\n- [ ] 乙')
  })

  it('只改目标行，不影响其他待办', () => {
    const c = '- [ ] 甲\n- [ ] 乙\n- [ ] 丙'
    expect(toggleTodoAtCaret(c, 8)?.content).toBe('- [ ] 甲\n- [x] 乙\n- [ ] 丙')
  })

  it('切换后光标位置不变', () => {
    const c = '- [ ] 买牛奶'
    const r = toggleTodoAtCaret(c, 9)
    expect(r?.caret).toBe(9)
  })
})

describe('autoFormatTodo（行首 [] 自动补全）', () => {
  it('行首打 [] 补成待办', () => {
    const r = autoFormatTodo('[]', 2)
    expect(r?.content).toBe('- [ ] ')
    expect(r?.caret).toBe(6)
  })

  it('带空格 []  也识别', () => {
    expect(autoFormatTodo('[] ', 3)?.content).toBe('- [ ] ')
  })

  it('[x] 补成已完成待办', () => {
    expect(autoFormatTodo('[x]', 3)?.content).toBe('- [x] ')
  })

  it('[X] 大写同样识别', () => {
    expect(autoFormatTodo('[X]', 3)?.content).toBe('- [x] ')
  })

  it('保留行首缩进', () => {
    expect(autoFormatTodo('    []', 6)?.content).toBe('    - [ ] ')
  })

  it('行内出现的 [] 不被改写', () => {
    expect(autoFormatTodo('数组 arr[] 后面', 10)).toBeNull()
  })

  it('已经有列表符号的不重复处理', () => {
    expect(autoFormatTodo('- []', 4)).toBeNull()
  })

  it('普通文本返回 null', () => {
    expect(autoFormatTodo('随便写点', 4)).toBeNull()
  })

  it('光标不在刚敲完的位置时不触发', () => {
    expect(autoFormatTodo('[]', 0)).toBeNull()
  })

  it('只处理光标所在的这一行', () => {
    const c = '上一行\n[]'
    expect(autoFormatTodo(c, c.length)?.content).toBe('上一行\n- [ ] ')
  })
})

describe('fmtAge', () => {
  const NOW = 1_700_000_000_000

  it('一分钟内算刚刚', () => {
    expect(fmtAge(NOW, NOW)).toBe('刚刚')
    expect(fmtAge(NOW - 59_000, NOW)).toBe('刚刚')
  })

  it('分钟级', () => {
    expect(fmtAge(NOW - 60_000, NOW)).toBe('1 分钟前')
    expect(fmtAge(NOW - 59 * 60_000, NOW)).toBe('59 分钟前')
  })

  it('小时级', () => {
    expect(fmtAge(NOW - 60 * 60_000, NOW)).toBe('1 小时前')
    expect(fmtAge(NOW - 23 * 3_600_000, NOW)).toBe('23 小时前')
  })

  it('满 24 小时说昨天，不是「24 小时前」', () => {
    expect(fmtAge(NOW - 24 * 3_600_000, NOW)).toBe('昨天')
    expect(fmtAge(NOW - 47 * 3_600_000, NOW)).toBe('昨天')
  })

  it('两天以上按天说', () => {
    expect(fmtAge(NOW - 48 * 3_600_000, NOW)).toBe('2 天前')
    expect(fmtAge(NOW - 29 * 86_400_000, NOW)).toBe('29 天前')
  })

  it('超过 30 天回落成具体日期，避免「137 天前」这种没人能换算的说法', () => {
    const out = fmtAge(NOW - 400 * 86_400_000, NOW)
    expect(out).not.toMatch(/天前/)
    expect(out).toMatch(/\d/)
  })

  it('未来时间不显示负数', () => {
    expect(fmtAge(NOW + 10_000, NOW)).toBe('刚刚')
  })
})

describe('stampNow', () => {
  it('输出 YYYY-MM-DD HH:mm，个位数补零', () => {
    // 用本地时间构造 → 本地时间格式化，任何时区下断言都成立
    const ts = new Date(2026, 0, 5, 7, 9, 0).getTime()
    expect(stampNow(ts)).toBe('2026-01-05 07:09')
  })

  it('两位数的月日时分不补多余的零', () => {
    const ts = new Date(2026, 11, 31, 23, 59, 0).getTime()
    expect(stampNow(ts)).toBe('2026-12-31 23:59')
  })
})
