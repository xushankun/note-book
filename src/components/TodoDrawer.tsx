/** 待办抽屉。
 *
 *  取代原来的 `.todo-strip` 底部条。底部条的问题不是「重复显示」——
 *  重复其实是有用的（能勾选、能一眼看进度），真正的问题是它**在流式布局里**：
 *  它是 `flex: 0 0 auto`，写 10 条待办就吃掉 10 行高度，正文区被压到只剩两三行，
 *  越需要待办越没法写正文。抽屉浮在上面，正文区高度完全不受影响。
 *
 *  交互设计：
 *   - 点勾选框 → 直接改正文（和底部条一致，双向联动）
 *   - 点文字 → 关掉抽屉 + 把正文滚到那一行并选中，解决「这句话在正文哪里」
 *   - 已完成项排到末尾但**不隐藏** —— 进度感要看得见
 */

import { useMemo } from 'react'
import { parseTodos, toggleTodo } from '../lib/text'
import { Drawer } from './Overlays'
import { IconCheck } from './icons'

interface Props {
  /** 当前正文。抽屉不持有状态，改完往上抛。 */
  draft: string
  onChange: (next: string) => void
  /** 点待办文字：跳到正文对应行。 */
  onJumpToLine: (line: number) => void
  onClose: () => void
}

export function TodoDrawer({ draft, onChange, onJumpToLine, onClose }: Props) {
  const todos = useMemo(() => sortTodos(parseTodos(draft)), [draft])
  const done = todos.filter((t) => t.done).length

  return (
    <Drawer
      title={`待办 ${done}/${todos.length}`}
      onClose={onClose}
      footer={
        todos.length > 0 ? (
          <div className="todo-foot">
            <span className="todo-bar">
              <span
                className="todo-bar-fill"
                style={{ width: `${(done / todos.length) * 100}%` }}
              />
            </span>
            <span className="todo-foot-n">
              {done === todos.length ? '全部完成' : `还剩 ${todos.length - done} 项`}
            </span>
          </div>
        ) : null
      }
    >
      {todos.length === 0 ? (
        <div className="list-empty" style={{ paddingTop: 40 }}>
          <div>这条便笺还没有待办</div>
          <div className="todo-empty-hint">
            在正文里按 <kbd>Ctrl</kbd> <kbd>Enter</kbd> 把当前行变成待办
          </div>
        </div>
      ) : (
        todos.map((t) => (
          <div className={`todo-item${t.done ? ' done' : ''}`} key={t.line}>
            <button
              className={`todo-box${t.done ? ' done' : ''}`}
              onClick={() => onChange(toggleTodo(draft, t.line, !t.done))}
              title={t.done ? '标记为未完成' : '标记为完成'}
              aria-label={t.done ? '标记为未完成' : '标记为完成'}
            >
              <IconCheck />
            </button>
            <button
              className="todo-label"
              onClick={() => onJumpToLine(t.line)}
              title="跳到正文这一行"
            >
              {t.text || '（空）'}
            </button>
          </div>
        ))
      )}
    </Drawer>
  )
}

/** 未完成在前、已完成在后，各自保持正文里的原始顺序。
 *
 *  不这么做的话，勾掉一项它就地变灰留在原位，而空出来的位置会让
 *  用户以为「已经滚过去了」。排到末尾，「做掉的沉下去」这个动作
 *  本身就是反馈。
 */
function sortTodos<T extends { done: boolean }>(all: T[]): T[] {
  return [...all.filter((t) => !t.done), ...all.filter((t) => t.done)]
}
