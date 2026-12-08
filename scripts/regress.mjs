#!/usr/bin/env node
/**
 * 一键回归。三层：单元 → e2e → Rust。
 *
 * ===== 关于耗时（必须先说清楚，否则会误以为是脚本写得慢）=====
 *
 * Cargo 的 profile 隔离是硬约束：
 *   `cargo test`          用 test profile
 *   `tauri build --debug` 用 dev profile
 * 两者的编译产物不共享，而且会互相让对方的缓存失效 —— 实测：
 *
 *   build → build   第二次只编 1 个 crate（缓存有效）
 *   test  → build   全量 262 个 crate（2 分 17 秒）
 *
 * 所以「三层都跑」必然有一层要付一次全量编译。这不是脚本能优化的，
 * 是 Rust 构建模型的固有成本。脚本能做的是：
 *
 *   1. 顺序上让「本来就要编译」的那层先跑（e2e 的构建是必需步骤），
 *      避免先编一遍 dev profile 又被 test 挤掉。
 *   2. 热的第二次跑（同一个 profile 刚编过）会快很多。
 *   3. 用 --fast / --no-e2e 让人在改一行 CSS 时不必等 Rust 重编。
 *
 * 实测参考（这台机器）：
 *   --fast        24s     只单元，改前端时用这个
 *   --no-e2e      热 25s / 冷 2.5min    改 Rust 时用这个
 *   完整          热 70s / 冷 4min
 *
 * ===== 输出设计 =====
 * 只在最后给一张表。失败项单独列，附文件与截图位置。
 * 某一层跑不起来必须显式写「未执行」，不能静默跳过然后显示全绿。
 *
 * 用法：
 *   npm run regress              # 完整：单元 + e2e + Rust
 *   npm run regress -- --fast    # 只单元（改前端/组件时）
 *   npm run regress -- --no-e2e  # 单元 + Rust（改后端时）
 */

import { spawn, execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const FAST = args.includes('--fast')
const NO_E2E = args.includes('--no-e2e')

/** 每一层的结果：status = pass | fail | skip */
const layers = []

function run(name, cmd, cmdArgs, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const p = spawn(cmd, cmdArgs, {
      cwd: ROOT,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(opts.env || {}) },
    })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('exit', (code) => {
      resolve({ code: code ?? 1, out, ms: Date.now() - t0 })
    })
    p.on('error', (e) => {
      resolve({ code: 1, out: String(e), ms: Date.now() - t0 })
    })
  })
}

/**
 * 去掉 ANSI 颜色码。
 *
 * vitest 一律输出彩色（即使不是 TTY），`Tests` 与数字之间夹着
 * `\x1b[2m` / `\x1b[1m\x1b[32m` 一类转义序列，正则直接匹配不到。
 * CI 的 NO_COLOR 在本地 shell 里又不一定生效，所以统一在这里剥掉。
 */
function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '')
}

/** 从输出里抽关键数字，抽不到就返回 null（不猜） */
function pick(out, re) {
  const m = stripAnsi(out).match(re)
  return m ? m[1] : null
}

function summarize(out, name) {
  if (name === 'unit') {
    const passed = pick(out, /Tests\s+(\d+) passed/)
    const failed = pick(out, /Tests\s+(?:\d+ failed\s*\|\s*)?(\d+) failed/)
    const cov = pick(out, /All files\s*\|\s*([\d.]+)/)
    if (failed) return { detail: `${failed} 条失败`, extra: '' }
    if (!passed) return { detail: '条数未解析', extra: cov ? `覆盖 ${cov}%` : '' }
    return { detail: `${passed} 条通过`, extra: cov ? `覆盖 ${cov}%` : '' }
  }
  if (name === 'rust') {
    // 构建期失败（LNK1104 等）根本跑不到测试，别报「条数未解析」——
    // 那会让人以为是用例挂了，方向直接错。
    if (diagnose(out)) return { detail: '构建被文件锁打断（不是测试失败）', extra: '' }
    if (out.includes('test result: FAILED')) {
      const m = stripAnsi(out).match(/test result: FAILED\. (\d+) passed; (\d+) failed/)
      return { detail: m ? `${m[2]} 条失败` : '有失败', extra: '' }
    }
    const total = pick(out, /test result: ok\. (\d+) passed/)
    return { detail: total ? `${total} 条通过` : '条数未解析', extra: '' }
  }
  if (name === 'e2e') {
    const m = stripAnsi(out).match(/(\d+)\/(\d+) 通过/)
    if (!m) return { detail: '条数未解析', extra: '' }
    const [, pass, total] = m
    return { detail: pass === total ? `${pass}/${total} 通过` : `${total - pass} 条失败`, extra: '' }
  }
  return { detail: '', extra: '' }
}

/**
 * 识别「不是测试失败、而是环境把构建拦住了」的那一类错误。
 *
 * 目前只认一种：`LNK1104`（无法打开 target 里的某个 `.dll`）。
 * 根源几乎总是 rust-analyzer —— VS Code 开着这个项目，它的 proc-macro
 * 服务长期映射着 `serde_derive-*.dll`，杀掉后又会自动重启。
 *
 * 为什么值得单独识别：这个错**跟代码完全无关**，但形式上是一大段 linker
 * 参数、结论行又是「条数未解析」，看起来像测试挂了。实测踩过三次，
 * 每次都要重新判断一遍「是不是我的改动坏了」。
 *
 * 命中返回一段可读说明，否则返回 null。
 */
function diagnose(out) {
  if (!/\bLNK1104\b/.test(out)) return null

  const m = out.match(/LNK1104[:：]\s*(?:无法打开文件|cannot open file)\s*[“"]?([^”"\r\n]+)[”"]?/)
  const file = (m?.[1] || '').trim()
  const what = file ? file.split(/[\\/]/).pop() : 'target 下的某个产物'

  return [
    '构建被文件锁打断了 —— 不是测试失败，也不是代码问题。',
    '',
    `  ${what} 正被别的进程占着（绝大多数情况是 rust-analyzer，`,
    '  也就是 VS Code 还开着这个项目）。',
    '',
    '  处理方式任选：',
    '    1. 关掉 VS Code（最省事，锁立刻释放）',
    '    2. 杀掉 rust-analyzer 后立刻重跑（它会自动重启，动作要快）',
    '    3. CARGO_TARGET_DIR=C:/temp/xxx 换个目录跑，与编辑器物理隔离',
    '',
    '  注意：这种情况下测试一条都没跑，上面的「条数」不代表任何结果。',
  ].join('\n')
}

/** 打印失败摘要：只贴关键几行，不刷屏 */
function printFailure(name, out) {
  console.log(`\n---- ${name} 失败详情 ----`)

  // 先看是不是「环境把构建拦住了」那一类。这类错误没有任何测试结果，
  // 报错形式又是一大段 linker 参数，直接贴出来只会把人带偏。
  const diag = diagnose(out)
  if (diag) {
    console.log(diag)
    const err = out.split('\n').find((l) => /^error: could not compile|^error\[/i.test(l.trim()))
    if (err) console.log(`\n  原始错误：${err.trim()}`)
    return
  }

  const lines = out.split('\n')
  const bad = lines.filter(
    (l) => /FAIL|✗|×|error\[|panicked|AssertionError|Expected|Received/.test(l) && l.trim(),
  )
  // 兜底要显式判长度。原先写的是 `bad.slice(0, 25) || lines.slice(-25)`，
  // 而 `[]` 在 JS 里是真值 —— 只要一行都没匹配上，`||` 后面那段永远不会执行，
  // 结果打印一个空字符串。这正是 LNK1104 那种输出「既没重点也没兜底」的原因。
  const shown = bad.length ? bad.slice(0, 25) : lines.slice(-25)
  console.log(shown.join('\n') || out.slice(-2000))
  if (bad.length > 25) console.log(`...（还有 ${bad.length - 25} 行）`)
}

async function main() {
  const t0 = Date.now()
  console.log('=== 回归开始 ===\n')

  // ---- 1. 单元测试 + 类型检查 + 覆盖率门槛 ----
  process.stdout.write('单元  tsc + vitest + 覆盖率 … ')
  let r = await run('unit', 'npm', ['run', 'check'])
  let s = summarize(r.out, 'unit')
  const unitOk = r.code === 0
  layers.push({
    name: '单元',
    status: unitOk ? 'pass' : 'fail',
    ...s,
    ms: r.ms,
  })
  console.log(unitOk ? `✓ ${s.detail} ${s.extra}` : '✗ 失败')
  if (!unitOk) {
    printFailure('单元', r.out)
    return finish(t0)
  }

  if (FAST) {
    layers.push({ name: 'Rust', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: 'e2e', status: 'skip', detail: '--fast 跳过', ms: 0 })
    return finish(t0)
  }

  // ---- 2. 端到端（先跑，把 dev profile 编好）----
  //
  // 顺序不是随便定的。`cargo test` 用 test profile，`tauri build --debug`
  // 用 dev profile，两者产物不共享。谁先跑谁从零编一遍（1.5~2.5 分钟）。
  // 先跑 e2e 的理由：e2e 本来就要 build（这是它的必需步骤，不是白花的），
  // 之后 test 只需编 test profile 的增量。反过来则是「先白编一遍 dev profile
  // 又被 test 挤掉，e2e 再编一遍」—— 实测多花 2 分钟。
  if (!NO_E2E) {
    process.stdout.write('e2e   真实 WebView2 … ')
    const e = await run('e2e', process.execPath, ['scripts/e2e-dev.mjs'])
    s = summarize(e.out, 'e2e')
    const e2eOk = e.code === 0
    layers.push({ name: 'e2e', status: e2eOk ? 'pass' : 'fail', ...s, ms: e.ms })
    console.log(e2eOk ? `✓ ${s.detail}` : '✗ 失败')
    if (!e2eOk) {
      printFailure('e2e', e.out)
      console.log(`截图目录：${path.join('.shots', 'e2e')}`)
      // e2e 失败也不再往下跑 Rust：两个都想知道有没有坏，
      // 但先把失败信息交给人看，比再等 2 分钟更有用。
      return finish(t0)
    }
  } else {
    layers.push({ name: 'e2e', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
  }

  // ---- 3. Rust ----
  //
  // `--no-default-features` 的取舍（2026-12-08 修正注释，原文写错了）：
  //
  // 原注释说「与 e2e 的构建保持一致，避免 feature 组合不同导致再编一遍」——
  // **这句话是错的，而且方向正好相反**。e2e 走的是
  // `tauri build --debug --no-bundle`，它用 **default features**（带
  // `custom-protocol`）；这里用 no-default-features，两者的 feature 指纹不同，
  // Cargo 会在同一个 target 目录里把它们当成两套产物。
  //
  // 后果不是「省一次编译」，而是**互相让对方的缓存失效**：刚跑完 e2e（default）
  // 再来跑这里（no-default），262 个 crate 会从头再编一遍。实测满缓存下
  // Rust 层只要 5.5s，但这种来回切换会变成十几分钟，且中途没有任何输出，
  // 看起来就像卡死了。真踩到过一次：20 分钟没有任何新产物，只能 kill。
  //
  // 所以：**跑完整 regress（e2e + Rust 都要）之前，别手动穿插
  // `cargo test`（default）或 `tauri build`（default）**，否则下一次 regress
  // 的 Rust 层要重编。真要单独跑 Rust，用 `CARGO_TARGET_DIR` 隔到另一个目录。
  //
  // 条数：130 条（原注释写 40 条，早已过期）。本项目唯一的 feature 是
  // custom-protocol，只影响资源加载方式，不影响任何被测逻辑，所以
  // no-default-features 下测的内容与 default 完全一致。
  //
  // CI 里保持 `cargo test --locked`（default features）——
  // 那是发版前的严格口径，不为本地速度而改动。
  process.stdout.write('Rust  cargo test … ')
  r = await run('rust', 'cargo', [
    'test',
    '--locked',
    '--no-default-features',
    '--manifest-path',
    'src-tauri/Cargo.toml',
  ])
  s = summarize(r.out, 'rust')
  const rustOk = r.code === 0
  layers.push({ name: 'Rust', status: rustOk ? 'pass' : 'fail', ...s, ms: r.ms })
  console.log(rustOk ? `✓ ${s.detail}` : '✗ 失败')
  if (!rustOk) {
    printFailure('Rust', r.out)
    return finish(t0)
  }

  return finish(t0)
}

function finish(t0) {
  const total = ((Date.now() - t0) / 1000).toFixed(0)
  const failed = layers.filter((l) => l.status === 'fail')
  const skipped = layers.filter((l) => l.status === 'skip')
  const passed = layers.filter((l) => l.status === 'pass')

  console.log('\n════════════════════════════════════════')
  const verdict = failed.length ? '不通过' : passed.length ? '通过' : '未执行'
  console.log(` 回归结果  ${verdict}   ${passed.length}/${layers.length} 层   ${total}s`)
  console.log('════════════════════════════════════════')
  for (const l of layers) {
    const mark = l.status === 'pass' ? '✓' : l.status === 'fail' ? '✗' : '–'
    const secs = (l.ms / 1000).toFixed(1) + 's'
    const extra = l.extra || ''
    console.log(` ${mark} ${l.name.padEnd(5)} ${l.detail.padEnd(12)} ${extra.padEnd(12)} ${secs}`)
  }
  if (skipped.length) {
    console.log('\n 未执行（不算通过）：' + skipped.map((l) => l.name).join(', '))
  }
  console.log('════════════════════════════════════════\n')

  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('回归脚本自身出错：', e)
  process.exit(1)
})