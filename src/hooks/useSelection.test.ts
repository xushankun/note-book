// @vitest-environment jsdom
/** 批量整理的状态机：进入/退出、单选、范围选择、全选、失效剔除。 */

import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useSelection } from './useSelection'

const ORDER = ['a', 'b', 'c', 'd', 'e']

function setup() {
  return renderHook(() => useSelection())
}

describe('useSelection', () => {
  it('初始不激活且为空', () => {
    const { result } = setup()
    expect(result.current.active).toBe(false)
    expect(result.current.count).toBe(0)
  })

  it('进入时可带初始选中项（右键「多选」要立刻选中当前条）', () => {
    const { result } = setup()
    act(() => result.current.enter('b'))
    expect(result.current.active).toBe(true)
    expect(result.current.has('b')).toBe(true)
    expect(result.current.count).toBe(1)
  })

  it('进入时不带初始项则为空', () => {
    const { result } = setup()
    act(() => result.current.enter())
    expect(result.current.active).toBe(true)
    expect(result.current.count).toBe(0)
  })

  it('toggle 能来回勾选', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggle('a'))
    expect(result.current.has('a')).toBe(true)
    act(() => result.current.toggle('a'))
    expect(result.current.has('a')).toBe(false)
  })

  it('exit 清空选中并取消激活（否则下次进来还残留旧选中）', () => {
    const { result } = setup()
    act(() => result.current.enter('a'))
    act(() => result.current.toggle('b'))
    act(() => result.current.exit())
    expect(result.current.active).toBe(false)
    expect(result.current.count).toBe(0)
  })

  it('clear 只清选中、保持激活', () => {
    const { result } = setup()
    act(() => result.current.enter('a'))
    act(() => result.current.clear())
    expect(result.current.active).toBe(true)
    expect(result.current.count).toBe(0)
  })

  it('范围选择覆盖锚点到目标之间的全部条目（含两端）', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggleRange('b', 'd', ORDER))
    expect([...result.current.ids].sort()).toEqual(['b', 'c', 'd'])
  })

  it('范围选择反向也能覆盖（从下往上框）', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggleRange('d', 'b', ORDER))
    expect([...result.current.ids].sort()).toEqual(['b', 'c', 'd'])
  })

  it('锚点就是目标时退化为单条切换', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggleRange('c', 'c', ORDER))
    expect(result.current.count).toBe(1)
    act(() => result.current.toggleRange('c', 'c', ORDER))
    expect(result.current.count).toBe(0)
  })

  it('没有锚点时选目标那一条（用户没点过，从这条开始）', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggleRange(null, 'c', ORDER))
    expect(result.current.has('c')).toBe(true)
    expect(result.current.count).toBe(1)
  })

  it('锚点已不在列表里（搜索词变了）退化为单条，不误选一整段', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.toggleRange('zzz', 'c', ORDER))
    expect([...result.current.ids]).toEqual(['c'])
  })

  it('全选与全不选', () => {
    const { result } = setup()
    act(() => result.current.enter())
    act(() => result.current.setAll(ORDER, true))
    expect(result.current.count).toBe(ORDER.length)
    act(() => result.current.setAll(ORDER, false))
    expect(result.current.count).toBe(0)
  })

  it('prune 剔除已失效的 id（批量删完列表刷新后「已选 N」不能虚高）', () => {
    const { result } = setup()
    act(() => result.current.setAll(['a', 'b', 'c'], true))
    act(() => result.current.prune(['a', 'c'])) // b 已被删除
    expect([...result.current.ids].sort()).toEqual(['a', 'c'])
    expect(result.current.count).toBe(2)
  })

  it('prune 无变化时返回同一引用，避免列表刷新引起无谓重渲染', () => {
    const { result } = setup()
    act(() => result.current.setAll(['a', 'b'], true))
    const before = result.current.ids
    act(() => result.current.prune(['a', 'b', 'c']))
    expect(result.current.ids).toBe(before)
  })
})
