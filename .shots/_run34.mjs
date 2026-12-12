// 临时：取 run 34 第 12 步的失败详情。
import { execFileSync } from 'node:child_process'

const token = execFileSync(
  'bash',
  ['-lc', 'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill 2>/dev/null | sed -n "s/^password=//p"'],
  { encoding: 'utf8' },
).trim()

const repo = 'xushankun/note-book'
const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }

const runs = await fetch(`https://api.github.com/repos/${repo}/actions/runs?per_page=20`, { headers }).then((r) => r.json())
const target = runs.workflow_runs.find((r) => r.run_number === 34)
const jobs = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${target.id}/jobs`, { headers }).then((r) => r.json())
const job = jobs.jobs[0]
const log = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, { headers, redirect: 'follow' }).then((r) => r.text())

const lines = log.split('\n').map((l) => l.replace(/^\S+Z\s?/, ''))
console.log('=== 含 FAIL / 失败 / 不通过 的行 ===')
for (const l of lines) {
  if (/FAIL|失败|不通过|Error:|✗/.test(l)) console.log('| ' + l.trim().slice(0, 160))
}
console.log('\n=== 各组汇总行 ===')
for (const l of lines) {
  if (/^\s*\d+\/\d+\s*(通过|条)/.test(l)) console.log('| ' + l.trim())
}
console.log('\n=== 第 12 步附近尾部 30 行 ===')
const idx = lines.findIndex((l) => /真实窗口验收/.test(l))
const tailStart = lines.findIndex((l, i) => i > idx && /##\[error\]/.test(l))
if (tailStart > 0) {
  for (const l of lines.slice(Math.max(0, tailStart - 26), tailStart + 4)) console.log('| ' + l.trimEnd())
}
