/** 设置抽屉。PRD FR-13/FR-14：
 *  - 主题、字号、自启、数据位置、导出、备份、快捷键说明
 *  - 明确写出「与网页原型的差异」，不隐藏降级
 */

import { useEffect, useState } from 'react'
import { save as saveDialog, open as openDialog } from '@tauri-apps/plugin-dialog'
import { api } from '../lib/api'
import { stampName } from '../lib/text'
import type { FontSize, ThemeMode } from '../types'
import type { Store } from '../hooks/useStore'
import { Drawer, IconPin, Row, Seg } from './Overlays'
import { IconDownload, IconFolder, ICON } from './icons'
import { UpdateSection } from './UpdateSection'

interface Props {
  store: Store
  onClose: () => void
  onRestored: () => void
}

export function SettingsDrawer({ store, onClose, onRestored }: Props) {
  const { state, actions } = store
  const { settings, info } = state
  const [busy, setBusy] = useState<string | null>(null)

  const patch = async (next: Partial<typeof settings>) => {
    const merged = { ...settings, ...next }
    actions.setSettings(merged)
    try {
      // 返回非空字符串表示「设置已存，但自启没写成」，如实提示而不是假装成功
      const warn = await api.updateSettings(merged)
      if (warn) {
        actions.toast('设置已保存，但开机自启未生效', warn)
        // 回填真实状态，避免开关显示与系统不一致
        const real = await api.getSettings()
        actions.setSettings({ ...merged, autostart: real.autostart })
      }
    } catch (e) {
      actions.toast('设置未保存', String(e))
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

  /** 手动复制 db 前必须先合并 WAL，否则会丢最后几分钟的数据（PRD FR-12） */
  const checkpoint = async () => {
    setBusy('ckpt')
    try {
      await api.checkpointWal()
      actions.toast('已合并写入日志', '现在可以安全复制 notes.db')
      await reveal()
    } catch (e) {
      actions.toast('合并失败', String(e))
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
    <Drawer title="设置" onClose={onClose}>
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
      </div>

      <div className="sec">
        <div className="sec-t">行为</div>
        <Row label="开机自动启动" desc="登录 Windows 后在托盘静默启动">
          <button
            className={`btn${settings.autostart ? '' : ' ghost'}`}
            onClick={() => void patch({ autostart: !settings.autostart })}
          >
            {settings.autostart ? '已开启' : '已关闭'}
          </button>
        </Row>
        <Row label="关闭窗口时" desc="点右上角 × 收进托盘，不退出程序">
          <span className="val">最小化到托盘</span>
        </Row>
      </div>

      <div className="sec">
        <div className="sec-t">数据</div>
        <Row label="便笺条数" desc={info?.dbPath}>
          <span className="val">{info ? `${info.noteCount} 条` : '—'}</span>
        </Row>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
          <button className="btn" disabled={busy !== null} onClick={() => void exportAll()}>
            <IconDownload size={ICON.sm} />
            {busy === 'export' ? '导出中…' : '导出为 Markdown'}
          </button>
          <button className="btn" disabled={busy !== null} onClick={() => void backup()}>
            {busy === 'backup' ? '备份中…' : '整库备份'}
          </button>
          <button className="btn ghost" disabled={busy !== null} onClick={() => void restore()}>
            {busy === 'restore' ? '恢复中…' : '从备份恢复'}
          </button>
          <button className="btn ghost" onClick={() => void reveal()}>
            <IconFolder size={ICON.sm} />
            打开数据目录
          </button>
        </div>
        <div className="note-box" style={{ marginTop: 10 }}>
          <b>日常备份用「整库备份」就够了</b>
          <div className="li">
            它会生成一个独立的备份文件，可以直接拿去另一台电脑恢复。
          </div>
          <div className="li" style={{ marginTop: 6 }}>
            只有想自己拷 notes.db 时才需要下面的按钮：应用为了写入更快，会把最近几秒的
            改动暂存在旁边的日志里，先合并再拷才完整。
          </div>
          <button
            className="btn ghost"
            style={{ marginTop: 8 }}
            disabled={busy !== null}
            onClick={() => void checkpoint()}
          >
            {busy === 'ckpt' ? '合并中…' : '合并后打开数据目录'}
          </button>
        </div>
      </div>

      <div className="sec">
        <div className="sec-t">快捷键</div>
        {/* 这里原本写着 Ctrl+Alt+N「任意界面下唤出输入框」，但那功能从来没实现过
            —— 它需要 tauri-plugin-global-shortcut，至今没接。设置页写着它，
            等于向用户承诺一个按了没反应的功能。本文件头的原则是「不隐藏降级」，
            所以如实标出未实现，并给出当下可用的替代路径。 */}
        <Row label="快速记录（全局）" desc="尚未实现，需要系统级快捷键插件">
          <span className="val" style={{ color: 'var(--text-3)' }}>
            暂不可用
          </span>
        </Row>
        <Row label="应用内记录" desc="窗口已在前台时；窗口在托盘时用托盘菜单「记一条」">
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
      </div>

      <div className="sec">
        <div className="sec-t">关于</div>
        <Row label={info ? `便笺 ${info.version}` : '便笺'} desc="本地存储，数据不离开这台电脑">
          <span className="val">Tauri + SQLite</span>
        </Row>
        <div className="note-box" style={{ marginTop: 8 }}>
          <b>数据完全在你的电脑上</b>
          <div className="li">便笺内容不上传；只有你点「检查更新」时才会访问 GitHub</div>
          <div className="li">卸载前请先做一次整库备份</div>
          <div className="li">备份文件是 zip 封装，内含数据库和清单</div>
        </div>
      </div>

      <UpdateSection store={store} currentVersion={info?.version ?? null} />

      <div style={{ padding: '16px 0 8px', textAlign: 'center', color: 'var(--text-3)', fontSize: 11 }}>
        <IconPin size={ICON.sm} /> 便笺 · 随手记，随时找
      </div>

      <button
        className="btn ghost"
        style={{ width: '100%' }}
        onClick={() => {
          onRestored()
          onClose()
        }}
      >
        完成
      </button>
    </Drawer>
  )
}
