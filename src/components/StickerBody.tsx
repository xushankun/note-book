/** 桌面贴纸窗的正文区。
 *
 *  与主窗待办抽屉共用同一套语义：整行可点 = 切换勾选，顺序恒等于正文顺序。
 *  差别只有一个 —— 这里**默认不可写**。主窗正开着同一条便笺时，
 *  贴纸降为只读并明确说出来，否则主窗的自动保存会用它的旧正文
 *  把贴纸刚做的勾选覆盖掉，而且两边都不报错。
 *
 *  非待办行一律只读展示。贴纸不是第二个编辑器 —— 想做正文编辑得先解决
 *  并发写冲突（乐观锁），那是独立一轮的事。
 */

import { useMemo } from 'react'
import { extractTitle, parseTodos } from '../lib/text'
import type { ColorKey } from '../types'
import { IconCheck, IconClose, IconPin, IconPinOff } from './icons'

export interface StickerBodyProps {
  content: string
  color: ColorKey | null
  /** 主窗没在看这条时为 true。false 时只读并显示提示。 */
  canWrite: boolean
  pinned: boolean
  onToggle: (lineIndex: number, lineText: string) => void
  onTogglePin: () => void
  onOpenInMain: () => void
  onClose: () => void
}

export function StickerBody({
  content,
  color,
  canWrite,
  pinned,
  onToggle,
  onTogglePin,
  onOpenInMain,
  onClose,
}: StickerBodyProps) {
  const lines = useMemo(() => content.split('\n'), [content])
  // 只解析不排序：位置与正文一一对应，读起来不走神
  const todoByLine = useMemo(() => {
    const m = new Map<number, { done: boolean; text: string }>()
    for (const t of parseTodos(content)) m.set(t.line, { done: t.done, text: t.text })
    return m
  }, [content])

  const title = extractTitle(content) || '未命名'

  return (
    <div className="sticker">
      {/* 颜色用一条 3px 的顶边表示，而不是整窗铺底色 ——
          一块 260×300 的纯黄色窗口读起来很累。 */}
      <div
        className="sk-accent"
        style={color ? { background: `var(--c-${color})` } : undefined}
        aria-hidden="true"
      />
      {/* 顶栏：拖拽区 + 三个动作。无边框窗口全靠这条能拖 */}
      <div className="sk-bar" data-tauri-drag-region>
        <span className="sk-title" data-tauri-drag-region title={title}>
          {title}
        </span>
        <div className="sk-acts">
          <span
            className="sk-act"
            role="button"
            tabIndex={0}
            title={pinned ? '取消置顶' : '置顶'}
            aria-label={pinned ? '取消置顶' : '置顶'}
            onClick={onTogglePin}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onTogglePin()
              }
            }}
          >
            {pinned ? <IconPin size={13} /> : <IconPinOff size={13} />}
          </span>
          <span
            className="sk-act"
            role="button"
            tabIndex={0}
            title="在主窗打开"
            aria-label="在主窗打开"
            onClick={onOpenInMain}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpenInMain()
              }
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M14 4h6v6M20 4l-8.5 8.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M18 14.5V19a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7.5A1.5 1.5 0 0 1 5 6h4.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span
            className="sk-act sk-act-close"
            role="button"
            tabIndex={0}
            title="撕掉这张贴纸"
            aria-label="撕掉这张贴纸"
            onClick={onClose}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onClose()
              }
            }}
          >
            <IconClose size={13} />
          </span>
        </div>
      </div>

      <div className="sk-scroll">
        {lines.map((line, i) => {
          const todo = todoByLine.get(i)
          if (!todo) {
            // 非待办行：只是展示。空行保留高度，否则段落会被挤在一起
            return (
              <div key={i} className={`sk-line${line.trim() ? '' : ' sk-blank'}`}>
                {line}
              </div>
            )
          }
          const label = todo.text || '（空）'
          return (
            <div
              key={i}
              className={`sk-todo${todo.done ? ' done' : ''}${canWrite ? '' : ' locked'}`}
              // 整行可点 = 切换。勾选框与文字都只做展示，事件冒泡上来统一处理，
              // 否则「点到缝里没反应」又变回需要瞄准的老问题。
              onClick={() => {
                if (!canWrite) return
                onToggle(i, todo.text)
              }}
              role="checkbox"
              aria-checked={todo.done}
              // 显式名字：role=checkbox 的默认可访问名会把后代文本全拼进来，
              // 而这里没有后代按钮（动作都在顶栏），所以不加只会得到正文本身。
              // 仍然显式写，避免以后往行内加东西时名字又被污染。
              aria-label={label}
              tabIndex={canWrite ? 0 : -1}
              title={canWrite ? (todo.done ? '点击标记为未完成' : '点击标记为完成') : '主窗正在编辑，此处只读'}
              onKeyDown={(e) => {
                if (!canWrite) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onToggle(i, todo.text)
                }
              }}
            >
              <span className={`todo-box${todo.done ? ' done' : ''}`} aria-hidden="true">
                <IconCheck />
              </span>
              <span className="sk-todo-label">{label}</span>
            </div>
          )
        })}
      </div>

      {!canWrite && (
        <div className="sk-lock" role="status">
          主窗正在编辑这条，此处只读
        </div>
      )}
    </div>
  )
}
