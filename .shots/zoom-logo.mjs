/**
 * 放大截取标题栏左上角，确认 16px 下的 logo 是否清晰。
 *
 * 为什么用 CDP 的 clip+scale：PowerShell 的 System.Drawing 被安全策略拦了，
 * 而 CDP 的 Page.captureScreenshot 原生支持「裁剪 + 放大」，
 * 一次调用就拿到高位图，不需要任何图像库。
 *
 * 用法：node .shots/zoom-logo.mjs
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { pickMainTarget } from './lib/cdp-targets.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const OUT = path.join(__dirname, 'e2e')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  async shotZoom(name, box, scale = 8) {
    const r = await this.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale },
    })
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
  }
}

async function main() {
  prepareTestApp()
  resetTestDataDir()
  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })

  let wsUrl = null
  for (let i = 0; i < 120; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())
      const page = pickMainTarget(list)
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(500)
  }
  if (!wsUrl) throw new Error('CDP 未就绪')

  const cdp = await CDP.connect(wsUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await sleep(2200)

  const box = await cdp.eval(`(() => {
    const b = document.querySelector('.tb-brand');
    const r = b.getBoundingClientRect();
    return { x: Math.max(0, r.x - 6), y: Math.max(0, r.y - 4), w: r.width + 14, h: r.height + 8 };
  })()`)
  console.log('brand 盒：', JSON.stringify(box))

  await cdp.shotZoom('logo-zoom.png', box, 8)
  console.log('已保存 e2e/logo-zoom.png（8 倍）')

  // 顺便把待办抽屉也放大一份，确认悬停按钮的排版。
  //
  // **不能用「先 mouseMoved 再截图」来验悬停样式**：CDP 的
  // Page.captureScreenshot 会让页面重新走一次渲染，`:hover` 伪类在
  // 截图那一刻并不成立 —— 实测 opacity 已经是 1（probe 读到 hovered:true），
  // 截出来却还是空白的。想看清排版只能临时把 opacity 提到 1，
  // 验的是「位置/间距/大小对不对」，悬停行为本身由 probe 断言。
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title||'').includes('新建') || x.title === '新建一条');
    if (b) b.click();
  })()`)
  await sleep(800)
  await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '- [ ] 买牛奶\\n- [x] 交周报\\n- [ ] 修打印机\\n普通一行');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(1000)
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.ed-tools .icon-btn')].find(b => (b.title||'').startsWith('待办'));
    btn && btn.click();
  })()`)
  await sleep(800)

  // 注入覆盖样式：让两个次要动作常显，并给行一个假 hover 底色
  await cdp.eval(`(() => {
    const s = document.createElement('style');
    s.id = '__zoom-force';
    s.textContent = '.todo-acts{opacity:1 !important}.todo-item{background:var(--hover) !important}';
    document.head.appendChild(s);
    return !!s;
  })()`)
  await sleep(300)

  const rowsBox = await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('.todo-item')];
    if (!items.length) return null;
    const first = items[0].getBoundingClientRect();
    const last = items[items.length - 1].getBoundingClientRect();
    return {
      x: first.x - 4, y: first.y - 4,
      w: first.width + 8, h: last.bottom - first.top + 8,
    };
  })()`)
  if (rowsBox) {
    await cdp.shotZoom('todo-row-hover.png', rowsBox, 3)
    console.log('已保存 e2e/todo-row-hover.png（3 倍，动作按钮强制常显）')
  }

  // 清掉注入的样式，别影响后续（这个脚本本来也不做断言，但保持干净）
  await cdp.eval(`(() => { const s = document.getElementById('__zoom-force'); if (s) s.remove(); })()`)

  child.kill()
  killTestApp()
  process.exit(0)
}

main().catch((e) => {
  console.error('失败：', e.message)
  killTestApp()
  process.exit(1)
})
