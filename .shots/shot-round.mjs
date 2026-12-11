/**
 * 本轮改动的视觉验收：提醒浮层 / 待办抽屉 / 关于与更新 / 设置数据区。
 * 只抓图给人看，不断言。
 *
 * 用法：node .shots/shot-round.mjs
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
fs.mkdirSync(OUT, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.on('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.on('error', () => resolve(false))
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.waiters = new Map()
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && this.waiters.has(m.id)) {
        this.waiters.get(m.id)(m)
        this.waiters.delete(m.id)
      }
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
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result?.value
  }
  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'))
    console.log('  shot', path.basename(file))
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.addEventListener('open', () => resolve(new Cdp(ws)))
    ws.addEventListener('error', reject)
  })
}

const listTargets = async () => (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()

const main = async () => {
  resetTestDataDir()
  const app = spawn(EXE, [], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(),
  })
  app.stdout.on('data', () => {})
  app.stderr.on('data', () => {})

  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    if (await portOpen(PORT)) break
    await sleep(300)
  }
  await sleep(1500)

  const list = await listTargets()
  const page = list.find((t) => t.type === 'page' && !(t.url || '').includes('sticker.html'))
  if (!page) throw new Error('没找到主窗: ' + JSON.stringify(list))
  const cdp = await connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await sleep(500)

  const created = await cdp.eval(`
    (async () => {
      const inv = window.__TAURI__.core.invoke
      const a = await inv('create_note', {
        content: '- [ ] 交周报\\n- [x] 修打印机驱动\\n- [ ] 把会议室的白板擦干净并拍照发到群里，顺便确认一下下周三评审会的时间有没有改动，改了提醒我同步给设计与市场两位同事\\n- [ ] 买牛奶',
        color: null, allowEmpty: false,
      })
      const b = await inv('create_note', { content: '这条便笺设了提醒', color: null, allowEmpty: false })
      return [a && a.id, b && b.id]
    })()
  `)
  console.log('  created:', JSON.stringify(created))
  // 直接走 IPC 建的数据不会自动出现在已渲染的列表里，重载一次让前端重新读库
  await cdp.send('Page.reload')
  await sleep(2200)

  // 列表里点开带待办的那条
  const opened = await cdp.eval(`
    (() => {
      const rows = [...document.querySelectorAll('.list .item')]
      const row = rows.find(r => r.textContent.includes('交周报'))
      if (!row) return 'no-row: ' + rows.map(r => r.textContent.slice(0, 12)).join('|')
      row.click()
      return row.textContent.slice(0, 24)
    })()
  `)
  console.log('  opened:', opened)
  await sleep(1200)
  await cdp.shot(path.join(OUT, 'r-main.png'))

  // 待办抽屉
  const openedTodo = await cdp.eval(`
    (() => {
      const b = [...document.querySelectorAll('.ed-tools .icon-btn')]
        .find(x => (x.getAttribute('title') || '').includes('待办'))
      if (!b) return 'no-btn: ' + [...document.querySelectorAll('.ed-tools .icon-btn')].map(x => x.getAttribute('title')).join('|')
      b.click()
      return 'ok'
    })()
  `)
  console.log('  todo:', openedTodo)
  await sleep(800)
  await cdp.shot(path.join(OUT, 'r-todo.png'))

  // 悬停被截断的行，看气泡。
  // 必须用 CDP 真的把指针移过去：React 的 onMouseEnter 是由 mouseover
  // 委托合成的，脚本里 dispatch 一个原生 'mouseenter' 不会触发它。
  const tipInfo = await cdp.eval(`
    (() => {
      const rows = [...document.querySelectorAll('.todo-item')]
      const row = rows.find(r => {
        const l = r.querySelector('.todo-label')
        return l && l.scrollHeight > l.clientHeight + 1
      })
      if (!row) return null
      const r = row.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()
  `)
  if (tipInfo) {
    // 先把指针移到抽屉里（否则 hover 状态根本没建立），再落到目标行
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 300, buttons: 0 })
    await sleep(150)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: tipInfo.x,
      y: tipInfo.y,
      buttons: 0,
    })
    await sleep(250)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: tipInfo.x + 1,
      y: tipInfo.y,
      buttons: 0,
    })
  }
  console.log('  tip hover at:', JSON.stringify(tipInfo))
  await sleep(700)
  await cdp.shot(path.join(OUT, 'r-todo-tip.png'))

  // 关抽屉 → 开提醒浮层
  await cdp.eval(`document.querySelector('.drawer-head .icon-btn')?.click()`)
  await sleep(500)
  const remindAnchor = await cdp.eval(`
    (() => {
      const b = document.querySelector('[data-remind-anchor]')
      if (!b) return 'no-anchor: ' + [...document.querySelectorAll('.ed-tools .icon-btn')].map(x => x.getAttribute('title')).join('|')
      b.click()
      return 'ok'
    })()
  `)
  console.log('  remind:', remindAnchor)
  await sleep(800)
  await cdp.shot(path.join(OUT, 'r-remind.png'))

  const measure = await cdp.eval(`
    (() => {
      const d = document.querySelector('.rp-fields input[type=date]')
      const t = document.querySelector('.rp-fields input[type=time]')
      const pop = document.querySelector('.remind-pop')
      if (!d || !t) return 'no-inputs'
      const dr = d.getBoundingClientRect()
      const tr = t.getBoundingClientRect()
      const pr = pop.getBoundingClientRect()
      return {
        dateWidth: Math.round(dr.width),
        dateScrollW: d.scrollWidth,
        dateClientW: d.clientWidth,
        dateValue: d.value,
        dateClipped: d.scrollWidth > d.clientWidth + 1,
        timeWidth: Math.round(tr.width),
        timeValue: t.value,
        popWidth: Math.round(pr.width),
        popRight: Math.round(pr.right),
        winW: window.innerWidth,
      }
    })()
  `)
  console.log('  remind measure:', JSON.stringify(measure))

  // 关闭浮层 → 开设置
  await cdp.eval(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
  await sleep(400)
  const openedSettings = await cdp.eval(`
    (() => {
      const b = [...document.querySelectorAll('.side-actions .icon-btn, .side-head .icon-btn')]
        .find(x => (x.getAttribute('title') || '').includes('设置'))
      if (!b) return 'no-btn: ' + [...document.querySelectorAll('.icon-btn')].map(x => x.getAttribute('title')).join('|')
      b.click()
      return 'ok'
    })()
  `)
  console.log('  settings:', openedSettings)
  await sleep(1000)
  await cdp.shot(path.join(OUT, 'r-settings-top.png'))

  await cdp.eval(`document.querySelector('.drawer-body').scrollTop = 99999`)
  await sleep(600)
  await cdp.shot(path.join(OUT, 'r-settings-bottom.png'))

  // 数据区（滚到中间）
  const dataBox = await cdp.eval(`
    (() => {
      const secs = [...document.querySelectorAll('.sec')]
      const s = secs.find(x => ((x.querySelector('.sec-t') || {}).textContent || '').startsWith('数据'))
      if (!s) return null
      s.scrollIntoView({ block: 'center' })
      return 'ok'
    })()
  `)
  console.log('  data section:', dataBox)
  await sleep(500)
  await cdp.shot(path.join(OUT, 'r-data.png'))

  // 悬停圆感叹号（同样走真实指针）
  const tipShown = await cdp.eval(`
    (() => {
      const t = document.querySelector('.sec-t .tip-i')
      if (!t) return null
      const r = t.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()
  `)
  if (tipShown) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: tipShown.x,
      y: tipShown.y,
      buttons: 0,
    })
  }
  console.log('  infotip at:', JSON.stringify(tipShown))
  await sleep(700)
  await cdp.shot(path.join(OUT, 'r-tip.png'))

  app.kill()
  setTimeout(() => process.exit(0), 300)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
