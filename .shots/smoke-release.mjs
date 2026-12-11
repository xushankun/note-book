/**
 * 正式包冒烟：确认 **release 产物启动后真的渲染出了界面**。
 *
 * 为什么必须有这一步：
 *
 * CI 里的 e2e / 备份 / 布局 / 多窗口四个脚本跑的都是 `tauri build --debug` 的产物，
 * 那份产物带调试端口、且是 debug profile。而历史上最严重的一次故障
 * （`97c69b9`「装完双击没有任何窗口」）**只在 release 包里出现**：
 * WebView2 的 renderer 进程根本不创建 → 页面停在 about:blank → 前端 JS 一行不跑
 * → `frontend_ready` 永不被调用 → 而窗口配置是 `visible:false` → 永远不显示。
 *
 * 也就是说，那四个脚本全绿、产物校验也全绿，用户装完依然是黑屏。
 * 这个缺口一直存在：打完 NSIS 之后没有任何一步真正运行过 release exe。
 *
 * 判据为什么是「渲染进程」而不是「进程活着」：
 *
 * 进程活着是**假阳性**最强的信号 —— 上面那个 bug 里 notes-book.exe 好端端跑着，
 * 只是没有一个窗口。真能区分的只有「子进程里有没有 type=renderer」。
 * 顺带把窗口标题也记下来（renderer 缺失时它会退化成 identifier，
 * 形如 `com.shankun.notesbook-siw`），但不作为硬判据 —— runner 是 headless
 * 会话，标题偶尔取不到，不该因此误报。
 *
 * 用法：
 *   node .shots/smoke-release.mjs                      # 默认 target/release/notes-book.exe
 *   node .shots/smoke-release.mjs --exe <path>         # 指定任意 release 产物
 *   node .shots/smoke-release.mjs --timeout 40         # 放宽等待（CI 冷机偏慢）
 *
 * **本机跑之前必须先把便笺退干净**。`tauri_plugin_single_instance` 的锁是按应用
 * 标识走的、不按数据目录隔离，所以只要有一个便笺在跑，新启动的进程就会把参数
 * 转交给它然后自己 `exit(0)`。那种情况下脚本会明确报「撞上单实例锁」并指出 PID ——
 * 这不是包坏了，是环境占了。
 *
 * 退出码：0 全部通过；1 有任一项失败（含「被单实例锁挡住」）。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from './lib/testenv.mjs'

const IMAGE_NAME = 'notes-book.exe'
const PRODUCT_TITLE = '便笺'
const DEFAULT_EXE = path.join(ROOT, 'src-tauri', 'target', 'release', 'notes-book.exe')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const EXE = path.resolve(arg('exe', DEFAULT_EXE))
const TIMEOUT_S = parseInt(arg('timeout', '30'), 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 用 PowerShell 查进程树快照。CIM 比 tasklist 多给 ParentProcessId 与 CommandLine。
 *
 * 两个踩过的坑，都在这段里：
 *   1. 变量不能叫 `$type`。它不是保留字，但和 `$Matches` 一起用时整段会静默失败
 *      （PowerShell 里 `-Type` 是许多命令的参数名，容易被误认）。改叫 `$kind`。
 *   2. `ConvertTo-Json` 对单元素数组会退化成对象、对空数组会输出空串。所以这里用
 *      `-InputObject @($rows)` 显式包一层，并且调用方统一兼容「对象 or 数组」。
 * 这两条合起来的症状是：脚本永远拿到空列表 → 判「没有 renderer」→ 假失败。
 */
function snapshot() {
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$rows = @()
foreach ($proc in (Get-CimInstance Win32_Process)) {
  if ($proc.Name -ne '${IMAGE_NAME}' -and $proc.Name -ne 'msedgewebview2.exe') { continue }
  $kind = 'browser'
  if ($proc.CommandLine -match '--type=([a-z-]+)') { $kind = $Matches[1] }
  $rows += [PSCustomObject]@{
    pid  = [int]$proc.ProcessId
    ppid = [int]$proc.ParentProcessId
    name = $proc.Name
    procType = $kind
  }
}
ConvertTo-Json -InputObject @($rows) -Compress
`
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', timeout: 30000, windowsHide: true },
    ).trim()
    if (!out || out === 'null') return []
    const parsed = JSON.parse(out)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

/**
 * 从 app 主进程往下走，收集它自己的 webview2 子树。
 *
 * 必须按父子链走，不能按「名字叫 msedgewebview2 的都算」—— 本机同时跑着 VS Code、
 * 微信输入法、其他 Tauri 应用，它们的 WebView2 进程会把判据冲成假阳性。
 */
function ownTree(all, rootPid) {
  const byPpid = new Map()
  for (const p of all) {
    if (!byPpid.has(p.ppid)) byPpid.set(p.ppid, [])
    byPpid.get(p.ppid).push(p)
  }
  const seen = []
  const walk = (pid) => {
    for (const c of byPpid.get(pid) || []) {
      seen.push(c)
      walk(c.pid)
    }
  }
  walk(rootPid)
  return seen
}

const results = []
const log = (ok, name, detail) => {
  results.push({ ok })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

/**
 * 只清理**本次启动**的那棵进程树，不碰用户正在用的实例。
 *
 * 早先这里写的是 `taskkill /F /IM notes-book.exe`，在 CI 上没问题（干净机器），
 * 但在本机跑会把用户开着的便笺一起杀掉 —— 未保存的草稿直接没了。
 * 所以改成按 PID 递归清理：先杀 webview2 子进程，再杀主进程。
 */
function killTree(rootPid) {
  if (!rootPid) return
  try {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
$ErrorActionPreference = 'SilentlyContinue'
function Kill-Tree([int]$p) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$p" | ForEach-Object { Kill-Tree $_.ProcessId }
  Stop-Process -Id $p -Force
}
Kill-Tree ${rootPid}
`,
      ],
      { stdio: 'ignore', timeout: 20000, windowsHide: true },
    )
  } catch {}
}

async function main() {
  console.log(`被测产物: ${EXE}`)
  if (!fs.existsSync(EXE)) {
    log(false, '产物存在', '找不到文件，先跑 npx tauri build')
    return done(null)
  }
  const sizeMB = (fs.statSync(EXE).size / 1048576).toFixed(2)
  log(true, '产物存在', `${sizeMB} MB`)

  // 不给用户在跑的实例添麻烦：只清理「同名但不是我这次要启的那个 PID」的情况
  // 交给 killTree 在退出时按 PID 处理，这里不预先 taskkill 全量。
  const before = snapshot().filter((p) => p.name === IMAGE_NAME)
  if (before.length) {
    console.log(
      `[ INFO] 已有 ${before.length} 个同名进程在跑（PID ${before
        .map((p) => p.pid)
        .join(', ')}），不会被杀掉；本脚本只清理自己启动的那个`,
    )
  }

  const child = spawn(EXE, [], { stdio: 'ignore', detached: false })
  const startedAt = Date.now()
  let rendererSeen = false
  let treeInfo = ''

  // 轮询到超时。renderer 起得慢（冷机 8~20s），不要一上来就判死。
  while ((Date.now() - startedAt) / 1000 < TIMEOUT_S) {
    await sleep(1000)
    const all = snapshot()
    const appProc = all.find((p) => p.name === IMAGE_NAME && p.pid === child.pid)
    if (!appProc && all.filter((p) => p.name === IMAGE_NAME).length === 0) {
      break // 进程已经没了，后面统一判
    }
    const tree = ownTree(all, child.pid)
    const webviews = tree.filter((p) => p.name === 'msedgewebview2.exe')
    if (webviews.length) {
      const types = webviews.map((p) => p.procType).sort()
      treeInfo = types.join(', ')
      if (types.includes('renderer')) {
        rendererSeen = true
        break
      }
    }
  }

  const alive = child.exitCode === null && !child.killed

  // exitCode 0 且立刻退出，几乎总是撞上了单实例锁（tauri_plugin_single_instance）：
  // 第二个实例把参数转交给已在运行的那个，然后自己 exit(0)。
  // 这不是「包坏了」，是「本机有实例在跑」，必须给出可直接照做的提示，
  // 否则在本机跑这个脚本的人会以为 release 包打不开。
  if (!alive && child.exitCode === 0 && !rendererSeen) {
    const running = snapshot().filter((p) => p.name === IMAGE_NAME)
    if (running.length) {
      log(
        false,
        '主进程存活',
        `立刻退出且 exitCode=0 —— 撞上单实例锁：已有 ${running.length} 个便笺在跑` +
          `（PID ${running.map((p) => p.pid).join(', ')}）。` +
          `先手动退出它，或换台干净机器/CI 跑`,
      )
    } else {
      log(false, '主进程存活', `立刻退出且 exitCode=0，但没有别的实例 —— 这更像是启动失败`)
    }
  } else {
    log(alive, '主进程存活', alive ? `PID ${child.pid}` : `已退出，exitCode=${child.exitCode}`)
  }

  // 核心判据：有没有 renderer。没有它 = 页面停在 about:blank = 用户看到黑屏。
  log(
    rendererSeen,
    '渲染进程已创建（关键）',
    rendererSeen ? `子进程类型: ${treeInfo}` : `等了 ${TIMEOUT_S}s 仍无 type=renderer`,
  )

  // 窗口标题只记录不判定：headless runner 上偶尔取不到，不该据此误报。
  if (alive) {
    const title = titleOf(child.pid)
    const ok = title === PRODUCT_TITLE
    console.log(
      `[ INFO] 窗口标题: ${JSON.stringify(title)}${
        ok ? '' : '  (非预期；renderer 缺失时会退化成 identifier，但 headless 下也可能取不到)'
      }`,
    )
  }

  return done(child.pid)
}

function titleOf(pid) {
  try {
    // 必须显式设 OutputEncoding = UTF8，否则中文标题经管道回来是乱码
    // （默认控制台代码页 GBK，Node 按 utf8 解 → 「便笺」变成 `���`）。
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowTitle`,
      ],
      { encoding: 'utf8', timeout: 15000, windowsHide: true },
    ).trim()
    return out
  } catch {
    return ''
  }
}

function done(rootPid) {
  killTree(rootPid)
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} 通过`)
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  done()
})
