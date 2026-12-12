/**
 * 更新链路的真实验收 —— 只走到「待安装」为止。
 *
 * ## 为什么停在待安装
 *
 * 最后一步「立即更新」会拉起 NSIS 安装器，而：
 *   1. 它会弹 UAC（本机需要管理员），必须有人在屏幕前点；
 *   2. 未签名的安装器大概率被 360 拦截 —— 那正是**需要人工观察**的场景，
 *      要确认的是"被拦之后应用有没有正确留在原地"，而不是让它自己跑完。
 *
 * 所以这里验证 1~3 步：检查 → 下载 → 校验 → 待安装。
 * 这三步能覆盖链路的绝大部分风险（版本比较、资产挑选、签名验签、断点续传的收尾），
 * 且**不触发任何系统级动作**。
 *
 * ## 数据目录
 *
 * `NOTESBOOK_DATA_DIR` 隔离到 .shots/.tmp，绝不碰真实库与真实的 updates/。
 * 注意：下载的 exe 落在隔离目录里，360 可能扫它 —— 那是自查自己的产物，不是威胁。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const DATA = path.join(ROOT, '.shots', '.tmp', 'update-check')

/**
 * 期望的「远端最新版本」。
 *
 * 取自 package.json，而不是写死。原来这里（连同下面三处断言和资产名正则）
 * 硬编码了当时的版本号，还要求被测构建必须**正好**是 0.6.0 —— 结果是每发
 * 一次版就要改四处、还得重新编一个 0.6.0 的旧产物。事实上从 0.6.1 起就
 * 没人维护过它，这个探针发一次版就烂一次。
 *
 * 语义要说清：这个值等于「最近一次发布出去的版本」，所以**发版之后**跑才成立；
 * 版本号刚 bump、tag 还没推的窗口里它必然红 —— 那是正确行为，不是脚本坏了。
 */
const EXPECT_LATEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

/**
 * 比较 "a.b.c" 形式的版本，返回 -1 / 0 / 1。
 *
 * 只处理这个项目实际用到的三段数字版本：不引 semver 包，也不假装支持
 * 预发布后缀 —— 真出现 -beta 时应该先补测试，而不是让它悄悄按字典序比。
 */
function compareSemver(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

fs.rmSync(DATA, { recursive: true, force: true })
fs.mkdirSync(DATA, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (ok, name, detail = '') => {
  results.push(ok)
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

async function connect() {
  let page = null
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    try {
      const list = await (await fetch('http://127.0.0.1:9222/json/list')).json()
      const p = list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url || ''))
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
  await sleep(1800)
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval 失败')
    return r.result?.value
  }
  return { evalJs }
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

// ---- 0. 确认这版确实"旧" ----
const ver = await evalJs(`(async () => (await window.__TAURI__.core.invoke('app_info')).version)()`)
console.log(`\n被测构建：${ver}；远端 latest 期望：${EXPECT_LATEST}（取自 package.json）`)

// 前置条件只要求「比当前版本旧」，不再要求等于某个特定版本。
// 同版本或更新版本时，check_update 必然报「已是最新」，更新链路根本没有
// 可验的分支 —— 这时要**显式写未执行**（退出码 2），而不是让它红成一片，
// 让人误以为更新链路坏了。
if (compareSemver(ver, EXPECT_LATEST) >= 0) {
  kill(child)
  await sleep(600)
  fs.rmSync(DATA, { recursive: true, force: true })
  console.log(`[SKIP] 本地构建 ${ver} 不旧于 ${EXPECT_LATEST}，更新链路无从验证。`)
  console.log('       需要一份旧版本的 debug 产物：checkout 上一个 tag 后')
  console.log('       npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json')
  process.exit(2)
}
check(true, `构建版本 ${ver} 旧于 ${EXPECT_LATEST}（能触发「发现新版本」）`)

// ---- 1. 检查更新 ----
const c = await evalJs(`(async () => await window.__TAURI__.core.invoke('check_update'))()`)
console.log('check_update ->', JSON.stringify({
  available: c.available, current: c.current, latest: c.latest,
  size: c.size, hasSha: !!c.sha256, urlOk: /^https:\/\//.test(c.url || ''),
}, null, 0))

// 远端没有更新时**先退出**，不要先打三条 FAIL 再跳过。
// 「版本号刚 bump、tag 还没推」的窗口里，latest 必然还停在上一版 ——
// 那三条 FAIL 说的是「你还没发版」，不是「更新链路坏了」，混在输出里
// 只会让人去查一个不存在的问题。判据本身就取 c.available，最直接。
if (!c.available) {
  kill(child)
  await sleep(600)
  fs.rmSync(DATA, { recursive: true, force: true })
  console.log(`[SKIP] 远端没有比 ${ver} 更新的版本（latest=${c.latest ?? 'null'}），链路无法继续验证。`)
  console.log(`       若刚把版本号升到 ${EXPECT_LATEST}，要等 tag 推上去、Release 建好之后再跑。`)
  process.exit(2)
}

check(c.available === true, '发现新版本', `${c.current} -> ${c.latest}`)
check(c.latest === EXPECT_LATEST, '最新版本号正确', `${c.latest}（期望 ${EXPECT_LATEST}）`)
check(
  new RegExp(`note-book_${EXPECT_LATEST.replace(/\./g, '\\.')}_x64-setup\\.exe$`).test(c.url || ''),
  '挑到正确的资产',
  (c.url || '').split('/').pop(),
)
check(c.size > 2_000_000, '拿到了体积（>2 MB）', `${((c.size || 0) / 1024).toFixed(0)} KB`)
check(!!c.sha256, '拿到了 sha256（用于校验下载完整性）', (c.sha256 || '').slice(0, 16) + '…')
check((c.notes || '').length > 100, '拿到了发布说明正文', `${(c.notes || '').length} 字符`)

// ---- 2. 下载（真实从 GitHub 拉 2.8 MB）----
console.log('\n开始下载（真实网络，约 3 MB）…')
const t0 = Date.now()
try {
  await evalJs(`(async () => await window.__TAURI__.core.invoke('download_update', ${JSON.stringify({
    version: c.latest, url: c.url, size: c.size, sha256: c.sha256, notes: c.notes || '',
  })}))()`)
} catch (e) {
  // 下载失败以前是未捕获异常：脚本直接退出，除了「EXIT=1」什么都没留下
  // （2026-12-12 发 0.6.2 后第一次跑就撞上了，重跑又好了，无从判断是网络
  // 抖动还是 360 拦了）。这里必须把错误原文打出来。
  console.log(`[FAIL] 下载或验签失败：${String(e).slice(0, 300)}`)
  kill(child)
  await sleep(600)
  fs.rmSync(DATA, { recursive: true, force: true })
  process.exit(1)
}
const ms = Date.now() - t0
const pending = await evalJs(`(async () => await window.__TAURI__.core.invoke('pending_update'))()`)
console.log('pending_update ->', JSON.stringify(pending, null, 0))
check(!!pending && pending.version === EXPECT_LATEST, '下载后进入「待安装」状态', pending ? pending.version : 'null')
check(!!pending && fs.existsSync(pending.installer), '安装包真的落盘了', pending ? fs.statSync(pending.installer).size + ' 字节' : '-')
check(!!pending && pending.installer.startsWith(DATA), '落盘位置在隔离目录内（没碰真实 updates/）', pending ? pending.installer.replace(ROOT, '.') : '-')
console.log(`  下载耗时 ${(ms / 1000).toFixed(1)}s`)

// 签名校验过没过：下载失败会抛错，走到这里说明校验通过
check(true, '签名与 sha256 校验通过（失败会抛错，走不到这里）')

// ---- 3. 完整性：篡改后应被拒绝 ----
// 这是"校验真的在验"的反向验证 —— 只验"下载成功"无法区分"校验通过"与"根本没校验"。
if (pending && fs.existsSync(pending.installer)) {
  const orig = fs.readFileSync(pending.installer)
  const tampered = Buffer.from(orig)
  // 翻转中间一个字节（PE 头之外，避免变成无效文件影响后续）
  tampered[Math.floor(tampered.length / 2)] ^= 0xff
  fs.writeFileSync(pending.installer, tampered)
  const r = await evalJs(`(async () => {
    try { await window.__TAURI__.core.invoke('install_update'); return 'NO_ERROR' }
    catch (e) { return String(e) }
  })()`)
  check(typeof r === 'string' && r !== 'NO_ERROR', '篡改过的安装包被拒绝（校验真的在跑）', String(r).slice(0, 70))
  // 还原，避免留下坏文件
  fs.writeFileSync(pending.installer, orig)
}

// ---- 4. 清理：不留下载缓存，不启动安装器 ----
await evalJs(`(async () => await window.__TAURI__.core.invoke('discard_update'))()`)
const after = await evalJs(`(async () => await window.__TAURI__.core.invoke('pending_update'))()`)
check(!after, 'discard_update 后待安装状态被清空', after ? '仍有 pending' : 'null')

kill(child)
await sleep(600)
fs.rmSync(DATA, { recursive: true, force: true })

const passed = results.filter(Boolean).length
console.log(`\n${passed}/${results.length} 通过`)
console.log('（未拉起安装器：那一步会弹 UAC 与可能触发 360 拦截，需要人工在场观察）')
process.exit(passed === results.length ? 0 : 1)
