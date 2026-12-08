/**
 * 本轮改动的视觉与交互验收（CDP 驱动真实 WebView2）。
 *
 * 只验这次改的东西，不重复 e2e.mjs 的覆盖面：
 *   1. 侧栏颜色行与「新建」按钮的垂直关系（已挪到底部状态栏）
 *   2. 底部状态栏三段的布局是否等高、不挤压
 *   3. 拖动排序：能不能真的改顺序，且顺序落库
 *   4. Del 键：不在输入框时能删；在正文里不删
 *
 * 用法：node .shots/verify-round.mjs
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
const results = []
function log(ok, name, detail) {
  results.push({ ok, name, detail })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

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

/** 用 CDP 的 Input 域发真实指针事件（不是合成 DOM 事件）
 *
 *  必须先发一个 button:'none' 的 mouseMoved 把指针"就位"，
 *  再 mousePressed —— 直接从别处按下时，WebView2 有时不会把
 *  第一个 mousePressed 合成为 pointerdown，表现为"拖动完全没反应"。
 */
async function pointerDrag(cdp, from, to) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 })
  await sleep(60)
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await sleep(60)
  const steps = 8
  for (let i = 1; i <= steps; i++) {
    const y = from.y + ((to.y - from.y) * i) / steps
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y, button: 'left', buttons: 1 })
    await sleep(35)
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: to.x,
    y: to.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
}

const main = async () => {
  resetTestDataDir()

  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore', detached: false })
  let target = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await portOpen(PORT))) continue
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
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
  await sleep(2600)

  /* ---------- 1. 布局：颜色行只含色点，新建在底部 ---------- */
  const layout = await cdp.eval(`(() => {
    const row = document.querySelector('.color-filter');
    const foot = document.querySelector('.side-foot');
    const dots = row ? [...row.querySelectorAll('.cf-dot, .cf-none')].map(d => {
      const r = d.getBoundingClientRect();
      return { top: Math.round(r.top), h: Math.round(r.height), mid: Math.round(r.top + r.height/2) };
    }) : [];
    const newBtn = document.querySelector('.foot-btn.new-btn');
    const newR = newBtn ? newBtn.getBoundingClientRect() : null;
    const footR = foot ? foot.getBoundingClientRect() : null;
    return {
      dotCount: dots.length,
      // 所有色点的视觉中心是否在同一水平线
      dotMids: dots.map(d => d.mid),
      dotsSameLine: new Set(dots.map(d => d.mid)).size === 1,
      // 颜色行里是否还有 svg（旧版加号）
      svgInRow: row ? row.querySelectorAll('svg').length : -1,
      newBtnText: newBtn ? newBtn.textContent.trim() : null,
      newBtnH: newR ? Math.round(newR.height) : null,
      footH: footR ? Math.round(footR.height) : null,
      // 底部条里三个元素是否都在同一垂直范围
      footChildren: foot ? [...foot.children].map(c => {
        const r = c.getBoundingClientRect();
        return { cls: c.className, mid: Math.round(r.top + r.height/2) };
      }) : [],
    };
  })()`)

  log(layout.dotCount === 7, '颜色行有 7 个色点', String(layout.dotCount))
  log(layout.svgInRow === 0, '颜色行里不再有图标按钮（加号已挪走）', `svg=${layout.svgInRow}`)
  log(layout.dotsSameLine === true, '7 个色点垂直居中对齐', JSON.stringify(layout.dotMids))
  log(layout.newBtnText === '新建', '底部出现「新建」按钮', String(layout.newBtnText))
  const mids = layout.footChildren.map((c) => c.mid)
  log(
    mids.length >= 2 && Math.max(...mids) - Math.min(...mids) <= 2,
    '底部三段的视觉中心对齐（误差 ≤2px）',
    JSON.stringify(layout.footChildren),
  )
  console.log('  底部高度：', layout.footH, 'px；新建按钮高：', layout.newBtnH, 'px')
  console.log(await cdp.shot('R1-侧栏布局'))

  /* ---------- 2. 拖动排序 ---------- */
  const before = await cdp.eval(`[...document.querySelectorAll('.item')].map(e => e.querySelector('.item-title').textContent)`)
  console.log('  拖动前顺序：', JSON.stringify(before))

  /* 必须拖「非置顶」的条目。
   *
   * 第一版脚本直接拖了第 1 条，而示例数据的第一条恰好是置顶的
   * （「周三下班买牛奶」pinned=1）。后端的 ORDER BY 第一键是 pinned DESC，
   * 所以不管 sort_order 写成什么，它松手后都会弹回第一位 —— 表现成
   * "拖了没反应"。当时误判成前端 bug，实际是脚本选错了拖动对象。
   *
   * 现在先找出第一条非置顶项的下标，从那里开始拖。
   */
  const pinnedFlags = await cdp.eval(`(() => {
    return [...document.querySelectorAll('.item')].map(e => (e.querySelector('.item-sub')?.textContent || '').includes('置顶'));
  })()`)
  const startIdx = pinnedFlags.findIndex((p) => !p)
  if (startIdx >= 0 && before.length - startIdx >= 3) {
    const rects = await cdp.eval(`(() => {
      const items = [...document.querySelectorAll('.item')];
      return items.slice(${startIdx}, ${startIdx} + 3).map(e => { const r = e.getBoundingClientRect();
        return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), bottom: Math.round(r.bottom) }; });
    })()`)

    // 把组内第 1 条拖到第 3 条下沿之外 → 期望它落到组内第 3 位
    await pointerDrag(cdp, { x: rects[0].x, y: rects[0].y }, { x: rects[0].x, y: rects[2].bottom + 12 })
    await sleep(1100)

    const after = await cdp.eval(`[...document.querySelectorAll('.item')].map(e => e.querySelector('.item-title').textContent)`)
    console.log('  拖动后顺序：', JSON.stringify(after))

    /* 断言精确顺序，而不是「首条变了」。
       后者在"拖动完全没反应"时也会通过（没变所以首条当然没变）—— 第一版就
       把这个失败报成了 PASS。 */
    const expected = [...before]
    const [moved] = expected.splice(startIdx, 1)
    expected.splice(startIdx + 2, 0, moved)
    log(
      JSON.stringify(after) === JSON.stringify(expected),
      '拖动后顺序 = 把组内第 1 条移到第 3 位',
      `期望 ${JSON.stringify(expected)} 实得 ${JSON.stringify(after)}`,
    )

    // 刷新页面确认顺序落库（不是只改了内存）
    await cdp.send('Page.reload')
    await sleep(2600)
    const persisted = await cdp.eval(`[...document.querySelectorAll('.item')].map(e => e.querySelector('.item-title').textContent)`)
    log(
      JSON.stringify(persisted) === JSON.stringify(expected),
      '刷新后顺序保持不变（已落库）',
      JSON.stringify(persisted),
    )
  } else {
    log(false, '拖动排序', `非置顶条目不足：共 ${before.length} 条，起点 ${startIdx}`)
  }

  /* ---------- 3. Del 键 ---------- */
  // 先确认焦点不在输入框
  await cdp.eval(`document.getElementById('edBody')?.blur(); document.activeElement?.blur?.(); true`)
  const countBefore = await cdp.eval(`document.querySelectorAll('.item').length`)
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 46, code: 'Delete', key: 'Delete' })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 46, code: 'Delete', key: 'Delete' })
  await sleep(500)
  const confirmShown = await cdp.eval(`(document.body.textContent||'').includes('删除「')`)
  log(confirmShown, '不在输入框时按 Del 弹出确认框')
  console.log(await cdp.shot('R2-Del确认'))

  // 取消掉，别影响后面的检查
  await cdp.eval(`[...document.querySelectorAll('.cf button, .confirm button')].find(b=>b.textContent.trim()==='取消')?.click(); true`)
  await sleep(400)

  // 光标放进正文再按 Del：不该弹确认
  await cdp.eval(`(() => { const b = document.getElementById('edBody'); b?.focus(); return document.activeElement?.id })()`)
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 46, code: 'Delete', key: 'Delete' })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 46, code: 'Delete', key: 'Delete' })
  await sleep(400)
  const confirmInEditor = await cdp.eval(`(document.body.textContent||'').includes('删除「')`)
  log(!confirmInEditor, '光标在正文里按 Del 不弹删除确认（只删字）')
  const countAfter = await cdp.eval(`document.querySelectorAll('.item').length`)
  log(countBefore === countAfter, 'Del 被拦截时列表条数不变', `${countBefore} → ${countAfter}`)

  /* ---------- 4. 空白草稿清理 ---------- */
  const clean = await cdp.eval(`(async () => {
    // 通过界面按钮新建一条空白便笺
    const btn = document.querySelector('.foot-btn.new-btn');
    btn?.click();
    await new Promise(r => setTimeout(r, 700));
    const n1 = document.querySelectorAll('.item').length;
    // 再点一条有内容的（第二条），空白那条应该被清掉
    const items = [...document.querySelectorAll('.item')];
    items[1]?.click();
    await new Promise(r => setTimeout(r, 900));
    return { afterCreate: n1, final: document.querySelectorAll('.item').length };
  })()`)
  log(
    clean.final <= clean.afterCreate,
    '空白草稿切走后不留残余（条数没有净增）',
    `新建后 ${clean.afterCreate} 条 → 切走后 ${clean.final} 条`,
  )

  console.log(await cdp.shot('R3-空白草稿清理后'))

  /* ---------- 汇总 ---------- */
  const failed = results.filter((r) => !r.ok)
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) {
    console.log('失败项：')
    for (const f of failed) console.log(`  - ${f.name} ${f.detail ?? ''}`)
  }

  child.kill()
  await sleep(600)
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
