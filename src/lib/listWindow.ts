/**
 * 变高列表的几何计算（纯函数）。
 *
 * 为什么不按固定行高算：列表项的高度由内容决定（标题可能两行、副行可能带
 * 「置顶 · / 已错过 ·」前缀），实测同一屏里能差 20px。按常量算出来的落点会
 * 越往下越偏，最后拖到列表底部时插入位置完全不对。
 *
 * 所以这里只做三件事：把「每行多高」变成前缀和、由滚动位置算出要渲染哪一段、
 * 由 Y 坐标反查落在第几行。都是纯函数，拖动命中与虚拟滚动共用同一份实现 ——
 * 各处各算一遍必然漂移。
 */

/** 一屏都还没量出来时的兜底行高（列表项两行文字 + 内边距的常见值）。
 *
 *  只用于首帧：量到第一屏之后，调用方改用「已测行的平均值」估算未测行
 *  （见 Sidebar 的 avgH）。写死常量会让未测部分整体偏短，拖到最底落不到底。 */
export const ESTIMATED_ROW_H = 44

/** 前缀和：offsets[i] 是第 i 行的顶部，offsets[n] 是总高度。长度 n+1。 */
export function offsetsOf(heights: number[]): number[] {
  const out = new Array<number>(heights.length + 1)
  out[0] = 0
  for (let i = 0; i < heights.length; i++) out[i + 1] = out[i]! + Math.max(0, heights[i]!)
  return out
}

export function totalOf(offsets: number[]): number {
  return offsets.length ? offsets[offsets.length - 1]! : 0
}

/**
 * 当前视口该渲染 [start, end)。
 *
 * overscan 是上下各多渲染几行：滚动时先有内容再补，不然快速拖动滚动条会看到
 * 一片空白。start/end 都夹在 [0, n] 内，空列表返回 {start:0,end:0}。
 */
export function windowOf(
  scrollTop: number,
  viewport: number,
  offsets: number[],
  overscan = 8,
): { start: number; end: number } {
  const n = Math.max(0, offsets.length - 1)
  if (n === 0) return { start: 0, end: 0 }
  const top = Math.max(0, scrollTop)
  const bottom = top + Math.max(0, viewport)

  // 二分：第一个 bottom > top 的行 —— 即视口顶部的行
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid + 1]! > top) hi = mid
    else lo = mid + 1
  }
  const first = lo

  // 第一个 offsets[i] >= bottom 的行就是视口下方第一行
  let lo2 = first
  let hi2 = n
  while (lo2 < hi2) {
    const mid = (lo2 + hi2) >> 1
    if (offsets[mid]! >= bottom) hi2 = mid
    else lo2 = mid + 1
  }
  const last = lo2

  return { start: Math.max(0, first - overscan), end: Math.min(n, last + overscan) }
}

/**
 * Y 坐标（相对内容顶部，已加过 scrollTop）落在第几行。
 *
 * 返回「插到第几行之前」的语义与拖动一致：落在第 i 行的中线之前返回 i，
 * 否则继续看下一行；超出末行返回 n。
 */
export function indexAtOffset(y: number, offsets: number[]): number {
  const n = Math.max(0, offsets.length - 1)
  if (n === 0) return 0
  if (y <= 0) return 0
  if (y >= totalOf(offsets)) return n
  /* 搜索空间是 [0, n)，不是 [0, n-1]：答案可能是 n（插到末尾）。
   * 写成 n-1 时，落在末行中线以下的 y 会返回 n-1 —— 表现是「拖到最后一条
   * 下面」永远插不到末尾，只能插到倒数第二条之前。y >= 总高度时被上面的
   * 短路挡住了，所以这个差一错误只在末行的下半段才现形，很难碰。 */
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const midLine = (offsets[mid]! + offsets[mid + 1]!) / 2
    if (y < midLine) hi = mid
    else lo = mid + 1
  }
  return lo
}
