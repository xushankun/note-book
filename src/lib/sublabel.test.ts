import { describe, expect, it } from 'vitest'
import { subLine } from './sublabel'
import type { NoteSummary } from '../types'

/**
 * 今天 16:25 的时间戳。
 *
 * fmtTime 是相对「今天」格式化的（当天只显示时:分），所以 fixture 必须
 * 用真实今天，不能写死某个日期 —— 否则跨天/跨年后测试必然失败。
 */
function todayAt(h: number, m: number): number {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  return d.getTime()
}

const T_1625 = todayAt(16, 25)
const T_2000 = todayAt(20, 0)

/** 最小可用 fixture，只覆盖 subLine 读到的字段。 */
function note(patch: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: 'n1',
    title: '标题',
    snippet: '',
    color: null,
    pinned: false,
    remindState: 'none',
    remindAt: null,
    updatedAt: T_1625,
    deletedAt: null,
    openTodos: 0,
    ...patch,
  }
}

describe('subLine', () => {
  /* -------- 核心回归：置顶文案不得重复 -------- */

  it('置顶便笺的副行不含「置顶」二字（外层已用带色 flag 渲染）', () => {
    const s = subLine(note({ pinned: true }))
    expect(s).not.toContain('置顶')
  })

  it('置顶时不出现「置顶 · 已置顶」这种叠字', () => {
    const s = subLine(note({ pinned: true, openTodos: 3 }))
    expect(s).not.toMatch(/置顶\s*·\s*已置顶/)
    expect((s.match(/置顶/g) ?? []).length).toBe(0)
  })

  it('已错过状态不在副行重复（外层有红色 flag）', () => {
    const s = subLine(note({ remindState: 'missed' }))
    expect(s).not.toContain('已错过')
  })

  it('同时置顶且已错过，副行只剩时间', () => {
    const s = subLine(note({ pinned: true, remindState: 'missed' }))
    expect(s).toBe('16:25')
  })

  /* -------- 各字段组合 -------- */

  it('无待办无提醒时只输出更新时间', () => {
    expect(subLine(note())).toBe('16:25')
  })

  it('有待办时前缀「N 项待办」', () => {
    expect(subLine(note({ openTodos: 2 }))).toBe('2 项待办 · 16:25')
  })

  it('待办数为 1 时用「1 项」而非复数变化', () => {
    expect(subLine(note({ openTodos: 1 }))).toBe('1 项待办 · 16:25')
  })

  it('openTodos 为 0 时不输出待办段', () => {
    const s = subLine(note({ openTodos: 0 }))
    expect(s).not.toContain('待办')
  })

  it('待办与提醒同时存在时按「待办 → 提醒 → 时间」排序', () => {
    const remindAt = T_2000
    const s = subLine(note({ openTodos: 4, remindState: 'pending', remindAt }))
    expect(s).toBe('4 项待办 · 提醒 20:00 · 16:25')
  })

  it('pending 且 remindAt 有值才输出提醒段', () => {
    const remindAt = T_2000
    expect(subLine(note({ remindState: 'pending', remindAt }))).toContain('提醒 20:00')
  })

  it('remindState=pending 但 remindAt 为 null 时不输出半截文案', () => {
    const s = subLine(note({ remindState: 'pending', remindAt: null }))
    expect(s).toBe('16:25')
    expect(s).not.toContain('提醒')
  })

  it('remindState=fired 时不输出提醒段', () => {
    const remindAt = T_2000
    const s = subLine(note({ remindState: 'fired', remindAt }))
    expect(s).not.toContain('提醒')
  })

  /* -------- 结构与边界 -------- */

  it('永远非空（更新时间兜底）', () => {
    const cases: Array<Partial<NoteSummary>> = [
      {},
      { pinned: true },
      { openTodos: 0, remindState: 'missed' },
      { color: 'yellow' },
    ]
    for (const p of cases) {
      expect(subLine(note(p)).length).toBeGreaterThan(0)
    }
  })

  it('分隔符统一为「 · 」，不出现连续分隔', () => {
    const remindAt = T_2000
    const s = subLine(note({ openTodos: 2, remindState: 'pending', remindAt }))
    expect(s).not.toMatch(/·\s*·/)
    expect(s.startsWith('·')).toBe(false)
    expect(s.endsWith('· ')).toBe(false)
  })

  it('时间永远排在最后一段', () => {
    const remindAt = T_2000
    const s = subLine(note({ openTodos: 2, remindState: 'pending', remindAt }))
    expect(s.split(' · ').at(-1)).toBe('16:25')
  })

  it('跨天时间按 fmtTime 规则显示日期而非时:分', () => {
    const old = new Date(2024, 0, 2, 9, 30).getTime()
    const s = subLine(note({ updatedAt: old }))
    // 往年时间应带上年份，而不是只剩 09:30
    expect(s).toContain('2024/')
    expect(s).not.toBe('09:30')
  })
})
