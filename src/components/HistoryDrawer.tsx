/** 历史版本抽屉。PRD FR-10：保留最近 5 版，可预览、可回滚（回滚本身会产生一个新版本）。 */

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { fmtDateTime } from '../lib/text'
import type { VersionItem } from '../types'
import type { Store } from '../hooks/useStore'
import { Confirm, Drawer } from './Overlays'
import { IconHistory, ICON } from './icons'

interface Props {
  noteId: string
  store: Store
  onClose: () => void
  onRestored: () => void
}

export function HistoryDrawer({ noteId, store, onClose, onRestored }: Props) {
  const { actions } = store
  const [items, setItems] = useState<VersionItem[]>([])
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<VersionItem | null>(null)

  useEffect(() => {
    ;(async () => {
      try {
        const v = await api.listVersions(noteId)
        setItems(v)
      } catch (e) {
        actions.toast('历史读取失败', String(e))
      } finally {
        setLoading(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId])

  return (
    <>
      <Drawer title="历史版本" onClose={onClose}>
        <div className="sec" style={{ borderBottom: 'none', paddingBottom: 4 }}>
          <div className="desc" style={{ fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.7 }}>
            自动保留最近 5 个版本，每次停止输入后若有改动就记一版。回滚会先把你当前的版本也存下来，所以回滚本身也能撤销。
          </div>
        </div>

        {loading ? (
          <div className="list-empty">读取中…</div>
        ) : items.length === 0 ? (
          <div className="list-empty" style={{ paddingTop: 40 }}>
            <IconHistory size={ICON.lg} sw={1.5} />
            <div style={{ marginTop: 10 }}>还没有历史版本</div>
            <div style={{ fontSize: 11.5, marginTop: 4 }}>继续编辑后再来看</div>
          </div>
        ) : (
          items.map((v, i) => (
            <div className="hist-row" key={`${v.createdAt}-${i}`}>
              <div className="hist-m">
                <span>{fmtDateTime(v.createdAt)}</span>
                {i === 0 && <span style={{ color: 'var(--accent)' }}>最近</span>}
                <button className="a" onClick={() => setPending(v)}>
                  回滚到此版
                </button>
              </div>
              <div className="hist-p">{v.content || '（空）'}</div>
            </div>
          ))
        )}
      </Drawer>

      {pending && (
        <Confirm
          title="回滚到这个版本？"
          body={`将用 ${fmtDateTime(pending.createdAt)} 的内容替换当前正文。当前内容会作为新版本保留。`}
          ok="回滚"
          onOk={async () => {
            try {
              await api.restoreVersion(noteId, pending.content)
              setPending(null)
              onRestored()
              onClose()
              actions.toast('已回滚')
            } catch (e) {
              actions.toast('回滚失败', String(e))
            }
          }}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  )
}
