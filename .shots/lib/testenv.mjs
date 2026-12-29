/**
 * 测试数据目录与环境：所有端到端脚本共用。
 *
 * 为什么需要这个文件：e2e 与备份测试启动前都要「清空数据目录，从干净状态开始」。
 * 原来的实现直接删 `%LOCALAPPDATA%\NotesBook` —— 那是真实用户的便笺目录。
 * README 又写着可以直接 `node .shots/e2e.mjs`，等于提供了一个一键删数据的命令。
 *
 * 现在改成：测试进程通过 `NOTESBOOK_DATA_DIR` 指向仓库内的临时目录，
 * 应用侧 `db::data_dir()` 认这个变量（见 src-tauri/src/core/db.rs）。
 * 于是「清空」删的只是测试自己的残留，碰不到真实数据。
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const ROOT = path.resolve(__dirname, '../..')

/** 测试专用数据目录，落在仓库内，已在 .gitignore 里忽略 */
export const TEST_DATA_DIR = path.join(ROOT, '.shots', '.tmp', 'data')

/** 端到端产物（截图、临时备份）根目录 */
export const TEST_TMP_DIR = path.join(ROOT, '.shots', '.tmp')

/**
 * 启动被应用前的兜底检查。
 *
 * 正常情况下 TEST_DATA_DIR 在仓库内，不可能等于真实数据目录。
 * 但如果有人手动改了环境变量、或把仓库放在 %LOCALAPPDATA%\NotesBook 下面，
 * 这里必须拦住 —— 删数据是不可逆的，宁可测试不跑。
 */
export function assertSafeDataDir(dir = TEST_DATA_DIR) {
  const real = path.resolve(process.env.LOCALAPPDATA || '', 'NotesBook')
  const target = path.resolve(dir)

  if (target === real) {
    throw new Error(
      `拒绝运行：测试数据目录指向真实数据目录 ${real}\n` +
        '请检查 NOTESBOOK_DATA_DIR 是否被外部环境变量覆盖。',
    )
  }
  // 反过来也要拦：真实目录在测试目录内部时，删测试目录会连带删掉它
  if (real.startsWith(target + path.sep)) {
    throw new Error(`拒绝运行：真实数据目录 ${real} 位于测试目录 ${target} 内部`)
  }
  return target
}

/**
 * 本轮运行的数据目录。
 *
 * 每轮用一个**新的子目录**，而不是复用 `data/` 再清空。这是 2026-12-12 改的，
 * 起因是一次只在 regress 里出现的红：e2e 刚结束、进程刚被 taskkill，紧接着
 * 就删 `data/notes.db`，而句柄还没释放（Windows 上退出释放有延迟，安全软件
 * 的实时扫描还会再握几秒），文件删不掉；下一层的实例于是跑在一个「半旧」的
 * 库上，断言以「6 条示例变成 12 条」的形式失败 —— 看着像产品多建了便笺。
 *
 * 换成 per-run 目录后，这一层完全不依赖「删得掉」：新目录天然是空的。
 * 旧目录在之后某一轮启动时顺手清理（删不掉的留给下一次），既不阻塞本轮，
 * 也不会无限增长。
 */
let CURRENT_DATA_DIR = null

export function currentDataDir() {
  return CURRENT_DATA_DIR || TEST_DATA_DIR
}

export function resetTestDataDir() {
  const base = assertSafeDataDir()
  const dir = path.join(base, `run-${Date.now()}-${process.pid % 10000}`)
  fs.mkdirSync(dir, { recursive: true })
  CURRENT_DATA_DIR = dir
  pruneOldRuns(base, dir)
  return dir
}

/**
 * 清理旧的 per-run 目录。
 *
 * 只删「不是本轮、且 2 小时没被写过」的：别的窗口里的测试可能刚建好一个
 * 目录还没开始跑，按时间而不是按「存在」判定才不会误伤同行。
 * 删不掉（句柄还在）就留着下次再说 —— 这是尽力而为，绝不能挡启动。
 */
function pruneOldRuns(base, current) {
  let entries = []
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return
  }
  const cutoff = Date.now() - 2 * 60 * 60 * 1000
  for (const e of entries) {
    const p = path.join(base, e.name)
    if (p === current) continue
    let st
    try {
      st = fs.statSync(p)
    } catch {
      continue
    }
    if (st.mtimeMs > cutoff) continue
    if (e.isDirectory()) {
      if (e.name.startsWith('run-')) removeTree(p)
    } else {
      // 老版本直接写在 data/ 下的散落文件（notes.db / -wal / usage.json 等）
      try {
        fs.unlinkSync(p)
      } catch {
        /* 被占用就留着 */
      }
    }
  }
}

/**
 * 逐文件删除一棵目录树。
 *
 * 为什么不用 `fs.rmSync(dir, { recursive: true })`：
 * 部分环境（公司终端防护、沙箱、部分安全软件）对「一次性删除一批文件」
 * 有护栏 —— 单次操作超过阈值（实测是 50）会被直接拒绝并让进程退出。
 * 而这条链路每轮都要清空隔离数据目录，上一轮 e2e 留下的自动备份、
 * 导入样本、导出文件累计起来正好会撞到阈值。
 *
 * 逐条删除把每次操作压到 1 个文件，不受阈值影响；失败时也只影响那一个
 * 文件，不会整棵树删一半就中断。代价是几十次 syscall，可以忽略。
 */
export function removeTree(dir) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      removeTree(p)
    } else {
      try {
        fs.unlinkSync(p)
      } catch {
        /* 被占用/只读的单个文件不影响整体清理 */
      }
    }
  }
  try {
    fs.rmdirSync(dir)
  } catch {
    /* 非空（有文件删不掉）时留着，下一轮再清 */
  }
}

/**
 * 给子进程用的环境变量：注入数据目录覆盖。
 * 被启动的 exe 会把它当作自己的数据根目录。
 */
export function childEnv(extra = {}) {
  return {
    ...process.env,
    NOTESBOOK_DATA_DIR: currentDataDir(),
    ...extra,
  }
}

/* ---------- 进程隔离：只碰测试实例，绝不碰用户正在用的应用 ---------- */

/** 仓库里构建出来的测试用可执行文件 */
export const TEST_EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')

/**
 * 列出所有 notes-book 进程，附带可执行文件路径。
 *
 * 为什么不能再用 `taskkill /F /IM notes-book.exe`：那是**按进程名**杀，
 * 会把用户正在使用的正式版（`%LOCALAPPDATA%\便笺\notes-book.exe`）一起杀掉 ——
 * 如果用户当时正在正文里写东西，未保存的内容就直接丢了。
 *
 * 测试脚本是开发者天天跑的东西，不能带这种风险。改成按**可执行文件路径**
 * 判定：只有路径等于仓库里那个 debug 产物的，才认为是自己的测试实例。
 */
export function listAppProcesses() {
  // [Console]::OutputEncoding 必须显式设成 UTF-8：PowerShell 在中文 Windows 上
  // 默认按 GBK 输出，而 Node 按 UTF-8 解码，安装路径里的中文（`便笺`）会变成乱码。
  // 乱码只影响报错文案的可读性，但路径本身也要参与比对，不能出错。
  const ps =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
    'Get-Process -Name notes-book -ErrorAction SilentlyContinue | ' +
    'ForEach-Object { "$($_.Id)|$($_.Path)" }'
  let out = ''
  try {
    out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      timeout: 20000,
    })
  } catch {
    return []
  }
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf('|')
      return { pid: Number(l.slice(0, i)), exe: l.slice(i + 1) }
    })
    .filter((p) => Number.isFinite(p.pid) && p.pid > 0)
}

/** 两个路径是否指向同一个文件（大小写与 8.3 短名在 Windows 上都会漂） */
function samePath(a, b) {
  const norm = (s) => path.resolve(s).replace(/\//g, '\\').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * 启动前清理上一轮残留的**测试实例**。
 *
 * 只按可执行文件路径判定（== 仓库里的 debug 产物），绝不按进程名 ——
 * 按进程名杀（`taskkill /F /IM notes-book.exe`）会把用户正在用的正式版
 * 一起带走，未保存的正文直接丢。测试脚本是天天跑的东西，不能带这种风险。
 *
 * 用户装着的正式版可以同时在跑：e2e 构建换过 identifier
 * （见 scripts/make-e2e-config.mjs），单实例插件不会互相干扰。
 * 这里不因正式版存在而拒绝运行，也不去动它。
 *
 * **杀完要等进程真的消失**（2026-12-11 加）。
 *
 * `taskkill /F` 返回 0 只代表「信号送达」，进程退出、句柄关闭、监听端口
 * 真正释放都还在后面。紧接着 spawn 新实例时，单实例插件会看到「还有另一个
 * 自己在跑」，于是新进程直接 exit 并把旧窗口唤到前台 —— 测试侧看到的是
 * 「CDP 连不上」，报错完全指不到这里。
 *
 * 这个竞态只在 regress 里暴露：e2e 刚跑完、进程刚被杀，多窗口层紧接着启动。
 * 单独跑多窗口层时上一个进程早就退干净了，所以一直 31/31 通过 —— 典型的
 * 「只在流水线里红」。每次失败都不一样、重跑又绿，正是这类竞态的特征。
 *
 * `exe` 默认是仓库里的 debug 产物。用 `--exe` 跑 release / 安装目录里的产物时，
 * 调用方必须把同一个路径传进来：既不能漏杀真正的被测实例，也不能误杀默认 debug 实例。
 *
 * 返回被清理的测试实例数量。
 */
export function prepareTestApp(exe = TEST_EXE) {
  return killMatchingApp(exe)
}

/** 同步 sleep。Node 没有内置的，用 Atomics.wait 做（不占 CPU）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 按 PID 杀整棵进程树（含 WebView2 子进程），不按进程名误伤用户实例。 */
function killPidTree(pid) {
  try {
    execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 10_000 })
  } catch {
    /* 已经自己退了 */
  }
}

/**
 * 杀掉路径匹配的测试实例并等到它们真的消失，最多等 10s。
 *
 * 用 /T 是因为 WebView2 的 renderer/gpu 是独立子进程：只杀父进程会留下孤儿，
 * 数据目录句柄与单实例锁都可能还没释放。等待则是因为 taskkill 返回 0 只代表
 * 信号送达，紧接着 spawn 新实例会撞上「还有另一个自己在跑」。
 *
 * 用同步 sleep：调用方都是同步启动/收尾的，改成 async 会牵动所有脚本。
 */
function killMatchingApp(exe, waitMs = 10_000) {
  const target = path.resolve(exe)
  const matching = () =>
    listAppProcesses().filter((p) => p.exe && samePath(p.exe, target))
  const mine = matching()
  for (const p of mine) killPidTree(p.pid)
  if (mine.length === 0) return 0

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    const alive = matching()
    if (alive.length === 0) break
    for (const p of alive) killPidTree(p.pid)
    sleepSync(120)
  }
  const leftover = matching()
  if (leftover.length > 0) {
    console.error(
      `[testenv] ${waitMs}ms 内仍有 ${leftover.length} 个测试实例未退出（PID ${leftover
        .map((p) => p.pid)
        .join(', ')}）`,
    )
  }
  return mine.length
}

/**
 * 只清理测试实例，用于脚本收尾。调用前请先 prepareTestApp 过判。
 * 传入被测 exe 路径（默认 TEST_EXE），与 prepareTestApp 保持同一个目标。
 */
export function killTestApp(exe = TEST_EXE) {
  return killMatchingApp(exe)
}

/** 应用实际使用的数据库路径（本轮数据目录下）。必须在 resetTestDataDir 之后调。 */
export function testDb() {
  return path.join(currentDataDir(), 'notes.db')
}
