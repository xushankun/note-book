import { describe, expect, it } from 'vitest'
import { decideRemindAction, hhmm, LATE_OK_MS, LATE_TAG_MS, lateTag, remindBody } from './remind'

const base = new Date('2026-06-01T12:00:00').getTime()

describe('decideRemindAction', () => {
  it('刚好到点：补发', () => {
    expect(decideRemindAction(base, base)).toBe('fire')
  })

  it('迟到一分钟内：补发', () => {
    expect(decideRemindAction(base + 30_000, base)).toBe('fire')
  })

  it('迟到 29 分钟：仍补发', () => {
    expect(decideRemindAction(base + 29 * 60_000, base)).toBe('fire')
  })

  it('迟到正好 30 分钟：仍补发（边界是 > 而非 >=）', () => {
    expect(decideRemindAction(base + LATE_OK_MS, base)).toBe('fire')
  })

  it('迟到超过 30 分钟：判为错过', () => {
    expect(decideRemindAction(base + LATE_OK_MS + 1, base)).toBe('missed')
  })

  it('迟到几小时：判为错过', () => {
    expect(decideRemindAction(base + 5 * 3600_000, base)).toBe('missed')
  })

  it('提前（时间还没到）不会误判：仍算补发', () => {
    expect(decideRemindAction(base - 60_000, base)).toBe('fire')
  })
})

describe('lateTag', () => {
  it('准时或早到：不加标注', () => {
    expect(lateTag(base, base)).toBe('')
    expect(lateTag(base - 5000, base)).toBe('')
  })

  it('迟到一分钟内：不加标注', () => {
    expect(lateTag(base + 30_000, base)).toBe('')
  })

  it('迟到正好一分钟：不加标注（边界）', () => {
    expect(lateTag(base + LATE_TAG_MS, base)).toBe('')
  })

  it('迟到超过一分钟：标注原定时间', () => {
    expect(lateTag(base + 5 * 60_000, base)).toBe('（原定 12:00）')
  })

  it('标注用的是原定时间，不是当前时间', () => {
    const remindAt = new Date('2026-06-01T08:07:00').getTime()
    expect(lateTag(base, remindAt)).toBe('（原定 08:07）')
  })
})

describe('hhmm', () => {
  it('补零到两位', () => {
    expect(hhmm(new Date('2026-06-01T09:05:00').getTime())).toBe('09:05')
  })

  it('午夜与正午', () => {
    expect(hhmm(new Date('2026-06-01T00:00:00').getTime())).toBe('00:00')
    expect(hhmm(new Date('2026-06-01T12:00:00').getTime())).toBe('12:00')
  })

  it('23:59 不出错', () => {
    expect(hhmm(new Date('2026-06-01T23:59:00').getTime())).toBe('23:59')
  })
})

describe('remindBody', () => {
  it('优先用标题', () => {
    expect(remindBody('会议纪要', '正文内容')).toBe('会议纪要')
  })

  it('无标题时取正文前 80 字', () => {
    const long = '字'.repeat(200)
    expect(remindBody('', long)).toHaveLength(80)
  })

  it('标题与正文都空时给兜底文案', () => {
    expect(remindBody('', '')).toBe('查看这条便笺')
  })

  it('正文不足 80 字时原样返回', () => {
    expect(remindBody('', '短正文')).toBe('短正文')
  })
})
