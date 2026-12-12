/** 统计文案的 6 个分支逐个钉住：写错了不会报错，只会显示一句误导的话。 */

import { describe, expect, it } from 'vitest'
import { usageLine } from './usageText'
import type { UsageSummary } from '../types'

function mk(over: Partial<UsageSummary> = {}, stats: Partial<UsageSummary['stats']> = {}): UsageSummary {
  return {
    stats: {
      firstUseDate: '2026-12-01',
      searchCount: 0,
      searchFollowedOpenCount: 0,
      activeDays: [],
      recordsCreated: 0,
      ...stats,
    },
    recallRate: null,
    week2Retained: null,
    activeDaysLast7: 0,
    since: '2026-12-01',
    ...over,
  }
}

describe('usageLine', () => {
  it('从没搜过时不出现「0%」而是说明还没搜', () => {
    const s = usageLine(mk({ activeDaysLast7: 3 }))
    // recallRate 为 null → 整段不出现，避免被读成「一次都没找回来」
    expect(s).not.toContain('%')
    expect(s).toContain('最近 7 天用过 3 天')
  })

  it('有搜索但从未从结果里打开 → 明说，不给「0%」这种刺眼但仍算准的表述', () => {
    const s = usageLine(
      mk({ recallRate: 0, activeDaysLast7: 1 }, { searchCount: 5, searchFollowedOpenCount: 0 }),
    )
    expect(s).toContain('搜索 5 次')
    expect(s).toContain('还没有从结果里打开过便笺')
    expect(s).not.toContain('0%')
  })

  it('找回率按四舍五入取整并带分子分母', () => {
    const s = usageLine(
      mk({ recallRate: 2 / 3, activeDaysLast7: 2 }, { searchCount: 3, searchFollowedOpenCount: 2 }),
    )
    expect(s).toContain('搜索找回 67%')
    expect(s).toContain('3 次搜索中 2 次打开了结果')
  })

  it('100% 也照实说', () => {
    const s = usageLine(
      mk({ recallRate: 1, activeDaysLast7: 1 }, { searchCount: 2, searchFollowedOpenCount: 2 }),
    )
    expect(s).toContain('100%')
  })

  it('周留存为 true 时明确写「仍在使用」', () => {
    const s = usageLine(mk({ week2Retained: true, activeDaysLast7: 4 }))
    expect(s).toContain('第 2 周仍在使用')
  })

  it('周留存为 false 时说「没有再用」，与 null 区分开', () => {
    const s = usageLine(mk({ week2Retained: false, activeDaysLast7: 0 }))
    expect(s).toContain('第 2 周没有再用')
    expect(s).not.toContain('仍在使用')
  })

  it('周留存为 null（还不到第 2 周末）时一句都不提', () => {
    const s = usageLine(mk({ week2Retained: null, activeDaysLast7: 3 }))
    expect(s).not.toContain('第 2 周')
  })

  it('最近 7 天没用过要明说，否则用户以为统计坏了', () => {
    const s = usageLine(mk({ activeDaysLast7: 0 }))
    expect(s).toContain('最近 7 天没用过')
  })

  it('三段用 · 连接', () => {
    const s = usageLine(
      mk({ recallRate: 0.5, week2Retained: true, activeDaysLast7: 6 }, { searchCount: 4, searchFollowedOpenCount: 2 }),
    )
    expect(s.split(' · ')).toHaveLength(3)
  })
})
