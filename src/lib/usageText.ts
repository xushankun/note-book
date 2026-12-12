/**
 * 把统计视图翻成一句人话。
 *
 * 为什么单独抽成纯函数：这段文案有 6 个分支（找回率有/无、周留存三种、
 * 活跃天数为 0），任何一支写错了**都不会报错**，只是显示一句误导的话。
 * 放在组件里只能靠肉眼，放这里能被单测逐支钉住 —— 而 `src/lib/` 有
 * 100% 语句/函数覆盖率门槛，想漏都漏不掉。
 *
 * 口径与 PRD 6.1 对齐：
 *   - M-06 找回成功率 = 搜索后 30 秒内打开结果 ÷ 搜索次数
 *   - M-07 周留存 = 首周有活动、第 2 周仍有活动
 */

import type { UsageSummary } from '../types'

/** 百分比取整。0.666… → 67%。 */
function pct(x: number): number {
  return Math.round(x * 100)
}

export function usageLine(u: UsageSummary): string {
  const parts: string[] = []

  // 找回成功率。分母为 0 时不给「0%」—— 那会被读成「一次都没找回来」，
  // 而实际含义是「还没搜过」，两件事完全不同。
  if (u.recallRate !== null) {
    const n = u.stats.searchCount
    const hit = u.stats.searchFollowedOpenCount
    parts.push(
      hit === 0
        ? `搜索 ${n} 次，还没有从结果里打开过便笺`
        : `搜索找回 ${pct(u.recallRate)}%（${n} 次搜索中 ${hit} 次打开了结果）`,
    )
  }

  // 周留存三态。null 不是 false：还没到第 2 周末就说「没留住」是误判。
  if (u.week2Retained === true) parts.push('第 2 周仍在使用')
  else if (u.week2Retained === false) parts.push('第 2 周没有再用')

  // 活跃天数：0 天时也要说，否则用户会以为统计坏了。
  parts.push(u.activeDaysLast7 > 0 ? `最近 7 天用过 ${u.activeDaysLast7} 天` : '最近 7 天没用过')

  return parts.join(' · ')
}
