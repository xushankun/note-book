/**
 * 截取「空状态」的实际渲染，用于人工核对图标与文字是否水平居中。
 *
 * 这是一次性视觉核对脚本（不是断言）。jsdom 没有布局引擎，
 * 「text-align: center 对块级 svg 不生效」这件事测不出来，只能看真图 + 量几何。
 *
 * 用法：node .shots/shot-empty.mjs
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT } from './lib/testenv.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const OUT = path.join(__dirname, 'e2e')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })
}

let mid = 0

class CDP {
  constructor(ws) {
    this.ws = ws
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id)
        this.pending.delete(m.id)
        if (m.error) reject(new Error(JSON.stringify(m.error)))
        else resolve(m.result || {})
      }
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', rej, { once: true })
    })
    return new CDP(ws)
  }

  send(method, params = {}) {
    const id = ++mid
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('timeout: ' + method))
        }
      }, 20000)
    })
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    }
    return r.result?.value
  }

  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, `${name}.png`)
    fs.mkdirSync(OUT, { recursive: true })
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }
}

/** 等一个真正的前端页面（不是 about:blank 这种 WebView2 辅助页） */
async function findPage() {
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await portOpen(PORT))) continue
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl && /tauri\.localhost|localhost/.test(t.url || ''),
      )
      if (page) return page
    } catch {
      /* 端口刚开还没就绪，继续等 */
    }
  }
  return null
}

const main = async () => {
  resetTestDataDir()

  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })
  const page = await findPage()
  if (!page) {
    console.error('连不上前端页面')
    child.kill()
    process.exit(1)
  }
  console.log('页面:', page.title, '|', page.url)

  const cdp = await CDP.connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await sleep(2500)

  // 1) 空数据 → 左侧列表空状态（带图标）
  console.log('--- 列表空状态 ---')
  console.log(await cdp.shot('empty-sidebar'))
  console.log(
    '几何:',
    await cdp.eval(`(() => {
      const box = document.querySelector('.list-empty')
      if (!box) return 'no .list-empty'
      const svg = box.querySelector('svg')
      const txt = box.querySelector('div')
      if (!svg) return 'no svg in .list-empty'
      const b = box.getBoundingClientRect()
      const s = svg.getBoundingClientRect()
      const t = txt ? txt.getBoundingClientRect() : null
      return JSON.stringify({
        容器中心X: +(b.left + b.width / 2).toFixed(1),
        图标中心X: +(s.left + s.width / 2).toFixed(1),
        文字中心X: t ? +(t.left + t.width / 2).toFixed(1) : null,
        图标display: getComputedStyle(svg).display,
      })
    })()`),
  )

  // 2) 搜索无结果 → 同一套空状态
  await cdp.eval(`(() => {
    const inp = document.querySelector('input[type="search"], .sb-search input, input')
    if (!inp) return 'no input'
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(inp, 'zzz-none-zzz')
    inp.dispatchEvent(new Event('input', { bubbles: true }))
    return 'typed'
  })()`)
  await sleep(900)
  console.log('--- 搜索无结果 ---')
  console.log(await cdp.shot('empty-search'))
  console.log(
    '几何:',
    await cdp.eval(`(() => {
      const box = document.querySelector('.list-empty')
      if (!box) return 'no .list-empty'
      const svg = box.querySelector('svg')
      if (!svg) return 'no svg'
      const b = box.getBoundingClientRect()
      const s = svg.getBoundingClientRect()
      return JSON.stringify({
        容器中心X: +(b.left + b.width / 2).toFixed(1),
        图标中心X: +(s.left + s.width / 2).toFixed(1),
      })
    })()`),
  )

  child.kill()
  cdp.ws.close()
}

main().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
