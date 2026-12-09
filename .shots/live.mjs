/**
 * 通过 CDP 操作已安装的正式版便笺，用于手工实测（不是 e2e 断言）。
 *
 * 用法：
 *   node .shots/live.mjs open-settings
 *   node .shots/live.mjs shot <name>
 *   node .shots/live.mjs click-install
 *   node .shots/live.mjs text
 *
 * 端口 9333 由 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 注入。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(__dirname, 'live')
const PORT = process.env.LIVE_PORT || '9333'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function listTargets() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`)
  return r.json()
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
      this.waiters.set(id, (m) =>
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result),
      )
      this.ws.send(JSON.stringify({ id, method, params }))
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
    fs.mkdirSync(OUT, { recursive: true })
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, `${name}.png`)
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }
}

const main = async () => {
  const cmd = process.argv[2]
  const arg = process.argv[3]

  const targets = await listTargets()
  const target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!target) {
    console.error('没有可用的 page 目标')
    process.exit(1)
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  const cdp = new Cdp(ws)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')

  if (cmd === 'shot') {
    const p = await cdp.shot(arg || 'shot')
    console.log('saved:', p)
  } else if (cmd === 'text') {
    const t = await cdp.eval('document.body.innerText')
    console.log(t)
  } else if (cmd === 'open-settings') {
    // 设置按钮是侧栏顶部最后一个图标按钮，用 title/aria 都找不到就按位置取
    const r = await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('button')]
      const info = btns.map((b, i) => ({
        i,
        title: b.getAttribute('title') || '',
        aria: b.getAttribute('aria-label') || '',
        cls: b.className,
        text: (b.textContent || '').trim().slice(0, 12),
      }))
      return JSON.stringify(info.filter(x => x.title || x.aria || x.text))
    })()`)
    console.log('按钮清单:', r)
    const ok = await cdp.eval(`(() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.getAttribute('title')||'').includes('设置') ||
        (x.getAttribute('aria-label')||'').includes('设置'))
      if (!b) return 'not-found'
      b.click()
      return 'clicked'
    })()`)
    console.log('打开设置:', ok)
    await sleep(900)
    const p = await cdp.shot('settings')
    console.log('saved:', p)
  } else if (cmd === 'click-install') {
    const r = await cdp.eval(`(() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.textContent||'').trim() === '立即更新' || (x.textContent||'').trim() === '重试安装')
      if (!b) return 'not-found'
      const label = (b.textContent||'').trim()
      b.click()
      return 'clicked:' + label
    })()`)
    console.log('点击:', r)
    await sleep(300)
    const p = await cdp.shot('after-install-click')
    console.log('saved:', p)
  } else {
    console.log('未知命令:', cmd)
  }

  ws.close()
}

main().catch((e) => {
  console.error('失败:', e.message)
  process.exit(1)
})
