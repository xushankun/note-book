/**
 * 一次性探针：待办行里的「复制 / 定位」两个次要动作，到底有没有进无障碍树。
 *
 * 为什么要实测而不是查规范：`role="checkbox"` 在 ARIA 里是
 * 「Children Presentational: True」的角色 —— 意思是它**所有**后代语义
 * 都会被剥掉，只把角色和名字暴露出去。如果这条成立，
 * 那两个按钮对读屏用户就是「不存在」，而他俩正是这一版新增的能力。
 *
 * 直接问浏览器要无障碍树（Accessibility.getFullAXTree），不猜。
 *
 * 用法：node .shots/probe-a11y.mjs
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { pickMainTarget } from './lib/cdp-targets.mjs'

const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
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
  await cdp.send('Accessibility.enable')
  await sleep(2200)

  // 造一条含待办的便笺，再打开待办抽屉
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title||'').includes('新建') || x.title === '新建一条');
    if (b) b.click();
  })()`)
  await sleep(800)
  await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '- [ ] 买牛奶\\n- [x] 交周报\\n- [ ] 修打印机');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(1000)
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.ed-tools .icon-btn')].find(b => (b.title||'').startsWith('待办'));
    btn && btn.click();
  })()`)
  await sleep(900)

  const { nodes } = await cdp.send('Accessibility.getFullAXTree')

  // 只看待办行附近：把 checkbox 节点与它们的后代摘出来
  const byId = new Map(nodes.map((n) => [n.nodeId, n]))
  const children = new Map()
  for (const n of nodes) {
    for (const c of n.childIds || []) {
      if (!children.has(n.nodeId)) children.set(n.nodeId, [])
      children.get(n.nodeId).push(c)
    }
  }
  const walk = (id, depth = 0, out = []) => {
    const n = byId.get(id)
    if (!n) return out
    out.push({ depth, role: n.role?.value, name: (n.name?.value || '').slice(0, 40) })
    for (const c of children.get(id) || []) walk(c, depth + 1, out)
    return out
  }

  const checkboxes = nodes.filter((n) => n.role?.value === 'checkbox' && !n.ignored)
  console.log(`\n无障碍树里未被忽略的 checkbox：${checkboxes.length} 个`)
  for (const cb of checkboxes) {
    console.log(`\n  checkbox「${cb.name?.value}」  checked=${cb.properties?.find(p => p.name === 'checked')?.value?.value}`)
    const sub = walk(cb.nodeId, 1)
    // 第一个是自己，跳过后代
    for (const s of sub.slice(1)) {
      if (s.role && s.role !== 'none' && s.role !== 'generic') {
        console.log(`    ${'  '.repeat(s.depth)}${s.role} 「${s.name}」`)
      }
    }
    const roles = sub.slice(1).map((s) => s.role)
    console.log(`    → 后代里有 button 吗：${roles.includes('button') ? '有' : '没有'}`)
  }

  // 对照：直接问 DOM 里那两个 span 有没有进树
  const domCheck = await cdp.eval(`(() => {
    const acts = [...document.querySelectorAll('.todo-act')];
    return { count: acts.length, roles: acts.map(a => a.getAttribute('role')) };
  })()`)
  console.log(`\nDOM 里 .todo-act 共 ${domCheck.count} 个，role 分别为 ${JSON.stringify(domCheck.roles)}`)

  /* ===== 验证 aria-label 能否修掉「名字被按钮污染」 =====
   * 不重编前端，直接在运行时给行加 aria-label 再读一次树。
   * 如果名字变成纯待办文本、而两个 button 仍在树里，这个修法就成立。
   */
  await cdp.eval(`(() => {
    document.querySelectorAll('.todo-item').forEach((el) => {
      const label = el.querySelector('.todo-label');
      el.setAttribute('aria-label', label ? label.textContent : '');
    });
  })()`)
  await sleep(300)

  const { nodes: nodes2 } = await cdp.send('Accessibility.getFullAXTree')
  const cb2 = nodes2.filter((n) => n.role?.value === 'checkbox' && !n.ignored)
  const btn2 = nodes2.filter((n) => n.role?.value === 'button' && !n.ignored &&
    ['复制这一条', '跳到正文这一行'].includes(n.name?.value))
  console.log(`\n加了 aria-label 之后：`)
  for (const cb of cb2) console.log(`  checkbox 名字 =「${cb.name?.value}」`)
  console.log(`  仍在树里的次要动作按钮：${btn2.length} 个`)

  child.kill()
  killTestApp()
  process.exit(0)
}

main().catch((e) => {
  console.error('失败：', e.message)
  killTestApp()
  process.exit(1)
})
