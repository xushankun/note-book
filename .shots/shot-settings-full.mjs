/**
 * 抓设置抽屉的完整内容（含滚动到底的部分）。
 *
 * e2e 的截图只抓视口，而设置页高约 1100px、视口 568px，
 * 「快捷键」和「关于与更新」两组根本不在首屏里。这个脚本专门补这一段，
 * 用来人工核对排版 —— 不是断言，是给人看的。
 *
 * 用法：node .shots/shot-settings-full.mjs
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
// 端口来自 .shots/tauri.e2e.conf.json 里的 additionalBrowserArgs，
// debug 版 exe 在构建时就写死了，不能用环境变量改。
const PORT = 9222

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

async function httpJson(u) {
  const r = await fetch(u)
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
      this.waiters.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)))
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
    return r.result?.value
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, `${name}.png`)
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }
}

const main = async () => {
  resetTestDataDir()

  const child = spawn(EXE, [], {
    env: childEnv(),
    stdio: 'ignore',
    detached: false,
  })

  let target = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await portOpen(PORT))) continue
    try {
      const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`)
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) break
    } catch {}
  }
  if (!target) {
    console.error('连不上 CDP')
    child.kill()
    process.exit(1)
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  const cdp = new Cdp(ws)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await sleep(2500)

  // 打开设置
  await cdp.eval("document.querySelector('.side-actions .icon-btn:last-child')?.click()")
  await sleep(900)

  // 展开所有 <details>，把折叠内容也露出来便于核对
  await cdp.eval("[...document.querySelectorAll('.sec-note')].forEach(d=>d.open=true)")
  await sleep(400)

  // 滚动到底
  await cdp.eval("(()=>{const b=document.querySelector('.drawer-body'); if(b) b.scrollTop=b.scrollHeight; return !!b})()")
  await sleep(500)
  console.log('底部：', await cdp.shot('S1-设置底部'))

  // 滚到中间
  await cdp.eval("(()=>{const b=document.querySelector('.drawer-body'); if(b) b.scrollTop=b.scrollHeight/2; return !!b})()")
  await sleep(400)
  console.log('中部：', await cdp.shot('S2-设置中部'))

  // 量一下关键元素，用数字确认没有溢出
  const metrics = await cdp.eval(`(()=>{
    const body=document.querySelector('.drawer-body');
    const rows=[...document.querySelectorAll('.row')].map(r=>({
      label:(r.querySelector('.lbl')||{}).textContent||'',
      val:(r.querySelector('.val')||{}).textContent||'',
      // 行高超过 40px 说明换行了（单行约 20~22px）
      h:Math.round(r.getBoundingClientRect().height),
      valH:Math.round((r.querySelector('.val')||{getBoundingClientRect:()=>({height:0})}).getBoundingClientRect().height),
    }));
    const foot=document.querySelector('.drawer-foot');
    const btn=foot?foot.querySelector('.btn'):null;
    const br=btn?btn.getBoundingClientRect():null;
    const pr=foot?foot.getBoundingClientRect():null;
    return {
      scrollH: body?body.scrollHeight:0,
      rows,
      // 按钮左右留白是否对称（差值 >2px 说明没居中）
      btnLeft: br&&pr?Math.round(br.left-pr.left):0,
      btnRight: br&&pr?Math.round(pr.right-br.right):0,
    };
  })()`)

  console.log('\n=== 行高检查（>40 视为换行）===')
  for (const r of metrics.rows) {
    const flag = r.h > 40 || r.valH > 28 ? '  <-- 可能换行' : ''
    console.log(`  ${r.h.toString().padStart(3)}px  值高 ${String(r.valH).padStart(2)}px  ${r.label} = ${r.val}${flag}`)
  }
  console.log('\n抽屉内容总高：', metrics.scrollH, 'px')
  console.log(`底栏按钮左右留白：${metrics.btnLeft} / ${metrics.btnRight}（差值应 ≤2）`)

  ws.close()
  child.kill()
  await sleep(500)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})