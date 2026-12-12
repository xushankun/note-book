/** 设置抽屉。PRD FR-13/FR-14：
 *  - 主题、字号、自启、数据位置、导出、备份、快捷键说明
 *  - 明确写出「与网页原型的差异」，不隐藏降级
 */

import { useCallback, useEffect, useState } from 'react'
import { save as saveDialog, open as openDialog } from '@tauri-apps/plugin-dialog'
import { api } from '../lib/api'
import { fmtAge, stampName } from '../lib/text'
import type { BackupStatus, FontFamily, FontSize, ThemeMode, UsageSummary } from '../types'
import { FONT_OPTIONS } from '../lib/fonts'
import { usageLine } from '../lib/usageText'
import type { Store } from '../hooks/useStore'
import { Drawer, InfoTip, Row, Seg } from './Overlays'
import { IconDownload, IconFolder, ICON } from './icons'
import { UpdateSection } from './UpdateSection'

interface Props {
  store: Store
  onClose: () => void
  onRestored: () => void
  /**
   * 把防抖队列里还没落盘的内容冲出去。**所有会丢数据的动作前都要调它。**
   *
   * 目前两处：
   *  1. 恢复备份（`restore_backup` 是整个 notes.db 文件替换、不做合并，
   *     防抖未到点的那段文字连「恢复前自动备份」都不包含，丢了找不回来）；
   *  2. 安装更新后退出进程（`exit_app` 直接结束，内存里的内容随之消失）。
   *
   * 由 App 注入（autosave 在 App 里创建，不在 store 里），
   * 测试传一个 spy 就能验证它确实在这些动作**之前**被调用过。
   */
  flushPending: () => Promise<void>
}

export function SettingsDrawer({ store, onClose, onRestored, flushPending }: Props) {
  const { state, actions } = store
  const { settings, info } = state
  const [busy, setBusy] = useState<string | null>(null)
  /** 自动备份现状。挂载时读一次，备份/恢复后再刷新。 */
  const [bk, setBk] = useState<BackupStatus | null>(null)
  /** 全局快捷键输入框的草稿。单独存是为了「没点应用就不生效」：
   *  直接绑 settings 会在每次按键都触发一次注册请求。 */
  const [shortcutDraft, setShortcutDraft] = useState(settings.globalShortcut)
  /** 本地使用统计视图（PRD M-06 / M-07）。挂载时读一次，清除后再读。 */
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const reloadUsage = useCallback(() => {
    void api
      .usageStats()
      .then(setUsage)
      .catch(() => {
        /* 统计读不出来不该影响设置页的其他功能，静默降级为不显示指标 */
      })
  }, [])
  useEffect(() => {
    reloadUsage()
  }, [reloadUsage])

  // 设置从后端回填后（比如打开抽屉时刷新），把输入框同步成真实值。
  // 只跟 settings 走，不跟 draft 走，否则用户输入会被自己覆盖。
  useEffect(() => {
    setShortcutDraft(settings.globalShortcut)
  }, [settings.globalShortcut])

  const patch = async (next: Partial<typeof settings>) => {
    const merged = { ...settings, ...next }
    actions.setSettings(merged)
    try {
      // 返回非空字符串表示「设置已存，但有一项没生效」（目前只剩全局快捷键被占用）
      const warn = await api.updateSettings(merged)
      if (warn) {
        actions.toast('设置已保存，但有一项未生效', warn)
        // 回填真实状态：热键注册失败时后端会把库里的值退回旧键，
        // 界面若还显示新键，用户会以为改好了。
        const real = await api.getSettings()
        actions.setSettings(real)
        setShortcutDraft(real.globalShortcut)
      }
    } catch (e) {
      actions.toast('设置未保存', String(e))
    }
  }

  /** 应用全局快捷键。与 patch 分开：这条路径失败时必须把输入框还原，
   *  而 patch 里失败只需回填真实设置。 */
  const saveShortcut = async () => {
    const next = shortcutDraft.trim()
    if (next === settings.globalShortcut) return
    setBusy('shortcut')
    actions.setSettings({ ...settings, globalShortcut: next })
    try {
      const warn = await api.updateSettings({ ...settings, globalShortcut: next })
      if (warn) {
        actions.toast('快捷键未生效', warn)
        // 后端已尝试退回旧键，这里把界面也拉回真实状态
        const real = await api.getSettings()
        actions.setSettings(real)
        setShortcutDraft(real.globalShortcut)
      } else if (next) {
        actions.toast(`已启用 ${next}`, '在任何程序里按下都能唤出便笺')
      } else {
        actions.toast('已关闭全局快捷键')
      }
    } catch (e) {
      actions.toast('快捷键未保存', String(e))
      setShortcutDraft(settings.globalShortcut)
    } finally {
      setBusy(null)
    }
  }

  const exportAll = async () => {
    setBusy('export')
    try {
      const dir = await openDialog({ directory: true, title: '选择导出目录' })
      if (!dir || typeof dir !== 'string') return
      const n = await api.exportAll(dir)
      actions.toast(`已导出 ${n} 条`, dir)
    } catch (e) {
      actions.toast('导出失败', String(e))
    } finally {
      setBusy(null)
    }
  }

  const refreshBackup = async () => {
    try {
      setBk(await api.backupStatus())
    } catch {
      /* 读不到就不显示，不是错误：一份备份都没有也算正常 */
    }
  }

  useEffect(() => {
    void refreshBackup()
  }, [])

  const backup = async () => {
    setBusy('backup')
    try {
      const path = await saveDialog({
        title: '保存备份',
        defaultPath: stampName('便笺备份', 'nbbackup'),
        filters: [{ name: '便笺备份', extensions: ['nbbackup'] }],
      })
      if (!path) return
      const r = await api.backupDatabase(path)
      actions.toast(
        r.integrityOk ? '备份完成' : '备份完成，但校验未通过',
        `${r.noteCount} 条 · ${(r.sizeBytes / 1024).toFixed(0)} KB`,
      )
      if (!r.integrityOk) {
        actions.toast('备份校验失败', '建议重新备份一次')
      }
      // 手工备份落在用户选的位置，不会进自动备份目录，
      // 但刷新一次没坏处 —— 万一目录里有自动备份，时间显示是对的。
      void refreshBackup()
    } catch (e) {
      actions.toast('备份失败', String(e))
    } finally {
      setBusy(null)
    }
  }

  const reveal = async () => {
    try {
      await api.revealDataDir()
    } catch (e) {
      actions.toast('无法打开目录', String(e))
    }
  }

  /** 从备份恢复。后端会先把当前数据自动备份一份再覆盖。 */
  const restore = async () => {
    setBusy('restore')
    try {
      const path = await openDialog({
        title: '选择备份文件',
        multiple: false,
        filters: [{ name: '便笺备份', extensions: ['nbbackup'] }],
      })
      if (!path || typeof path !== 'string') return
      // 二次确认：这是覆盖性操作
      const yes = window.confirm(
        '恢复会用备份内容覆盖当前所有便笺。\n\n恢复前会自动把当前数据备份到同一目录，可随时退回。\n\n继续吗？',
      )
      if (!yes) return

      // 必须在 restoreBackup 之前：它一执行就把整个库换掉了。
      // 放在确认之后、覆盖之前 —— 取消时不必打扰落盘队列。
      await flushPending()

      const r = await api.restoreBackup(path)
      const info = await api.appInfo()
      actions.setInfo(info)
      actions.toast(
        `已恢复 ${r.noteCount} 条`,
        `恢复前数据已备份到 ${r.autoBackup.split(/[\\/]/).pop()}`,
      )
      onRestored()
    } catch (e) {
      actions.toast('恢复失败', String(e))
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    // 打开抽屉时刷新一次数据统计
    void api
      .appInfo()
      .then((i) => actions.setInfo(i))
      .catch(() => {})
  }, [actions])

  return (
    <Drawer
      title="设置"
      onClose={onClose}
      footer={
        <button
          className="btn primary block"
          onClick={() => {
            onRestored()
            onClose()
          }}
        >
          完成
        </button>
      }
    >
      <div className="sec">
        <div className="sec-t">外观</div>
        <Row label="主题">
          <Seg<ThemeMode>
            value={settings.theme}
            options={[
              { v: 'system', label: '跟随系统' },
              { v: 'light', label: '浅色' },
              { v: 'dark', label: '深色' },
            ]}
            onChange={(v) => void patch({ theme: v })}
          />
        </Row>
        <Row label="字号" desc="影响正文与列表">
          <Seg<FontSize>
            value={settings.fontSize}
            options={[
              { v: 'sm', label: '小' },
              { v: 'md', label: '中' },
              { v: 'lg', label: '大' },
            ]}
            onChange={(v) => void patch({ fontSize: v })}
          />
        </Row>
        {/* v0.6.0：字体只剩 5 个预设，不再有自导入、探测与「未安装」提示。
            理由见 lib/fonts.ts 顶部：那 872 行把产品往「可配置的编辑器」推，
            与红线 5（不改设置也能用完）冲突，而唯一的真实用户从未用过。
            下拉里只写字体特征，不写安装状态 —— 既然不探测，就不该对
            「本机有没有装」下任何结论。 */}
        <Row
          label="字体"
          info="同时作用于界面与正文。这些字体多数是系统自带的；若本机没有，浏览器会静默回退到系统字体，不影响记事。"
        >
          <select
            className="sel"
            value={settings.fontFamily}
            onChange={(e) => void patch({ fontFamily: e.target.value as FontFamily })}
          >
            {FONT_OPTIONS.map((o) => (
              <option key={o.v} value={o.v}>
                {o.label} · {o.hint}
              </option>
            ))}
          </select>
        </Row>
      </div>

      <div className="sec">
        <div className="sec-t">
          全局快捷键
          {/* 说明收进圆感叹号：这组真正要操作的只有输入框和「应用」，
              原来那三行解释会把下面的「数据」直接顶出屏幕。
              输入框而不是录制按钮：录制要处理修饰键单独按下、组合键回显、
              非法组合拒绝，一套做下来比手输更容易出错，而用户要写的
              本来就只是 "Ctrl+Alt+N" 这么几个字符。 */}
          <InfoTip text="在任何程序里按下都能把便笺叫到前台；清空输入框即关闭。需要至少一个修饰键（Ctrl / Alt / Shift / Win）。提示「已被占用」说明别的软件注册了同一个组合，换一个即可。" />
        </div>
        <div className="keycap-row">
          <input
            className="text-input"
            aria-label="全局快捷键"
            value={shortcutDraft}
            placeholder="例如 Ctrl+Alt+N"
            spellCheck={false}
            onChange={(e) => setShortcutDraft(e.target.value)}
            onBlur={() => void saveShortcut()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void saveShortcut()
              }
              if (e.key === 'Escape') {
                setShortcutDraft(settings.globalShortcut)
                e.currentTarget.blur()
              }
            }}
          />
          <button className="btn" disabled={busy !== null} onClick={() => void saveShortcut()}>
            应用
          </button>
        </div>
      </div>

      <div className="sec">
        <div className="sec-t">
          数据
          <InfoTip text="导出为 Markdown：每条便笺写成一个 .md 文件，存到你选的目录。整库备份是单个 .nbbackup 文件，可从它恢复。" />
        </div>
        <Row label="便笺条数" desc={info?.dbPath} descMono>
          <span className="val">{info ? `${info.noteCount} 条` : '—'}</span>
        </Row>
        {/* 自动备份的可见性。
            静默的后台机制最容易被误认为「根本没在跑」，所以把最近一份的
            时间与大小摆出来，用户才有办法自己判断数据有没有被照看。
            一份都没有时不写「未备份」这种吓人的词，而是说明它会在启动后自动做。
            v0.4.1 起这一行只显示状态，右侧不再挂「用最近备份恢复」：
            它会拿一份用户没见过的文件覆盖整库，风险大于收益；真要恢复，
            下面的「从备份恢复」让人先选文件，看得见自己拿的是哪一份。 */}
        <Row
          label="自动备份"
          desc={
            bk?.latestAt
              ? `${fmtAge(bk.latestAt)} · ${((bk.latestSize ?? 0) / 1024).toFixed(0)} KB · 共 ${bk.count} 份`
              : '启动后会自动备份一份，保留最近 7 份'
          }
        />
        <div className="act-row">
          <button className="btn" disabled={busy !== null} onClick={() => void exportAll()}>
            <IconDownload size={ICON.sm} />
            {busy === 'export' ? '导出中…' : '导出为'}
          </button>
          <button className="btn" disabled={busy !== null} onClick={() => void backup()}>
            {busy === 'backup' ? '备份中…' : '整库备份'}
          </button>
          <button className="btn ghost" disabled={busy !== null} onClick={() => void restore()}>
            {busy === 'restore' ? '恢复中…' : '从备份恢复'}
          </button>
          {/* 目录只是一个「去系统里看看」的入口，不是动作。文字占了一整块
              版面却只被点过一两次，收成图标，说明走 title / aria-label。 */}
          <button className="icon-btn" title="打开数据目录" aria-label="打开数据目录" onClick={() => void reveal()}>
            <IconFolder size={ICON.md} />
          </button>
        </div>

        {/* 本地使用统计（PRD NFR-11 的承诺落到界面上）。
            放「数据」组内而不是单开一组：它回答的同样是「我的数据在哪、谁在用」，
            而且只占一行 + 一行小字，不值得再起一个分组标题。
            开关默认开 —— 不开就拿不到 M-06/M-07，产品无法回答"有没有用"；
            但关掉后后端不再写入（不只是界面上藏起来，见 commands::record_usage）。 */}
        <Row
          label="使用统计"
          desc={settings.usageStatsEnabled ? '仅存本地 · 不含正文' : '已关闭，不再记录'}
          info="记录搜索次数、以及「搜完 30 秒内是否打开了结果」，用来算找回成功率与第 2 周是否还在用。只存聚合计数，不存标题、正文和搜索词，不联网。"
        >
          <Seg<'on' | 'off'>
            value={settings.usageStatsEnabled ? 'on' : 'off'}
            options={[
              { v: 'on', label: '开' },
              { v: 'off', label: '关' },
            ]}
            onChange={(v) => void patch({ usageStatsEnabled: v === 'on' })}
          />
        </Row>
        {/* 指标只在开着且有数据时显示。一项都没有时摆一排 0 只会让人以为坏了。 */}
        {settings.usageStatsEnabled && usage && usage.stats.searchCount > 0 && (
          <div className="usage-note">{usageLine(usage)}</div>
        )}
        {usage && (usage.stats.searchCount > 0 || usage.activeDaysLast7 > 0) && (
          <div className="act-row">
            <button
              className="btn ghost"
              disabled={busy !== null}
              onClick={() => {
                void (async () => {
                  try {
                    await api.clearUsage()
                    reloadUsage()
                    actions.toast('已清除使用统计')
                  } catch (e) {
                    actions.toast('清除失败', String(e))
                  }
                })()
              }}
            >
              清除统计
            </button>
          </div>
        )}
      </div>

      <div className="sec">
        {/* 快捷键是「查一次就记住」的参考信息，不属于每天都改的设置。
            平铺 5 行会把设置页撑长一屏，而真正要改的东西（外观、行为、数据）
            被推到更下面。折起来：需要时点开，不需要时它只占一行。 */}
        <details className="sec-note sec-note-flush">
          <summary>快捷键一览</summary>
        <Row label="应用内记录" desc="窗口已在前台时">
          <span className="val">
            <kbd>Ctrl</kbd> <kbd>K</kbd>
          </span>
        </Row>
        <Row label="搜索" desc="聚焦搜索框">
          <span className="val">
            <kbd>Ctrl</kbd> <kbd>F</kbd>
          </span>
        </Row>
        <Row label="新建便笺">
          <span className="val">
            <kbd>Ctrl</kbd> <kbd>N</kbd>
          </span>
        </Row>
        <Row label="删除当前便笺" desc="会先弹确认，删后仍可撤销">
          <span className="val">
            <kbd>Del</kbd>
          </span>
        </Row>
        <Row label="调整顺序" desc="在列表里按住任意一条上下拖动">
          <span className="val">拖动</span>
        </Row>
        </details>
      </div>

      <div className="sec">
        {/* 「关于」与「更新」合并为一组。
            理由：它们回答的是同一类问题 —— 这个应用是什么版本、在哪存数据、
            怎么更新。拆成两组时，设置页末尾会有两条紧挨着的分隔线和两个标题
            （「关于」「更新」），信息密度低、还多占 60~80px 垂直空间。 */}
        <div className="sec-t">关于与更新</div>
        <UpdateSection store={store} currentVersion={info?.version ?? null} flushPending={flushPending} />
      </div>
    </Drawer>
  )
}
