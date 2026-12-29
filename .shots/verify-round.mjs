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

import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { resolveExe } from './lib/exe.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = resolveExe()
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
    const done = (v) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(800, () => done(false))
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.waiters = new Map()
    ws.addEventListener('close', () => {
      for (const [, entry] of this.waiters) {
        clearTimeout(entry.timer)
        entry.reject(new Error('CDP 连接断开'))
      }
      this.waiters.clear()
    })
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      const entry = m.id ? this.waiters.get(m.id) : null
      if (!entry) return
      clearTimeout(entry.timer)
      this.waiters.delete(m.id)
      if (m.error) entry.reject(new Error(JSON.stringify(m.error)))
      else entry.resolve(m.result || {})
    })
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiters.has(id)) {
          this.waiters.delete(id)
          reject(new Error(`CDP 超时（${timeoutMs}ms）: ${method}`))
        }
      }, timeoutMs)
      this.waiters.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
        this.waiters.delete(id)
        reject(e)
      }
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

/** 收尾：先杀自己 spawn 的进程树并等它退出，再按 exe 路径兜底清理残留测试实例。 */
async function stopChild(proc) {
  if (!proc) return
  if (proc.exitCode === null) {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        timeout: 10_000,
      })
    } catch {
      /* 可能刚好自己退了 */
    }
    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve()
      const timer = setTimeout(resolve, 5000)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  // killTestApp 会按 exe 路径再收一遍（含 WebView2 子树）并等到进程消失
  killTestApp(EXE)
}

async function getJson(url, timeoutMs = 3000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  return res.json()
}

const main = async () => {
  let child = null
  let ws = null
  let exitCode = 1
  try {
  // 必须先清残留实例、再清数据目录。顺序反了会踩一个很难看懂的坑：
  // 上一层的进程还在退出过程中（taskkill 返回 0 只代表信号送达），
  // 它会在数据目录被删掉之后重新建库并写入 6 条种子便笺，接着本脚本
  // 启动的实例又写一遍 —— 于是「6 条示例」变成 12 条，断言以
  // 「条数不对」的形式失败，看上去像是产品多建了便笺。
  // 实测 2026-12-12：单独跑这一层永远是 14/14，只有跟在 regress 里才红。
  prepareTestApp(EXE)
  resetTestDataDir()

  child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore', detached: false })
  let target = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await portOpen(PORT))) continue
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`)
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) break
    } catch {}
  }
  if (!target) {
    throw new Error(`连不上 CDP（60 轮内没等到主窗 target；进程 exitCode=${child.exitCode}）`)
  }

  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000)
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket 连接失败'))
      },
      { once: true },
    )
  })
  const cdp = new Cdp(ws)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await sleep(2600)

  /* ---------- 1. 布局：颜色行只含色点，新建在顶部操作区 ---------- */
  /*
   * 这条断言原本验的是「新建在底部状态栏」。v0.6 之后新建按钮上移到了
   * 顶部操作区（Sidebar.tsx 的 side-actions），断言却一直没改 ——
   * 而 verify-round 又不在 regress / CI 里，于是它红着没人知道。
   * 现在两侧一起断：顶部必须有，底部必须没有。只断一侧的话，
   * 「按钮被复制到两处」这种错仍然看不见。
   */
  const layout = await cdp.eval(`(() => {
    const row = document.querySelector('.color-filter');
    const foot = document.querySelector('.side-foot');
    const actions = document.querySelector('.side-head .side-actions');
    const dots = row ? [...row.querySelectorAll('.cf-dot, .cf-none')].map(d => {
      const r = d.getBoundingClientRect();
      return { top: Math.round(r.top), h: Math.round(r.height), mid: Math.round(r.top + r.height/2) };
    }) : [];
    const newBtn = actions
      ? [...actions.querySelectorAll('button')].find(b => /新建/.test(b.title || ''))
      : null;
    const newR = newBtn ? newBtn.getBoundingClientRect() : null;
    const footR = foot ? foot.getBoundingClientRect() : null;
    return {
      dotCount: dots.length,
      // 所有色点的视觉中心是否在同一水平线
      dotMids: dots.map(d => d.mid),
      dotsSameLine: new Set(dots.map(d => d.mid)).size === 1,
      // 颜色行里是否还有 svg（旧版加号）
      svgInRow: row ? row.querySelectorAll('svg').length : -1,
      newBtnTitle: newBtn ? newBtn.title : null,
      newBtnHasIcon: newBtn ? !!newBtn.querySelector('svg') : false,
      newBtnH: newR ? Math.round(newR.height) : null,
      footH: footR ? Math.round(footR.height) : null,
      // 底部不该再出现新建 —— 这是断言过期那次的反面
      newBtnInFoot: foot ? [...foot.querySelectorAll('button')].some(b => /新建/.test(b.textContent || '')) : null,
      // 底部条里各元素是否都在同一垂直范围
      footChildren: foot ? [...foot.children].map(c => {
        const r = c.getBoundingClientRect();
        return { cls: c.className, mid: Math.round(r.top + r.height/2) };
      }) : [],
    };
  })()`)

  log(layout.dotCount === 7, '颜色行有 7 个色点', String(layout.dotCount))
  log(layout.svgInRow === 0, '颜色行里不再有图标按钮（加号已挪走）', `svg=${layout.svgInRow}`)
  log(layout.dotsSameLine === true, '7 个色点垂直居中对齐', JSON.stringify(layout.dotMids))
  log(
    layout.newBtnTitle === '新建一条（Ctrl N）' && layout.newBtnHasIcon === true,
    '顶部操作区有「新建」按钮（带图标）',
    `${layout.newBtnTitle} / icon=${layout.newBtnHasIcon}`,
  )
  log(layout.newBtnInFoot === false, '底部状态栏不再有新建按钮（已上移）', String(layout.newBtnInFoot))
  const mids = layout.footChildren.map((c) => c.mid)
  log(
    mids.length >= 2 && Math.max(...mids) - Math.min(...mids) <= 2,
    '底部两段的视觉中心对齐（误差 ≤2px）',
    JSON.stringify(layout.footChildren),
  )
  console.log('  底部高度：', layout.footH, 'px；顶部新建按钮高：', layout.newBtnH, 'px')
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
  /*
   * 两个容易写错的点，都是实测踩出来的：
   *
   *  1. 选择器必须指向顶部操作区。`.foot-btn.new-btn` 早就不存在了，
   *     用旧选择器时 btn 为 null、click 静默不执行，断言变成恒真（6 <= 6）。
   *     「绿得毫无意义」比红更危险，因为不会有人去查。
   *  2. 切走时必须点**有标题的那一行**。新建出来的空白条插在当前条下面，
   *     按序号点 items[1] 正好点回空白条自己 —— select() 里
   *     `id === currentId` 直接 return，清理逻辑根本不执行，断言于是假红。
   */
  const countBeforeClean = await cdp.eval(`document.querySelectorAll('.item').length`)
  const clean = await cdp.eval(`(async () => {
    const newBtn = [...document.querySelectorAll('.side-head .side-actions button')]
      .find(b => /新建/.test(b.title || ''));
    if (!newBtn) return { noBtn: true, noTarget: false, afterCreate: -1, final: -1, blankRows: -1 };
    newBtn.click();
    await new Promise(r => setTimeout(r, 700));
    const afterCreate = document.querySelectorAll('.item').length;

    const titleOf = (e) => (e.querySelector('.item-title')?.textContent || '').trim();
    const target = [...document.querySelectorAll('.item')]
      .find(e => { const t = titleOf(e); return t && t !== '未命名'; });
    if (!target) return { noBtn: false, noTarget: true, afterCreate, final: -1, blankRows: -1 };
    target.click();
    await new Promise(r => setTimeout(r, 900));

    // 「不留残余」的真实判据：列表里不该还有空标题的行。
    // 只比条数不够 —— 条数相等也可能是「删了 A 又冒了 B」。
    const blankRows = [...document.querySelectorAll('.item')]
      .filter(e => { const t = titleOf(e); return t === '' || t === '未命名'; }).length;
    return { noBtn: false, noTarget: false, afterCreate, final: document.querySelectorAll('.item').length, blankRows };
  })()`)
  log(!clean.noBtn, '顶部新建按钮可点击（找不到就说明选择器又过期了）', String(clean.noBtn || false))
  log(!clean.noTarget, '有标题的便笺至少一条可供切走（夹具前提）', String(clean.noTarget || false))
  log(
    clean.afterCreate === countBeforeClean + 1 && clean.final === countBeforeClean && clean.blankRows === 0,
    '新建确实加了一条，切到有内容的那条后空白草稿被清掉',
    `新建前 ${countBeforeClean} 条 → 新建后 ${clean.afterCreate} 条 → 切走后 ${clean.final} 条，空标题 ${clean.blankRows} 行`,
  )

  console.log(await cdp.shot('R3-空白草稿清理后'))

  /* ---------- 汇总 ---------- */
  const failed = results.filter((r) => !r.ok)
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) {
    console.log('失败项：')
    for (const f of failed) console.log(`  - ${f.name} ${f.detail ?? ''}`)
  }

  exitCode = failed.length ? 1 : 0
  } catch (e) {
    console.error('验收失败：', e?.message || e)
    exitCode = 1
  } finally {
    // 无论断言失败、CDP 超时还是异常，都把本次启动的进程树收干净并等它退出，
    // 否则下一个脚本会撞上单实例锁 / 端口占用。
    try {
      ws?.close()
    } catch {}
    await stopChild(child)
    killTestApp(EXE)
    process.exit(exitCode)
  }
}

main().catch((e) => {
  console.error(e)
  killTestApp(EXE)
  process.exit(1)
})
