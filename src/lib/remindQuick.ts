/**
 * 提醒弹层里的快捷时间计算。
 *
 * 全部改为显式传入 `now`：原实现直接读 `Date.now()` / `new Date()`，
 * 导致「今晚 20:00」这类跨天分支只能靠改系统时钟来测。抽出来之后
 * 边界（正好 20:00、月末、跨年）都能在单元测试里钉死。
 *
 * 一律按**本地时区**计算 —— 用户说的「今晚 20 点」是他手表上的 20 点。
 */

/** 当天 0 点的时间戳（本地时区） */
function startOfDay(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * 基准日 + dayOffset 天的 h 点整。
 *
 * 用 `startOfDay(now) + n*86400000` 再 setHours，而不是对 Date 反复
 * setDate —— 后者在夏令时切换日会算出 23 点或 1 点，不是目标整点。
 */
export function atHour(now: number, h: number, dayOffset = 0): number {
  const base = new Date(startOfDay(now) + dayOffset * 86_400_000)
  // 跨过夏令时后 startOfDay+n*86400000 可能落在 23:00 或 01:00，
  // 用 setHours 归位到目标日期的 h 点整。
  base.setHours(h, 0, 0, 0)
  return base.getTime()
}

/** 20 分钟后 */
export function in20Min(now: number): number {
  return now + 20 * 60_000
}

/** 1 小时后 */
export function in1Hour(now: number): number {
  return now + 60 * 60_000
}

/**
 * 今晚 20:00。已过（含正好等于）20:00 则顺延到明天 20:00。
 * 「正好 20:00」算已过，因为提醒时刻等于当前时刻时立刻弹窗很突兀，
 * 用户此时想要的是下一个 20 点。
 */
export function tonight(now: number): number {
  const t = atHour(now, 20, 0)
  return t <= now ? atHour(now, 20, 1) : t
}

/** 明早 9:00 */
export function tomorrow9(now: number): number {
  return atHour(now, 9, 1)
}

/**
 * 下周同一时间 = 7 天后、与 `now` **相同的时:分**。
 *
 * 原实现写死 9:00，与按钮文案「下周同一时间」不符 —— 20:15 点的
 * 「下周同一时间」应给出 20:15，而不是次日早上 9 点。
 */
export function nextWeekSameTime(now: number): number {
  const d = new Date(now)
  const h = d.getHours()
  const m = d.getMinutes()
  const target = new Date(startOfDay(now) + 7 * 86_400_000)
  target.setHours(h, m, 0, 0)
  return target.getTime()
}

/**
 * 时间戳 → `<input type="datetime-local">` 需要的 `YYYY-MM-DDTHH:mm`。
 *
 * 必须用本地时区的年月日时，不能用 toISOString（那是 UTC，
 * 东八区会整体早 8 小时，用户看到的时间永远不对）。
 */
export function toLocalInput(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  )
}

/** 快捷选项标签与时间，顺序即 UI 顺序 */
export function quickPicks(now: number): Array<[string, number]> {
  return [
    ['20 分钟后', in20Min(now)],
    ['1 小时后', in1Hour(now)],
    ['今晚 20:00', tonight(now)],
    ['明早 9:00', tomorrow9(now)],
    ['下周同一时间', nextWeekSameTime(now)],
  ]
}
