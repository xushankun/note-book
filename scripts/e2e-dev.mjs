#!/usr/bin/env node
/**
 * 端到端测试编排：构建 → 起应用 → 断言 → 清理。
 *
 * 目标是「改完代码 40 秒内知道有没有弄坏功能」，所以每一处性能取舍都写明白。
 *
 * ===== 为什么不用 tauri dev =====
 *
 * 最初的设计是 `tauri dev`（热重载，看起来最适合开发）。实测否决：
 *
 *   tauri dev            每次都从零编 262 个 crate  → 2 分 52 秒
 *   tauri build --debug  增量缓存稳定命中           → 20~30 秒
 *   直接跑已编好的 exe   无需编译                   → 1 秒内 CDP 就绪
 *
 * 原因是 tauri CLI 的 dev 模式会注入一批 TAURI_ENV_* 环境变量，
 * 而这些变量在 tauri 的 build script 的 rerun-if-env-changed 名单里，
 * 于是每次启动都判定「环境变了」→ 重跑 build script → 连带重编整棵依赖树。
 * 这不是配置问题，是 tauri dev 的固有行为，预热编译也绕不过（实测预编后照样 2 分 52 秒）。
 *
 * e2e 本来不需要热重载 —— 它需要的是「一个能用的 app」。所以走 build。
 * 热重载留给日常 `npm run dev`，那是人写代码时用的，不是测试用的。
 *
 * ===== 数据隔离 =====
 *
 * 应用通过 NOTESBOOK_DATA_DIR 指向 .shots/.tmp/data，
 * 碰不到 %LOCALAPPDATA%\NotesBook 里的真实便笺。
 * 详见 .shots/lib/testenv.mjs 与 src-tauri/src/core/db.rs。
 *
 * 用法：
 *   node scripts/e2e-dev.mjs            # 构建 + 跑断言
 *   node scripts/e2e-dev.mjs --no-build # 跳过构建，直接用现有 exe
 */

import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from '../.shots/lib/testenv.mjs'
import { resolveExe } from '../.shots/lib/exe.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const E2E = path.join(ROOT, '.shots', 'e2e.mjs')
const E2E_CONF = path.join(ROOT, '.shots', 'tauri.e2e.conf.json')
const EXE = resolveExe()
const CDP_PORT = 9222

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (msg) => console.log(msg)

/**
 * 端口是否在监听。
 *
 * 必须同时试 IPv4 与 IPv6：vite 默认监听 ::1，只查 127.0.0.1 会误判成没起来。
 */
function portOpenOnce(port, host, timeout) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host })
    const done = (v) => {
      sock.destroy()
      resolve(v)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
    sock.once('timeout', () => done(false))
  })
}

async function portOpen(port, timeout = 800) {
  const [v4, v6] = await Promise.all([
    portOpenOnce(port, '127.0.0.1', timeout),
    portOpenOnce(port, '::1', timeout),
  ])
  return v4 || v6
}

/** 轮询直到条件成立 */
async function until(fn, timeoutMs, interval = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await sleep(interval)
  }
  return false
}

/**
 * 给 shell:true 的命令行参数加引号。
 *
 * Node 在 shell:true 时用空格把命令与参数拼成一条命令行；带空格的路径
 * （如 C:\Program Files\...\node.exe）会被从中断开，报
 * `'C:\Program' is not recognized`。只给需要保护的参数加引号。
 */
function quoteArg(a) {
  const s = String(a)
  if (process.platform === 'win32') {
    if (!/[\s"&|<>^()]/.test(s)) return s
    return '"' + s.replace(/"/g, '\\"') + '"'
  }
  if (!/[\s'"`$&|<>;()*?[\]{}!~]/.test(s)) return s
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

/** 跑一条命令并收集输出 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const line = [cmd, ...args].map(quoteArg).join(' ')
    const p = spawn(line, {
      cwd: opts.cwd || ROOT,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env || process.env,
    })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('exit', (code) => resolve({ code: code ?? 1, out, ms: Date.now() - t0 }))
    p.on('error', (e) => resolve({ code: 1, out: String(e), ms: Date.now() - t0 }))
  })
}

/**
 * Windows 上 RC.EXE（资源编译器）常常不在 PATH 里。
 * Rust 的 embed-resource 找不到它会直接 panic。自动从 Windows Kits 补给。
 */
function ensureRcInPath() {
  if (process.platform !== 'win32') return
  const kits = 'C:/Program Files (x86)/Windows Kits/10/bin'
  if (!fs.existsSync(kits)) return
  const versions = fs
    .readdirSync(kits)
    .filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
    .sort()
    .reverse()
  for (const v of versions) {
    const dir = path.join(kits, v, 'x64')
    if (fs.existsSync(path.join(dir, 'rc.exe'))) {
      const parts = (process.env.PATH || '').split(path.delimiter)
      if (!parts.some((p) => path.resolve(p) === path.resolve(dir))) {
        process.env.PATH = dir + path.delimiter + process.env.PATH
      }
      return
    }
  }
}

/** 杀掉应用进程并等端口真正释放 */
async function killApp(proc) {
  if (proc && proc.pid) {
    try {
      execSync(`taskkill /F /PID ${proc.pid} /T`, { stdio: 'ignore' })
    } catch {}
  }
  // 只杀仓库里的测试实例（按可执行文件路径），不按进程名 ——
  // 按名杀会把用户正在用的正式版一起带走，未保存的正文会丢。
  killTestApp(EXE)

  // 等 9222 释放。不等的话下一次启动会撞端口，表现为「连不上 CDP」。
  await until(async () => {
    try {
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(400),
      })
      return false
    } catch {
      return true
    }
  }, 10000)
}

/**
 * 判断是否真的需要构建。
 *
 * 为什么值得做这个判断：tauri build 只要一跑就是全量重编 262 个 crate
 * （2 分钟以上），即使什么都没改。实测「源码全都没动、exe 比所有源码新」
 * 的情况下它照样全编一遍 —— 这是 tauri 的 build script 每次都被判定为脏。
 *
 * 而直接跑已编好的 exe 只要 36 秒（含 59 条断言）。
 * 所以：exe 存在且比所有 Rust 源码新、且比 dist 新 → 直接复用。
 *
 * 保守起见：只要有一个源文件比 exe 新就重编。宁可多编一次，不能测旧代码。
 */
/**
 * 目录里比给定时间更新的最新文件（相对路径），没有就返回 null。
 *
 * 只用于「产物目录是否比 exe 新」这一个判断，所以不做缓存、不看文件大小 ——
 * 这里要的是「有没有变过」，mtime 就够。
 */
function newestUnder(dir, afterMs) {
  if (!fs.existsSync(dir)) return null
  let best = null
  let bestMs = afterMs
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p)
        continue
      }
      const ms = fs.statSync(p).mtimeMs
      if (ms > bestMs) {
        bestMs = ms
        best = p
      }
    }
  }
  walk(dir)
  return best
}

function needsBuild() {
  if (!fs.existsSync(EXE)) return { need: true, why: '可执行文件不存在' }
  const exeTime = fs.statSync(EXE).mtimeMs

  const newer = []
  /** 测试文件与测试专用 setup 不打进产物，改它们不该触发重编。 */
  const TEST_FILE = /(?:^|[\\/])(?:[^\\/]*\.(?:test|spec)\.[^\\/]+|test-setup\.[^\\/]+)$/
  const noteNewer = (p) => {
    try {
      if (fs.statSync(p).mtimeMs > exeTime) newer.push(path.relative(ROOT, p))
    } catch {
      /* 遍历途中文件被删（比如别的脚本在清临时目录）就跳过 */
    }
  }
  const walkNewer = (dir, skip = null) => {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        walkNewer(p, skip)
        continue
      }
      if (skip && skip(p)) continue
      noteNewer(p)
    }
  }

  // src 下全部运行时文件都算（.css / .json / 图片等都会被打进 dist），
  // 不再只盯 .ts/.tsx —— 只改样式或 JSON 时旧 exe 会被误判成「最新」。
  walkNewer(
    path.join(ROOT, 'src'),
    (p) => TEST_FILE.test(p),
  )
  // src-tauri 下所有会进二进制的输入：Rust 源码、图标、权限与能力清单、
  // NSIS 钩子。只改它们时旧 exe 仍是「最新」的假象，e2e 就会去测旧权限/旧资源。
  for (const dir of ['src', 'icons', 'capabilities', 'permissions', 'windows']) {
    walkNewer(path.join(ROOT, 'src-tauri', dir))
  }

  // 单文件构建输入（含 cargo 镜像配置与 lockfile）。
  for (const cfg of [
    path.join(ROOT, 'src-tauri', 'tauri.conf.json'),
    path.join(ROOT, 'src-tauri', 'Cargo.toml'),
    path.join(ROOT, 'src-tauri', 'Cargo.lock'),
    path.join(ROOT, 'src-tauri', 'build.rs'),
    path.join(ROOT, 'src-tauri', '.cargo', 'config.toml'),
    path.join(ROOT, 'index.html'),
    path.join(ROOT, 'sticker.html'),
    // **e2e 专用配置也要算**。它决定 `--remote-debugging-port` 有没有写进
    // 二进制 —— 漏掉它，exe 照样能启动、窗口也正常显示，只是**没有调试端口**，
    // 表现是「CDP 9222 在 60 秒内没就绪」，看起来像应用崩了或锁屏，
    // 排查方向全错。
    //
    // 这个坑真的踩到了：手工跑 `tauri build --debug --no-bundle`（不带 -c）
    // 会用正式配置产出**没有调试端口**的 exe；之后源码没再变，
    // needsBuild 判定「可执行文件是最新的」直接复用，于是永远连不上 CDP。
    // 现在只要 e2e 配置比 exe 新就重编。
    E2E_CONF,
  ]) {
    if (fs.existsSync(cfg)) noteNewer(cfg)
  }

  // 构建输入还有三类，2026-12-12 补上。漏掉时会出现**没有报错**的假绿：
  // 只改 vite 配置、只换 public/ 里的资源、或只动 package.json 的依赖/脚本，
  // 源码一个字节没变 → 判定「exe 是最新的」→ 直接跑旧产物。
  // 表现是「改了没生效」但测试全绿，只会让人怀疑自己代码没写对。
  for (const cfg of [
    path.join(ROOT, 'vite.config.ts'),
    path.join(ROOT, 'package.json'),
    path.join(ROOT, 'package-lock.json'),
    path.join(ROOT, 'tsconfig.json'),
    path.join(ROOT, 'tsconfig.node.json'),
  ]) {
    if (fs.existsSync(cfg)) noteNewer(cfg)
  }

  // dist/ 与 public/ 是目录，取里面最新的文件参与比较：dist 是内嵌进二进制的
  // 最终产物，public/ 会被原样拷进 dist。手工跑过一次 `npm run build` 却没动
  // 源码时，只有这里能发现「打进 exe 的内容已经不是现在这份」。
  for (const dir of [path.join(ROOT, 'dist'), path.join(ROOT, 'public')]) {
    const newest = newestUnder(dir, exeTime)
    if (newest) newer.push(path.relative(ROOT, newest))
  }

  if (newer.length) {
    return { need: true, why: `${newer.length} 个文件比 exe 新（如 ${newer[0]}）` }
  }
  return { need: false, why: 'exe 已是最新' }
}

async function main() {
  const noBuild = process.argv.includes('--no-build')
  const forceBuild = process.argv.includes('--build')
  const t0 = Date.now()

  if (!fs.existsSync(E2E_CONF)) {
    throw new Error(
      `缺少 ${path.relative(ROOT, E2E_CONF)}\n` +
        '先生成一次：node scripts/make-e2e-config.mjs 9222',
    )
  }

  log('=== 端到端 ===')
  ensureRcInPath()

  // 0. 清掉上一轮残留的测试实例。必须早于 resetTestDataDir ——
  //    进程还活着时删数据库会撞文件锁。只按可执行文件路径杀，
  //    用户装着的正式版不受影响（e2e 构建换过 identifier，不冲突）。
  const stale = prepareTestApp(EXE)
  if (stale) log(`  清掉 ${stale} 个残留的测试实例`)

  // 1. 清隔离数据目录（应用还没起来，删了不会撞文件锁）
  const dataDir = resetTestDataDir()
  log(`  数据目录：${path.relative(ROOT, dataDir)}（真实便笺不受影响）`)

  let app = null
  let code = 1

  try {
    // 2. 按需构建
    // 指定了 --exe / NOTESBOOK_E2E_EXE 就不再构建：那个产物不是本脚本能编出来的
    // （比如 release 版，或安装目录里的程序）。只负责驱动与断言。
    const given = process.argv.includes('--exe') || Boolean(process.env.NOTESBOOK_E2E_EXE)
    const decision = noBuild || given
      ? { need: false, why: given ? '指定了被测程序' : '--no-build' }
      : needsBuild()
    const shouldBuild = forceBuild || decision.need

    if (shouldBuild) {
      if (await portOpen(CDP_PORT, 400)) {
        throw new Error(
          `端口 ${CDP_PORT} 已被占用 —— 可能上一次的应用没退干净。\n` +
            '先执行：npm run e2e:clean（只清测试实例）',
        )
      }
      process.stdout.write(`  构建（${decision.why}）… `)
      const b = await run('npx', [
        'tauri',
        'build',
        '--debug',
        '--no-bundle',
        '-c',
        E2E_CONF,
      ])
      if (b.code !== 0) {
        const tail = b.out.split('\n').slice(-25).join('\n')
        throw new Error(`构建失败：\n${tail}`)
      }
      console.log(`✓ ${(b.ms / 1000).toFixed(1)}s`)
    } else {
      log(`  跳过构建（${decision.why}）`)
    }

    if (!fs.existsSync(EXE)) {
      throw new Error(`找不到可执行文件：${path.relative(ROOT, EXE)}`)
    }

    // 3. 起应用：直接 spawn 编译好的 exe
    //    不走 tauri dev（原因见文件头）。dev profile 已内嵌 dist，
    //    不需要 vite、不需要 dev server。
    const devLog = path.join(ROOT, '.shots', '.tmp', 'app.log')
    fs.mkdirSync(path.dirname(devLog), { recursive: true })
    const appOut = fs.openSync(devLog, 'w')

    process.stdout.write('  启动应用… ')
    app = spawn(EXE, [], {
      cwd: ROOT,
      stdio: ['ignore', appOut, appOut],
      env: childEnv(),
    })

    const ready = await until(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
          signal: AbortSignal.timeout(500),
        })
        return r.ok
      } catch {
        return false
      }
    }, 60000)

    if (!ready) {
      const tail = fs.existsSync(devLog)
        ? fs.readFileSync(devLog, 'utf8').split('\n').slice(-20).join('\n')
        : '(无日志)'
      throw new Error(`CDP ${CDP_PORT} 在 60 秒内没就绪\n---- 应用日志 ----\n${tail}`)
    }
    console.log(`✓ ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    console.log('')

    // 4. 跑断言（--attach：连接已有实例，不自己启动）
    code = await new Promise((resolve) => {
      // 透传本脚本不认识的参数给 e2e.mjs（如 --scale）。
      // 之前一律只传 --attach，加新开关就得改两处，容易忘。
      const passThrough = process.argv
        .slice(2)
        .filter((a) => !['--no-build', '--build'].includes(a))
      const p = spawn(process.execPath, [E2E, '--attach', ...passThrough], {
        cwd: ROOT,
        stdio: 'inherit',
      })
      p.on('exit', (c) => resolve(c ?? 1))
    })
  } finally {
    await killApp(app)
    const total = ((Date.now() - t0) / 1000).toFixed(1)
    log(`\n总耗时 ${total}s`)
  }

  process.exit(code)
}

main().catch(async (e) => {
  console.error('\n编排失败：', e.message)
  killTestApp(EXE)
  process.exit(1)
})
