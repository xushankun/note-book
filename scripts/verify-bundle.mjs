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

  // 生产包必须内嵌 dist 资源。
  //
  // 直接 `cargo build --release` 不走 tauri CLI，产物是**开发模式**：
  // 不嵌入前端，运行时去连 devUrl（http://localhost:1420）。用户双击后
  // 没有 dev server，页面报 ERR_CONNECTION_REFUSED，窗口一片空白——
  // 而体积检查完全看不出来（6.9MB，落在合理区间）。
  // 必须以 `npm run tauri build` 产出，这里用资源名当指纹。
  const buf = fs.readFileSync(exe)
  const raw = buf.toString('latin1')
  // 前端资源被编译进二进制，形如 /assets/index-XXXX.js
  const hasAssets = /\/assets\/index-[A-Za-z0-9_-]+\.(js|css)/.test(raw)
  if (!hasAssets) {
    bad(
      'exe 内嵌前端资源（生产模式）',
      '未找到 /assets/index-*.js —— 这是 dev 模式产物，双击会 ERR_CONNECTION_REFUSED。请用 `npm run tauri build` 重建'
    )
  } else {
    ok('exe 内嵌前端资源（生产模式）')
  }
}

/* ---------- 2. 安装包 ---------- */
const ns = path.join(T, 'bundle', 'nsis')
if (!fs.existsSync(ns)) {
  bad('NSIS 安装包已生成', '目录不存在：' + ns)
} else {
  const files = fs.readdirSync(ns).filter((f) => f.endsWith('.exe'))
  if (files.length === 0) bad('NSIS 安装包已生成', '目录里没有 exe')
  else {
    // 目录里堆着历史版本（0.1.0 / 0.1.3 / 0.1.7…），必须按 mtime 取最新的那个，
    // 否则校验的是几个月前的旧包，报告的体积也毫无意义。
    const f = files
      .map((name) => ({ name, mtime: fs.statSync(path.join(ns, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0].name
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
