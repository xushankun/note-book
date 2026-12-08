/** 极轻量打点：把「启动/切换有多快」变成可读数字，而不是凭感觉。
 *
 *  为什么值得放进生产包：这个应用没有遥测（隐私定位决定的，不打算改），
 *  所以性能只能在本机量。把几个关键时刻记在内存里，e2e 和手动排查时
 *  读出来即可 —— 成本是几十字节和一次数组 push，远低于"凭感觉调优"
 *  的代价。
 *
 *  约定：
 *    - 只记 `performance.now()` 的整数毫秒，不做任何计算或聚合
 *    - 打点失败绝不影响功能（整段 try 包住）
 *    - 不写入磁盘、不上报，页面关闭即消失
 */

export interface PerfEntry {
  name: string
  /** 相对页面导航起点的毫秒数 */
  t: number
}

const buf: PerfEntry[] = []

/** 把缓冲区挂到 window 上，供 CDP（e2e / 手动排查）读取。 */
function attach(): void {
  if (typeof window === 'undefined') return
  ;(window as unknown as { __perf?: PerfEntry[] }).__perf = buf
}

export function perfMark(name: string): void {
  try {
    buf.push({ name, t: Math.round(performance.now()) })
    attach()
  } catch {
    /* 打点不能成为故障点 */
  }
}

/** 读取全部打点（调试用；e2e 走 window.__perf）。 */
export function perfEntries(): PerfEntry[] {
  return buf
}

/** 两个打点之间的毫秒数；任一端缺失返回 null，调用方自行决定怎么展示。 */
export function perfGap(from: string, to: string): number | null {
  const a = buf.find((e) => e.name === from)
  const b = buf.find((e) => e.name === to)
  if (!a || !b) return null
  return b.t - a.t
}

attach()
