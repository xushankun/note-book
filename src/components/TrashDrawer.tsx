/** 回收站抽屉。PRD FR-06：删除进回收站、可恢复、可彻底删除、一键清空。 */

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { fmtTime } from '../lib/text'
import type { NoteSummary } from '../types'
import type { Store } from '../hooks/useStore'
import { Confirm, Drawer } from './Overlays'
import { IconInbox, IconTrash } from './icons'

interface Props {
  store: Store
  onClose: () => void
  onChanged: () => void
}

export function TrashDrawer({ store, onClose, onChanged }: Props) {
  const { actions } = store
  const [items, setItems] = useState<NoteSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [confirm, setConfirm] = useState<null | 'empty' | { id: string; title: string }>(null)

  const load = async () => {
    setLoading(true)
    try {
      const rows = await api.listTrash()
      setItems(rows)
    } catch (e) {
      actions.toast('回收站读取失败', String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const restore = async (id: string) => {
    try {
      await api.restoreNote(id)
      await load()
      onChanged()
      actions.toast('已恢复')
    } catch (e) {
      actions.toast('恢复失败', String(e))
    }
  }

  return (
    <>
      <Drawer
        title="回收站"
        onClose={onClose}
        footer={
          items.length > 0 ? (
            // .btn.block 而不是内联 width:100% —— inline-flex 上 width:100%
            // 会退化成内容宽度，文字就贴在左边。块级 flex + 居中才真的居中。
            <button className="btn danger block" onClick={() => setConfirm('empty')}>
              清空回收站（{items.length} 条）
            </button>
          ) : null
        }
      >
        <div className="sec" style={{ borderBottom: 'none' }}>
          <div className="row" style={{ paddingTop: 0 }}>
            <div className="desc">
              删除的便笺在这里保留，恢复后可回到列表。彻底删除不可撤销。
            </div>
          </div>
        </div>

        {loading ? (
          <div className="list-empty">读取中…</div>
        ) : items.length === 0 ? (
          <div className="list-empty" style={{ paddingTop: 40 }}>
            <IconInbox />
            <div style={{ marginTop: 10 }}>回收站是空的</div>
          </div>
        ) : (
          items.map((n) => (
            <div className="trash-row" key={n.id}>
              <div className="trash-t">{n.title || '未命名'}</div>
              <div className="trash-m">
                <span className="d">删除于 {fmtTime(n.deletedAt ?? n.updatedAt)}</span>
                <button className="a" onClick={() => void restore(n.id)}>
                  恢复
                </button>
                <button
                  className="a danger"
                  onClick={() => setConfirm({ id: n.id, title: n.title || '未命名' })}
                >
                  彻底删除
                </button>
              </div>
            </div>
          ))
        )}
      </Drawer>

      {confirm === 'empty' && (
        <Confirm
          title="清空回收站？"
          body={`将永久删除 ${items.length} 条便笺，无法恢复。建议先做一次整库备份。`}
          ok="永久删除"
          danger
          onOk={async () => {
            try {
              const n = await api.emptyTrash()
              setConfirm(null)
              await load()
              onChanged()
              actions.toast(`已删除 ${n} 条`)
            } catch (e) {
              actions.toast('清空失败', String(e))
            }
          }}
          onCancel={() => setConfirm(null)}
        />
      )}

      {confirm && confirm !== 'empty' && (
        <Confirm
          title={`永久删除「${confirm.title}」？`}
          body="这条便笺将被彻底删除，无法恢复。"
          ok="永久删除"
          danger
          onOk={async () => {
            try {
              await api.purgeNote(confirm.id)
              setConfirm(null)
              await load()
              onChanged()
              actions.toast('已彻底删除')
            } catch (e) {
              actions.toast('删除失败', String(e))
            }
          }}
          onCancel={() => setConfirm(null)}
        />
      )}
    </>
  )
}

export { IconTrash }
