/**
 * 单独探测待办行的截断判定与悬停气泡，不截图。
 * 用法：node .shots/probe-todo-tip.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT } from './lib/testenv.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.waiters = new Map()
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && this.waiters.has(m.id)) { this.waiters.get(m.id)(m); this.waiters.delete(m.id) }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.waiters.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)))
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result?.value
  }
}

const connect = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url)
  ws.addEventListener('open', () => resolve(new Cdp(ws)))
  ws.addEventListener('error', reject)
})

const main = async () => {
  resetTestDataDir()
  const app = spawn(EXE, [], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() })
  app.stdout.on('data', () => {})
  app.stderr.on('data', () => {})
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    if (await portOpen(PORT)) break
    await sleep(300)
  }
  await sleep(1500)

  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && !(t.url || '').includes('sticker.html'))
  const cdp = await connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')

  const ids = await cdp.eval(`
    (async () => {
      const inv = window.__TAURI__.core.invoke
      const a = await inv('create_note', {
        content: '- [ ] 交周报\\n- [x] 修打印机驱动\\n- [ ] 把会议室的白板擦干净并拍照发到群里，顺便确认一下下周三评审会的时间有没有改动，改了提醒我同步给设计与市场两位同事\\n- [ ] 买牛奶',
        color: null, allowEmpty: false,
      })
      return a && a.id
    })()
  `)
  console.log('created', ids)
  await cdp.send('Page.reload')
  await sleep(2200)

  // 点开这条
  await cdp.eval(`
    (() => {
      const row = [...document.querySelectorAll('.list .item')].find(r => r.textContent.includes('交周报'))
      row?.click()
      return !!row
    })()
  `)
  await sleep(1000)

  // 开待办抽屉
  await cdp.eval(`
    (() => {
      const b = [...document.querySelectorAll('.ed-tools .icon-btn')].find(x => (x.getAttribute('title')||'').includes('待办'))
      b?.click()
      return !!b
    })()
  `)
  await sleep(1200)

  const rows = await cdp.eval(`
    (() => {
      return [...document.querySelectorAll('.todo-item')].map(r => {
        const l = r.querySelector('.todo-label')
        const rr = r.getBoundingClientRect()
        return {
          text: l.textContent.slice(0, 18),
          top: Math.round(rr.top),
          h: Math.round(rr.height),
          scrollH: l.scrollHeight,
          clientH: l.clientHeight,
          clipped: l.scrollHeight > l.clientHeight + 1,
          lh: getComputedStyle(l).lineHeight,
          disp: getComputedStyle(l).display,
          clamp: getComputedStyle(l).webkitLineClamp,
        }
      })
    })()
  `)
  console.log('rows:', JSON.stringify(rows, null, 2))

  const target = rows.find((r) => r.clipped)
  if (target) {
    const x = 700
    const y = target.top + Math.round(target.h / 2)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 })
    await sleep(800)
    const tip = await cdp.eval(`
      (() => {
        const t = document.querySelector('.tip-bub')
        if (!t) return 'no-tip-bub'
        const r = t.getBoundingClientRect()
        return { text: t.textContent.slice(0, 30), left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
      })()
    `)
    console.log('tip after hover:', JSON.stringify(tip))
  } else {
    console.log('没有判定为截断的行')
  }

  app.kill()
  setTimeout(() => process.exit(0), 300)
}

main().catch((e) => { console.error(e); process.exit(1) })
