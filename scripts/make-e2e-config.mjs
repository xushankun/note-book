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
win.additionalBrowserArgs = `--remote-debugging-port=${port}`

// 打开 window.__TAURI__，让测试脚本能直接拿 invoke 查数据。
// 正式配置里关着（减小攻击面），这里只为 e2e 临时打开。
conf.app.withGlobalTauri = true

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(conf, null, 2), 'utf8')

console.log(`已生成 e2e 配置：${path.relative(ROOT, OUT)}`)
console.log(`  调试端口：${port}`)
console.log(`  窗口：${win.label} ${win.width}x${win.height}`)
console.log(`  withGlobalTauri：${conf.app.withGlobalTauri}`)
console.log('注意：这份配置不能用于正式包。')
