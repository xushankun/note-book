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
 * 清空并重建测试数据目录。
 * 只允许作用于 assertSafeDataDir 认可的路径。
 */
export function resetTestDataDir() {
  const dir = assertSafeDataDir()
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 给子进程用的环境变量：注入数据目录覆盖。
 * 被启动的 exe 会把它当作自己的数据根目录。
 */
export function childEnv(extra = {}) {
  return {
    ...process.env,
    NOTESBOOK_DATA_DIR: assertSafeDataDir(),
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
 * 返回被清理的测试实例数量。
 */
export function prepareTestApp() {
  const mine = listAppProcesses().filter((p) => samePath(p.exe || '', TEST_EXE))
  for (const p of mine) {
    try {
      execFileSync('taskkill', ['/F', '/PID', String(p.pid)], { stdio: 'ignore' })
    } catch {
      /* 已经自己退了 */
    }
  }
  if (mine.length > 0) {
    // 轮询到真的没有残留为止，最多等 10s（正常几十毫秒就够）。
    // 用同步 sleep：调用方都是同步启动的，改成 async 会牵动所有脚本。
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const alive = listAppProcesses().filter((p) => samePath(p.exe || '', TEST_EXE))
      if (alive.length === 0) break
      for (const p of alive) {
        try {
          execFileSync('taskkill', ['/F', '/PID', String(p.pid)], { stdio: 'ignore' })
        } catch {
          /* 竞态：刚好自己退了 */
        }
      }
      sleepSync(120)
    }
  }
  return mine.length
}

/** 同步 sleep。Node 没有内置的，用 Atomics.wait 做（不占 CPU）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 只清理测试实例，用于脚本收尾。调用前请先 prepareTestApp 过判。 */
export function killTestApp() {
  for (const p of listAppProcesses()) {
    if (!samePath(p.exe || '', TEST_EXE)) continue
    try {
      execFileSync('taskkill', ['/F', '/PID', String(p.pid)], { stdio: 'ignore' })
    } catch {
      /* 忽略 */
    }
  }
}

/** 应用实际使用的数据库路径（测试目录下） */
export const TEST_DB = path.join(TEST_DATA_DIR, 'notes.db')