/**
 * 专项验收：关窗到托盘 / 退出时，`notes.db-wal` 是否真的归零。
 *
 * 这是 v0.6.1 的核心修复，**必须实测**，不能只看代码：
 *   - checkpoint 拿不到锁（`try_state` 失败、`lock()` 失败）会静默跳过，
 *     代码看着对、实际没跑，唯一能发现的方式就是量文件大小。
 *
 * 数据目录用 `NOTESBOOK_DATA_DIR` 隔离，绝不碰真实库。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const DATA = path.join(ROOT, '.shots', '.tmp', 'wal-check')
fs.rmSync(DATA, { recursive: true, force: true })
fs.mkdirSync(DATA, { recursive: true })

const DB = path.join(DATA, 'notes.db')
const WAL = path.join(DATA, 'notes.db-wal')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (ok, name, detail = '') => {
  results.push(ok)
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}
const kb = (p) => (fs.existsSync(p) ? Math.round(fs.statSync(p).size / 1024) : 0)

async function connect() {
  let page = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    try {
      const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
      const p = list.find((t) => t.type === 'page' && !(t.url || '').includes('sticker') && /tauri\.localhost/.test(t.url || ''))
      if (p) { page = p; break }
    } catch {}
  }
  if (!page) throw new Error('连不上 CDP')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const waiting = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id) }
  }
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; waiting.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
  await send('Runtime.enable')
  await sleep(1600)
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    return r.result?.value
  }
  return { evalJs, ws }
}

function kill(child) {
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${child.pid}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id ${child.pid} -Force -ErrorAction SilentlyContinue`],
      { stdio: 'ignore' })
  } catch {}
}

const child = spawn(EXE, [], { stdio: 'ignore', env: { ...process.env, NOTESBOOK_DATA_DIR: DATA } })
const { evalJs } = await connect()

// ---- 1. 造足够多的写入，把 WAL 顶起来 ----
// 单条便笺的写入很小，要几十上百次才推得动 WAL —— 用 save_note 反复覆盖。
await evalJs(`(async () => {
  const inv = window.__TAURI__.core.invoke
  const n = await inv('create_note', { content: 'WAL 验收起点', color: null, allowEmpty: true })
  window.__walTestId = n.id
  for (let i = 0; i < 120; i++) {
    await inv('save_note', { id: n.id, content: 'WAL 验收 ' + i + ' ' + 'x'.repeat(500) })
  }
  return n.id
})()`)
await sleep(1500)

const beforeHide = kb(WAL)
console.log(`\n关窗前：notes.db ${kb(DB)} KB / notes.db-wal ${beforeHide} KB`)
check(beforeHide > 0, '写入后 WAL 非空（有未合并数据）', `${beforeHide} KB`)

// ---- 2. 关窗到托盘 → 应触发 checkpoint(TRUNCATE) ----
await evalJs(`window.__TAURI__.core.invoke('hide_main_window')`)
await sleep(2500)

const afterHide = kb(WAL)
console.log(`关窗后：notes.db ${kb(DB)} KB / notes.db-wal ${afterHide} KB`)
check(afterHide === 0, '关窗到托盘后 WAL 归零', `${beforeHide} KB -> ${afterHide} KB`)
check(kb(DB) > 0, '主库存在且非空', `${kb(DB)} KB`)

// ---- 3. 数据没丢：重新打开后能读到内容 ----
// 真隐藏之后再显示：走 show 命令
await evalJs(`window.__TAURI__.core.invoke('hide_main_window')`) // 幂等，不额外验证
await sleep(600)

const content = await evalJs(`(async () => {
  const inv = window.__TAURI__.core.invoke
  const n = await inv('get_note', { id: window.__walTestId })
  return n ? n.content.slice(0, 30) : null
})()`)
check(!!content && content.includes('WAL 验收 119'), 'checkpoint 后数据完整（最后一条写入仍在）', String(content))

// ---- 4. 退出路径 ----
// 先造一点新写入，再走 exit_app，然后从文件系统看 WAL
await evalJs(`(async () => {
  const inv = window.__TAURI__.core.invoke
  for (let i = 0; i < 60; i++) {
    await inv('save_note', { id: window.__walTestId, content: 'WAL 退出前 ' + i + ' ' + 'y'.repeat(500) })
  }
})()`)
await sleep(1200)
const beforeExit = kb(WAL)
console.log(`退出前：notes.db-wal ${beforeExit} KB`)

// exit_app 会直接结束进程，CDP 随即断开 —— 用 catch 吞掉
try {
  await evalJs(`window.__TAURI__.core.invoke('exit_app')`)
} catch {
  /* 进程已退出，预期之内 */
}
for (let i = 0; i < 20; i++) {
  await sleep(300)
  try {
    await fetch('http://127.0.0.1:9222/json/list')
  } catch { break }
}
const afterExit = kb(WAL)
console.log(`退出后：notes.db-wal ${afterExit} KB`)
check(afterExit === 0, '退出应用后 WAL 归零', `${beforeExit} KB -> ${afterExit} KB`)

kill(child)
await sleep(500)

const passed = results.filter(Boolean).length
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)
