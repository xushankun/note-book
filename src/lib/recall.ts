/**
 * M-06「找回成功率」的判定器。
 *
 * **指标定义**（PRD 6.1 M-06 的单机化改写）：
 *   用户在搜索后 30 秒内，打开了**当次搜索结果里**的某条便笺 → 算一次「找回成功」。
 *   成功率 = 成功次数 ÷ 搜索次数。
 *
 * **为什么单独抽出来**：这条指标有三个容易写歪的细节，任何一个错了，
 * 数字都会失真但不会报错 ——
 *
 *   1. **30 秒窗口**：不算时间的「打开就记成功」会把「搜完没找到、随便点一条」
 *      也算成成功，指标只会虚高，等于没有；
 *   2. **必须属于当次结果集**：用户搜完 A 词，从托盘打开了另一个便笺 B，
 *      那是「别处打开」，不是「搜回来了」；
 *   3. **一次搜索只算一次**：同一个结果里连点三条，是「浏览」，不是「找回三次」。
 *      不限制的话重度用户会把比率刷到 >100%，指标失效。
 *
 * 这三条都做成纯函数行为，靠单测钉住；组件只管在正确的时机调用。
 */

/** 30 秒窗口。超过之后打开再算成功，就不能归因于这次搜索了。 */
export const RECALL_WINDOW_MS = 30_000

export interface RecallMark {
  /** 记下「这一批 id 是刚搜出来的」，并从此刻开始计时 */
  mark(ids: readonly string[]): void
  /**
   * 打开某条便笺时调用。
   * 满足「窗口内 + 属于当次结果 + 这次搜索还没被消费过」才返回 true，
   * 命中后立即失效（同一次搜索不会记第二次）。
   */
  consume(id: string): boolean
  /** 清空标记（查询被清空、或用户离开了搜索场景） */
  clear(): void
}

/**
 * @param now 取当前时间的函数；测试注入假时钟，生产用 Date.now。
 */
export function createRecallMark(now: () => number = () => Date.now()): RecallMark {
  let at: number | null = null
  let ids: Set<string> | null = null

  return {
    mark(list) {
      at = now()
      ids = new Set(list)
    },

    consume(id) {
      if (at === null || ids === null) return false

      // 超窗：连同标记一起清掉。留着没意义，还会让下一次判断多走一遍分支。
      if (now() - at > RECALL_WINDOW_MS) {
        at = null
        ids = null
        return false
      }

      if (!ids.has(id)) return false

      // 命中即消费：同一次搜索只记一次。不 clear 时间戳是为了让「窗口过期」
      // 仍然能自然生效，而不是靠一次额外的写操作。
      at = null
      ids = null
      return true
    },

    clear() {
      at = null
      ids = null
    },
  }
}
