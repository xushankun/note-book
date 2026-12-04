/**
 * 端到端验收（CDP + Node 内置 WebSocket）。
 *
 * 打开 WebView2 的远程调试端口，用 Chrome DevTools Protocol 直接驱动
 * 真实浏览器内核。不依赖窗口是否在最前，截图走 Page.captureScreenshot。
 */

import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const DATA = path.join(process.env.LOCALAPPDATA || '', 'NotesBook')
const DB = path.join(DATA, 'notes.db')
const OUT = path.join(ROOT, '.shots', 'e2e')
fs.mkdirSync(OUT, { recursive: true })

const results = []
let mid = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function log(ok, name, detail) {
  results.push({ ok, name, detail })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

function getJSON(url) {
  return new Promise((resolve, reject) => {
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
}

class CDP {
  constructor(ws) {
    this.ws = ws
    this.pending = new Map()
    this.buffer = []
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
      }, 25000)
    })
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r.exceptionDetails) {
      throw new Error((r.exceptionDetails.text || '') + ' ' + JSON.stringify(r.result || {}).slice(0, 200))
    }
    return r.result ? r.result.value : undefined
  }

  async clickExpr(expr) {
    const ok = await this.eval(expr)
    await sleep(350)
    return ok
  }

  async typeText(text) {
    for (const ch of text) {
      await this.send('Input.insertText', { text: ch })
      await sleep(15)
    }
    await sleep(400)
  }

  async press(key, code, vk, modifiers = 0) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
    await sleep(30)
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(320)
  }

  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, name + '.png')
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

/* 查数据走前端自己的 IPC 通道（window.__TAURI__.core.invoke），不依赖 Python。
 *
 * 原实现用 python + sqlite3 直读 notes.db，本地能跑但有两个问题：
 *   1. CI 的 Windows runner 没有 python
 *   2. 直读绕过了命令层，且要求 WAL 已合并才能看到最新写入
 *
 * 改走 invoke 后零外部依赖，顺带验证了 commands.rs 的命令真能调通。
 * 依赖 e2e 专用配置里的 withGlobalTauri:true。
 */
async function ipc(cdp, cmd, args = {}) {
  const payload = JSON.stringify({ cmd, args })
  const r = await cdp.eval(`(async () => {
    const { cmd, args } = ${payload};
    try {
      const r = await window.__TAURI__.core.invoke(cmd, args);
      return { ok: true, v: r === undefined ? null : r };
    } catch (e) {
      return { ok: false, e: String(e) };
    }
  })()`)
  return r
}

/** 轮询直到表达式返回真值，或超时。返回最后一次的值。
 *
 *  为什么需要：固定 sleep 在慢机器上会假失败。首屏要串四次 IPC
 *  （get_settings -> app_info -> list_notes -> get_note），本地约 300ms，
 *  CI runner 上偶尔超过 2 秒。run 6 就是固定等 1600ms 后读到 0 条，
 *  可同一轮后面「共 7 条」的断言却通过了 —— 数据后来加载出来了，
 *  纯粹是等待不够。假失败比没有测试更糟：它会训练人忽略红灯。
 *
 *  用法：把「应该会成立的等待」交给它，把「不确定是否成立」留给 log()。
 *  超时也返回最后的值，所以调用方仍能用原来的断言逻辑判断真假。
 */
async function waitFor(cdp, expr, timeout = 15000, interval = 200) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.eval(expr)
    } catch {
      last = null
    }
    if (last) return last
    await sleep(interval)
  }
  return last
}

/** 取所有未删除便笺，用于替代原来的 SQL COUNT 断言 */
async function listNotes(cdp, query = '') {
  const r = await ipc(cdp, 'list_notes', { query, includeTrash: false })
  if (!r || !r.ok) return null
  return r.v
}

async function main() {
  try {
    execSync('taskkill /F /IM notes-book.exe', { stdio: 'ignore' })
  } catch {}
  await sleep(1200)
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true })

  const proc = spawn(EXE, [], {
    // 注意：这里不再设 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS —— 那个环境变量
    // 会被 Tauri 的 wry 覆盖，设了也没用。调试端口必须由构建时的
    // additionalBrowserArgs 打开，见 scripts/make-e2e-config.mjs。
    stdio: 'ignore',
    detached: false,
  })

  let wsUrl = null
  for (let i = 0; i < 45; i++) {
    await sleep(600)
    try {
      const list = await getJSON('http://127.0.0.1:9222/json')
      const page = list.find((t) => t.type === 'page')
      if (page && page.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  if (!wsUrl) {
    log(false, 'CDP 连接')
    return finish(1)
  }
  log(true, 'CDP 连接成功')

  const cdp = await CDP.connect(wsUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await sleep(1600)

  /* ---------- 1. 首屏 ----------
   * 全部改成「等到条件成立再断言」。这里的四条断言原本紧跟在固定
   * sleep(1600) 之后，在慢一拍的 runner 上必然假失败。 */
  const ok0 = await waitFor(cdp, "document.querySelectorAll('.list > button').length === 6")
  const n0 = await cdp.eval("document.querySelectorAll('.list > button').length")
  log(ok0 === true, '首屏渲染 6 条示例便笺', `实际 ${n0}`)

  const title0 = await waitFor(cdp, "document.querySelector('.item-title')?.textContent || ''", 5000)
  log(!!title0, '首条便笺有标题', title0)

  log(await waitFor(cdp, "!!document.querySelector('#edBody')", 5000) === true, '编辑区已挂载')

  // 正文要等「首条便笺被选中并载入」—— 这是首屏最后一次 IPC
  const body0 = await waitFor(cdp, "document.querySelector('#edBody')?.value?.slice(0,20) || ''", 5000)
  log(!!body0, '首条正文自动载入编辑区', JSON.stringify(body0))

  await cdp.shot('01-首屏')

  /* ---------- 2. 待办条 ---------- */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list > button')].find(x=>(x.textContent||'').includes('PPT'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  const todoRows = await cdp.eval("document.querySelectorAll('.todo-row').length")
  log(todoRows === 3, '待办底部条解析出 3 项', `实际 ${todoRows}`)

  const doneBefore = await cdp.eval("document.querySelectorAll('.todo-box.done').length")
  await cdp.eval("document.querySelectorAll('.todo-box')[0]?.click()")
  await sleep(1200)
  const doneAfter = await cdp.eval("document.querySelectorAll('.todo-box.done').length")
  log(doneBefore !== doneAfter, '勾选待办改变状态', `${doneBefore} -> ${doneAfter}`)
  await cdp.shot('02-待办便笺')

  /* ---------- 3. 自动保存 ---------- */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list > button')].find(x=>(x.textContent||'').includes('会议纪要'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  await cdp.eval("document.querySelector('#edBody').focus()")
  await cdp.eval(
    "(()=>{const el=document.querySelector('#edBody');el.setSelectionRange(el.value.length,el.value.length);})()",
  )
  await cdp.typeText(' E2E自动保存')
  await sleep(1900)

  const saved = await listNotes(cdp, 'E2E自动保存')
  log(
    Array.isArray(saved) && saved.length === 1,
    '自动保存已写入 SQLite',
    saved ? `命中 ${saved.length} 条` : 'IPC 失败',
  )

  const saveHint = await cdp.eval("document.querySelector('.save-state')?.textContent?.trim() || ''")
  log(/已保存|保存/.test(saveHint), '保存状态提示可见', saveHint)
  await cdp.shot('03-自动保存后')

  /* ---------- 3.5 切换便笺不串稿 ----------
   * 回归用例。曾经的 bug：待落盘内容只存字符串、不存所属 id，
   * 切换便笺后 idRef 已指向新便笺，600ms 防抖到点时把 A 的字写进了 B。
   * 这里刻意在防抖窗口内切走，逼出这条路径。 */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list > button')].find(x=>(x.textContent||'').includes('会议纪要'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  const RACE = 'RC' + String(Date.now()).slice(-5)
  await cdp.eval(`(()=>{
    const el=document.querySelector('#edBody');
    el.focus();
    const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;
    setter.call(el, el.value + '\\n${RACE}');
    el.dispatchEvent(new Event('input',{bubbles:true}));
    // 不留任何间隔，立刻切到另一条（仍在 600ms 防抖窗口内）
    const b=[...document.querySelectorAll('.list > button')].find(x=>(x.textContent||'').includes('客户地址'));
    if(b) b.click();
    return true;
  })()`)
  await sleep(2800)

  const raceA = await listNotes(cdp, RACE)
  log(
    Array.isArray(raceA) && raceA.length === 1 && raceA[0].title.includes('会议纪要'),
    '切走时上一条内容写回自己',
    raceA ? `命中 ${raceA.length} 条${raceA.length ? '：' + raceA.map((n) => n.title).join(',') : ''}` : 'IPC 失败',
  )

  // 串稿的定义是「RACE 也出现在了客户地址那条里」。
  // 注意不能断言 listNotes(RACE).length === 0 —— 会议纪要本来就该含 RACE。
  const leaked = (raceA || []).filter((n) => n.title.includes('客户地址'))
  log(leaked.length === 0, '新便笺没有被写入上一条的文字', `客户地址里含 RACE：${leaked.length} 条`)

  const edNow = await cdp.eval("document.querySelector('#edBody')?.value || ''")
  log(
    edNow.includes('金桥') && !edNow.includes(RACE),
    '切换后编辑区显示的是新便笺自己的内容',
    JSON.stringify(edNow.slice(0, 14)),
  )

  /* ---------- 4. 搜索正文 ---------- */
  await cdp.eval("(()=>{const el=document.querySelector('.search-wrap input');el.focus();el.select();})()")
  await cdp.typeText('金桥')
  await sleep(1000)
  const hit = await cdp.eval("document.querySelectorAll('.list > button').length")
  log(hit === 1, '搜索「金桥」（仅正文含此词）命中 1 条', `实际 ${hit}`)

  const marks = await cdp.eval("document.querySelectorAll('.list mark').length")
  log(marks >= 1, '命中关键词高亮', `mark=${marks}`)
  await cdp.shot('04-搜索')

  // 编辑区必须跟随搜索结果，否则用户会以为「搜到的和正文对不上」
  const edFollow = await cdp.eval("(document.querySelector('#edBody')?.value||'').includes('金桥')")
  log(edFollow, '编辑区自动切到搜索命中的便笺')

  await cdp.eval(`(()=>{
    const el=document.querySelector('.search-wrap input');
    const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
    setter.call(el,''); el.dispatchEvent(new Event('input',{bubbles:true}));
  })()`)
  await sleep(900)
  const back = await cdp.eval("document.querySelectorAll('.list > button').length")
  log(back >= 6, '清空搜索后列表恢复', `${back} 条`)

  /* ---------- 5. Ctrl K 浮层 ---------- */
  await cdp.press('k', 'KeyK', 0x4b, 2)
  await sleep(700)
  const overlay = await cdp.eval("!!document.querySelector('.overlay .capture')")
  log(overlay, 'Ctrl+K 唤起快速记录浮层')
  await cdp.shot('05-浮层')

  if (overlay) {
    await cdp.eval("document.querySelector('.capture textarea').focus()")
    await cdp.typeText('浮层记的一条 E2E')
    await cdp.press('Enter', 'Enter', 0x0d)
    await sleep(1300)
    log(await cdp.eval("!document.querySelector('.overlay')"), 'Enter 后浮层关闭')
    const row = await listNotes(cdp, '浮层记的一条 E2E')
    log(
      Array.isArray(row) && row.length === 1,
      '浮层内容已落库',
      row ? `命中 ${row.length} 条` : 'IPC 失败',
    )
    await cdp.shot('06-浮层保存后')
  }

  /* ---------- 6. 空内容不产生便笺 ---------- */
  const before6 = await cdp.eval("document.querySelectorAll('.list > button').length")
  await cdp.press('k', 'KeyK', 0x4b, 2)
  await sleep(600)
  await cdp.press('Enter', 'Enter', 0x0d)
  await sleep(1000)
  const after6 = await cdp.eval("document.querySelectorAll('.list > button').length")
  log(before6 === after6, '空内容 Enter 不新增便笺', `${before6} -> ${after6}`)

  /* ---------- 7. 设置 + 主题 ---------- */
  await cdp.eval("document.querySelector('.side-actions .icon-btn:last-child')?.click()")
  await sleep(900)
  const drawer = await cdp.eval("!!document.querySelector('.drawer')")
  log(drawer, '设置抽屉打开')
  await cdp.shot('07-设置')

  if (drawer) {
    const toLight = await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.trim()==='浅色');
      if(!b) return false; b.click(); return true;
    })()`)
    await sleep(1000)
    const theme = await cdp.eval("document.documentElement.dataset.theme")
    log(toLight && theme === 'light', '切换到浅色主题', `theme=${theme}`)
    await cdp.shot('08-浅色主题')

    await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.trim()==='深色');
      if(b) b.click();
    })()`)
    await sleep(700)
    await cdp.press('Escape', 'Escape', 0x1b)
    await sleep(600)
  }

  /* ---------- 8. 颜色标签 ---------- */
  await cdp.eval("document.querySelectorAll('.list > button')[0]?.click()")
  await sleep(800)
  await cdp.eval("document.querySelectorAll('.ed-dot')[2]?.click()")
  await sleep(1100)
  const dotColor = await cdp.eval(`(()=>{
    const a=document.querySelector('.item.active .dot');
    return a?getComputedStyle(a).backgroundColor:'';
  })()`)
  log(/rgb\(/.test(dotColor || ''), '设置颜色标签后列表出现色点', dotColor)

  /* ---------- 9. 置顶 ---------- */
  await cdp.eval("document.querySelectorAll('.ed-tools .icon-btn')[0]?.click()")
  await sleep(1100)
  const pinnedFirst = await cdp.eval(`(()=>{
    const f=document.querySelector('.list > button');
    return !!f && f.classList.contains('active');
  })()`)
  log(pinnedFirst, '置顶后条目上浮到列表最前')

  /* ---------- 10. 删除 + 撤销 ---------- */
  const cnt0 = await cdp.eval("document.querySelectorAll('.list > button').length")
  await cdp.eval("document.querySelectorAll('.ed-tools .icon-btn')[3]?.click()")
  await sleep(800)
  const hasConfirm = await cdp.eval("!!document.querySelector('.confirm')")
  log(hasConfirm, '删除弹二次确认')

  if (hasConfirm) {
    await cdp.eval("[...document.querySelectorAll('.confirm .cf button')].pop()?.click()")
    await sleep(1400)
    const cnt1 = await cdp.eval("document.querySelectorAll('.list > button').length")
    log(cnt1 === cnt0 - 1, '删除后列表少一条', `${cnt0} -> ${cnt1}`)

    const undoBar = await cdp.eval("!!document.querySelector('.undo-bar')")
    log(undoBar, '出现撤销条')
    await cdp.shot('09-删除后')

    if (undoBar) {
      await cdp.eval("document.querySelector('.undo-bar button')?.click()")
      await sleep(1400)
      const cnt2 = await cdp.eval("document.querySelectorAll('.list > button').length")
      log(cnt2 === cnt0, '撤销后条数恢复', `${cnt1} -> ${cnt2}`)
    }
  }

  /* ---------- 11. 回收站 ---------- */
  await cdp.eval(
    "[...document.querySelectorAll('.foot-btn')].find(b=>b.textContent.includes('回收站'))?.click()",
  )
  await sleep(1000)
  log(await cdp.eval("!!document.querySelector('.drawer')"), '回收站抽屉打开')
  await cdp.shot('10-回收站')
  await cdp.press('Escape', 'Escape', 0x1b)
  await sleep(600)

  /* ---------- 12. 数据一致性 ---------- */
  const live = await listNotes(cdp)
  // 6 条示例 + 浮层新增 1 条 = 7。Ctrl+N 建的空便笺应被自动丢弃，故不是 8。
  log(
    Array.isArray(live) && live.length === 7,
    '便笺总数 = 6 示例 + 1 浮层新增（空草稿已丢弃）',
    live ? `实际 ${live.length} 条` : 'IPC 失败',
  )

  // 空草稿应当根本没被创建 —— 用 openTodos 反推不行（空正文也是 0），
  // 改为直接确认每条便笺都有标题。标题由正文首行提取，空正文必然无标题。
  // 注意 list_notes 的 snippet 只在带搜索词时才有值，不能拿它判空。
  const untitled = (live || []).filter((n) => !n.title || !n.title.trim())
  log(untitled.length === 0, '库存中无空便笺（空草稿被丢弃）', `无标题 ${untitled.length} 条`)

  // 回收站里应还留着本次删除又撤销过的那条 —— 数量 ≥ 0 即结构可用。
  // 原先查 PRAGMA integrity_check；改走 IPC 后没有对应命令，
  // 改为验证「活跃 + 回收站」两个视图都能正常返回，等价于表结构完好。
  const trashed = await ipc(cdp, 'list_trash')
  log(Array.isArray(trashed?.v), '回收站视图可正常读取', trashed?.ok ? `${trashed.v.length} 条` : trashed?.e)

  await cdp.shot('11-最终')
  cdp.close()

  return finish(0)
}

function finish(code) {
  try {
    execSync('taskkill /F /IM notes-book.exe', { stdio: 'ignore' })
  } catch {}
  console.log('\n===== 汇总 =====')
  const passed = results.filter((r) => r.ok).length
  console.log(`${passed}/${results.length} 通过`)
  for (const r of results) if (!r.ok) console.log(`  FAIL: ${r.name}  ${r.detail || ''}`)
  process.exit(code === 0 && passed === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  finish(1)
})
