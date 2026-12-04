import { describe, expect, it } from 'vitest'
import {
  DEBOUNCE_MS,
  MAX_RETRY,
  PendingQueue,
  RETRY_DELAY_MS,
  retryDelay,
  shouldPatchCurrent,
  shouldRetry,
} from './autosave'

describe('PendingQueue', () => {
  it('无便笺 id 时拒绝入队（避免写到未知目标）', () => {
    const q = new PendingQueue()
    expect(q.push(null, '内容')).toBe(false)
    expect(q.has()).toBe(false)
  })

  it('入队后能被取出，取出的 job 带 id', () => {
    const q = new PendingQueue()
    expect(q.push('n1', 'hello')).toBe(true)
    expect(q.take()).toEqual({ id: 'n1', content: 'hello' })
  })

  it('取出后队列清空（不会重复写同一份）', () => {
    const q = new PendingQueue()
    q.push('n1', 'a')
    q.take()
    expect(q.has()).toBe(false)
    expect(q.take()).toBeNull()
  })

  it('连续入队只保留最后一份（覆盖而非追加）', () => {
    const q = new PendingQueue()
    q.push('n1', '第一版')
    q.push('n1', '第二版')
    q.push('n1', '第三版')
    expect(q.peek()?.content).toBe('第三版')
  })

  it('切换便笺后入队，id 跟着换（这是防串稿的关键）', () => {
    const q = new PendingQueue()
    q.push('A', 'A 的正文')
    // 模拟防抖还没到点就切到了 B 并继续输入
    q.push('B', 'B 的正文')
    const job = q.take()
    expect(job).toEqual({ id: 'B', content: 'B 的正文' })
  })

  it('用 A 入队后切到 B，取出时 id 仍是 A（内容不会错位）', () => {
    const q = new PendingQueue()
    q.push('A', 'A 的正文')
    const job = q.take()
    expect(job?.id).toBe('A')
  })

  it('restore 只在队列为空时生效（不覆盖更新的内容）', () => {
    const q = new PendingQueue()
    q.push('n1', '新内容')
    q.restore({ id: 'n1', content: '旧内容' })
    expect(q.peek()?.content).toBe('新内容')
  })

  it('restore 在队列为空时把失败任务放回', () => {
    const q = new PendingQueue()
    q.restore({ id: 'n1', content: '失败的内容' })
    expect(q.peek()?.content).toBe('失败的内容')
  })

  it('clear 清空队列', () => {
    const q = new PendingQueue()
    q.push('n1', 'x')
    q.clear()
    expect(q.has()).toBe(false)
  })

  it('peek 不改变队列状态', () => {
    const q = new PendingQueue()
    q.push('n1', 'x')
    q.peek()
    q.peek()
    expect(q.has()).toBe(true)
  })

  it('内容为空串也会被当作有效任务（空内容不落盘由调用方判断）', () => {
    const q = new PendingQueue()
    expect(q.push('n1', '')).toBe(true)
    expect(q.peek()).toEqual({ id: 'n1', content: '' })
  })
})

describe('retryDelay', () => {
  it('第 1 次失败等 300ms', () => {
    expect(retryDelay(0)).toBe(300)
  })

  it('第 2 次失败等 600ms', () => {
    expect(retryDelay(1)).toBe(600)
  })

  it('递增而非固定间隔（避免瞬时故障时硬撞）', () => {
    expect(retryDelay(1)).toBeGreaterThan(retryDelay(0))
  })
})

describe('shouldRetry', () => {
  it('前两次失败还要重试', () => {
    expect(shouldRetry(0)).toBe(true)
    expect(shouldRetry(1)).toBe(true)
  })

  it('第三次失败不再重试（总尝试次数 = MAX_RETRY）', () => {
    expect(shouldRetry(2)).toBe(false)
    expect(shouldRetry(MAX_RETRY - 1)).toBe(false)
  })

  it('常量关系正确', () => {
    expect(MAX_RETRY).toBe(3)
    expect(RETRY_DELAY_MS).toBe(2000)
    expect(DEBOUNCE_MS).toBe(600)
  })
})

describe('shouldPatchCurrent', () => {
  it('仍停留在同一条便笺时回填', () => {
    expect(shouldPatchCurrent('n1', 'n1')).toBe(true)
  })

  it('已经切走时不回填（否则会覆盖用户当前正在编辑的新便笺）', () => {
    expect(shouldPatchCurrent('n2', 'n1')).toBe(false)
  })

  it('当前无选中时不回填', () => {
    expect(shouldPatchCurrent(null, 'n1')).toBe(false)
  })

  it('id 相同但大小写不同视为不同便笺', () => {
    expect(shouldPatchCurrent('N1', 'n1')).toBe(false)
  })
})
