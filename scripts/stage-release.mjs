#!/usr/bin/env node
/**
 * 把刚打好的 NSIS 安装包整理成可发布的 ASCII 资产，并生成发布说明。
 *
 * 为什么存在：
 *   - GitHub Releases 的资产名只允许 [A-Za-z0-9._-]，中文会被静默剥掉；
 *   - 客户端拿安装包 URL 直接拼 `.sig` 去取签名，二者必须同名；
 *   - 旧 .sig 混进新包会让所有用户更新失败，必须确认二者是同一次构建；
 *   - SHA256SUMS.txt 与 release-notes.md 要和资产一起作为 artifact 交给 publish。
 *
 * 输入：src-tauri/target/release/bundle/nsis 下最新的 NSIS 安装包及其 .sig
 * 输出（release-assets/）：
 *   note-book_<version>_x64-setup.exe
 *   note-book_<version>_x64-setup.exe.sig
 *   SHA256SUMS.txt        —— `<sha256>  <文件名>` 两空格分隔，覆盖 exe 与 .sig
 *   release-notes.md      —— docs/release-notes/<tag>.md 优先，否则 git log 回退
 *
 * 用法：
 *   node scripts/stage-release.mjs --version 0.8.0 [--tag v0.8.0]
 *   node scripts/stage-release.mjs --version 0.8.0 --nsis-dir <dir> --out <dir>
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const MAX_SIG_SKEW_MS = 5 * 60 * 1000

const USAGE = [
  '用法：node scripts/stage-release.mjs [选项]',
  '',
  '  --version <X.Y.Z>   要发布的版本（默认读 package.json；必须与其一致）',
  '  --tag <vX.Y.Z>      真实 tag；传空字符串表示分支上的 dry-run（git log 回退以 HEAD 为终点）',
  '                      不传默认 v<version>',
  '  --nsis-dir <dir>    NSIS 产物目录（默认 src-tauri/target/release/bundle/nsis）',
  '  --out <dir>         输出目录（默认 release-assets；会先清空）',
  '  -h, --help          显示本帮助',
].join('\n')

function fail(message) {
  throw new Error(message)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--help' || token === '-h') {
      out.help = true
      continue
    }
    if (!token.startsWith('--')) fail(`无法识别的参数：${token}`)
    const eq = token.indexOf('=')
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq)
    if (!['version', 'tag', 'out', 'nsis-dir'].includes(key)) fail(`未知参数：--${key}`)
    let value
    if (eq !== -1) {
      value = token.slice(eq + 1)
    } else {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) fail(`参数 --${key} 缺少值`)
      value = argv[++i]
    }
    out[key === 'nsis-dir' ? 'nsisDir' : key] = value
  }
  return out
}

function runGit(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  return {
    ok: r.status === 0,
    stdout: (r.stdout ?? '').trim(),
    stderr: (r.stderr ?? '').trim(),
    error: r.error,
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/* ---------- 找最新安装包，并核对它与 .sig 是同一次构建 ---------- */

function findInstaller(nsisDir) {
  if (!fs.existsSync(nsisDir)) {
    fail(`NSIS 目录不存在：${nsisDir}（先成功执行 npx tauri build --bundles nsis）`)
  }
  const exes = fs
    .readdirSync(nsisDir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.exe$/i.test(e.name))
    .map((e) => {
      const full = path.join(nsisDir, e.name)
      const st = fs.statSync(full)
      return { name: e.name, full, size: st.size, mtimeMs: st.mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))

  if (exes.length === 0) fail(`NSIS 目录里没有 .exe：${nsisDir}`)
  const newest = exes[0]
  if (newest.size <= 0) fail(`安装包是空文件：${newest.name}`)

  const sigPath = `${newest.full}.sig`
  if (!fs.existsSync(sigPath)) {
    fail(
      `最新安装包 ${newest.name} 没有同名 .sig（${path.basename(sigPath)}）。` +
        '检查打包时是否注入了 TAURI_SIGNING_PRIVATE_KEY；没有签名的包客户端会拒绝更新。',
    )
  }
  const sigStat = fs.statSync(sigPath)
  const skew = Math.abs(sigStat.mtimeMs - newest.mtimeMs)
  if (skew > MAX_SIG_SKEW_MS) {
    fail(
      `最新安装包与 .sig 的 mtime 相差 ${Math.round(skew / 1000)} 秒（上限 ${MAX_SIG_SKEW_MS / 1000} 秒）：` +
        `${newest.name} @ ${new Date(newest.mtimeMs).toISOString()} / ` +
        `${path.basename(sigPath)} @ ${new Date(sigStat.mtimeMs).toISOString()}。` +
        '很可能是复用了旧签名；先清理 bundle/nsis 再重新打包。',
    )
  }

  // ---- 旧版签名结构检查（保留作为附加防线；真实密码学验签在下一步 cargo test） ----
  const rawSig = fs.readFileSync(sigPath, 'utf8').trim()
  if (rawSig.length < 100) fail(`.sig 内容过短（${rawSig.length} 字符），签名可能是空的`)
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(rawSig)) fail('.sig 不是合法的 base64 文本')
  const decoded = Buffer.from(rawSig, 'base64').toString('utf8')
  if (!decoded.includes('untrusted comment: signature from tauri secret key')) {
    fail(`.sig 解出来不像 tauri 签名。前 80 字符：${decoded.slice(0, 80)}`)
  }
  return { exe: newest, sigPath, sigStat, rawSig, decoded, candidateCount: exes.length }
}

/* ---------- 发布说明：手写文件优先，缺省 git log 回退 ---------- */

function generateFallbackNotes(version, actualTag) {
  let atTag = false
  if (actualTag) {
    atTag = runGit(['rev-parse', '--verify', '--quiet', `refs/tags/${actualTag}^{commit}`]).ok
    if (!atTag) {
      console.warn(`注意：git 里找不到 tag ${actualTag}，git log 回退以 HEAD 为终点（仅预演/本地生成会走到这里）`)
    }
  }

  const endpoint = atTag ? actualTag : 'HEAD'
  const prevRes = runGit(['describe', '--tags', '--abbrev=0', `${endpoint}^`])
  const prev = prevRes.ok ? prevRes.stdout : ''
  let scope
  let range
  if (prev) {
    scope = `自 ${prev} 以来的变更：`
    range = `${prev}..${atTag ? actualTag : 'HEAD'}`
  } else {
    scope = '首个版本。'
    range = atTag ? actualTag : 'HEAD'
  }
  const logRes = runGit(['log', '--no-merges', '--pretty=format:- %s (%h)', range])
  if (!logRes.ok) {
    fail(`git log ${range} 失败：${logRes.stderr || logRes.error?.message || '未知错误'}`)
  }
  const log = logRes.stdout || '- 详细变更请查看提交记录'

  return [
    scope,
    '',
    '```',
    log,
    '```',
    '',
    '### 安装',
    '',
    `1. 下载下方的安装包 \`note-book_${version}_x64-setup.exe\``,
    '2. 运行安装：当前用户级，不需要管理员权限',
    '3. 应用未签名，首次运行会被 SmartScreen 拦截，点「更多信息 → 仍要运行」',
    '',
    '### 数据位置',
    '',
    '`%LOCALAPPDATA%\\NotesBook\\notes.db`（WAL 模式，请不要直接复制该文件）',
    '',
  ].join('\n')
}

function buildNotes(version, actualTag) {
  const notesTag = actualTag || `v${version}`
  const notesPath = path.join(ROOT, 'docs', 'release-notes', `${notesTag}.md`)
  if (fs.existsSync(notesPath)) {
    const text = fs.readFileSync(notesPath, 'utf8')
    if (!text.trim()) fail(`发布说明文件为空：docs/release-notes/${notesTag}.md`)
    return { text, source: `docs/release-notes/${notesTag}.md` }
  }
  console.log(`未找到 docs/release-notes/${notesTag}.md，按 git log 生成发布说明`)
  return { text: generateFallbackNotes(version, actualTag), source: 'git log 回退模板' }
}

/* ---------- 主流程 ---------- */

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const version = args.version ?? pkg.version
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`版本号不是 X.Y.Z 形式：${version}`)
  if (version !== pkg.version) fail(`--version ${version} 与 package.json 的 ${pkg.version} 不一致`)

  const actualTag = args.tag ?? `v${version}`
  if (actualTag && actualTag !== `v${version}`) {
    fail(`--tag ${actualTag} 与 --version ${version} 不一致`)
  }

  const nsisDir = path.resolve(args.nsisDir ?? path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis'))
  const outDir = path.resolve(args.out ?? path.join(ROOT, 'release-assets'))

  // 下面会先清空 outDir：绝不能是仓库根、它的祖先、或包含 NSIS 产物目录的目录。
  if (
    outDir === ROOT ||
    ROOT.startsWith(outDir + path.sep) ||
    outDir === nsisDir ||
    nsisDir.startsWith(outDir + path.sep) ||
    path.dirname(outDir) === outDir
  ) {
    fail(`拒绝清空不安全的输出目录：${outDir}`)
  }

  const installer = findInstaller(nsisDir)
  if (!installer.decoded.includes(`version:${version}`)) {
    fail(`.sig 里的版本不是 ${version}；很可能是打错包或复用了旧产物。签名内容：${installer.decoded}`)
  }
  console.log(
    `NSIS 目录有 ${installer.candidateCount} 个 exe，取最新的：${installer.exe.name}` +
      `（${(installer.exe.size / 1024 / 1024).toFixed(2)} MB），.sig 结构检查通过`,
  )

  const notes = buildNotes(version, actualTag)
  if (!notes.text.trim()) fail('发布说明为空，拒绝生成资产')

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const exeName = `note-book_${version}_x64-setup.exe`
  const sigName = `${exeName}.sig`
  const stagedExe = path.join(outDir, exeName)
  const stagedSig = path.join(outDir, sigName)
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt')
  const notesOut = path.join(outDir, 'release-notes.md')

  fs.copyFileSync(installer.exe.full, stagedExe)
  fs.copyFileSync(installer.sigPath, stagedSig)

  const sumRows = [
    { hash: sha256(stagedExe), name: exeName },
    { hash: sha256(stagedSig), name: sigName },
  ]
  fs.writeFileSync(sumsPath, sumRows.map((r) => `${r.hash}  ${r.name}`).join('\n') + '\n', 'utf8')
  fs.writeFileSync(notesOut, notes.text, 'utf8')

  // ---- 回读：目录内容、SHA256SUMS 行格式与哈希必须能独立复核 ----
  const outNames = fs.readdirSync(outDir).sort()
  const expectedNames = [exeName, sigName, 'SHA256SUMS.txt', 'release-notes.md'].sort()
  if (outNames.join(',') !== expectedNames.join(',')) {
    fail(`输出目录内容不符。期望：${expectedNames.join(', ')}；实际：${outNames.join(', ')}`)
  }
  const backRows = fs
    .readFileSync(sumsPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$/)
      if (!m) fail(`SHA256SUMS.txt 行格式不合法：${line}`)
      return { hash: m[1], name: m[2] }
    })
  const backNames = backRows.map((r) => r.name).sort()
  if (backNames.join(',') !== [exeName, sigName].sort().join(',')) {
    fail(`SHA256SUMS.txt 应恰好覆盖 ${exeName} 与 ${sigName}；实际：${backNames.join(', ')}`)
  }
  for (const r of backRows) {
    if (sha256(path.join(outDir, r.name)) !== r.hash) fail(`SHA256SUMS.txt 回读校验失败：${r.name}`)
  }

  console.log('')
  console.log('===== 发布资产已就绪 =====')
  console.log(`  安装包：${exeName}（${(installer.exe.size / 1024 / 1024).toFixed(2)} MB）`)
  console.log(`  签名：  ${sigName}`)
  console.log(`  校验和：SHA256SUMS.txt（${backRows.length} 行，回读校验通过）`)
  console.log(`  说明：  release-notes.md（${notes.text.length} 字符，来源：${notes.source}）`)
  console.log(`  输出目录：${outDir}`)
}

try {
  main()
} catch (err) {
  console.error(`stage-release 失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
