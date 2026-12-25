#!/usr/bin/env node
/**
 * 一键回归。七层：单元 → e2e → 多窗口 → 视觉 → 交互 → UIA → Rust。
 *
 * 多窗口层（.shots/probe-sticker.mjs 与 .shots/verify-v032.mjs）原来只在 CI 里跑。
 * 它们是 jsdom 验不到的东西的唯一出口：第二个窗口、真实布局、字体像素测量。
 * 本地改动贴纸或界面后「三层全绿」曾经说明不了这些没坏，现在能了。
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
 * 所以「七层都跑」必然有一层要付一次全量编译。这不是脚本能优化的，
 * 是 Rust 构建模型的固有成本。脚本能做的是：
 *
 *   1. 顺序上让「本来就要编译」的那层先跑（e2e 的构建是必需步骤），
 *      避免先编一遍 dev profile 又被 test 挤掉。
 *   2. 热的第二次跑（同一个 profile 刚编过）会快很多。
 *   3. 用 --fast / --no-e2e / --no-multi 让人在改一行 CSS 时不必等 Rust 重编。
 *
 * 实测参考（2026-12-10 复测，这台机器）：
 *   --fast        27s     只单元，改前端时用这个
 *   --no-e2e      热 60s / 冷 3min      改 Rust 时用这个
 *   --no-multi    热 150s / 冷 4min     跳过两层探针
 *   完整          热 203s / 冷 5min    单元 27 + e2e 88 + 多窗口 37 + 视觉 18 + Rust 32
 *
 * ===== 输出设计 =====
 * 只在最后给一张表。失败项单独列，附文件与截图位置。
 * 某一层跑不起来必须显式写「未执行」，不能静默跳过然后显示全绿。
 *
 * 用法：
 *   npm run regress               # 完整：单元 + e2e + 多窗口 + Rust
 *   npm run regress -- --fast     # 只单元（改前端/组件时）
 *   npm run regress -- --no-e2e   # 单元 + Rust（改后端时）
 *   npm run regress -- --no-multi # 跳过两层探针（少等一两分钟）
 *   npm run regress -- --scale   # 额外灌 5000 条，验窗口化的结构性不变量（多约 90s）
 */

import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const FAST = args.includes('--fast')
const NO_E2E = args.includes('--no-e2e')
/** 跳过两层探针。它们依赖 e2e 建出来的 debug exe，所以 --no-e2e 时也跳过。 */
const NO_MULTI = args.includes('--no-multi')
/** 把 --scale 透传给 e2e：多灌 5000 条，外加窗口化的结构性断言（多花约 90s）。 */
const SCALE = args.includes('--scale')
/** 只跑部分层时必须显式加 --allow-skip，否则有 skip 的回归以退出码 2 结束。 */
const ALLOW_SKIP = args.includes('--allow-skip')

/** 每一层的结果：status = pass | fail | skip */
const layers = []

function run(name, cmd, cmdArgs, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    // cmd 里带空格的必须加引号。
    //
    // shell:true 在 Windows 上走 cmd.exe，未加引号的 `C:\Program Files\nodejs\node.exe`
    // 会被按空格切开，报错是 "'C:\Program' is not recognized as an internal or
    // external command" —— 与代码无关，但会让 e2e 层直接变红。process.execPath
    // 正好命中这种情况（Node 装在 Program Files 下），三处 node 调用都会中。
    const cmdline = /\s/.test(cmd) ? `"${cmd}"` : cmd
    // 参数同理：shell:true 下 Node 只是把数组用空格拼成一条命令行，不会替你加引号。
    // 现在所有参数都是不含空格的相对路径，但仓库挪到带空格的目录、或将来传绝对
    // 路径时，同一个坑会以另一种形式复发 —— 一次加到位，省得下次再查一遍。
    const argv = cmdArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a))
    const p = spawn(cmdline, argv, {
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

/**
 * 判断「是不是在构建阶段就挂了」。
 *
 * 为什么要单独判：e2e / 探针层的失败有两种性质完全不同的来源 ——
 *   A. 断言跑了但没过（产品问题，值得逐条看）
 *   B. 构建没成功，一条断言都没跑（环境/依赖问题，和代码无关）
 * 两者的输出形状差别很大，但都会让这一层变红。只按关键词过滤时，
 * B 类只留下一行 `✗ Build failed in 1.28s`（唯一带 ✗ 的行），
 * 于是「失败详情」里只有这句话，看不出是哪一步、什么错。
 *
 * 判据：输出里已经有 `N/N 通过` 就说明跑到了汇总，不是构建失败。
 */
function buildFailed(out) {
  const s = stripAnsi(out)
  if (/(\d+)\/(\d+) 通过/.test(s)) return false
  return /Build failed|error during build|error: could not compile|error\[E\d+\]/i.test(s)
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
  // e2e 与两层探针的结论行都是「68/68 通过」这种形状，共用一套解析。
  if (name === 'e2e' || name === 'probe' || name === 'visual' || name === 'uia' || name === 'backup') {
    const m = stripAnsi(out).match(/(\d+)\/(\d+) 通过/)
    // 没跑到汇总行时，先分清「构建阶段就挂了」和「跑完了但没打出条数」。
    // 两者处置完全不同：前者一条断言都没执行，后者是断言/脚本本身有问题。
    // 实测踩过：构建失败只留一行 `✗ Build failed in 1.28s`，被当成
    // 「条数未解析」报出来，方向直接跑偏到「用例是不是挂了」。
    if (!m) return { detail: buildFailed(out) ? '构建失败（不是用例失败）' : '条数未解析', extra: '' }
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
  if (/\bLNK1104\b/.test(out)) {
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

  // 外部环境的安全护栏：一次性删掉一批文件（阈值通常是 50）会被拦下。
  // 这不是产品问题，也不是脚本 bug —— 测试脚本每轮都要清隔离数据目录，
  // 在一个刚被别的层灌满样本的目录上就会撞到阈值。同样地，一条断言都没跑。
  if (/SAFE_DELETE_BULK_CONFIRM_REQUIRED|\[safe-delete\]/.test(out)) {
    return [
      '被外部环境的安全护栏拦下了 —— 不是产品失败，也不是脚本 bug。',
      '',
      '  测试脚本每轮都会删掉隔离数据目录（.shots/.tmp/data 等）。',
      '  如果那个目录里已经堆了 50 个以上文件（前一层刚灌过样本），',
      '  沙箱/安全软件的「批量删除确认」会直接拒绝，进程随即退出。',
      '',
      '  处理方式：',
      '    1. 在普通终端里重跑（不受沙箱护栏约束，最常见）',
      '    2. 先手工清空 .shots/.tmp 再跑（把文件数降到阈值以下）',
      '',
      '  注意：这种情况下测试一条都没跑。',
    ].join('\n')
  }

  return null
}

/** 打印失败摘要：只贴关键几行，不刷屏 */
function printFailure(name, out) {
  console.log(`\n---- ${name} 失败详情 ----`)

  // 先看是不是「环境把构建拦住了」那一类。这类错误没有任何测试结果，
  // 报错形式又是一大段 linker 参数，直接贴出来只会把人带偏。
  // 先判构建阶段：它一条断言都没跑，输出形状和「断言没过」完全不同。
  // 顺序很重要 —— 先贴 diagnose 的解释会把真正的构建错误挡掉，
  // 实测踩过一次：只看到「被安全护栏拦下」，看不到究竟是哪一步失败的。
  if (buildFailed(out)) {
    const lines = stripAnsi(out).split('\n').filter((l) => l.trim())
    console.log('构建阶段就失败了，断言一条都没跑 —— 上面的「条数」不代表任何结果。')
    console.log('输出末尾 40 行（错误通常就在这段里）：\n')
    console.log(lines.slice(-40).join('\n'))
    const d = diagnose(out)
    if (d) console.log('\n' + d)
    return
  }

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
  // 匹配到的行太少时同样要补上下文：一行「✗ 失败」不足以定位，
  // 而人真正需要的是它前面那几行到底在做什么。去重后再贴，避免重复刷屏。
  if (bad.length > 0 && bad.length < 6) {
    const tail = stripAnsi(out).split('\n').filter((l) => l.trim()).slice(-20)
    const extra = tail.filter((l) => !shown.includes(l))
    if (extra.length) {
      console.log('\n匹配到的行太少，附上输出末尾 20 行作为上下文：')
      console.log(extra.join('\n'))
    }
  }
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
    layers.push({ name: '多窗口', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: '视觉', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: '交互', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: 'UIA', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: 'e2e', status: 'skip', detail: '--fast 跳过', ms: 0 })
    layers.push({ name: '备份', status: 'skip', detail: '--fast 跳过', ms: 0 })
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
    const e = await run('e2e', process.execPath, [
      'scripts/e2e-dev.mjs',
      ...(SCALE ? ['--scale'] : []),
    ])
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
    layers.push({ name: '多窗口', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
    layers.push({ name: '视觉', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
    layers.push({ name: '交互', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
    layers.push({ name: 'UIA', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
  }

  // ---- 2.5 备份/恢复专项 ----
  // 它此前只在 release 里跑、不在本地 regress 里；备份恢复是用户唯一的回滚路径，
  // 不该出现「本地全绿，却只有发版才知道它坏了」。复用 e2e 刚编好的 debug exe。
  if (!NO_E2E) {
    process.stdout.write('备份  WAL/损坏文件专项 … ')
    const b = await run('backup', process.execPath, ['.shots/backup_test.mjs'])
    const bs = summarize(b.out, 'backup')
    const ok = b.code === 0
    layers.push({ name: '备份', status: ok ? 'pass' : 'fail', ...bs, ms: b.ms })
    console.log(ok ? `✓ ${bs.detail}` : '✗ 失败')
    if (!ok) {
      printFailure('备份', b.out)
      return finish(t0)
    }
  } else {
    layers.push({ name: '备份', status: 'skip', detail: '--no-e2e 跳过', ms: 0 })
  }

  // ---- 3. 多窗口与视觉核对 ----
  //
  // 复用 e2e 刚构建出来的 debug exe，不额外编译：dev profile 已经编好，
  // 这两步只是连上去驱动真实 WebView2，各约 20~40 秒。
  //
  // 为什么值得从 CI 挪回本地：改了贴纸窗、主窗隐藏、或界面布局之后，
  // 单元测试与 e2e 都看不到「第二个窗口是否真的开出来 / 关掉 / 解锁」，
  // 也看不到真实布局与字体像素测量。以前这些只有推 tag 才知道，
  // 而推 tag 已经是在发版了 —— 太晚。
  if (!NO_MULTI) {
    /* 三层探针，共用一个 debug exe、各自起一次应用。
     *
     * 「交互」这一层是 2026-12-12 补进来的：verify-round 早就在仓库里，
     * 但既不在 regress 也不在 CI —— 它的 11 条断言里有一条（底部新建按钮）
     * 在按钮上移到顶部之后一直是红的，没人发现。专门验交互细节的脚本
     * 不进任何自动链路，等于没有。 */
    for (const [label, script, kind, blurb] of [
      ['多窗口', '.shots/probe-sticker.mjs', 'probe', '贴纸窗/CDP'],
      ['视觉', '.shots/verify-v032.mjs', 'visual', '真实布局'],
      ['交互', '.shots/verify-round.mjs', 'visual', '拖动/Del/草稿'],
    ]) {
      process.stdout.write(`${label} ${blurb} … `)
      const p = await run(kind, process.execPath, [script])
      const ps = summarize(p.out, kind)
      const ok = p.code === 0
      layers.push({ name: label, status: ok ? 'pass' : 'fail', ...ps, ms: p.ms })
      console.log(ok ? `✓ ${ps.detail}` : '✗ 失败')
      if (!ok) {
        // 与 e2e 同样的取舍：先让人看到失败，而不是再等 Rust 编一遍。
        printFailure(label, p.out)
        return finish(t0)
      }
    }
  } else {
    layers.push({ name: '多窗口', status: 'skip', detail: '--no-multi 跳过', ms: 0 })
    layers.push({ name: '视觉', status: 'skip', detail: '--no-multi 跳过', ms: 0 })
    layers.push({ name: '交互', status: 'skip', detail: '--no-multi 跳过', ms: 0 })
    layers.push({ name: 'UIA', status: 'skip', detail: '--no-multi 跳过', ms: 0 })
  }

  // ---- 4. UIA：原生窗口层 ----
  //
  // 这一层补的是 CDP 结构上够不到的东西：窗口有没有真的开出来/收起来、
  // 二次启动会不会变成两个实例、关窗后进程是不是真的收进托盘而不是退出。
  // 前三层全部跑在页面内核里，对进程与窗口一无所知。
  //
  // 为什么单独一层而不是并进 e2e：它需要真实进程生命周期（起两次、发
  // WM_CLOSE），混进 CDP 断言里会让两边的失败原因互相污染。
  //
  // 依赖：只需要 Python 3 与仓库里的 debug exe，**零第三方包**。
  // 缺 Python 时显式写「未执行」—— 不能静默跳过然后显示全绿。
  if (!NO_MULTI) {
    const hasPy = (() => {
      try {
        execSync('python -c "import sys"', { stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    })()
    const hasExe = fs.existsSync(path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe'))
    if (!hasPy || !hasExe) {
      layers.push({
        name: 'UIA',
        status: 'skip',
        detail: !hasPy ? '未执行（缺 Python）' : '未执行（缺 debug 产物）',
        ms: 0,
      })
    } else {
      process.stdout.write('UIA    原生窗口/单实例 … ')
      const p = await run('uia', 'python', ['uia/run.py'])
      const ps = summarize(p.out, 'uia')
      const ok = p.code === 0
      layers.push({ name: 'UIA', status: ok ? 'pass' : 'fail', ...ps, ms: p.ms })
      console.log(ok ? `✓ ${ps.detail}` : '✗ 失败')
      if (!ok) {
        printFailure('UIA', p.out)
        console.log(`截图与报告：${path.join('uia', 'artifacts')}`)
        return finish(t0)
      }
    }
  }

  // ---- 4. Rust ----
  //
  // 用**独立的 target 目录**，不再和 e2e 共用 `src-tauri/target`。
  //
  // 原因（2026-12-08 实测，代价很实在）：e2e 走 `tauri build --debug`（default
  // features，带 custom-protocol），这里走 `--no-default-features`。两者在同一
  // target 目录里是两套不同指纹的产物，会**互相让对方的缓存失效**：刚跑完 e2e
  // 再来跑 Rust，262 个 crate 从头重编，且全程没有任何输出 —— 看起来就是卡死，
  // 实测有一次 20 分钟零产物只能 kill。反过来也一样。
  //
  // 代价是第一次要单独编一遍（约 3~7 分钟），之后两套缓存各自稳定：
  // 实测满缓存下 Rust 层 5.5s，完整三层回归约 100s。三个版本连着发的时候，
  // 这笔一次性的账很快就能赚回来。
  //
  // 顺带把 LNK1104 也解决了：那个错是编辑器（rust-analyzer）占着主 target 里的
  // `serde_derive-*.dll`，隔离目录后两边不碰同一批文件。
  process.stdout.write('Rust  cargo test … ')
  r = await run(
    'rust',
    'cargo',
    ['test', '--locked', '--no-default-features', '--manifest-path', 'src-tauri/Cargo.toml'],
    { env: { CARGO_TARGET_DIR: path.join(ROOT, 'src-tauri', 'target-rust-test') } },
  )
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
    console.log(` ${mark} ${l.name.padEnd(6)} ${l.detail.padEnd(12)} ${extra.padEnd(12)} ${secs}`)
  }
  if (skipped.length) {
    console.log('\n 未执行（不算通过）：' + skipped.map((l) => l.name).join(', '))
  }
  console.log('════════════════════════════════════════\n')

  if (failed.length) process.exit(1)
  if (skipped.length && !ALLOW_SKIP) {
    console.log(' 有未执行层；退出码 2。只想跳过部分层时显式加 --allow-skip。')
    process.exit(2)
  }
  process.exit(0)
}

main().catch((e) => {
  console.error('回归脚本自身出错：', e)
  process.exit(1)
})
