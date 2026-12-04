#!/usr/bin/env node
/** 产物校验：体积、图标、关键文件是否齐全。
 *  失败就说清楚哪一项不对，不靠人工翻目录。 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const T = path.join(ROOT, 'src-tauri', 'target', 'release')

const results = []
const ok = (name, detail) => results.push({ ok: true, name, detail })
const bad = (name, detail) => results.push({ ok: false, name, detail })

const mb = (n) => (n / 1024 / 1024).toFixed(2) + ' MB'

/* ---------- 1. 主程序 ---------- */
const exe = path.join(T, 'notes-book.exe')
if (!fs.existsSync(exe)) {
  bad('release exe 存在', exe)
} else {
  const size = fs.statSync(exe).size
  ok('release exe 存在', mb(size))
  // SQLite 静态编译 + WebView 前端，5~12MB 是正常区间
  if (size > 30 * 1024 * 1024) bad('exe 体积合理', `${mb(size)} 偏大`)
  else if (size < 1.5 * 1024 * 1024) bad('exe 体积合理', `${mb(size)} 偏小，可能没打进前端资源`)
  else ok('exe 体积合理', mb(size))
}

/* ---------- 2. 安装包 ---------- */
const ns = path.join(T, 'bundle', 'nsis')
if (!fs.existsSync(ns)) {
  bad('NSIS 安装包已生成', '目录不存在：' + ns)
} else {
  const files = fs.readdirSync(ns).filter((f) => f.endsWith('.exe'))
  if (files.length === 0) bad('NSIS 安装包已生成', '目录里没有 exe')
  else {
    const f = files.find((x) => x.includes('setup')) || files[0]
    const size = fs.statSync(path.join(ns, f)).size
    ok('NSIS 安装包已生成', `${f} / ${mb(size)}`)
  }
}

/* ---------- 3. 图标 ---------- */
const icons = ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.ico']
const iconsDir = path.join(ROOT, 'src-tauri', 'icons')
const missing = icons.filter((i) => !fs.existsSync(path.join(iconsDir, i)))
if (missing.length) bad('打包图标齐全', '缺 ' + missing.join(', '))
else ok('打包图标齐全', icons.length + ' 个')

/* ---------- 4. 前端资源 ---------- */
const distIndex = path.join(ROOT, 'dist', 'index.html')
if (!fs.existsSync(distIndex)) {
  bad('前端产物存在', 'dist/index.html 缺失')
} else {
  const html = fs.readFileSync(distIndex, 'utf8')
  // 绝对路径在 tauri://localhost 下会 404，直接白屏
  if (/src="\/|href="\//.test(html)) bad('前端资源用相对路径', '检测到以 / 开头的绝对路径')
  else ok('前端资源用相对路径')

  const assets = path.join(ROOT, 'dist', 'assets')
  const js = fs.existsSync(assets) ? fs.readdirSync(assets).filter((f) => f.endsWith('.js')) : []
  if (js.length === 0) bad('前端 JS 已生成', 'assets 下没有 js')
  else {
    const total = js.reduce((s, f) => s + fs.statSync(path.join(assets, f)).size, 0)
    ok('前端 JS 已生成', `${js.length} 个 / ${(total / 1024).toFixed(0)} KB`)
  }
}

/* ---------- 汇总 ---------- */
console.log('\n===== 产物校验 =====')
const passed = results.filter((r) => r.ok).length
for (const r of results) {
  console.log(`[${r.ok ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? '  -> ' + r.detail : ''}`)
}
console.log(`\n${passed}/${results.length} 通过`)
process.exit(passed === results.length ? 0 : 1)
