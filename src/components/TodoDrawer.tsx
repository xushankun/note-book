/** 待办抽屉。
 *
 *  取代原来的 `.todo-strip` 底部条。底部条的问题不是「重复显示」——
 *  重复其实是有用的（能勾选、能一眼看进度），真正的问题是它**在流式布局里**：
 *  它是 `flex: 0 0 auto`，写 10 条待办就吃掉 10 行高度，正文区被压到只剩两三行，
 *  越需要待办越没法写正文。抽屉浮在上面，正文区高度完全不受影响。
 *
 *  ===== 交互：主点击是勾选，不是跳转 =====
 *
 *  早期版本是「点勾选框勾选、点文字跳回正文」。用下来这个分工是错的：
 *  勾掉一项是最高频的动作，却只占左边 15px 的小方块；右边整片文字区
 *  反而绑了一个低频动作（想确认「这句话在正文哪里」）。结果是想勾选时
 *  必须精确瞄准小方块，点偏一点抽屉就关了、视线被拽走。
 *
 *  现在改成「整行可点 = 勾选」—— 这也是所有待办应用的一致手势。
 *  跳转没有删掉，只是降级成悬停出现的显式按钮：它确实是真需求，
 *  但不该占据主点击区。
 *
 *  ===== 位置：勾选前后都不动 =====
 *
 *  曾经把已完成的项沉到列表末尾，理由是「做掉的沉下去，这个动作本身就是
 *  反馈」。实际用起来有两个硬伤：
 *
 *   1. 连点会勾错。勾掉第 2 项，后面所有项上移一格，鼠标还在原地，
 *      下一次点击就落到了原来第 4 项头上。
 *   2. 勾错了找不回来。想取消刚勾错的那项，它已经沉到末尾，得滚下去找。
 *
 *  「做完了」这件事已经由状态表达得很清楚（勾选框填充 + 文字变灰加删除线），
 *  由位置再表达一次是重复，而且是有害的重复。顺序恒等于正文顺序 ——
 *  顺带还有个好处：列表位置和正文位置一一对应，读起来不走神。
 */

import { useMemo } from 'react'
import { parseTodos, toggleTodo } from '../lib/text'
import { Drawer } from './Overlays'
import { IconCheck, IconCopy, IconLocate } from './icons'

interface Props {
  /** 当前正文。抽屉不持有状态，改完往上抛。 */
  draft: string
  onChange: (next: string) => void
  /** 点「定位」：跳到正文对应行。 */
  onJumpToLine: (line: number) => void
  onClose: () => void
  /** 复制某条待办的文字（不带 `- [ ] ` 前缀）。 */
  onCopy?: (text: string) => void
}

export function TodoDrawer({ draft, onChange, onJumpToLine, onClose, onCopy }: Props) {
  // 只解析、不排序：顺序恒等于正文顺序，见文件头「位置：勾选前后都不动」
  const todos = useMemo(() => parseTodos(draft), [draft])
  const done = todos.filter((t) => t.done).length

  /** 整行点击 = 切换勾选。
   *
   *  用点击行容器而不是只点文字：勾选框与文字之间的空隙也该响应，
   *  否则「点到缝里没反应」又变回需要瞄准的老问题。
   */
  const rowToggle = (line: number, next: boolean) => onChange(toggleTodo(draft, line, next))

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
        todos.map((t) => {
          const label = t.text || '（空）'
          return (
            <div
              className={`todo-item${t.done ? ' done' : ''}`}
              key={t.line}
              // 行容器可点 = 整行切换。勾选框与文字都只做展示，
              // 事件冒泡到这一层统一处理，不重复绑定。
              onClick={() => rowToggle(t.line, !t.done)}
              // 键盘等价：Enter / 空格 也能切。role + tabIndex 给它焦点态，
              // 否则这个抽屉里没有纯键盘操作的入口。
              role="checkbox"
              aria-checked={t.done}
              // 显式可访问名。
              //
              // role="checkbox" 的默认可访问名会把**所有后代文本**拼进来，
              // 于是这一行被读成「买牛奶 复制这一条 跳到正文这一行」——
              // 听起来像这一项叫「复制这一条」。实测（Accessibility.getFullAXTree）
              // 确认过这个拼接行为，加 aria-label 后名字变成纯「买牛奶」，
              // 而两个次要动作仍然在无障碍树里（没被牺牲掉）。
              aria-label={label}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  rowToggle(t.line, !t.done)
                }
              }}
              title={t.done ? '点击标记为未完成' : '点击标记为完成'}
            >
              <span className={`todo-box${t.done ? ' done' : ''}`} aria-hidden="true">
                <IconCheck />
              </span>
              <span className="todo-label">{label}</span>
              {/* 悬停才出现的两个次要动作。
                  用 span + role=button 而不是 button：外层已经是 role=checkbox，
                  里面再嵌 button，「点到按钮」与「点到行」在事件和焦点上会打架。
                  这里显式 stopPropagation，语义与行为都清楚。
                  tabIndex=-1：键盘用户用 Enter/空格 勾选就够了，
                  把这两个塞进 Tab 序列只会让「勾下一项」多按两次 Tab。 */}
              <span className="todo-acts">
                <span
                  className="todo-act"
                  role="button"
                  tabIndex={-1}
                  title="复制这一条"
                  aria-label="复制这一条"
                  onClick={(e) => {
                    e.stopPropagation()
                    onCopy?.(label)
                  }}
                >
                  <IconCopy size={14} />
                </span>
                <span
                  className="todo-act"
                  role="button"
                  tabIndex={-1}
                  title="跳到正文这一行"
                  aria-label="跳到正文这一行"
                  onClick={(e) => {
                    e.stopPropagation()
                    onJumpToLine(t.line)
                  }}
                >
                  <IconLocate size={14} />
                </span>
              </span>
            </div>
          )
        })
      )}
    </Drawer>
  )
}
