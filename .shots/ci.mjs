// 查 CI 进度的小工具，避免每次手写一长串 node -e。
// 用法：node .shots/ci.mjs [runId]   —— 不带参数就查最近一次运行。
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

const token = execFileSync('bash', ['-lc', 'printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill 2>/dev/null | sed -n "s/^password=//p"'], {
  encoding: 'utf8',
}).trim()

if (!token) {
  console.error('取不到 GitHub 凭证')
  process.exit(1)
}

const repo = 'xushankun/note-book'
const api = async (p) => {
  const r = await fetch(`https://api.github.com/repos/${repo}${p}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  })
  return r.json()
}

let runId = process.argv[2]
if (!runId) {
  const runs = await api('/actions/runs?per_page=1')
  runId = runs.workflow_runs[0].id
  console.log(`最近一次：run ${runs.workflow_runs[0].run_number}  ${runs.workflow_runs[0].head_sha.slice(0, 7)}  ${runs.workflow_runs[0].status}`)
}

const run = await api(`/actions/runs/${runId}`)
console.log(`run ${run.run_number} | ${run.status} | ${run.conclusion ?? '-'}`)

const jobs = await api(`/actions/runs/${runId}/jobs`)
for (const j of jobs.jobs) {
  console.log(`JOB: ${j.status} ${j.conclusion ?? '-'}`)
  for (const s of j.steps) {
    const mark = s.conclusion === 'success' ? 'OK  ' : s.conclusion === 'failure' ? 'FAIL' : s.status === 'in_progress' ? '..  ' : '--  '
    console.log(`  ${mark}${String(s.number).padStart(2)} ${s.name}`)
  }
}

// 失败时自动把该步骤的日志尾巴打出来，省一次手工拉取
const failed = jobs.jobs.flatMap((j) => j.steps.filter((s) => s.conclusion === 'failure'))
if (failed.length > 0) {
  console.log('\n=== 失败步骤日志尾巴 ===')
  const log = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${jobs.jobs[0].id}/logs`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'follow',
  }).then((r) => r.text())
  const lines = log.split('\n').filter((l) => l.trim())
  console.log(lines.slice(-60).join('\n'))
}

fs.writeFileSync('.shots/.ci-run.json', JSON.stringify({ runId: String(runId), status: run.status, conclusion: run.conclusion }, null, 2))
