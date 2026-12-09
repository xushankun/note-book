#!/usr/bin/env node
/**
 * 生成 e2e 专用的 Tauri 配置：在原配置基础上打开 WebView2 调试端口。
 *
 * 为什么必须用配置而不是环境变量：
 *   Tauri 的 wry 会显式传 `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`，
 *   一旦它传了浏览器参数，WebView2 就不再读 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS。
 *   实测设了环境变量后，msedgewebview2.exe 的命令行里根本没有 --remote-debugging-port。
 *
 * 生成的配置不提交（.gitignore 已忽略 .shots/），也不能用于正式包。
 *
 * 用法：
 *   node scripts/make-e2e-config.mjs [port]
 *   npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const SRC = path.join(ROOT, 'src-tauri', 'tauri.conf.json')
const OUT_DIR = path.join(ROOT, '.shots')
const OUT = path.join(OUT_DIR, 'tauri.e2e.conf.json')

const port = Number(process.argv[2] || 9222)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`端口不合法：${process.argv[2]}`)
  process.exit(1)
}

const conf = JSON.parse(fs.readFileSync(SRC, 'utf8'))
const win = conf?.app?.windows?.[0]
if (!win) {
  console.error('tauri.conf.json 里找不到 app.windows[0]，无法注入调试端口')
  process.exit(1)
}

// tauri 的 --config 合并对数组是整体替换，所以这里给出完整窗口对象，
// 直接改原对象再写整份，避免漏字段导致窗口行为变样（如 visible / decorations）。
//
// **必须保留原配置里的参数，只往后追加调试端口**。
// 曾经这里写成 `win.additionalBrowserArgs = \`--remote-debugging-port=${port}\``，
// 把正式配置的 `--no-sandbox` 一起抹掉了 —— 而本机 WebView2 的沙箱起不来，
// 少了这个参数渲染进程直接不启动：窗口白屏、CDP 里 url 为空、
// Runtime.enable 永远不返回。表现是「e2e 在锁屏后突然跑不动了」，
// 实际跟锁屏毫无关系，是这份配置丢了参数。
const baseArgs = win.additionalBrowserArgs || ''
win.additionalBrowserArgs = baseArgs
  ? `${baseArgs} --remote-debugging-port=${port}`
  : `--remote-debugging-port=${port}`

// 打开 window.__TAURI__，让测试脚本能直接拿 invoke 查数据。
// 正式配置里关着（减小攻击面），这里只为 e2e 临时打开。
conf.app.withGlobalTauri = true

/* 换一个应用标识，让 e2e 版和用户装着的正式版**互不干扰**。
 *
 * 为什么必须换：tauri-plugin-single-instance 是按 identifier 判定的。
 * 正式版跑着的时候再启动 e2e 版，插件会认为「已经有一个实例」，
 * e2e 版直接 exit 并把用户的窗口唤到前面 —— 于是测试连不上调试端口，
 * 报的是「连不上前端页面」，看不出真正原因。
 *
 * 换掉之后还有第二个好处：WebView2 的用户数据目录也按 identifier 分，
 * 测试不会写到正式版的缓存里（localStorage、缓存、进程锁全都隔离）。
 *
 * 注意：应用自己的数据目录不依赖 identifier，走的是 LOCALAPPDATA\NotesBook
 * 加 NOTESBOOK_DATA_DIR 覆盖（见 src-tauri/src/core/db.rs 的 data_dir()），
 * 所以改标识不会让测试读到真实便笺，也不会让正式版找不到自己的数据。 */
conf.identifier = 'com.shankun.notesbook.e2e'

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(conf, null, 2), 'utf8')

/* 自检：正式配置里有的浏览器参数，生成后必须一个都不少。
 *
 * 这条检查是为了拦住「改了生成逻辑、把某个参数漏掉」这类回归。
 * 它上次真的发生过：`--no-sandbox` 被覆盖掉之后，应用不是报错，
 * 而是**白屏 + CDP 里 url 为空 + Runtime.enable 永不返回** ——
 * 表面上像是锁屏或环境问题，排查方向完全被带偏。
 * 参数丢失没有任何运行时提示，所以只能在这里静态拦。 */
const srcWin = JSON.parse(fs.readFileSync(SRC, 'utf8'))?.app?.windows?.[0] ?? {}
const srcArgs = (srcWin.additionalBrowserArgs || '').split(/\s+/).filter(Boolean)
const outArgs = new Set((win.additionalBrowserArgs || '').split(/\s+/).filter(Boolean))
const lost = srcArgs.filter((a) => !outArgs.has(a))
if (lost.length) {
  console.error(`\n生成失败：以下浏览器参数在 e2e 配置里丢失了：\n  ${lost.join('\n  ')}`)
  console.error('这些参数多半是应用能正常启动的前提，丢了会导致白屏且没有任何提示。')
  process.exit(1)
}
if (!outArgs.has(`--remote-debugging-port=${port}`)) {
  console.error(`\n生成失败：调试端口没有写进 additionalBrowserArgs`)
  process.exit(1)
}

/* 自检：identifier 必须真的改了，否则单实例冲突会回来。
 * 这条检查比看起来重要 —— 冲突时的表现是「连不上调试端口」，
 * 和构建失败、端口被占、WebView2 崩溃都长得一样，很容易查错方向。 */
if (conf.identifier === JSON.parse(fs.readFileSync(SRC, 'utf8')).identifier) {
  console.error('\n生成失败：e2e 配置的 identifier 与正式配置相同，会与已安装的正式版撞单实例')
  process.exit(1)
}

console.log(`已生成 e2e 配置：${path.relative(ROOT, OUT)}`)
console.log(`  调试端口：${port}`)
console.log(`  应用标识：${conf.identifier}（与正式版隔离）`)
console.log(`  继承参数：${srcArgs.join(' ') || '（无）'}`)
console.log(`  窗口：${win.label} ${win.width}x${win.height}`)
console.log(`  withGlobalTauri：${conf.app.withGlobalTauri}`)
console.log('注意：这份配置不能用于正式包。')
