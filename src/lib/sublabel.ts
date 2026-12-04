/**
 * 列表副行文案。抽成纯函数是为了两件事：
 *
 *  1. 「置顶 / 已错过」由外层用带色 <span className="flag"> 渲染，
 *     副行文本里绝不能再出现 —— 曾经两处都拼，UI 上叠成
 *     「置顶 · 已置顶 · 16:25」。
 *  2. 时间格式与拼接顺序要能钉死，不必渲染 React 才能测。
 */

import type { NoteSummary } from '../types'
import { fmtTime } from './text'

/**
 * 副行文案，` · ` 分隔。
 *
 * 顺序：待办数 → 提醒 → 更新时间。
 * 置顶与已错过不在此处输出（外层负责，带颜色）。
 * 更新时间是兜底项，永远排在最后，保证副行不为空。
 */
export function subLine(n: NoteSummary): string {
  const bits: string[] = []

  if (n.openTodos > 0) bits.push(`${n.openTodos} 项待办`)

  if (n.remindState === 'pending' && n.remindAt) {
    bits.push(`提醒 ${fmtTime(n.remindAt)}`)
  }

  bits.push(fmtTime(n.updatedAt))
  return bits.join(' · ')
}
