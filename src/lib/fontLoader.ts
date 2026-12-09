/** 加载并注册用户自导入的字体。
 *
 *  为什么要单独一层：`FontFace` 是**异步**的，`document.fonts.add()` 只是
 *  把 face 挂上去，字体文件还没解码。此时把 font-family 换成它，浏览器
 *  会先拿回退字体排版，等文件好了再重排 —— 表现为「切了字体，先是旧样子，
 *  一两秒后闪一下才变」，中文字体十几 MB 时尤其明显。
 *
 *  所以这里 `await face.load()` 完再 add：换成它的那一刻字体已就绪。
 *
 *  为什么不用 CSS `@font-face { src: url(asset://...) }`：
 *  那需要给 tauri.conf 配 assetProtocol scope，是一段跨平台 glob；
 *  配错了只在打包后炸（开发时 devUrl 下根本不走这个协议）。
 *  走 IPC 取字节 + Blob URL，行为在开发和打包后完全一致。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { customFamilyName, customFontId, formatHint, isCustomFont } from './fonts'

/** 已经注册过的 family 名。同一份字体不重复注册 —— 重复 add 会留下
 *  多份 FontFace，名字相同但内部是不同对象，切换字体时内存里越积越多。 */
const registered = new Set<string>()

/** 清空注册记录。**只给测试用** —— 模块级 Set 会跨用例残留，
 *  上一个用例注册过的 id 会让下一个用例「凭空成功」或「凭空跳过」。 */
export function __resetRegisteredForTests(): void {
  registered.clear()
  inflight.clear()
}

/** 正在注册中的 family 名 → 该次注册的 Promise。
 *
 *  没有这个表，effect 每次重跑都会把「还没注册完」的字体当成
 *  「还没注册」再发一遍 readFont + new FontFace —— 十几 MB 的字体
 *  被并发读两次，还会在 document.fonts 里留下两份同名字体。
 *  这个 bug 在 React 18 StrictMode 下必现（effect 会跑两遍）。
 *
 *  存 Promise 而不是只标记「在跑」：重入方要能拿到同一份结果，
 *  否则它会把「还在跑」误判成「不可用」。
 */
const inflight = new Map<string, Promise<boolean>>()

/** 注册单个字体，返回是否可用。
 *
 *  `blobUrl` 用完立刻 revoke：FontFace 构造时已经把数据读进去了，
 *  URL 只是个运输通道。不 revoke 就是每导一次字体泄漏一次文件大小的内存。
 */
async function registerOne(id: string, ext: string): Promise<boolean> {
  const family = customFamilyName(id)
  if (registered.has(family)) return true

  // 已经在注册中：返回**同一个** Promise，而不是直接 false。
  //
  // 直接 false 会让重入的那次调用以为"这个字体不可用"，
  // 于是它的 ready 集合永远等不到这个 id —— 表现为「字体其实注册成功了，
  // 但设置页一直标着未加载」。共享 Promise 则所有调用方拿到同一个结果。
  const running = inflight.get(family)
  if (running) return running

  const task = (async (): Promise<boolean> => {
    const buf = await api.readFont(id)
    // 后端已经校验过扩展名，这里再兜一层：拿到空数据说明文件被外部删了
    if (!buf || buf.byteLength === 0) return false

    const url = URL.createObjectURL(new Blob([buf], { type: `font/${formatHint(ext)}` }))
    try {
      const face = new FontFace(family, `url(${url}) format('${formatHint(ext)}')`)
      await face.load()
      document.fonts.add(face)
      registered.add(family)
      return true
    } catch {
      // 文件损坏/格式其实是别的（比如把 .ttf 改名成 .woff2）
      // 不抛：一个字体坏了不该让整个界面红一片，退回系统字体就行
      return false
    } finally {
      URL.revokeObjectURL(url)
    }
  })()

  inflight.set(family, task)
  try {
    return await task
  } finally {
    inflight.delete(family)
  }
}

export interface FontLoader {
  /** 已成功注册的字体 id 集合。设置页据此标出「不可用」。 */
  ready: Set<string>
  /** 正在加载。切换字体时用它决定要不要等。 */
  loading: boolean
  /** 注册一个刚导入的字体。导入后立刻要能看到效果，所以必须显式调。 */
  register: (id: string, ext: string) => Promise<boolean>
  /** 注销（删除字体时）。仅清内存标记，document.fonts 里的 face 无法移除，
   *  但改名后不再被引用，不影响显示。 */
  forget: (id: string) => void
}

/**
 * @param fonts 字体条目表。变化时重新尝试注册其中尚未成功的。
 */
export function useFontLoader(fonts: Array<{ id: string; ext: string }>): FontLoader {
  const [ready, setReady] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)

  // 兜底成空数组：老版本的 state 快照（以及测试里的假 store）里没有这个字段，
  // 直接 .filter 会抛。字体列表缺失的后果只是"没有自定义字体"，不该是白屏。
  const safeFonts = fonts ?? []

  // 用 ref 存最新列表：register 是给外部调的一次性动作，
  // 不该因为依赖变化就换一个新函数引用（调用方会把它放进 effect 依赖里）。
  const listRef = useRef(safeFonts)
  listRef.current = safeFonts

  const register = useCallback(async (id: string, ext: string): Promise<boolean> => {
    setLoading(true)
    try {
      const ok = await registerOne(id, ext)
      if (ok) setReady((prev) => new Set(prev).add(id))
      return ok
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    void (async () => {
      // 只补注册还没成功的。已注册的直接跳过，避免每次列表变化都重读几十 MB。
      const pending = safeFonts.filter((f) => !ready.has(f.id))
      if (pending.length === 0) return

      setLoading(true)
      const okIds: string[] = []
      for (const f of pending) {
        if (!alive) return
        if (await registerOne(f.id, f.ext)) okIds.push(f.id)
      }
      if (alive && okIds.length) {
        setReady((prev) => {
          const next = new Set(prev)
          for (const id of okIds) next.add(id)
          return next
        })
      }
      if (alive) setLoading(false)
    })()
    return () => {
      alive = false
    }
    // ready 不进依赖：它是这个 effect 的产物，放进去会自己触发自己
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeFonts])

  const forget = useCallback((id: string) => {
    registered.delete(customFamilyName(id))
    setReady((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [])

  return { ready, loading, register, forget }
}

/** 当前设置指向的自导入字体是否还没就绪。
 *
 *  用途：切换的那一瞬间，UI 要能说「正在加载字体」而不是让用户
 *  盯着回退字体以为没生效。预设字体永远返回 false。
 */
export function awaitingFont(family: string | undefined, ready: Set<string>): boolean {
  if (!isCustomFont(family)) return false
  return !ready.has(customFontId(family!))
}
