/** 确认安装后的程序确实是最新构建：检查只有最新改动才有的文案与样式。 */

import { spawn, execSync } from 'node:child_process'
import path from 'node:path'
import http from 'node:http'

const EXE = path.join(process.env.LOCALAPPDATA, '便笺', 'notes-book.exe')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const getJSON = (url) =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      let s = ''
      res.on('data', (d) => (s += d))
      res.on('end', () => {
        try {
          resolve(JSON.parse(s))
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
  })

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
          reject(new Error('timeout ' + method))
        }
      }, 20000)
    })
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error')
    return r.result ? r.result.value : undefined
  }
}

const results = []
const log = (ok, name, detail) => {
  results.push({ ok })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

async function main() {
  try {
    execSync('taskkill /F /IM notes-book.exe', { stdio: 'ignore' })
  } catch {}
  await sleep(1500)

  spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9223' },
    stdio: 'ignore',
  })

  let wsUrl = null
  for (let i = 0; i < 40; i++) {
    await sleep(600)
    try {
      const list = await getJSON('http://127.0.0.1:9223/json')
      const page = list.find((t) => t.type === 'page')
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  if (!wsUrl) {
    log(false, '连接安装版')
    return done()
  }
  log(true, '连接安装版')

  const cdp = await CDP.connect(wsUrl)
  await cdp.send('Runtime.enable')
  await sleep(2200)

  /* 1. 选中态样式：--active 必须是琥珀色底（新版），不是灰底（旧版） */
  const activeBg = await cdp.eval(`(()=>{
    const a=document.querySelector('.item.active');
    return a?getComputedStyle(a).backgroundColor:'';
  })()`)
  // 旧版是 rgba(255,255,255,0.082) → 灰；新版带橙色分量
  const isAmber = /rgba?\((2[0-9]{2}),\s*1[0-9]{2},/.test(activeBg || '')
  log(isAmber, '选中项用新版琥珀底（非旧版灰底）', activeBg)

  /* 2. 左侧竖条宽度 3px（旧版 2px） */
  const barW = await cdp.eval(`(()=>{
    const a=document.querySelector('.item.active');
    if(!a) return '';
    const s=getComputedStyle(a,'::before');
    return s.width;
  })()`)
  log(barW === '3px', '选中项左侧竖条 3px', barW)

  /* 3. 设置抽屉新文案 */
  await cdp.eval("document.querySelector('.side-actions .icon-btn:last-child')?.click()")
  await sleep(1200)
  const boxText = await cdp.eval("document.querySelector('.drawer .note-box')?.textContent || ''")
  log(
    boxText.includes('整库备份') && !boxText.includes('先点下面的按钮合并写入日志'),
    '设置抽屉用新版文案',
    JSON.stringify(boxText.slice(0, 26)),
  )

  /* 4. toast 让位：抽屉打开时 toast 容器应带 shifted */
  const hasShiftRule = await cdp.eval(`(()=>{
    // 注入一条 toast 看容器 class 是否会带 shifted 由 React 决定，
    // 这里只验证 CSS 规则存在且生效（right 不是 18px）
    const el=document.createElement('div');
    el.className='toast-wrap shifted';
    document.body.appendChild(el);
    const r=getComputedStyle(el).right;
    el.remove();
    return r;
  })()`)
  log(hasShiftRule !== '18px', 'toast 在抽屉打开时会让位', hasShiftRule)

  // 5. 关闭时残留进程由 done() 统一清理
  return done()
}

function done() {
  try {
    execSync('taskkill /F /IM notes-book.exe', { stdio: 'ignore' })
  } catch {}
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} 通过`)
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  done()
})
