/** M-06 判定器的行为锁定：30 秒窗口、结果集归属、一次搜索只算一次。 */

import { describe, expect, it } from 'vitest'
import { createRecallMark, RECALL_WINDOW_MS } from './recall'

/** 可控时钟：每一步手动推进，不看真实时间。 */
function clock() {
  let t = 1_000_000
  return {
    now: () => t,
    advance(ms: number) {
      t += ms
    },
  }
}

describe('createRecallMark', () => {
  it('没有标记时打开任何便笺都不算成功', () => {
    const m = createRecallMark(clock().now)
    expect(m.consume('n1')).toBe(false)
  })

  it('窗口内打开结果里的某条 → 成功', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1', 'n2'])
    c.advance(1000)
    expect(m.consume('n2')).toBe(true)
  })

  it('超出 30 秒不算成功（否则"搜完过一会儿才点"会被误记）', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1'])
    c.advance(RECALL_WINDOW_MS + 1)
    expect(m.consume('n1')).toBe(false)
  })

  it('恰好 30 秒仍算（边界取闭区间）', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1'])
    c.advance(RECALL_WINDOW_MS)
    expect(m.consume('n1')).toBe(true)
  })

  it('打开的不是当次结果里的那几条 → 不算', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1', 'n2'])
    c.advance(500)
    expect(m.consume('other')).toBe(false)
  })

  it('打开非结果项不会让标记失效（用户可能还要点结果）', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1'])
    c.advance(500)
    expect(m.consume('other')).toBe(false)
    expect(m.consume('n1')).toBe(true)
  })

  it('同一次搜索只算一次（连点三条不该刷出 300%）', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1', 'n2', 'n3'])
    c.advance(500)
    expect(m.consume('n1')).toBe(true)
    expect(m.consume('n2')).toBe(false)
    expect(m.consume('n3')).toBe(false)
  })

  it('新的搜索会开启新的窗口', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1'])
    c.advance(20_000) // 第一次搜索窗口已过半
    m.mark(['n2'])
    c.advance(20_000) // 相对第一次已超 30s，相对第二次才 20s
    expect(m.consume('n2')).toBe(true)
    expect(m.consume('n1')).toBe(false)
  })

  it('clear 之后不再算', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark(['n1'])
    m.clear()
    c.advance(1)
    expect(m.consume('n1')).toBe(false)
  })

  it('空结果集不会误判', () => {
    const c = clock()
    const m = createRecallMark(c.now)
    m.mark([])
    c.advance(1)
    expect(m.consume('n1')).toBe(false)
  })
})
