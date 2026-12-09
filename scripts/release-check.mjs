#!/usr/bin/env node
/**
 * 发版前自检：把「靠人记」的几件事变成脚本断言。
 *
 * 为什么需要它：这个项目的版本号散在四个文件里（package.json / tauri.conf.json /
 * Cargo.toml / Cargo.lock 的 notes-book 条目），发布说明在 docs/release-notes/，
 * 而打 tag 是不可逆的对外动作。历史上踩过的坑：
 *   - 只改了三个文件，忘了 Cargo.lock，`cargo test --locked` 直接失败
 *   - 版本号升了但忘了写 release notes，GitHub Release 正文一片空白
 *   - 工作区还有未提交改动就打了 tag，发出去的包里少了本地那几行
 *
 * 用法：
 *   npm run release:check          # 只检查，不改任何东西
 *   node scripts/release-check.mjs
 *
 * 退出码非 0 就不要打 tag。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const fails = []
const warns = []
const ok = []

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
}

/* ---------- 1. 版本号四处一致 ---------- */

const pkgVersion = readJson('package.json').version
const tauriVersion = readJson('src-tauri/tauri.conf.json').version

const cargoToml = fs.readFileSync(path.join(ROOT, 'src-tauri/Cargo.toml'), 'utf8')
const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1]

const lockText = fs.readFileSync(path.join(ROOT, 'src-tauri/Cargo.lock'), 'utf8')
// 只认 notes-book 自己那一条。把全文里的版本号一起替换是错的 ——
// Cargo.lock 里还有几十个依赖的 0.1.x，改错一个就会让 --locked 校验失败。
//
// 正则用 \r?\n 而不是 \n：Windows 上 cargo 重写 Cargo.lock 时用的是 CRLF，
// 而这个脚本读的是**工作区文件**（不是 git 里的副本）。`.` 在 JS 正则里不
// 匹配 \r，于是 `\[\[package\]\]\n` 会一路匹配失败，报成"读不到版本号"——
// 一个纯换行符导致的假故障，排查时要先怀疑编码，很浪费时间。
// 注：CRLF 本身对仓库无害，.gitattributes 的 eol=lf 会在提交时转成 LF。
const lockVersion = lockText.match(/\[\[package\]\]\r?\nname = "notes-book"\r?\nversion = "([^"]+)"/)?.[1]

const versions = {
  'package.json': pkgVersion,
  'src-tauri/tauri.conf.json': tauriVersion,
  'src-tauri/Cargo.toml': cargoVersion,
  'src-tauri/Cargo.lock (notes-book)': lockVersion,
}

const distinct = new Set(Object.values(versions).filter(Boolean))
for (const [file, v] of Object.entries(versions)) {
  if (!v) fails.push(`读不到版本号：${file}`)
}
if (distinct.size > 1) {
  const detail = Object.entries(versions)
    .map(([f, v]) => `    ${f}: ${v ?? '(缺失)'}`)
    .join('\n')
  fails.push(`四处版本号不一致：\n${detail}`)
} else if (distinct.size === 1) {
  ok.push(`版本号四处一致：${[...distinct][0]}`)
}

const version = pkgVersion

/* ---------- 2. 发布说明存在且不是空壳 ---------- */

const notesRel = `docs/release-notes/v${version}.md`
const notesPath = path.join(ROOT, notesRel)
if (!fs.existsSync(notesPath)) {
  fails.push(`缺少发布说明：${notesRel}`)
} else {
  const body = fs.readFileSync(notesPath, 'utf8').trim()
  if (body.length < 200) {
    fails.push(`发布说明太短（${body.length} 字符），先写完再发：${notesRel}`)
  } else if (!body.startsWith('## ')) {
    fails.push(`发布说明缺少标题行（应以 "## " 开头）：${notesRel}`)
  } else {
    ok.push(`发布说明：${notesRel}（${body.length} 字符）`)
  }
}

/* ---------- 3. 工作区干净 ---------- */

let dirty = ''
try {
  dirty = execSync('git status --porcelain', { cwd: ROOT, encoding: 'utf8' }).trim()
} catch {
  warns.push('读不到 git 状态（不是 git 仓库？），跳过工作区检查')
}
if (dirty) {
  fails.push(
    `工作区有未提交改动，先提交再发版：\n` +
      dirty
        .split('\n')
        .slice(0, 10)
        .map((l) => `    ${l}`)
        .join('\n') +
      (dirty.split('\n').length > 10 ? `\n    ...（还有 ${dirty.split('\n').length - 10} 行）` : ''),
  )
} else if (!dirty) {
  ok.push('工作区干净')
}

/* ---------- 4. tag 是否已存在（只是提醒，不是阻断） ---------- */

try {
  const existing = execSync(`git tag --list "v${version}"`, { cwd: ROOT, encoding: 'utf8' }).trim()
  if (existing) {
    warns.push(`tag v${version} 已存在 —— 如果你是要重发，先删掉旧 tag`)
  }
} catch {
  /* 忽略 */
}

/* ---------- 输出 ---------- */

console.log('=== 发版自检 ===\n')
for (const s of ok) console.log(`  ✓ ${s}`)
for (const w of warns) console.log(`  ! ${w}`)
for (const f of fails) console.log(`  ✗ ${f}`)

if (fails.length) {
  console.log(`\n结果：不通过（${fails.length} 项）—— 修完再打 tag。`)
  process.exit(1)
} else {
  console.log(`\n结果：通过。可以打 tag v${version}。`)
}
