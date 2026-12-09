/** 历史版本抽屉。PRD FR-15：可预览、可回滚（回滚本身也会产生一个新版本）。
 *
 *  v0.3.3 起保留策略从「固定 5 版」改为**分层保留**（见 db.rs 的
 *  VERSION_TIERS）：近的密、远的疏，覆盖约一个月。原来 5 版 × 3 分钟窗口
 *  只够 15 分钟，用户想找回「一小时前那段话」时早已被挤光。
 */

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
            越近的版本留得越密：刚改完的每次停顿都记一版，一小时内每 5 分钟、半天内每 30
            分钟、一周内每 4 小时、更早的每天一版，可回溯约一个月。回滚会先把你当前的版本也存下来，所以回滚本身也能撤销。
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
                {/* 第一个之外的都是「更早」，用相对时间标一下比一串绝对
                    时间好扫读 —— 用户找的通常是"一小时前的那个" */}
                {i > 0 && <RelAge at={v.createdAt} now={items[0]!.createdAt} />}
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

/** 相对最近一版的年龄。层数少，不用引库。
 *
 *  以「最近一版」而不是 `Date.now()` 为基准：两者基本一致，
 *  但前者不会因为用户开着抽屉跨越整点而让整列数字一起跳动。
 */
function RelAge({ at, now }: { at: number; now: number }) {
  const min = Math.max(0, Math.round((now - at) / 60000))
  if (min < 60) return <span className="hist-age">{min} 分钟前</span>
  const h = Math.round(min / 60)
  if (h < 24) return <span className="hist-age">{h} 小时前</span>
  const d = Math.round(h / 24)
  return <span className="hist-age">{d} 天前</span>
}
