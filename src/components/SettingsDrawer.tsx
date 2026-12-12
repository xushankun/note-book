/** 设置抽屉。PRD FR-13/FR-14：
 *  - 主题、字号、自启、数据位置、导出、备份、快捷键说明
 *  - 明确写出「与网页原型的差异」，不隐藏降级
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { save as saveDialog, open as openDialog } from '@tauri-apps/plugin-dialog'
import { api } from '../lib/api'
import { fmtAge, stampName } from '../lib/text'
import type { BackupStatus, FontFamily, FontSize, ThemeMode, UsageSummary } from '../types'
import { FONT_OPTIONS, customFamilyName, customFontValue } from '../lib/fonts'
import { usageLine } from '../lib/usageText'
import { PRESET_HELP, detectablePresets, presetAvailable } from '../lib/fontDetect'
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
  const { state, actions, fontsReady } = store
  const { settings, info } = state
  // 兜底：字体相关字段都是后加的，测试里的假 store 老快照没有它们。
  // 缺了就退化成「只有内置预设」，不该整页白屏。
  const fonts = state.fonts ?? []
  const readyFonts = fontsReady ?? new Set<string>()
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

  /* 预设字体的本机可用性。
   *
   * 只在挂载时探一次：字体安装状态在一次会话里不会变（用户装完字体
   * 得重开应用才可能被 WebView 看见），每次渲染都测纯属浪费。
   * 用 useMemo 而不是 useState + effect：探测是同步的，没有"过程中的空值"
   * 这一说，放 state 只会多一轮渲染、多一次闪烁。
   */
  const presetOk = useMemo(() => {
    const out: Record<string, boolean | null> = {}
    for (const k of detectablePresets()) out[k] = presetAvailable(k)
    return out
  }, [])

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

  /* ---------- 自导入字体 ---------- */

  /** 选文件 → 导入 → 切换过去。
   *
   *  导入完直接切到它：用户费劲导一个字体进来，目的就是用它。
   *  让他再回下拉框里找一次是多余的步骤。
   */
  const importFont = async () => {
    setBusy('font')
    try {
      const path = await openDialog({
        title: '选择字体文件',
        multiple: false,
        filters: [{ name: '字体文件', extensions: ['ttf', 'otf', 'woff', 'woff2', 'ttc'] }],
      })
      if (!path || typeof path !== 'string') return

      const entry = await actions.importFont(path)
      await patch({ fontFamily: customFontValue(entry.id) })
      actions.toast(`已导入「${entry.name}」`, '已切换到这个字体')
    } catch (e) {
      actions.toast('字体导入失败', String(e))
    } finally {
      setBusy(null)
    }
  }

  const removeFont = async (f: { id: string; name: string }) => {
    try {
      await actions.removeFont(f.id)
      // 删掉的正是当前在用的那一档 → 退回系统默认，
      // 否则设置里会留一个指向已删除字体的值（界面静默回退，看起来像坏了）
      if (settings.fontFamily === customFontValue(f.id)) {
        await patch({ fontFamily: 'system' })
      }
      actions.toast(`已删除「${f.name}」`)
    } catch (e) {
      actions.toast('删除失败', String(e))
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
        {/* 「字体」这一行右侧是 max-width:230px 的下拉框，留给标签的只有
            一百来像素 —— "同时作用于界面与正文" 刚好卡在折两行的临界值上，
            折了之后左边的文字块比右边的控件高，两者在一条基线上就别扭。
            这句说明本身也属于"看一次就够了"，收进圆感叹号。 */}
        <Row
          label="字体"
          info="同时作用于界面与正文。选项里标「需自行安装」的那几种，本机没装时会静默回退到系统字体。"
        >
          {/* 用下拉而不是 Seg：选项横排放不下，且字体名长度差异大。
              选项里带「需自行安装」的标注 —— 那几种没装时会静默回退到
              系统字体，不提前说一句用户会当成设置失效。
              自导入的字体用 optgroup 单独分组：和预设混在一起的话，
              用户分不清哪个要自己装、哪个是已经能用的。
              v0.3.3 起「未安装」是根据实测结果写的，不再是固定文案：
              用户装了思源黑体之后这里就不该还挂着「需自行安装」。 */}
          <select
            className="sel"
            value={settings.fontFamily}
            onChange={(e) => void patch({ fontFamily: e.target.value as FontFamily })}
          >
            <optgroup label="内置">
              {FONT_OPTIONS.map((o) => {
                const ok = presetOk[o.v]
                // 只在「测过、确实没装」时追加这句。
                // ok === true（装了）或 null（不用探/探不了）都只显示字体特征，
                // 于是文案自带状态，不用维护一份会过期的固定说法。
                const tail = ok === false ? `${o.hint} · 需自行安装` : o.hint
                return (
                  <option key={o.v} value={o.v}>
                    {o.label}
                    {tail ? ` · ${tail}` : ''}
                  </option>
                )
              })}
            </optgroup>
            {fonts.length > 0 && (
              <optgroup label="已导入">
                {fonts.map((f) => (
                  <option key={f.id} value={customFontValue(f.id)}>
                    {f.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Row>

        {/* 选中的预设本机没有 → 当场说明「你看到的不是这个字体」。
            只在下拉里标「需自行安装」不够：用户选了之后界面没变化，
            他不知道是没装、还是应用坏了。这条提示是给「已经选了」的人看的。 */}
        <FontFallbackNotice
          family={settings.fontFamily}
          presetOk={presetOk}
          onImport={() => void importFont()}
        />

        {/* 字体文件导入。放在字体行下面单独一行：
            它是一个"动作"，不是"设置项"，混在同一行会让 Row 的
            「标签 + 控件」结构变得别扭。 */}
        <Row label="导入字体" desc="支持 .ttf / .otf / .woff / .woff2，单个不超过 50 MB">
          <button className="btn ghost" disabled={busy === 'font'} onClick={() => void importFont()}>
            {busy === 'font' ? '导入中…' : '选择文件'}
          </button>
        </Row>

        {fonts.length > 0 && (
          <div className="font-list">
            {fonts.map((f) => {
              const active = settings.fontFamily === customFontValue(f.id)
              const ok = readyFonts.has(f.id)
              return (
                <div className={`font-row${active ? ' on' : ''}`} key={f.id}>
                  <button
                    className="font-name"
                    onClick={() => void patch({ fontFamily: customFontValue(f.id) })}
                    title="切换到这个字体"
                  >
                    {/* 名字用它自己的字形渲染 —— 选字体时最想知道的就是
                        「它长什么样」，比另开一个预览面板直接得多。
                        未就绪时这个内联样式自然落到回退字体上，
                        看得出来"还没好"。 */}
                    <span style={{ fontFamily: customFamilyName(f.id) }}>{f.name}</span>
                    {!ok && <span className="font-tag">未加载</span>}
                  </button>
                  <span className="font-meta">{fmtSize(f.size)}</span>
                  <button
                    className="a danger"
                    onClick={() => void removeFont(f)}
                    title="删除这个字体"
                  >
                    删除
                  </button>
                </div>
              )
            })}
          </div>
        )}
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

/** 字体体积。字体动不动十几 MB，只写 KB 会得到一个五位数字，不好读。
 *
 *  1024 进制（不是 1000）：文件管理器显示的就是这个口径，
 *  用户对照着看不会觉得"这里比资源管理器小一点"。
 */
function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 选中的预设本机没装 → 说清楚「现在看到的是回退字体」。 */
function FontFallbackNotice({
  family,
  presetOk,
  onImport,
}: {
  family: string
  presetOk: Record<string, boolean | null>
  onImport: () => void
}) {
  // 只在「测过、确实没装」时出现。null（探测不可用）不报警 ——
  // 宁可不说，也不要把一个正常可用的字体污蔑成没装。
  if (presetOk[family] !== false) return null

  const help = PRESET_HELP[family]
  if (!help) return null

  return (
    <div className="font-warn">
      <div className="font-warn-t">
        <span className="font-warn-dot" aria-hidden="true" />
        本机没有「{help.font}」，正文现在用的是系统字体
      </div>
      <div className="font-warn-d">
        {help.tip}；也可以装到系统里，重启应用后生效。
      </div>
      <div className="font-warn-a">
        <button className="btn ghost" onClick={onImport}>
          导入字体文件
        </button>
        <span className="font-warn-url" title={help.url}>
          {help.url}
        </span>
      </div>
    </div>
  )
}
