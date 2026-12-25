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
 * 判据为什么是「窗口尺寸」而不是「渲染进程」：
 *
 * 这个脚本第一版用的是「子进程里有没有 `type=renderer`」，**它是错的**。
 * 2026-12-11 做了对照实验：把配置里的 `--no-sandbox` 去掉重新构建，renderer
 * 进程照样创建 —— 按旧判据算 PASS —— 但窗口是 16×16、标题退化成 identifier、
 * CDP 里页面 URL 停在 `about:blank`、前端 JS 一行不跑。用户看到的是「什么都没有」。
 *
 * 也就是说「renderer 存在」只能证明 WebView2 起了个进程，不能证明页面渲染了。
 * 实测真正能把两种状态分开的是窗口尺寸（同一台机器、同一份代码）：
 *
 *   | 配置              | 窗口尺寸   | 标题                          |
 *   |-------------------|-----------|-------------------------------|
 *   | 带 --no-sandbox   | 1177×863  | 便笺                          |
 *   | 去掉 --no-sandbox | 16×16     | com.shankun.notesbook.e2e-siw |
 *
 * 所以硬判据改为「窗口尺寸大于 200×200」。16×16 那个数不是偶然：WebView2 没渲染
 * 出页面时，Tauri 拿不到 CSS 尺寸，窗口就塌缩成默认最小值。取 200 是因为配置里
 * 的 minWidth/minHeight 是 640×420，正常窗口不可能低于它；而坏掉时是 16，留足余量。
 *
 * 为什么不判「窗口可见」：`lib.rs` 里有 2.5 秒兜底 —— 前端没调 `frontend_ready`
 * 就强制 `show()`。可见性恰恰是这个 bug 里最不能区分的信号（两种状态都 visible=true）。
 *
 * 为什么不判窗口标题：本机实测标题是对的，但 CI runner 是 headless 会话，
 * 标题偶尔取不到，不该据此误报。标题只记录。
 *
 * 为什么不用 CDP 看页面 URL：这是最准的判据（正常是 `http://tauri.localhost/`，
 * 坏掉是 `about:blank`），但**正式发布包没有调试端口，也不应该有**。
 * 这个脚本验的就是正式包，所以只能靠不依赖调试端口的外部观测。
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
import { ROOT, TEST_TMP_DIR, assertSafeDataDir } from './lib/testenv.mjs'

const IMAGE_NAME = 'notes-book.exe'
const DEFAULT_EXE = path.join(ROOT, 'src-tauri', 'target', 'release', 'notes-book.exe')
/** 不能拿真实 %LOCALAPPDATA%\NotesBook 来冒烟：release exe 打开库时会跑迁移和回收站清理。 */
const SMOKE_DATA_DIR = path.join(TEST_TMP_DIR, `smoke-release-${process.pid}`)
assertSafeDataDir(SMOKE_DATA_DIR)

/**
 * 窗口短边低于这个值就算「没渲染出来」。
 *
 * 配置里 minWidth/minHeight 是 640×420，正常窗口不可能低于 640；
 * 而坏掉时实测是 16（WebView2 拿不到内容尺寸，塌缩成默认最小值）。
 * 取 200 是留足两端余量：既能容忍 DPI 缩放下的正常收缩，又远高于 16。
 */
const MIN_SIDE = 200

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
 * 量主窗口的**实际像素尺寸**与可见性。
 *
 * 为什么走 P/Invoke 的 GetWindowRect 而不是 `Get-Process`：
 *   1. `MainWindowTitle` 在窗口没标题时退回 identifier，只能当线索；
 *   2. `Get-Process` 不提供窗口尺寸，而尺寸正是唯一能把「渲染成功」和
 *      「塌缩成 16×16」分开的信号（见文件头那张对照表）。
 *
 * `Add-Type` 在某些机器上会被安全策略拦（实测报「compiles and loads .NET code
 * at runtime」），所以整段用 try 包住，失败时返回 `{ ok: false }` 让调用方
 * 降级判据，而不是直接把冒烟判死。
 */
function windowRect(pid) {
  const ps = `
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
try {
  $sig = @'
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
  Add-Type -TypeDefinition $sig
} catch {}
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if (-not $p -or $p.MainWindowHandle -eq 0) { Write-Output 'no-hwnd'; exit }
$r = New-Object W+RECT
if (-not [W]::GetWindowRect($p.MainWindowHandle, [ref]$r)) { Write-Output 'no-rect'; exit }
$w = $r.Right - $r.Left
$h = $r.Bottom - $r.Top
$vis = [W]::IsWindowVisible($p.MainWindowHandle)
Write-Output "$w x $h visible=$vis title=$($p.MainWindowTitle)"
`
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    }).trim()
    if (out === 'no-hwnd' || out === 'no-rect' || !out) return { ok: false, raw: out }
    // 形如 `1177 x 863 visible=True title=便笺`；标题可能为空，故后面整体当剩余部分取
    const m = out.match(/^(\d+) x (\d+) visible=(\w+)(?: title=(.*))?$/)
    if (!m) return { ok: false, raw: out }
    return {
      ok: true,
      w: Number(m[1]),
      h: Number(m[2]),
      visible: m[3].toLowerCase() === 'true',
      title: (m[4] || '').trim(),
    }
  } catch (e) {
    return { ok: false, raw: String(e.message || '').slice(0, 120) }
  }
}

/**
 * 从 app 主进程往下走，收集它自己的 webview2 子树。
 *
 * 按父子链走，不按「名字叫 msedgewebview2 的都算」—— 本机同时跑着 VS Code、
 * 微信输入法、其他 Tauri 应用，它们的 WebView2 进程会把判据冲成假阳性。
 * 这个信息现在只用于日志（帮人判读），不再作为硬判据。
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
let activeChild = null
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

  fs.rmSync(SMOKE_DATA_DIR, { recursive: true, force: true })
  fs.mkdirSync(SMOKE_DATA_DIR, { recursive: true })
  const child = spawn(EXE, [], {
    stdio: 'ignore',
    detached: false,
    env: { ...process.env, NOTESBOOK_DATA_DIR: SMOKE_DATA_DIR },
  })
  activeChild = child
  const startedAt = Date.now()
  let treeInfo = ''
  /** 最后一次量到的有效窗口信息；渲染成功就提前跳出，保留它。 */
  let win = { ok: false, raw: '从未取到' }

  // 轮询到超时。冷机上 WebView2 建窗口偏慢（实测 8~20s），不要一上来就判死。
  //
  // 判据是「窗口尺寸够大」。注意这里**不能提前 break on renderer**：
  // renderer 起来时窗口可能还是 16×16，抢在渲染完成前读尺寸会假失败。
  // 所以每轮都量，量到合格就立刻跳出，量到不合格就继续等到超时。
  while ((Date.now() - startedAt) / 1000 < TIMEOUT_S) {
    await sleep(1000)
    const all = snapshot()
    const appProc = all.find((p) => p.name === IMAGE_NAME && p.pid === child.pid)
    if (!appProc && all.filter((p) => p.name === IMAGE_NAME).length === 0) {
      break // 进程已经没了，后面统一判
    }
    const tree = ownTree(all, child.pid)
    const webviews = tree.filter((p) => p.name === 'msedgewebview2.exe')
    if (webviews.length) treeInfo = webviews.map((p) => p.procType).sort().join(', ')

    const r = windowRect(child.pid)
    if (r.ok) {
      win = r
      // 提前跳出：窗口已经渲染出正常尺寸，不必再等满 40 秒。
      if (r.w >= MIN_SIDE && r.h >= MIN_SIDE) break
    }
  }

  const alive = child.exitCode === null && !child.killed
  // exitCode 0 且立刻退出，几乎总是撞上了单实例锁（tauri_plugin_single_instance）：
  // 第二个实例把参数转交给已在运行的那个，然后自己 exit(0)。
  // 这不是「包坏了」，是「本机有实例在跑」，必须给出可直接照做的提示，
  // 否则在本机跑这个脚本的人会以为 release 包打不开。
  if (!alive && child.exitCode === 0 && !win.ok) {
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

  /* 核心判据：窗口必须渲染出正常尺寸。
   *
   * 16×16 是「WebView2 没渲染出页面」的典型指纹 —— 拿不到内容尺寸时窗口塌缩成
   * 默认最小值，同时标题退化成 identifier。两种状态都 `visible=true`，
   * 所以「可见」不能当判据，只有尺寸能分。
   *
   * 取不到尺寸（`win.ok === false`）时不当失败处理：`Add-Type` 可能被安全策略拦，
   * 那是环境限制而不是产物坏了。此时明确标注「本次未能验证」，让人知道这不是 PASS。 */
  if (!win.ok) {
    log(
      false,
      '窗口渲染出正常尺寸（关键）',
      `无法测量窗口尺寸（${win.raw}）—— 本次未能验证，不要当成通过`,
    )
  } else {
    const bigEnough = win.w >= MIN_SIDE && win.h >= MIN_SIDE
    log(
      bigEnough,
      '窗口渲染出正常尺寸（关键）',
      bigEnough
        ? `${win.w}x${win.h}，标题 ${JSON.stringify(win.title)}`
        : `${win.w}x${win.h} —— 疑似塌缩：WebView2 没渲染出页面（历史故障就是这个尺寸）。` +
          `标题 ${JSON.stringify(win.title)}。` +
          `常见原因：启动参数里的 --no-sandbox 被删、WebView2 运行时损坏`,
    )
  }

  // 子进程构成只记录：renderer 存在并不能证明页面渲染了（见文件头对照表），
  // 但排查时这个列表很有用 —— 比如 gpu-process 缺失往往意味着沙箱/显卡受限。
  console.log(`[ INFO] webview2 子进程: ${treeInfo || '（无）'}`)

  // 窗口标题已经在上面的判据里带出来了，这里不再重复取一次。
  return done(child.pid)
}

function done(rootPid, forceFail = false) {
  killTree(rootPid ?? activeChild?.pid)
  activeChild = null
  try {
    fs.rmSync(SMOKE_DATA_DIR, { recursive: true, force: true })
  } catch {}
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} 通过`)
  // 异常退出时一条断言都可能没跑：0/0 不能因为 0===0 就返回成功。
  const ok = !forceFail && results.length > 0 && passed === results.length
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  done(null, true)
})
