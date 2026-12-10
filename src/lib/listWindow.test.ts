import { describe, expect, it } from 'vitest'
import { ESTIMATED_ROW_H, indexAtOffset, offsetsOf, totalOf, windowOf } from './listWindow'

const uniform = (n: number, h = 40) => new Array(n).fill(h) as number[]

describe('listWindow 几何', () => {
  it('前缀和：每行顶部与总高度', () => {
    const o = offsetsOf([40, 60, 20])
    expect(o).toEqual([0, 40, 100, 120])
    expect(totalOf(o)).toBe(120)
  })

  it('负高度按 0 算（测量失败时不至于把列表撑乱）', () => {
    expect(offsetsOf([40, -10, 20])).toEqual([0, 40, 40, 60])
  })

  it('空 offsets 的总高度是 0（调用方不必先判空）', () => {
    expect(totalOf([])).toBe(0)
  })

  it('空列表里任何 Y 都落在第 0 行之前', () => {
    expect(indexAtOffset(100, [0])).toBe(0)
  })

  it('空列表不渲染任何行', () => {
    expect(windowOf(0, 300, offsetsOf([]))).toEqual({ start: 0, end: 0 })
  })

  it('视口在顶部时从头开始，并带上 overscan', () => {
    const o = offsetsOf(uniform(100))
    const w = windowOf(0, 200, o, 3)
    expect(w.start).toBe(0)
    // 200px / 40 = 5 行可见（行 0..4），加 3 行 overscan
    expect(w.end).toBe(8)
  })

  it('滚动到中部时只渲染附近的行', () => {
    const o = offsetsOf(uniform(1000))
    const w = windowOf(40 * 500, 200, o, 2)
    // 可见 500..504（505 的顶部正好等于视口底，不算可见），再各带 2 行 overscan
    expect(w.start).toBe(498)
    expect(w.end).toBe(507)
  })

  it('滚到底部时不越界', () => {
    const o = offsetsOf(uniform(50))
    const w = windowOf(40 * 49, 400, o, 10)
    expect(w.end).toBe(50)
    expect(w.start).toBeLessThanOrEqual(49)
  })

  it('视口比内容还高时渲染全部', () => {
    const o = offsetsOf(uniform(5))
    expect(windowOf(0, 1000, o, 0)).toEqual({ start: 0, end: 5 })
  })

  it('indexAtOffset 按行中线判定插入点', () => {
    const o = offsetsOf([40, 40, 40]) // 中线 20 / 60 / 100
    expect(indexAtOffset(0, o)).toBe(0)
    expect(indexAtOffset(19, o)).toBe(0)
    expect(indexAtOffset(21, o)).toBe(1)
    expect(indexAtOffset(61, o)).toBe(2)
    expect(indexAtOffset(120, o)).toBe(3)
  })

  it('落在末行中线下半段时插到末尾（而不是倒数第二行之前）', () => {
    // 中线 22 / 66 / 110，总高 132
    const o = offsetsOf([44, 44, 44])
    // 120 还在最后一行内部，但已过它的中线 —— 语义上就是「插到末尾」
    expect(indexAtOffset(120, o)).toBe(3)
    expect(indexAtOffset(131, o)).toBe(3)
    // 中线之前仍然是那一行
    expect(indexAtOffset(100, o)).toBe(2)
  })

  it('变高列表的插入点也按各自中线算', () => {
    const o = offsetsOf([40, 100, 40]) // 中线 20 / 90 / 140
    expect(indexAtOffset(80, o)).toBe(1)
    expect(indexAtOffset(100, o)).toBe(2)
  })

  it('估计行高是个正数，且够用来占位', () => {
    expect(ESTIMATED_ROW_H).toBeGreaterThan(30)
  })
})
