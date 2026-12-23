/**
 * 备份/恢复专项测试。
 *
 * 覆盖 PRD FR-12 的关键验收点，尤其是：
 *  - 刚保存就备份，内容必须完整（WAL 未合并陷阱）
 *  - 恢复前自动留一份当前数据
 *  - 损坏的备份必须被拒绝，且不能破坏现有数据
 *
 * 数据目录由 .shots/lib/testenv.mjs 指向仓库内的临时目录，
 * 不会碰到 %LOCALAPPDATA%\NotesBook 里的真实便笺。
 */
import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, removeTree, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { pickMainTarget } from './lib/cdp-targets.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const TMP = path.join(ROOT, '.shots', 'bk')
fs.mkdirSync(TMP, { recursive: true })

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
      }, 30000)
    })
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.text || '') + JSON.stringify(r.result || {}).slice(0, 200))
    return r.result ? r.result.value : undefined
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

const DBQ = null
/** 解包 .nbbackup 用纯 Node 实现（scripts/unzip.mjs），不依赖 python。 */
const UNZIP = path.join(ROOT, 'scripts', 'unzip.mjs')

async function main() {
  // 只清理上一轮残留的测试实例。用户装着的正式版可以同时在跑
  // （e2e 构建换过 identifier，单实例机制不冲突），这里不碰它。
  prepareTestApp()
  await sleep(1200)
  const DATA = resetTestDataDir()
  // 逐文件清理，理由见 testenv.removeTree：一次性删一批会撞上外部护栏
  removeTree(TMP)
  fs.mkdirSync(TMP, { recursive: true })

  spawn(EXE, [], {
    // 调试端口由构建时的 additionalBrowserArgs 打开（见 scripts/make-e2e-config.mjs）。
    // 环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 会被 Tauri 覆盖，设了无效。
    stdio: 'ignore',
    env: childEnv(),
  })

  let wsUrl = null
  for (let i = 0; i < 45; i++) {
    await sleep(600)
    try {
      const list = await getJSON('http://127.0.0.1:9222/json')
      const page = pickMainTarget(list)
      if (page) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  if (!wsUrl) {
    log(false, 'CDP 连接')
    return finish()
  }
  const cdp = await CDP.connect(wsUrl)
  await cdp.send('Runtime.enable')
  await sleep(1800)

  // 调用后端命令（绕过文件选择对话框，直接传路径）
  const invoke = (cmd, args) =>
    cdp.eval(
      `(async()=>{ try {
         const r = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)});
         return {ok:true, v:r};
       } catch(e) {
         return {ok:false, e:String(e)};
       } })()`,
    )

  /** 活跃便笺列表；IPC 失败返回 null，方便断言里区分「0 条」与「查不到」 */
  const live = async () => {
    const r = await invoke('list_notes', { query: '', includeTrash: false })
    return r.ok ? r.v : null
  }

  /** 正文含某关键词的活跃便笺 —— 替代原来的 SQL LIKE 查询 */
  const withText = async (kw) => {
    const r = await invoke('list_notes', { query: kw, includeTrash: false })
    return r.ok ? r.v : null
  }

  // ---- 造数据：先写一条特征内容 ----
  await cdp.eval("(()=>{const el=document.querySelector('#edBody');el.focus();el.setSelectionRange(el.value.length,el.value.length);})()")
  for (const ch of ' 【备份验证标记】') {
    await cdp.send('Input.insertText', { text: ch })
    await sleep(15)
  }
  await sleep(1600) // 等 debounce + 落盘，模拟「刚保存就备份」

  const inDb = await withText('备份验证标记')
  log(Array.isArray(inDb) && inDb.length === 1, '测试数据已落盘', inDb ? `命中 ${inDb.length} 条` : 'IPC 失败')

  // ---- 备份（立刻，不额外等待，验证 WAL 是否漏合并）----
  const bkPath = path.join(TMP, 'snap.nbbackup')
  const bk = await invoke('backup_database', { path: bkPath })
  log(bk.ok && bk.v && bk.v.integrityOk, '备份成功且完整性校验通过', JSON.stringify(bk).slice(0, 160))
  log(fs.existsSync(bkPath) && fs.statSync(bkPath).size > 1000, '备份文件已生成', `${fs.existsSync(bkPath) ? fs.statSync(bkPath).size : 0} 字节`)

  // 备份内是否含刚写的内容（WAL 陷阱的核心验收）
  // 用 scripts/unzip.mjs 解包：纯 Node（zlib），不依赖 python。
  // 不能用 Expand-Archive —— 它按扩展名判类型，.nbbackup 会被拒绝。
  const checkDir = path.join(TMP, 'unzip')
  fs.mkdirSync(checkDir, { recursive: true })
  let unzipErr = ''
  try {
    execSync(`node "${UNZIP}" ${JSON.stringify(bkPath)} ${JSON.stringify(checkDir)}`, {
      stdio: 'ignore',
      timeout: 30000,
    })
  } catch (e) {
    unzipErr = String(e).slice(0, 120)
    console.log('  unzip failed:', unzipErr)
  }
  const unzippedDb = path.join(checkDir, 'notes.db')
  const hasManifest = fs.existsSync(path.join(checkDir, 'manifest.json'))
  log(hasManifest, '备份内含 manifest.json', unzipErr)

  if (fs.existsSync(unzippedDb)) {
    // 解出的 notes.db 是独立文件，前端 IPC 查不到（连的是活跃库）。
    // 这里不引 SQL 引擎，改为直接校验两点：
    //   1. SQLite 文件魔数正确 —— 证明不是空壳或损坏文件
    //   2. 文件里含特征字符串 —— 证明 WAL 里的最新写入已被合并进快照
    // 第 2 点正是「刚保存就备份会不会漏」的核心验收。
    const dbBuf = fs.readFileSync(unzippedDb)
    const magic = dbBuf.subarray(0, 16).toString('latin1')
    log(magic === 'SQLite format 3\u0000', '备份内 notes.db 是合法 SQLite 文件', JSON.stringify(magic.slice(0, 15)))

    // 正文用 UTF-8 存储，直接在字节里找关键词
    const hasMark = dbBuf.includes(Buffer.from('备份验证标记', 'utf8'))
    log(hasMark, '刚保存的内容已含在备份里（WAL 未漏）', `${(dbBuf.length / 1024).toFixed(0)} KB`)
  } else {
    log(false, '备份内 notes.db 可解出', unzipErr)
  }

  // ---- 改坏数据，再从备份恢复 ----
  const before = await live()
  const beforeN = before ? before.length : -1
  // 删掉所有便笺（模拟误操作）
  await cdp.eval(`(async()=>{
    const list = await window.__TAURI_INTERNALS__.invoke('list_notes',{query:'',color:null,includeTrash:false});
    for (const n of list) {
      await window.__TAURI_INTERNALS__.invoke('delete_note',{id:n.id});
      await window.__TAURI_INTERNALS__.invoke('purge_note',{id:n.id});
    }
    return true;
  })()`)
  await sleep(1000)
  const emptied = await live()
  log(emptied && emptied.length === 0, '已清空全部便笺（模拟误删）', emptied ? `${emptied.length} 条` : 'IPC 失败')

  // 恢复
  const rs = await invoke('restore_backup', { path: bkPath })
  log(rs.ok, '恢复命令执行成功', JSON.stringify(rs).slice(0, 200))

  // restore_backup 会替换数据库文件，前端缓存的连接可能失效，
  // 重新拉一次列表前先等后端完成切库。
  await sleep(600)
  const afterRs = await live()
  log(
    afterRs && beforeN >= 0 && afterRs.length === beforeN,
    '恢复后条数回到备份时的数量',
    `${beforeN} -> ${afterRs ? afterRs.length : 'IPC 失败'}`,
  )

  const markBack = await withText('备份验证标记')
  log(markBack && markBack.length === 1, '恢复后特征内容仍在', markBack ? `${markBack.length} 条` : 'IPC 失败')

  // 自动备份文件应存在
  const autoFiles = fs.readdirSync(DATA).filter((f) => f.startsWith('notes-auto-') && f.endsWith('.nbbackup'))
  log(autoFiles.length >= 1, '恢复前自动生成了当前数据的备份', autoFiles.join(', '))

  // ---- 损坏的备份必须被拒绝 ----
  const bad = path.join(TMP, 'broken.nbbackup')
  fs.writeFileSync(bad, Buffer.from('this is not a zip at all, just garbage bytes'))
  const beforeBad = (await live())?.length ?? -1
  const badRs = await invoke('restore_backup', { path: bad })
  log(!badRs.ok, '损坏的备份被拒绝', String(badRs.e).slice(0, 120))
  const afterBad = (await live())?.length ?? -1
  log(
    beforeBad === afterBad && beforeBad >= 0,
    '拒绝损坏备份后现有数据未受影响',
    `${beforeBad} -> ${afterBad}`,
  )

  // ---- 不存在的文件 ----
  const missingRs = await invoke('restore_backup', { path: path.join(TMP, 'nope.nbbackup') })
  log(!missingRs.ok, '不存在的备份文件被拒绝', String(missingRs.e).slice(0, 100))

  cdp.close()
  return finish()
}

function finish(forceFail = false) {
  killTestApp()
  console.log('\n===== 汇总 =====')
  const passed = results.filter((r) => r.ok).length
  console.log(`${passed}/${results.length} 通过`)
  for (const r of results) if (!r.ok) console.log(`  FAIL: ${r.name}  ${r.detail || ''}`)
  // 异常退出时一条断言都可能没跑：0/0 不能因为 0===0 就返回成功。
  const ok = !forceFail && results.length > 0 && passed === results.length
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  finish(true)
})
