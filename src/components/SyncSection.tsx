/** 设置页「GitHub 同步」区。
 *
 *  登录用 GitHub 设备流：点一下按钮，Rust 后端自动申请设备码、写剪贴板并打开浏览器，
 *  轮询也在 Rust 后台进行（关掉设置页也会完成）。这里只负责展示状态与操作。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { api } from '../lib/api'
import { fmtAge } from '../lib/text'
import { EVENT_GITHUB_LOGIN, EVENT_SYNC_DONE, EVENT_SYNC_STATUS } from '../types'
import type { GithubLoginEvent, RepoRef, SnapshotInfo, SyncStatus } from '../types'
import type { Store } from '../hooks/useStore'
import { InfoTip, Row } from './Overlays'

interface Props {
  store: Store
  flushPending: () => Promise<void>
  /** 云端恢复开始/结束时通知 App 锁住编辑，避免恢复覆盖期间的输入被悄悄写回。 */
  onRestoreBusyChange?: (busy: boolean) => void
  /**
   * 云端恢复写完库后、解除编辑锁前，由 App 统一重读设置/列表/当前便笺。
   * 必须等它结束再解除遮罩，否则旧草稿会在编辑器更新前写回刚恢复的库。
   */
  onRestoreRefresh?: () => void | Promise<void>
}

function lastDesc(s: SyncStatus): string {
  if (!s.lastSyncAt) return '还没有同步过'
  const when = fmtAge(s.lastSyncAt)
  if (s.lastResult === 'error') return `${when} · 上次同步失败`
  return `${when} · ${s.lastMessage ?? `共 ${s.noteCount} 条便笺`}`
}

function fmtRemain(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const sec = total % 60
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export function SyncSection({ store, flushPending, onRestoreBusyChange, onRestoreRefresh }: Props) {
  const { actions } = store
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [clientIdDraft, setClientIdDraft] = useState('')
  const [repoName, setRepoName] = useState('notes-book-sync')
  const [repos, setRepos] = useState<RepoRef[] | null>(null)
  const [showRepos, setShowRepos] = useState(false)
  const [snapshots, setSnapshots] = useState<SnapshotInfo[] | null>(null)
  const [showSnapshots, setShowSnapshots] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const alive = useRef(true)
  const toastRef = useRef(actions.toast)
  toastRef.current = actions.toast

  const refresh = useCallback(async () => {
    try {
      const s = await api.githubStatus()
      if (alive.current) setStatus(s)
    } catch (e) {
      if (alive.current) setError(String(e))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refresh()
    const uns: Array<Promise<() => void>> = []
    uns.push(
      listen<GithubLoginEvent>(EVENT_GITHUB_LOGIN, (ev) => {
        if (!alive.current) return
        const p = ev.payload
        if (p.status === 'authorized') {
          toastRef.current('已登录 GitHub', `@${p.user.login}`)
        } else if (p.status === 'expired') {
          setError('登录码已过期，请重新登录')
        } else if (p.status === 'denied') {
          setError('已取消 GitHub 授权')
        } else {
          setError(p.message)
        }
        setCopied(false)
        void refresh()
      }),
    )
    const onStatus = () => {
      if (alive.current) void refresh()
    }
    uns.push(listen(EVENT_SYNC_DONE, onStatus))
    uns.push(listen(EVENT_SYNC_STATUS, onStatus))
    return () => {
      alive.current = false
      uns.forEach((p) => void p.then((f) => f()))
    }
  }, [refresh])

  // 等待授权时每秒刷新一次倒计时；pending 消失后自动清理定时器。
  const pending = status?.pending ?? null
  useEffect(() => {
    if (!pending) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pending])

  const run = async (tag: string, fn: () => Promise<void>) => {
    setBusy(tag)
    setError(null)
    try {
      await fn()
    } catch (e) {
      if (alive.current) setError(String(e))
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  const startLogin = () =>
    run('login', async () => {
      await api.githubLoginStart()
      await refresh()
      if (alive.current) setCopied(true)
    })

  const openAgain = () =>
    run('open', async () => {
      await api.githubOpenLoginPage()
      if (alive.current) setCopied(true)
    })

  const cancelLogin = () =>
    run('cancel', async () => {
      await api.githubLoginCancel()
      await refresh()
    })

  const copyCode = async (code: string) => {
    if (!navigator.clipboard?.writeText) {
      setError('当前环境不支持一键复制，请手动选中复制')
      return
    }
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
    } catch {
      setError('复制失败，请手动选中复制')
    }
  }

  const saveClientId = () =>
    run('client', async () => {
      await api.syncSetClientId(clientIdDraft.trim() || null)
      await refresh()
    })

  const loadRepos = () =>
    run('repos', async () => {
      const list = await api.syncListRepos()
      if (!alive.current) return
      setRepos(list)
      setShowRepos(true)
    })

  const toggleRepos = () => {
    if (showRepos) {
      setShowRepos(false)
    } else {
      void loadRepos()
    }
  }

  const bindRepo = (owner: string, name: string) =>
    run('bind', async () => {
      const r = await api.syncBindRepo(owner, name)
      await refresh()
      if (!alive.current) return
      setShowRepos(false)
      toastRef.current(`已绑定 ${r.owner}/${r.name}`, '点「立即同步」开始同步')
    })

  const createRepo = () =>
    run('create', async () => {
      const r = await api.syncCreateRepo(repoName.trim())
      await refresh()
      if (!alive.current) return
      setShowRepos(false)
      toastRef.current(`已创建私有仓库 ${r.owner}/${r.name}`, '点「立即同步」开始同步')
    })

  const syncNow = () =>
    run('sync', async () => {
      await flushPending()
      const r = await api.syncNow()
      await refresh()
      if (!alive.current) return
      toastRef.current(r.pushed ? '同步完成' : '已是最新', r.message)
    })

  const loadSnapshots = () =>
    run('snapshots', async () => {
      const list = await api.syncListSnapshots()
      if (!alive.current) return
      setSnapshots(list)
      setShowSnapshots(true)
    })

  const toggleSnapshots = () => {
    if (showSnapshots) {
      setShowSnapshots(false)
    } else {
      void loadSnapshots()
    }
  }

  const restoreSnapshot = (s: SnapshotInfo) => {
    const yes = window.confirm(
      `将用${fmtAge(s.dateMs)}的云端版本覆盖本地全部便笺和外观设置。\n\n恢复前会自动把当前数据备份为 .nbbackup；恢复结果会作为一个新提交推回 GitHub。\n\n继续吗？`,
    )
    if (!yes) return
    void (async () => {
      onRestoreBusyChange?.(true)
      try {
        await run('restore', async () => {
          await flushPending()
          const r = await api.syncRestoreSnapshot(s.sha)
          await refresh()
          // 先让 App 按恢复后的库重载当前便笺与设置；外层 finally 才解除 cloudRestoring。
          await onRestoreRefresh?.()
          if (!alive.current) return
          setShowSnapshots(false)
          const backup = r.backupPath.split(/[\\/]/).pop() ?? r.backupPath
          toastRef.current('已从云端恢复', `${r.message} · 原数据已备份为 ${backup}`)
        })
      } finally {
        onRestoreBusyChange?.(false)
      }
    })()
  }

  const toggleAuto = () =>
    run('auto', async () => {
      if (!status) return
      await api.syncSetAuto(!status.auto)
      await refresh()
    })

  const logout = () =>
    run('logout', async () => {
      await api.githubLogout()
      if (!alive.current) return
      setRepos(null)
      setShowRepos(false)
      setError(null)
      await refresh()
      toastRef.current('已退出 GitHub')
    })

  const repoPicker = (
    <>
      <div className="act-row">
        <button className="btn" disabled={busy !== null} onClick={() => void loadRepos()}>
          {busy === 'repos' ? '读取中…' : '选择已有私有仓库'}
        </button>
      </div>
      {showRepos && repos &&
        (repos.length === 0 ? (
          <Row label="没有找到私有仓库" desc="可以在下面新建一个" />
        ) : (
          <div className="sync-repos">
            {repos.map((r) => (
              <button
                key={`${r.owner}/${r.name}`}
                className="sync-repo"
                disabled={busy !== null}
                onClick={() => void bindRepo(r.owner, r.name)}
              >
                <span>
                  {r.owner}/{r.name}
                </span>
                <span className="val">{r.defaultBranch}</span>
              </button>
            ))}
          </div>
        ))}
      <Row label="或新建私有仓库" desc="默认 notes-book-sync，创建后自动绑定" />
      <div className="keycap-row">
        <input
          className="text-input"
          aria-label="新建私有仓库名"
          value={repoName}
          spellCheck={false}
          onChange={(e) => setRepoName(e.target.value)}
        />
        <button
          className="btn"
          disabled={busy !== null || !repoName.trim()}
          onClick={() => void createRepo()}
        >
          {busy === 'create' ? '创建中…' : '新建私有仓库'}
        </button>
      </div>
    </>
  )

  const shownError = error ?? (status?.lastResult === 'error' ? status.lastError : null)

  return (
    <div className="sec">
      <div className="sec-t">
        GitHub 同步
        <InfoTip text="把便笺和外观设置同步到你的 GitHub 私有仓库。数据放在仓库的 notes-book/ 目录；token 存在 Windows 凭据管理器，不进设置、不进仓库。默认不联网，只有你登录并开启同步后才会访问 GitHub。" />
      </div>
      {shownError && (
        <div className="sync-err" role="alert">
          {shownError}
        </div>
      )}
      {!status ? (
        <Row label="同步" desc="读取状态中…" />
      ) : !status.configured ? (
        <>
          <Row
            label="需要配置 OAuth App"
            desc="在 GitHub → Settings → Developer settings → OAuth Apps 新建应用，勾选 Enable Device Flow，把 Client ID 填在这里（client_id 不是密钥）。"
          />
          <div className="keycap-row">
            <input
              className="text-input"
              aria-label="GitHub OAuth App Client ID"
              placeholder="Iv1.xxxxxxxxxxxx"
              value={clientIdDraft}
              spellCheck={false}
              onChange={(e) => setClientIdDraft(e.target.value)}
            />
            <button className="btn" disabled={busy !== null} onClick={() => void saveClientId()}>
              保存
            </button>
          </div>
        </>
      ) : !status.loggedIn ? (
        pending ? (
          <div className="sync-wait">
            <div className="sync-wait-hint">在浏览器里输入下面的验证码并点 Authorize：</div>
            <div className="sync-wait-code" role="status" aria-label="GitHub 设备码">
              {pending.userCode}
            </div>
            <div className="sync-wait-meta">
              还剩 {fmtRemain(pending.expiresAt - now)} · {copied ? '已复制到剪贴板' : '复制下面的验证码'}
            </div>
            <div className="sync-wait-tip">
              已尝试打开 {pending.verificationUri}；没有弹出就点「在浏览器中打开」。
            </div>
            <div className="act-row">
              <button className="btn primary" disabled={busy !== null} onClick={() => void openAgain()}>
                在浏览器中打开
              </button>
              <button className="btn" onClick={() => void copyCode(pending.userCode)}>
                {copied ? '已复制' : '复制代码'}
              </button>
              <button className="btn ghost" disabled={busy !== null} onClick={() => void cancelLogin()}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <Row
              label="登录 GitHub"
              desc="点一下会打开默认浏览器并自动复制验证码；在浏览器里粘贴并点 Authorize 即可。授权范围是 repo，应用只访问你绑定的那一个私有仓库。"
            />
            <div className="act-row">
              <button className="btn primary" disabled={busy !== null} onClick={() => void startLogin()}>
                {busy === 'login' ? '正在获取登录码…' : '登录 GitHub'}
              </button>
            </div>
          </>
        )
      ) : (
        <>
          <Row
            label={status.user ? `@${status.user.login}` : '已登录'}
            desc={
              status.repo
                ? `${status.repo.owner}/${status.repo.name} · 分支 ${status.repo.defaultBranch}`
                : '已登录，正在准备同步仓库…'
            }
            descMono={!!status.repo}
          >
            {status.repo && (
              <button className="btn ghost" disabled={busy !== null} onClick={toggleRepos}>
                {showRepos ? '收起' : '更换'}
              </button>
            )}
          </Row>
          {(!status.repo || showRepos) && repoPicker}
          {status.repo && (
            <>
              <Row label="自动同步" desc="启动后与定时自动同步（至少间隔 5 分钟）">
                <button
                  className={`switch${status.auto ? ' on' : ''}`}
                  role="switch"
                  aria-checked={status.auto}
                  aria-label="自动同步"
                  disabled={busy !== null}
                  onClick={() => void toggleAuto()}
                >
                  <span className="switch-knob" />
                </button>
              </Row>
              <Row label="上次同步" desc={lastDesc(status)} />
              <div className="act-row">
                <button
                  className="btn primary"
                  disabled={busy !== null || status.syncing}
                  onClick={() => void syncNow()}
                >
                  {busy === 'sync' || status.syncing ? '同步中…' : '立即同步'}
                </button>
                <button
                  className="btn ghost"
                  disabled={busy !== null}
                  onClick={toggleSnapshots}
                >
                  {busy === 'snapshots' ? '读取中…' : showSnapshots ? '收起历史版本' : '从云端恢复…'}
                </button>
              </div>
              {showSnapshots && snapshots &&
                (snapshots.length === 0 ? (
                  <Row label="还没有历史版本" desc="至少同步过一次后才有可恢复的提交" />
                ) : (
                  <div className="sync-repos">
                    {snapshots.map((s) => (
                      <button
                        key={s.sha}
                        className="sync-repo"
                        disabled={busy !== null}
                        title={s.sha}
                        onClick={() => restoreSnapshot(s)}
                      >
                        <span>
                          {s.shortSha} · {s.message || '同步'}
                        </span>
                        <span className="val">{fmtAge(s.dateMs)}</span>
                      </button>
                    ))}
                  </div>
                ))}
              {busy === 'restore' && <div className="val">正在恢复…</div>}
            </>
          )}
          <div className="act-row">
            <button className="btn ghost" disabled={busy !== null} onClick={() => void logout()}>
              退出登录
            </button>
          </div>
        </>
      )}
    </div>
  )
}
