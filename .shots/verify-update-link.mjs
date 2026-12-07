/**
 * 发版后实测：真实调用应用内的 check_update，确认「已是最新」这一路径成立。
 *
 * 只调 command，不走 UI 点击 —— 目的是验证更新链路的网络与资产匹配，
 * 不是验证按钮事件。省一次 30 秒的等动画。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT } from './lib/testenv.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.on('connect', () => (s.destroy(), resolve(true)))
    s.on('error', () => resolve(false))
  })

const main = async () => {
  resetTestDataDir()
  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })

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
  let id = 0
  const waiters = new Map()
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && waiters.has(m.id)) (waiters.get(m.id)(m), waiters.delete(m.id))
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id
      waiters.set(i, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)))
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) return { __err: r.exceptionDetails.text + ' ' + JSON.stringify(r.result) }
    return r.result?.value
  }

  await send('Runtime.enable')
  await sleep(2500)

  console.log('当前版本：', await evaluate(
    "(async()=>{const i=await window.__TAURI__.core.invoke('app_info'); return i.version})()",
  ))

  console.log('\n调用 check_update ...')
  const r = await evaluate(
    "(async()=>{try{ const u=await window.__TAURI__.core.invoke('check_update'); return {ok:true, ...u} }catch(e){ return {ok:false, err:String(e)} }})()",
  )
  console.log(JSON.stringify(r, null, 2))

  if (r && r.ok) {
    // 期望值不写死：本机版本 == 线上最新 → available 必须为 false，
    // 否则说明版本比较或资产匹配出了问题。写死具体版本号的话，
    // 每发一版就得改这个脚本（v0.1.4 发版时就踩到了）。
    const sameVersion = r.current === r.latest
    const expected = !sameVersion
    console.log('\n判定：')
    console.log('  本机版本   :', r.current)
    console.log('  最新版本   :', r.latest)
    console.log(
      '  有更新吗   :',
      r.available,
      `（本机 ${r.current} / 线上 ${r.latest}，应为 ${expected}）`,
      r.available === expected ? '✅' : '❌ 与期望不符',
    )
    console.log('  资产 URL   :', r.url || '(无)')
    console.log('  资产大小   :', r.size, 'bytes')
  }

  ws.close()
  child.kill()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
