#!/usr/bin/env node
/**
 * 发版前自检：把「靠人记」的几件事变成脚本断言。
 *
 * 为什么需要它：版本号散在六个位置（package.json / tauri.conf.json / Cargo.toml /
 * Cargo.lock 的 notes-book 条目 / package-lock.json 的两处），发布说明在
 * docs/release-notes/，而打 tag 是不可逆的对外动作。历史上踩过的坑：
 *   - 只改三处，忘了 Cargo.lock，`cargo test --locked` 直接失败
 *   - 改了四处，忘了 package-lock.json（2026-12-12 升 0.6.2 时踩的）
 *   - 版本号升了但忘了写 release notes，GitHub Release 正文一片空白
 *   - v0.8.3 把 v0.8.2.md 改名成 v0.8.3.md 再补一条：v0.8.2 的历史说明丢了，
 *     v0.8.3 的正文又几乎整篇是旧版内容
 *   - 工作区还有未提交改动就打了 tag，发出去的包里少了本地那几行
 *
 * 用法：
 *   npm run release:check          # 本地：tag 已存在会失败并提示 bump version
 *   npm run release:check -- --ci  # CI：允许当前版本已有 tag（如 0.8.0 已发布）
 *   npm run release:check -- --ci --allow-missing-notes
 *                                  # Release 流水线：缺当前版本手写说明时允许 stage-release 按 git log 回退
 *
 * --ci 只放宽「tag 是否已存在」这一条；六处版本、发布说明（当前版本、所有 v* tag 齐全、
 * 相邻版本不得复制改名）、工作区干净仍然照查。
 * --allow-missing-notes 只放宽「当前版本手写发布说明文件必须存在」：文件存在仍校验长度/标题；
 * 除当前版本外的历史 v* tag 说明齐全与相邻版本查重不放松。
 * 两种模式都对 git 读取失败 fail-closed：读不到状态 / tag 列表就是失败，不能当干净。
 *
 * 退出码非 0 就不要打 tag / 不要发版。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const CI_MODE = process.argv.includes('--ci')
// Release 流水线允许 docs/release-notes/vX.md 缺席（stage-release 会按 git log 回退生成说明）；
// 日常 CI 不带这个参数，手写发布说明是必填项。
const ALLOW_MISSING_NOTES = process.argv.includes('--allow-missing-notes')

const fails = []
const ok = []

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
}

function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: (r.stderr ?? '').trim(),
    error: r.error,
  }
}

function gitFailureDetail(r) {
  return r.stderr || r.error?.message || `退出码 ${r.status}`
}

/* ---------- 1. 版本号六处一致 ---------- */
//
// 原来只查四处（三个文件 + Cargo.lock 的 notes-book 条目），漏了
// package-lock.json —— 而它每次发版都跟着改（0.4.3、0.6.1 的提交里都有）。
// 2026-12-12 升 0.6.2 时正是这里漏了：自检报「四处一致」全绿，但锁文件
// 里还写着 0.6.1。这种漏项不会让构建失败（npm ci 不校验版本），只会让
// 下一个读锁文件的人多查一遍，所以必须由自检兜住。
//
// package-lock 有**两处**版本：根上的 version，和 packages[""] 里的 version
// （工作区根包自己那条）。两处都要查 —— 只查一处等于换个位置再漏一次。

const pkgVersion = readJson('package.json').version
const tauriVersion = readJson('src-tauri/tauri.conf.json').version
const npmLock = readJson('package-lock.json')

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
  'package-lock.json': npmLock.version,
  'package-lock.json (packages."")': npmLock.packages?.['']?.version,
}

const distinct = new Set(Object.values(versions).filter(Boolean))
for (const [file, v] of Object.entries(versions)) {
  if (!v) fails.push(`读不到版本号：${file}`)
}
if (distinct.size > 1) {
  const detail = Object.entries(versions)
    .map(([f, v]) => `    ${f}: ${v ?? '(缺失)'}`)
    .join('\n')
  fails.push(`六处版本号不一致：\n${detail}`)
} else if (distinct.size === 1) {
  ok.push(`版本号六处一致：${[...distinct][0]}`)
}

const version = pkgVersion ?? ''
const semverOk = /^\d+\.\d+\.\d+$/.test(version)
if (!semverOk) {
  fails.push(`package.json 版本号 "${version || '(缺失)'}" 不是 X.Y.Z 形式，无法生成 tag`)
}

/* ---------- 2. 发布说明存在且不是空壳 ---------- */

const notesRel = `docs/release-notes/v${version}.md`
const notesPath = path.join(ROOT, notesRel)
if (!semverOk) {
  // 版本号本身就不合法时，上面的失败已经足够；不再拿它拼一个误导性的文件名去报缺文件。
} else if (!fs.existsSync(notesPath)) {
  if (ALLOW_MISSING_NOTES) {
    ok.push(`未找到 ${notesRel}（--allow-missing-notes：release 流水线将按 git log 回退生成说明）`)
  } else {
    fails.push(`缺少发布说明：${notesRel}`)
  }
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

/* ---------- 3. 每个历史 v* tag 都有对应发布说明 ---------- */
//
// v0.8.3 把 v0.8.2.md 改名成 v0.8.3.md 时，tag v0.8.2 还在，历史说明却没了。
// tag 是公开历史的一部分，历史 tag 必须能翻到当时的说明。当前版本由第 2 节负责
// （--allow-missing-notes 只放宽它）；这里检查其余 tag，release 流水线带
// --allow-missing-notes 也不放行历史说明缺失。
//
// 只查「tag → 文件」方向：已删 tag 留下的孤儿说明（如 v0.3.2.md）不要求必须有 tag。

const tagList = git(['tag', '--list', 'v*'])
let releaseTags = null
if (!tagList.ok) {
  fails.push(`读不到 git tag 列表：${gitFailureDetail(tagList)}` + '（不能在不知道 tag 是否已存在时放行）')
} else {
  releaseTags = tagList.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const currentTag = semverOk ? `v${version}` : null
  const missingTagNotes = releaseTags.filter(
    (tag) =>
      tag !== currentTag && !fs.existsSync(path.join(ROOT, `docs/release-notes/${tag}.md`)),
  )
  for (const tag of missingTagNotes) {
    fails.push(`缺少发布说明：docs/release-notes/${tag}.md（tag ${tag} 必须有对应文件）`)
  }
  if (releaseTags.length === 0) {
    ok.push('未发现 v* tag（跳过历史发布说明齐全检查）')
  } else if (missingTagNotes.length === 0) {
    const currentTagAllowedMissing =
      semverOk && ALLOW_MISSING_NOTES && releaseTags.includes(currentTag) && !fs.existsSync(notesPath)
    if (currentTagAllowedMissing) {
      ok.push(`历史 tag 发布说明齐全；当前 tag ${currentTag} 缺席手写说明（--allow-missing-notes：按 git log 回退生成）`)
    } else {
      ok.push(`tag 发布说明齐全：${releaseTags.length} 个 v* tag 都有对应文件`)
    }
  }
}

/* ---------- 4. 相邻版本发布说明不能是复制改名 ---------- */
//
// 比较前去掉第一行标题、把版本号（含安装包文件名里的）归一化、去掉空行和行首尾空白：
// 只改标题和下载文件名不算新说明。除完全相等外，行级相似度达到阈值的也拦下——v0.8.3
// 旧说明和 v0.8.2 只差一条新增内容（行相似度 98%），正常相邻版本最高约 29%。
//
// 参与比较的是所有 v* semver tag 加当前 package.json 版本：当前版本还没打 tag 时，
// 本地 release:check 也能在打 tag 前拦住复制粘贴。孤儿说明文件不参与相邻排序。

const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const COPY_SIMILARITY_LIMIT = 0.85

function versionKey(tag) {
  const m = SEMVER_TAG.exec(tag)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function compareVersionKeys(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

// 正文用于比较的行：去掉 BOM/CRLF/标题行/空行，只保留去空白后的内容行。
function comparableNoteLines(text) {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimStart().split('\n')
  if (/^#{1,6}\s/.test(lines[0] ?? '')) lines.shift()
  return lines.map((line) => line.trim()).filter(Boolean)
}

function normalizedNoteLines(text) {
  return comparableNoteLines(text).map((line) => line.replace(/v?\d+\.\d+\.\d+/g, '<version>'))
}

// 行级多重集 Dice：保留重复行，对新增/删除/改写段落敏感，不受段落顺序影响。
function lineSimilarity(a, b) {
  const countsA = new Map()
  const countsB = new Map()
  for (const line of a) countsA.set(line, (countsA.get(line) ?? 0) + 1)
  for (const line of b) countsB.set(line, (countsB.get(line) ?? 0) + 1)
  let common = 0
  for (const [line, count] of countsA) common += Math.min(count, countsB.get(line) ?? 0)
  return (2 * common) / (a.length + b.length)
}

if (releaseTags !== null) {
  const versionsToCheck = new Map()
  for (const tag of releaseTags) {
    const key = versionKey(tag)
    if (key) versionsToCheck.set(tag, key)
  }
  if (semverOk) {
    const currentTag = `v${version}`
    if (!versionsToCheck.has(currentTag)) versionsToCheck.set(currentTag, versionKey(currentTag))
  }
  const orderedVersions = [...versionsToCheck.entries()]
    .sort(([, a], [, b]) => compareVersionKeys(a, b))
    .map(([tag]) => tag)

  let comparedPairs = 0
  let copyDetected = false
  for (let i = 1; i < orderedVersions.length; i++) {
    const prevTag = orderedVersions[i - 1]
    const curTag = orderedVersions[i]
    const prevRel = `docs/release-notes/${prevTag}.md`
    const curRel = `docs/release-notes/${curTag}.md`
    // 缺文件已经在上一条报过；没有正文可比时跳过，不制造第二条重复报错。
    if (!fs.existsSync(path.join(ROOT, prevRel)) || !fs.existsSync(path.join(ROOT, curRel))) continue
    comparedPairs++
    const prevLines = normalizedNoteLines(fs.readFileSync(path.join(ROOT, prevRel), 'utf8'))
    const curLines = normalizedNoteLines(fs.readFileSync(path.join(ROOT, curRel), 'utf8'))
    const exactSame = prevLines.join('\n') === curLines.join('\n')
    const similarity = lineSimilarity(prevLines, curLines)
    if (exactSame) {
      copyDetected = true
      fails.push(
        `相邻版本发布说明正文完全相同（除标题/版本号）：${prevTag} 与 ${curTag}；疑似复制改名，请按本版真实改动重写 ${curRel}`,
      )
    } else if (similarity >= COPY_SIMILARITY_LIMIT) {
      copyDetected = true
      fails.push(
        `相邻版本发布说明几乎相同（行相似度 ${(similarity * 100).toFixed(0)}%）：${prevTag} 与 ${curTag}；疑似从旧版复制改名，请按本版真实改动重写 ${curRel}`,
      )
    }
  }
  if (!copyDetected && comparedPairs > 0) {
    ok.push(`相邻版本发布说明已区分：${comparedPairs} 对版本均非复制改名`)
  }
}

/* ---------- 5. 工作区干净（读不到 git 状态 = 失败，不是跳过） ---------- */

const status = git(['status', '--porcelain'])
if (!status.ok) {
  fails.push(`读不到 git 工作区状态（git status --porcelain）：${gitFailureDetail(status)}`)
} else {
  const dirty = status.stdout.replace(/\r\n/g, '\n').replace(/\n+$/, '')
  if (dirty) {
    const dirtyLines = dirty.split('\n')
    fails.push(
      `工作区有未提交改动，先提交再发版：\n` +
        dirtyLines
          .slice(0, 10)
          .map((l) => `    ${l}`)
          .join('\n') +
        (dirtyLines.length > 10 ? `\n    ...（还有 ${dirtyLines.length - 10} 行）` : ''),
    )
  } else {
    ok.push('工作区干净')
  }
}

/* ---------- 6. tag 是否已存在 ---------- */
//
// 本地：同名 tag 已存在 = 忘了 bump version，必须失败（否则会把旧 tag 当成新版发出去），
//       也不会提示「可以打 tag」。
// CI（--ci）：main 上的当前版本通常已有 tag（如 0.8.0），允许；但仍做了上面各项检查。

if (semverOk) {
  const tagName = `v${version}`
  // tag 列表已在第 3 节读过；读不到时那里已经报错（fail-closed），这里不再重复报。
  if (releaseTags !== null) {
    const exists = releaseTags.includes(tagName)
    if (exists && CI_MODE) {
      ok.push(`tag ${tagName} 已存在（CI 模式允许；本地发新版本前需先 bump version）`)
    } else if (exists) {
      fails.push(
        `tag ${tagName} 已存在 —— 本地发布不能复用旧 tag；请先 bump version（例如 npm version patch --no-git-tag-version），再走发布流程。`,
      )
    } else if (CI_MODE) {
      ok.push(`tag ${tagName} 尚未创建（CI 模式允许）`)
    }
  }
}

/* ---------- 输出 ---------- */

console.log('=== 发版自检 ===\n')
if (CI_MODE) console.log('  模式：CI（允许当前版本已有 tag；其余检查不放松）\n')
for (const s of ok) console.log(`  ✓ ${s}`)
for (const f of fails) console.log(`  ✗ ${f}`)

if (fails.length) {
  console.log(`\n结果：不通过（${fails.length} 项）—— 修完再${CI_MODE ? '提交' : '打 tag'}。`)
  process.exit(1)
}
if (CI_MODE) {
  console.log('\n结果：通过（CI 模式）。')
} else {
  console.log(`\n结果：通过。可以打 tag v${version}。`)
}
