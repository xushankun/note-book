// @vitest-environment jsdom
/** useAutosave 的行为测试。
 *
 *  为什么这个 hook 值得用真实渲染来测（而不是只测 lib/autosave.ts 的纯函数）：
 *  纯函数部分测的是「队列怎么存」，而真正会出事的是「时序」——
 *  防抖到点后写的是哪条便笺、切换便笺时上一份有没有落盘、
 *  保存失败后会不会把内容丢掉。这些都只有把 hook 真跑起来才验证得到。
 *
 *  历史上真出过串稿 bug：切换后 A 的正文写进了 B。这里专门盯着这条。
 *
 *  ── 关于 fake timers ──
 *  一律用 advanceTimersByTimeAsync，不用 waitFor。原因：waitFor 内部靠真实
 *  时钟轮询，而 useFakeTimers 把时钟冻住了，两者一起用必然超时。异步版本
 *  会在推进定时器的同时 await 掉期间的微任务，正好是这里需要的语义。
 */

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutosave } from './useAutosave'
import type { Store } from './useStore'

/* 只 mock 后端边界。store 用假的但保留真实调用记录，
 * 这样能验证「hook 有没有在正确的时机通知 UI」。 */
const saveNote = vi.fn()
vi.mock('../lib/api', () => ({
  api: {
    saveNote: (...a: unknown[]) => saveNote(...a),
  },
}))

function fakeStore() {
  const state = {
    current: null,
    query: '',
    filterColor: null,
    saveState: 'idle' as const,
  }
  const calls: { saveState: unknown[][]; patchCurrent: unknown[][] } = { saveState: [], patchCurrent: [] }
  const store = {
    state,
    actions: {
      saveState: (...a: unknown[]) => calls.saveState.push(a),
      patchCurrent: (...a: unknown[]) => calls.patchCurrent.push(a),
      reload: () => Promise.resolve(),
    },
    dispatch: () => {},
  } as unknown as Store
  return { store, calls }
}

/** 推进时间并把期间的 promise 链跑完。 */
async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  saveNote.mockReset()
  saveNote.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useAutosave', () => {
  it('停止输入 600ms 后才落盘，中途再输入会重新计时', async () => {
    const { store } = fakeStore()
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('第一版'))
    await tick(400)
    // 还没到 600ms，一次都不该写
    expect(saveNote).not.toHaveBeenCalled()

    act(() => result.current.onChange('第二版'))
    await tick(400)
    // 重新计时后又过了 400ms，仍然不该写
    expect(saveNote).not.toHaveBeenCalled()

    await tick(300)
    expect(saveNote).toHaveBeenCalledTimes(1)
    // 只落最后那一版，中间态不写
    expect(saveNote).toHaveBeenCalledWith('n1', '第二版')
  })

  it('切换便笺时把上一份内容写回它自己的 id，不串到新便笺', async () => {
    const { store } = fakeStore()
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useAutosave(store, id),
      { initialProps: { id: 'A' } },
    )

    // 在 A 里输入，但不等防抖到点就切走
    act(() => result.current.onChange('写给 A 的字'))
    await act(async () => {
      rerender({ id: 'B' })
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(saveNote).toHaveBeenCalledWith('A', '写给 A 的字')
    // 关键断言：绝不能出现「B 收到了 A 的内容」
    expect(saveNote).not.toHaveBeenCalledWith('B', '写给 A 的字')
  })

  it('没有当前便笺时的输入被忽略，不会报错也不会落盘', async () => {
    const { store } = fakeStore()
    const { result } = renderHook(() => useAutosave(store, null))

    act(() => result.current.onChange('孤儿内容'))
    await tick(1000)
    expect(saveNote).not.toHaveBeenCalled()
    expect(result.current.isDirty()).toBe(false)
  })

  it('保存成功后回填 UI 并报 saved', async () => {
    const { store, calls } = fakeStore()
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('正文'))
    await tick(700)

    expect(calls.patchCurrent).toHaveLength(1)
    expect(calls.saveState.at(-1)?.[0]).toBe('saved')
    // 回填的内容必须与刚落盘的一致，否则编辑器会跳字
    expect((calls.patchCurrent[0]?.[0] as { content: string }).content).toBe('正文')
  })

  it('已切到别的便笺时，迟到的保存结果不覆盖当前正文', async () => {
    const { store, calls } = fakeStore()
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useAutosave(store, id),
      { initialProps: { id: 'A' } },
    )

    // 让保存悬停，模拟慢盘
    let release: (v: boolean) => void = () => {}
    saveNote.mockImplementation(() => new Promise<boolean>((r) => (release = r)))

    act(() => result.current.onChange('A 的正文'))
    await tick(700)

    // 保存还在飞行中就切到了 B
    await act(async () => {
      rerender({ id: 'B' })
      await vi.advanceTimersByTimeAsync(0)
    })
    // 此时迟到的保存返回了
    await act(async () => {
      release(true)
      await vi.advanceTimersByTimeAsync(0)
    })

    // 保存本身成功了，但不能回填 —— 用户已经在看 B，回填会把 B 的正文冲掉
    expect(calls.patchCurrent).toHaveLength(0)
    expect(calls.saveState.at(-1)?.[0]).toBe('saved')
  })

  it('保存失败会重试，重试用尽后报 fail 并保留内容待下次落盘', async () => {
    const { store, calls } = fakeStore()
    saveNote.mockRejectedValue(new Error('磁盘满'))

    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('重要内容'))
    await tick(700)
    // 3 次尝试之间要等退避（300ms、600ms），再多推进一点确保走完
    await tick(2000)

    expect(calls.saveState.at(-1)?.[0]).toBe('fail')
    expect(calls.saveState.at(-1)?.[1]).toContain('磁盘满')
    // 内容没丢：仍处于 dirty，下次 flush 会再试
    expect(result.current.isDirty()).toBe(true)
  })

  it('保存成功后再失败，错误信息会被清掉', async () => {
    const { store, calls } = fakeStore()
    saveNote.mockRejectedValueOnce(new Error('网络抖动'))
    saveNote.mockResolvedValue(true)

    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('第一次'))
    await tick(700)
    await tick(2000)

    expect(calls.saveState.at(-1)?.[0]).toBe('saved')
    // saved 时第二个参数必须是 null，否则界面会一直挂着旧的错误提示
    expect(calls.saveState.at(-1)?.[1]).toBeNull()
  })

  it('flush 能不等防抖立即落盘（切便笺/失焦时用）', async () => {
    const { store } = fakeStore()
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('马上要走'))
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.flush()
    })

    expect(ok).toBe(true)
    expect(saveNote).toHaveBeenCalledWith('n1', '马上要走')
  })

  it('没有改动时 flush 不发请求（避免无意义的写盘）', async () => {
    const { store } = fakeStore()
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.flush()
    })
    expect(saveNote).not.toHaveBeenCalled()
    // 本来就没有待写内容 —— 调用方可以放心继续
    expect(ok).toBe(true)
  })

  it('保存失败重试耗尽后 flush() 返回 false，内容仍在 pending，恢复后能再落盘', async () => {
    const { store, calls } = fakeStore()
    saveNote.mockRejectedValue(new Error('磁盘满'))
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('不能丢的字'))

    let ok: boolean | undefined
    await act(async () => {
      const flushing = result.current.flush()
      // flush 会立即发起第一次尝试，之后两次重试靠 300ms / 600ms 退避
      await vi.advanceTimersByTimeAsync(1000)
      ok = await flushing
    })

    expect(ok).toBe(false)
    expect(calls.saveState.at(-1)?.[0]).toBe('fail')
    expect(result.current.isDirty()).toBe(true)
    // 三次尝试都是同一份内容，没有因失败被清空
    expect(saveNote).toHaveBeenCalledTimes(3)
    expect(saveNote).toHaveBeenLastCalledWith('n1', '不能丢的字')

    // 磁盘恢复后不用等自动重试计时器：再 flush 一次就能把原内容落盘
    saveNote.mockReset().mockResolvedValue(true)
    let ok2: boolean | undefined
    await act(async () => {
      ok2 = await result.current.flush()
    })
    expect(ok2).toBe(true)
    expect(saveNote).toHaveBeenCalledWith('n1', '不能丢的字')
    expect(result.current.isDirty()).toBe(false)
  })

  it('保存进行中再调 flush：两个调用都等同一轮，失败时都返回 false', async () => {
    const { store } = fakeStore()
    saveNote.mockRejectedValue(new Error('磁盘满'))
    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('重要内容'))

    await act(async () => {
      const first = result.current.flush()
      const second = result.current.flush()
      await vi.advanceTimersByTimeAsync(1000)
      expect(await first).toBe(false)
      expect(await second).toBe(false)
    })
    expect(result.current.isDirty()).toBe(true)
    expect(saveNote).toHaveBeenCalledTimes(3)
  })

  it('保存期间继续输入的内容不会被丢弃，同一轮循环里补写', async () => {
    const { store } = fakeStore()
    let release: (v: boolean) => void = () => {}
    saveNote.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)))

    const { result } = renderHook(() => useAutosave(store, 'n1'))

    act(() => result.current.onChange('第一笔'))
    await tick(700)
    // 第一次保存卡住时又打了字
    act(() => result.current.onChange('第二笔'))
    // 放行第一次保存，doSave 的 while 会继续消费队列里的第二笔
    await act(async () => {
      release(true)
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(saveNote).toHaveBeenCalledWith('n1', '第二笔')
    expect(saveNote).toHaveBeenCalledTimes(2)
  })

  it('返回对象与回调在重渲染、actions 身份变化时保持稳定（关窗监听不重挂）', () => {
    const { store } = fakeStore()
    const { result, rerender } = renderHook(
      ({ s }: { s: Store }) => useAutosave(s, 'n1'),
      { initialProps: { s: store } },
    )
    const first = result.current

    rerender({ s: store })
    expect(result.current).toBe(first)
    expect(result.current.flush).toBe(first.flush)
    expect(result.current.onChange).toBe(first.onChange)
    expect(result.current.discard).toBe(first.discard)
    expect(result.current.isDirty).toBe(first.isDirty)

    // useStore 的 actions 会随查询条件变化而换身份；保存回调不能跟着换。
    const nextStore = {
      ...store,
      actions: {
        ...store.actions,
      },
    } as unknown as Store
    rerender({ s: nextStore })
    expect(result.current).toBe(first)
    expect(result.current.flush).toBe(first.flush)
  })
})
