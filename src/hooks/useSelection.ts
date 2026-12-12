/**
 * 多选 / 批量整理的状态。
 *
 * **它补的是哪个缺口**：PRD 风险登记册里 RK-02「便笺越存越多导致找不到」
 * 是全册最高风险（概率 4 × 影响 4 = 16）。登记的缓解措施是「全文搜索 +
 * 空结果引导 + 超万条提示」—— 但那三条只能帮用户**找到**，不能帮他**减量**。
 * 攒到几千条时用户唯一的出路是一条一条删，于是"整理"这件事的成本随数量
 * 线性上升，风险缓解措施实际上是缺的。批量整理补的就是这个。
 *
 * **为什么做成「选择模式」而不是 Ctrl+点击累积**：
 *   - 普通点击在列表里的语义是「打开这条」，不能改。加修饰键累积等于让用户
 *     记住一个隐藏手势，而整理是低频操作，低频 + 隐藏手势 = 没人会发现；
 *   - 选择模式有显式入口和可见的退出方式（Esc / 取消），符合"操作可逆"；
 *   - 进入后行内出现复选框，"点击 = 勾选"是所有人熟悉的手势。
 *
 * **为什么状态放在 hook 而不是 store 的 reducer 里**：它是纯 UI 瞬时状态，
 * 不需要跨组件共享，也不持久化。塞进全局 reducer 会让那个已经很长的
 * switch 再多五个分支，还得改一堆 reducer 测试。
 */

import { useCallback, useMemo, useState } from 'react'

export interface Selection {
  /** 是否处于选择模式（决定行内是否显示复选框） */
  active: boolean
  /** 已选中的 id。用 Set 而不是数组：勾选/取消是高频操作，数组 contains 是 O(n) */
  ids: Set<string>
  count: number
  has: (id: string) => boolean
  /** 进入选择模式，可带初始选中项（右键「多选」时先选中该条） */
  enter: (initial?: string) => void
  /** 退出并清空。取消/删除完成后都要走这里，避免下次进来还残留旧选中 */
  exit: () => void
  toggle: (id: string) => void
  /**
   * 范围选择：从锚点到目标之间的连续区间。
   * 锚点不存在时退化为单条切换 —— 用户没点过任何一条就想框选，
   * 最合理的解释是"从这条开始"，而不是什么都不做。
   */
  toggleRange: (anchorId: string | null, targetId: string, order: string[]) => void
  /** 可见范围内全选 / 全不选 */
  setAll: (ids: string[], on: boolean) => void
  clear: () => void
  /**
   * 剔除已不存在的 id。
   *
   * 必须做：批量删除后列表刷新，选中集合里会留下已删除的 id。
   * 不清的话「已选 N 条」会虚高，而点删除时后端会静默跳过它们
   * （`trash_many` 对不存在的 id 返回不计入），用户会觉得"删了但没删干净"。
   */
  prune: (existing: readonly string[]) => void
}

export function useSelection(): Selection {
  const [active, setActive] = useState(false)
  const [ids, setIds] = useState<Set<string>>(() => new Set())

  const enter = useCallback((initial?: string) => {
    setActive(true)
    setIds(initial ? new Set([initial]) : new Set())
  }, [])

  const exit = useCallback(() => {
    setActive(false)
    setIds(new Set())
  }, [])

  const clear = useCallback(() => setIds(new Set()), [])

  const toggle = useCallback((id: string) => {
    setIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleRange = useCallback((anchorId: string | null, targetId: string, order: string[]) => {
    if (!anchorId || anchorId === targetId) {
      setIds((prev) => {
        const next = new Set(prev)
        if (next.has(targetId)) next.delete(targetId)
        else next.add(targetId)
        return next
      })
      return
    }
    const a = order.indexOf(anchorId)
    const b = order.indexOf(targetId)
    if (a < 0 || b < 0) {
      // 锚点已经不在当前列表里（搜索词变了、被删了），退化为单条
      setIds((prev) => new Set(prev).add(targetId))
      return
    }
    const [lo, hi] = a < b ? [a, b] : [b, a]
    setIds((prev) => {
      const next = new Set(prev)
      for (let i = lo; i <= hi; i++) {
        const id = order[i]
        if (id) next.add(id)
      }
      return next
    })
  }, [])

  const setAll = useCallback((list: string[], on: boolean) => {
    setIds(on ? new Set(list) : new Set())
  }, [])

  const prune = useCallback((existing: readonly string[]) => {
    const alive = new Set(existing)
    setIds((prev) => {
      // 先算再决定要不要 setState：没有变化时返回同一个引用，
      // 避免每次列表刷新都触发一轮无意义的重渲染
      let changed = false
      for (const id of prev) {
        if (!alive.has(id)) {
          changed = true
          break
        }
      }
      if (!changed) return prev
      const next = new Set<string>()
      for (const id of prev) if (alive.has(id)) next.add(id)
      return next
    })
  }, [])

  const has = useCallback((id: string) => ids.has(id), [ids])

  return useMemo(
    () => ({
      active,
      ids,
      count: ids.size,
      has,
      enter,
      exit,
      toggle,
      toggleRange,
      setAll,
      clear,
      prune,
    }),
    [active, ids, has, enter, exit, toggle, toggleRange, setAll, clear, prune],
  )
}
