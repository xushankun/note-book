// @vitest-environment jsdom
/** 字体加载与注册。
 *
 *  这个模块的价值全在**顺序**上：必须等 `face.load()` 完成才 `add`，
 *  否则换成它的那一刻字体还没解码，浏览器先用回退字体排版、
 *  文件到了再重排 —— 用户看到的是「切了字体，闪一下才变」。
 *  中文字体十几 MB 时这个闪烁非常明显。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetRegisteredForTests, awaitingFont, useFontLoader } from './fontLoader'

const api = vi.hoisted(() => ({ readFont: vi.fn() }))
vi.mock('./api', () => ({ api }))

/** 可控的 FontFace 替身。
 *
 *  jsdom 没有真的字体解码器，`new FontFace` 会抛。这里用一个能手动
 *  控制 resolve/reject 的假实现，才能测「等 load 完才 add」这件事。
 */
interface FakeFace {
  family: string
  load: () => Promise<unknown>
  resolve: () => void
  reject: () => void
  added: boolean
}

let faces: FakeFace[] = []
let fontsAdd: ReturnType<typeof vi.fn>
/** true = 构造后下一微任务自动成功（默认）；
 *  false = 挂住，等用例手动 resolve/reject。测失败路径必须用 false，
 *  否则微任务先跑了成功分支，后面的 reject 就是空操作。 */
let autoSucceed = true

function installFontFace() {
  faces = []
  autoSucceed = true
  class FakeFontFace {
    family: string
    added = false
    resolve!: () => void
    reject!: () => void
    private p: Promise<unknown>

    constructor(family: string) {
      this.family = family
      this.p = new Promise((res, rej) => {
        this.resolve = () => res(this)
        this.reject = () => rej(new Error('decode failed'))
      })
      const self = this
      if (autoSucceed) queueMicrotask(() => self.resolve())
      faces.push(this as unknown as FakeFace)
    }

    load() {
      return this.p
    }
  }
  vi.stubGlobal('FontFace', FakeFontFace)
}

function fontBytes(n = 8): ArrayBuffer {
  return new Uint8Array(n).buffer as ArrayBuffer
}

beforeEach(() => {
  // 模块级 registered 会跨用例残留：不清的话，上一个用例注册过的 id
  // 会让下一个用例读到「已经注册过」而跳过，断言随执行顺序变红/变绿。
  __resetRegisteredForTests()
  installFontFace()
  api.readFont.mockReset().mockResolvedValue(fontBytes())
  // jsdom **没有** URL.createObjectURL（探针确认是 undefined）。
  // 必须自己补，否则 Blob 那一步直接抛，整个注册流程静默失败。
  const created: string[] = []
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => {
      created.push(`blob:${created.length}`)
      return created[created.length - 1]
    },
    revokeObjectURL: vi.fn(),
  })

  // jsdom **也没有** document.fonts（探针确认是 undefined），
  // 真实浏览器里都有。补一个能记账的替身，才能验证「确实 add 进去了」。
  fontsAdd = vi.fn()
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { add: fontsAdd },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useFontLoader 批量注册', () => {
  it('列表里的字体全部注册，并进 ready', async () => {
    const { result } = renderHook(() =>
      useFontLoader([
        { id: 'f1', ext: 'ttf' },
        { id: 'f2', ext: 'woff2' },
      ]),
    )

    await waitFor(() => expect(result.current.ready.size).toBe(2))
    // DEBUG
    expect(result.current.ready.has('f1')).toBe(true)
    expect(result.current.ready.has('f2')).toBe(true)
    // 用「读过哪些 id」而不是精确次数：effect 可能重跑，
    // 但每个字体都必须被读到过至少一次
    const readIds = new Set(api.readFont.mock.calls.map((c) => c[0]))
    expect(readIds).toEqual(new Set(['f1', 'f2']))
  })

  it('注册到 document.fonts 的 family 名带 nb-custom 前缀', async () => {
    const { result } = renderHook(() => useFontLoader([{ id: 'abc', ext: 'otf' }]))
    await waitFor(() => expect(result.current.ready.size).toBe(1))

    expect(faces[0]!.family).toBe('nb-custom-abc')
    // 只有真的 add 进去，CSS 里写那个 family 名才有效。
    // 不断言精确次数：effect 在 StrictMode 下会跑两遍，
    // 关键是「加进去了」而不是「只加了一次」。
    expect(fontsAdd).toHaveBeenCalled()
    expect((fontsAdd.mock.calls[0]![0] as { family: string }).family).toBe('nb-custom-abc')
  })

  it('空列表不读文件、不报错', async () => {
    const { result } = renderHook(() => useFontLoader([]))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(api.readFont).not.toHaveBeenCalled()
    expect(result.current.ready.size).toBe(0)
  })

  it('列表是 undefined 也不崩（老快照/假 store 可能没有这个字段）', async () => {
    const { result } = renderHook(() =>
      useFontLoader(undefined as unknown as Array<{ id: string; ext: string }>),
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.ready.size).toBe(0)
  })

  it('单个字体解码失败不影响其他字体', async () => {
    // 挂住自动成功：否则微任务先跑完成功分支，reject 就成了空操作
    autoSucceed = false
    const { result } = renderHook(() =>
      useFontLoader([
        { id: 'bad', ext: 'ttf' },
        { id: 'good', ext: 'ttf' },
      ]),
    )

    // 注册是**串行**的（effect 里 for + await）：第一个处理完才构造第二个。
    // 所以先等 bad、让它失败，good 才会出现。
    await waitFor(() => expect(faces.length).toBe(1))
    expect(faces[0]!.family).toBe('nb-custom-bad')
    faces[0]!.reject()

    await waitFor(() => expect(faces.length).toBe(2))
    expect(faces[1]!.family).toBe('nb-custom-good')
    faces[1]!.resolve()

    await waitFor(() => expect(result.current.ready.has('good')).toBe(true))
    // 坏了的不进 ready（设置页据此标「未加载」），但不该让整个流程中断
    expect(result.current.ready.has('bad')).toBe(false)
  })

  it('文件读回来是空的（被外部删了）就不注册', async () => {
    api.readFont.mockResolvedValue(new ArrayBuffer(0))
    const { result } = renderHook(() => useFontLoader([{ id: 'gone', ext: 'ttf' }]))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.ready.size).toBe(0)
  })

  it('注册进行中不重复读文件（effect 重跑不能把同一字体读两遍）', async () => {
    // 这条守住一个真实 bug：没有 inflight 标记时，effect 重跑会把
    // 「还没注册完」当成「还没注册」，再发一次 readFont 并 new 一个
    // FontFace —— 十几 MB 的文件被并发读两次，document.fonts 里
    // 还会留下两份同名字体。StrictMode 下必现。
    autoSucceed = false
    const { result, rerender } = renderHook(({ fonts }) => useFontLoader(fonts), {
      initialProps: { fonts: [{ id: 'slow', ext: 'ttf' }] },
    })

    await waitFor(() => expect(faces.length).toBe(1))
    // 第一次还在等解码时，触发 effect 重跑
    rerender({ fonts: [{ id: 'slow', ext: 'ttf' }] })
    await act(async () => {
      await Promise.resolve()
    })

    expect(faces.length).toBe(1)
    expect(api.readFont).toHaveBeenCalledTimes(1)

    faces[0]!.resolve()
    await waitFor(() => expect(result.current.ready.has('slow')).toBe(true))
  })

  it('已经注册过的不重复读文件（避免每次列表变化重读几十 MB）', async () => {
    const { result, rerender } = renderHook(({ fonts }) => useFontLoader(fonts), {
      initialProps: { fonts: [{ id: 'f1', ext: 'ttf' }] },
    })
    await waitFor(() => expect(result.current.ready.size).toBe(1))
    const baseline = api.readFont.mock.calls.length

    // 列表内容不变、只是引用换了（reload 后常见）
    rerender({ fonts: [{ id: 'f1', ext: 'ttf' }] })
    await act(async () => {
      await Promise.resolve()
    })
    // 已经注册过的不该再多读
    expect(api.readFont.mock.calls.length).toBe(baseline)
  })
})

describe('useFontLoader.register（导入后立刻注册）', () => {
  it('显式注册成功的字体进 ready 并返回 true', async () => {
    const { result } = renderHook(() => useFontLoader([]))
    let ok = false
    await act(async () => {
      ok = await result.current.register('new1', 'woff2')
    })
    expect(ok).toBe(true)
    expect(result.current.ready.has('new1')).toBe(true)
  })

  it('解码失败返回 false，不把 id 放进 ready', async () => {
    autoSucceed = false
    const { result } = renderHook(() => useFontLoader([]))
    let p: Promise<boolean>
    act(() => {
      p = result.current.register('bad', 'ttf')
    })
    await waitFor(() => expect(faces.length).toBe(1))
    faces[0]!.reject()

    let ok = true
    await act(async () => {
      ok = await p!
    })
    expect(ok).toBe(false)
    expect(result.current.ready.has('bad')).toBe(false)
  })
})

describe('useFontLoader.forget（删除字体）', () => {
  it('forget 后从 ready 里移除', async () => {
    const { result } = renderHook(() => useFontLoader([{ id: 'f1', ext: 'ttf' }]))
    await waitFor(() => expect(result.current.ready.has('f1')).toBe(true))

    act(() => result.current.forget('f1'))
    expect(result.current.ready.has('f1')).toBe(false)
  })

  it('forget 后可以重新注册（内部标记也被清掉）', async () => {
    const { result } = renderHook(() => useFontLoader([]))
    await act(async () => {
      await result.current.register('f1', 'ttf')
    })
    act(() => result.current.forget('f1'))

    api.readFont.mockClear()
    let ok = false
    await act(async () => {
      ok = await result.current.register('f1', 'ttf')
    })
    // 如果内部 registered 没清，这里会直接返回 true 而不重读文件
    expect(api.readFont).toHaveBeenCalledTimes(1)
    expect(ok).toBe(true)
  })
})

describe('awaitingFont', () => {
  it('预设字体永远不在等待', () => {
    expect(awaitingFont('system', new Set())).toBe(false)
    expect(awaitingFont('kaiti', new Set())).toBe(false)
    expect(awaitingFont(undefined, new Set())).toBe(false)
  })

  it('自导入字体未就绪时为 true，就绪后为 false', () => {
    expect(awaitingFont('custom:f1', new Set())).toBe(true)
    expect(awaitingFont('custom:f1', new Set(['f1']))).toBe(false)
  })
})
