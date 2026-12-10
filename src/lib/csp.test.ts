/**
 * CSP 与入口页的护栏。
 *
 * 收紧 CSP 之后，入口页里任何内联 script 都会被 script-src self 拦掉，
 * 而症状是白屏或「主题永远不生效」——不报错、不提示。这条测试把不变量钉住：
 * 入口页只能引用外部模块，不能自带内联脚本。
 *
 * 用 ?raw 把文件当字符串读进来，而不是 node:fs：这个项目没有 @types/node，
 * 在 src 下 import 'node:fs' 过不了 tsc（而 tsc 是回归第一层）。
 */

import { describe, expect, it } from 'vitest'
import indexHtml from '../../index.html?raw'
import stickerHtml from '../../sticker.html?raw'
import tauriConfRaw from '../../src-tauri/tauri.conf.json?raw'

const pages = [
  ['index.html', indexHtml],
  ['sticker.html', stickerHtml],
] as const

describe('入口页与 CSP', () => {
  it('两个入口页都没有内联脚本', () => {
    for (const [name, html] of pages) {
      // 有 src 的 script 是外部模块，允许；没有 src 的内联脚本一律不允许
      const inline = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g) ?? []
      expect(inline, name + ' 里有内联脚本，收紧 CSP 后会白屏').toEqual([])
    }
  })

  it('两个入口页都通过外部模块设置首帧主题', () => {
    for (const [, html] of pages) {
      expect(html).toContain('src="/src/boot-theme.ts"')
    }
  })

  it('tauri.conf.json 的 csp 不能是 null，也不能放行内联脚本', () => {
    const conf = JSON.parse(tauriConfRaw)
    const csp = String(conf.app.security.csp ?? '')
    expect(csp).toBeTruthy()
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'")
    // devCsp 只给本地热更新放行，别把 ws 写进正式策略
    expect(csp).not.toContain('ws://localhost')
    expect(String(conf.app.security.devCsp ?? '')).toContain('ws://localhost:1420')
  })
})
