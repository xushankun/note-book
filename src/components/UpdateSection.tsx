/** 设置页的「更新」区块。
 *
 * 状态机（用户视角只有这一条主线）：
 *
 *   idle ──点「检查更新」──► checking ──┬─ 已最新 ──► upToDate
 *                                       ├─ 有新版 ──► available ──下载──► downloading
 *                                       └─ 出错 ────► error
 *
 *   downloading ──成功──► ready ──┬─「立即更新」──► installing ──► 进程退出
 *                                 │                              └─ 安装器重启应用
 *                                 └─「暂不更新」──► ready（缓存保留）
 *
 * 关键约束：ready 状态必须能从磁盘恢复。用户在下载完关掉应用、
 * 第二天再打开，设置页仍要显示「v0.1.2 已下载，可立即更新」。
 * 所以初始状态由后端的 pending_update 决定，不依赖本次会话的内存。
 *
 * 渲染位置：嵌在设置页的「关于」分组里，不自己带 .sec 外壳 ——
 * 版本号、更新、数据说明本来就是同一件事（这个应用是什么、在哪、怎么更新），
 * 拆成两个分组会让设置页多一条分隔线、多一个标题，纯属浪费垂直空间。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { api } from '../lib/api'
import { isNewer } from '../lib/version'
import type { DownloadProgress, PendingUpdate, UpdateCheck } from '../types'
import { EVENT_UPDATE_PROGRESS } from '../types'
import type { Store } from '../hooks/useStore'
import { IconDownload } from './icons'
import { InfoTip } from './Overlays'

interface Props {
  store: Store
  /** 当前版本，用于「已是最新」文案 */
  currentVersion: string | null
  /**
   * 退出进程前把未落盘的内容冲出去。
   *
   * 这条路径的窗口很小（要走到「立即更新」得先切到设置页，通常早就过防抖了），
   * 但它是**不可恢复**的：`quit_for_update` 直接 `app.exit(0)`，内容只在内存里
   * 就永远没了。所以宁可多一次 flush。
   *
   * 注意这里**不因为 flush 失败而放弃退出** —— 安装器已经在跑了，
   * 卡住会留下一个正在覆盖 exe 的半成品状态，比丢最后几百毫秒更糟。
   * 与托盘「退出应用」的处理不同：那条路失败时是要拦住退出的（见 App.tsx）。
   */
  flushPending: () => Promise<boolean>
}

type Phase =
  | 'idle'
  | 'checking'
  | 'upToDate'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  /** 安装器刚启动就退了（通常是被安全软件拦下）。与 error 分开：
   *  error 是「我们拒绝了这次更新」，blocked 是「外部把安装打断了」，
   *  后者要引导用户去放行，前者只要看错误原因。 */
  | 'blocked'

/** 启动安装器后、退出进程前的等待时间。导出是为了让测试对齐，不用猜。
 *
 *  为什么是 1200ms 而不是更短：这段时间里用户看到的是「正在安装」这句话，
 *  而他真正会碰到的问题是**安全软件弹窗**——360、火绒这类弹窗通常要
 *  1~2 秒才浮出来。原来 260ms 就退出，结果是应用先消失、弹窗后到，
 *  用户看到的是「点了更新，程序没了，然后 360 问我允不允许」，无从对应。
 *
 *  留到 1.2s：提示读得完、拦截也能在这段时间里被 `installerAlive` 探到。
 *  代价只是更新慢 1 秒，而更新本来就只在这一刻发生。 */
export const QUIT_DELAY_MS = 1200

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 更新日志用 markdown 写，但这里不做完整渲染：
 * 只把 ### 标题、- 列表、`代码` 这几种最常见的语法处理掉，
 * 其余按纯文本显示。引一个 markdown 库为这点内容不值得。 */
function NotesBody({ text }: { text: string }) {
  if (!text.trim()) {
    return <div className="upd-notes-empty">这个版本没有附更新说明。</div>
  }
  return (
    <div className="upd-notes">
      {text.split(/\r?\n/).map((line, i) => {
        const t = line.trim()
        if (!t) return <div key={i} style={{ height: 6 }} />
        if (t.startsWith('### ')) {
          return (
            <div key={i} className="upd-h">
              {t.slice(4)}
            </div>
          )
        }
        if (t.startsWith('## ')) {
          return (
            <div key={i} className="upd-h">
              {t.slice(3)}
            </div>
          )
        }
        if (t.startsWith('- ')) {
          return (
            <div key={i} className="upd-li">
              {t.slice(2)}
            </div>
          )
        }
        // 代码块标记不显示，内容照常当普通行（更新日志里的代码块多为命令）
        if (t.startsWith('```')) return null
        return (
          <div key={i} className="upd-p">
            {t}
          </div>
        )
      })}
    </div>
  )
}

export function UpdateSection({ store, currentVersion, flushPending }: Props) {
  const { actions } = store
  const [phase, setPhase] = useState<Phase>('idle')
  const [check, setCheck] = useState<UpdateCheck | null>(null)
  const [pending, setPending] = useState<PendingUpdate | null>(null)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** 组件卸载后不再 setState，否则 React 会警告（长下载中途关抽屉就会遇到）。 */
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 打开设置页先看磁盘上有没有已下载的更新 —— 有就直接进 ready，
  // 这样「昨天下了、今天再装」不用重新下载。
  //
  // 但必须过滤掉「已经不新」的缓存：后端启动时虽已清过一遍，这里再挡一次。
  // 否则一旦清理漏掉（旧版残留、清理失败），界面就会在 v0.1.4 上显示
  // 「v0.1.4 已下载 · 待安装」，让人以为还能再装一次。
  useEffect(() => {
    void api
      .pendingUpdate()
      .then((p) => {
        if (!alive.current || !p) return
        // 当前版本已知且缓存不比它新 → 这条缓存没有意义，主动丢弃
        if (currentVersion && !isNewer(p.version, currentVersion)) {
          void api.discardUpdate().catch(() => {})
          return
        }
        setPending(p)
        setPhase('ready')
      })
      .catch(() => {
        // 读缓存失败不影响主流程（比如目录权限异常），静默降级到 idle
      })
  }, [currentVersion])

  // 订阅下载进度。只在下拉期间有效，卸载时解绑。
  useEffect(() => {
    let un: UnlistenFn | undefined
    void listen<DownloadProgress>(EVENT_UPDATE_PROGRESS, (e) => {
      if (!alive.current) return
      setProgress(e.payload)
    }).then((fn) => {
      un = fn
    })
    return () => {
      un?.()
    }
  }, [])

  const doCheck = useCallback(async () => {
    setPhase('checking')
    setError(null)
    try {
      const r = await api.checkUpdate()
      if (!alive.current) return
      setCheck(r)

      // 远端有更新且本地已缓存同一版本 → 直接进 ready，
      // 不必让用户再点一次下载（他已经下过了）
      const cached = await api.pendingUpdate().catch(() => null)
      if (!alive.current) return
      if (cached) {
        setPending(cached)
      }

      if (r.available) {
        setPhase(cached && cached.version === r.latest ? 'ready' : 'available')
      } else {
        setPhase('upToDate')
        // 已经是最新时，磁盘上残留的旧版本缓存应该清掉：
        // 它比当前版本还旧，留着既占地方又可能被误点安装
        if (cached) {
          void api.discardUpdate().catch(() => {})
          setPending(null)
        }
      }
    } catch (e) {
      if (!alive.current) return
      setError(String(e))
      setPhase('idle')
    }
  }, [])

  const doDownload = useCallback(async () => {
    if (!check) return
    setPhase('downloading')
    setError(null)
    setProgress({ downloaded: 0, total: check.size })
    try {
      const p = await api.downloadUpdate({
        version: check.latest,
        url: check.url,
        size: check.size,
        sha256: check.sha256,
        notes: check.notes,
      })
      if (!alive.current) return
      setPending(p)
      setProgress(null)
      setPhase('ready')
      actions.toast(`v${p.version} 已下载`, '可以现在更新，也可以稍后再更新')
    } catch (e) {
      if (!alive.current) return
      setProgress(null)
      setError(String(e))
      setPhase('available')
    }
  }, [check, actions])

  const doInstall = useCallback(async () => {
    setPhase('installing')
    setError(null)
    try {
      await api.installUpdate()
      // 安装器会自己重启应用（NSIS 的 /R），不需要用户再去托盘点一次。
      // 这句提示要如实说明「会自己回来」，否则用户会以为得手动打开，
      // 甚至在安装过程中重复点开旧版本。
      actions.toast('正在安装更新', '应用会自动重启，稍等一下')
      // 给 toast 一点时间渲染，再退出。安装器已经在跑了，
      // 这里只是让本进程让出 exe 的占用。
      //
      // 延迟值单独导出：测试要断言「先渲染提示、后退出」这个顺序，
      // 硬编码在组件里会让测试只能靠猜。
      window.setTimeout(() => {
        void (async () => {
          // 退出前先探一次安装器还活着没。
          //
          // 安全软件拦截的典型表现是安装器刚被拉起就被终止。这时如果
          // 照常 exit(0)，用户看到「程序凭空消失」而硬盘上什么都没变，
          // 既不知道发生了什么，也没法重试 —— 因为窗口已经没了。
          // 探到它已经死了就留在原地，把选择权交回用户手里。
          let installerOk: boolean | null = null
          try {
            installerOk = await api.installerAlive()
          } catch {
            /* 探不到就是无从判断，按原逻辑退出 */
          }

          if (installerOk === false) {
            if (!alive.current) return
            setPhase('blocked')
            actions.toast(
              '更新没能启动',
              '安装程序刚启动就退出了，通常是安全软件拦截。放行后再点一次「立即更新」',
            )
            return
          }

          // 退出前先落盘。安装器已经在跑，这里失败也照退（原因见 Props 注释）。
          try {
            // 返回值是 false（重试耗尽）也不拦：安装器已经在覆盖 exe，
            // 卡住会留下半成品。与托盘退出的闸门不同，这条路径按既有设计放行。
            await flushPending()
          } catch {
            /* 落盘失败不影响退出：安装器正在覆盖 exe，卡住更糟 */
          }
          void api.quitForUpdate().catch(() => {})
        })()
      }, QUIT_DELAY_MS)
    } catch (e) {
      if (!alive.current) return
      setError(String(e))
      setPhase('ready')
    }
  }, [actions, flushPending])

  /** 暂不更新：只改 UI 状态，磁盘缓存一点不动。 */
  const postpone = useCallback(() => {
    actions.toast('已跳过本次更新', '安装包已保留，随时可在设置里点「立即更新」')
    setPhase('ready')
  }, [actions])

  const discard = useCallback(async () => {
    try {
      await api.discardUpdate()
      if (!alive.current) return
      setPending(null)
      setPhase(check?.available ? 'available' : 'idle')
      actions.toast('已删除下载的安装包')
    } catch (e) {
      actions.toast('删除失败', String(e))
    }
  }, [actions, check])

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : null

  const busy = phase === 'downloading' || phase === 'installing' || phase === 'checking'

  /* 版本号下面那行状态。
   *
   * 只在「真有事要说」时才有一点内容 —— 这一行是整个关于区唯一的常驻文案，
   * 每多一句都要长期占着版面：
   *   - 刚查过且已最新：说清「什么时候查的」，比「无需更新」有用
   *     （后者是同一句话的重复，用户看完标签就知道）
   *   - 有待安装：给出版本号，让人不必展开面板就知道差多少
   *   - 其余（含没查过）：留空。空状态不写「尚未检查」这类无操作性的废话。
   */
  const stateLine =
    phase === 'upToDate'
      ? '已是最新版本'
      : phase === 'ready' && pending
        ? `v${pending.version} 已下载，等待安装`
        : phase === 'available' && check
          ? `发现 v${check.latest}`
          : ''

  return (
    <div className="upd">
      {/* ---- 版本行：大字版本号 + 状态副行，右侧一个安静的「检查更新」----
          原来这里是「当前版本 / v0.4.0」两行文字加一个实心按钮，说的都是
          同一个数字；而「关于」这一组真正要回答的只有两件事：我现在是哪一版、
          有没有新版。所以压成一行标题 + 一行状态，按钮退成 ghost。
          状态副行常驻（而不是只在检查后出现），空的时候也不写「尚未检查」——
          那句话没有任何可操作性，写了只是让版面多一行灰字。 */}
      <div className="upd-head">
        <div className="upd-head-main">
          <div className="upd-ver">
            {currentVersion ? `v${currentVersion}` : '—'}
            {/* 校验说明放在版本号旁边而不是脚注：它是「为什么可以放心点」
                的理由，跟版本号绑在一起读才顺。 */}
            <InfoTip text="更新包会做 SHA256 与数字签名双重校验，校验不通过不会安装。安装时应用会自动关闭并重新启动，便笺数据不受影响。" />
          </div>
          <div className="upd-state">{stateLine}</div>
        </div>
        <button className="btn ghost upd-check" disabled={busy} onClick={() => void doCheck()}>
          {phase === 'checking' ? '检查中…' : '检查更新'}
        </button>
      </div>

      {/* ---- 发现新版本（未下载）---- */}
      {phase === 'available' && check && (
        <div className="upd-panel">
          <div className="upd-title">
            有新版 <span className="upd-tag new">v{check.latest}</span>
            <span className="upd-size">{mb(check.size)}</span>
          </div>
          <NotesBody text={check.notes} />
          <div className="upd-actions">
            <button className="btn" onClick={() => void doDownload()}>
              <IconDownload size={15} />
              下载更新
            </button>
          </div>
        </div>
      )}

      {/* ---- 下载中 ---- */}
      {phase === 'downloading' && (
        <div className="upd-panel">
          <div className="upd-title">正在下载 v{check?.latest}</div>
          <div className="upd-bar">
            <div
              className={`upd-bar-fill${pct === null ? ' indet' : ''}`}
              style={pct === null ? undefined : { width: `${pct}%` }}
            />
          </div>
          <div className="upd-sub">
            {progress
              ? pct === null
                ? `${mb(progress.downloaded)} / ${mb(progress.total)}`
                : `${pct}% · ${mb(progress.downloaded)} / ${mb(progress.total)}`
              : '准备中…'}
          </div>
        </div>
      )}

      {/* ---- 已下载，等用户决定 ---- */}
      {phase === 'ready' && pending && (
        <div className="upd-panel upd-ready">
          <div className="upd-title">
            v{pending.version} 已就绪
            <span className="upd-size">{mb(pending.size)}</span>
          </div>
          {/* 前置告知：**在点之前**就说清会有安全软件弹窗。
              原来只有 blocked 分支（事后）才提这件事，于是用户的真实体验是
              「点了更新 → 应用没了 → 360 才问我允不允许」，两边对不上。
              实测本机 360 安全卫士每次都会弹「程序正在修改系统文件」，
              必须在点之前让人知道该盯什么。 */}
          <div className="upd-sub upd-warnline">
            更新要替换程序文件，安全软件（360、火绒等）通常会弹窗要求授权，请留意并选择「允许」。
            若被拦下也不要紧：应用会留在原地，可以直接重试。
          </div>
          {pending.notes && <NotesBody text={pending.notes} />}
          <div className="upd-actions">
            <button className="btn primary" onClick={() => void doInstall()}>
              立即更新
            </button>
            {/* 「暂不更新」和「删除安装包」原来都是 btn/ghost，三个按钮并排
                长得一样重。现在留一个主操作，其余两件低频事收进次级：
                跳过只是关掉这个面板，删包是真正的丢弃，用 danger 区分。 */}
            <button className="btn ghost" onClick={postpone}>
              暂不更新
            </button>
            <button className="btn ghost upd-discard" onClick={() => void discard()}>
              删除安装包
            </button>
          </div>
        </div>
      )}

      {/* ---- 安装中 ---- */}
      {phase === 'installing' && (
        <div className="upd-panel upd-ok">
          <div className="upd-title">正在安装…</div>
          <div className="upd-sub">
            应用即将关闭，装完会自动回来，便笺数据不受影响。
            <br />
            此刻若安全软件弹出授权窗口，请立刻选择「允许」—— 晚于它自动拒绝，这次更新就会中断。
          </div>
        </div>
      )}

      {/* ---- 安装被外部打断（多半是安全软件） ---- */}
      {phase === 'blocked' && pending && (
        <div className="upd-panel upd-err">
          <div className="upd-title">安装被拦下了</div>
          <div className="upd-sub">
            安装程序刚启动就退出，多半是安全软件把「未签名的安装包替换程序文件」
            当成可疑行为并拦下了。两件事按顺序试：
            <b>① 放行弹窗</b>（别等它自动拒绝）；<b>② 仍不行就把安装目录加进信任区</b>
            —— 位置见下方「数据文件位于…」。安装包没有 Authenticode 签名，
            这条判定在代码层面消不掉，只能靠放行。
          </div>
          <div className="upd-actions">
            <button className="btn" onClick={() => void doInstall()}>
              重试安装
            </button>
            <button className="btn ghost" onClick={() => setPhase('ready')}>
              稍后再说
            </button>
          </div>
        </div>
      )}

      {/* ---- 错误 ---- */}
      {error && (
        <div className="upd-panel upd-err">
          <div className="upd-title">检查更新失败</div>
          <div className="upd-sub" style={{ whiteSpace: 'pre-wrap' }}>
            {error}
          </div>
          <div className="upd-actions">
            <button className="btn ghost" onClick={() => setError(null)}>
              知道了
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
