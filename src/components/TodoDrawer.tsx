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
 *  所以整行可点 = 勾选 —— 这也是所有待办应用的一致手势。
 *
 *  v0.4.1 又把行内最后两个图标（复制 / 定位）撤掉了。理由有两条：
 *
 *   1. 它们常驻占位，让文字区少了 44px。在一个 400px 宽的抽屉里，
 *      长待办因此更早被挤到第三行；而看全文恰恰是这个抽屉的主要用途。
 *   2. 两个动作都低频，且都有更顺手的替代：复制可以选中文字 Ctrl+C，
 *      定位在关掉抽屉后正文就在旁边。为了它们牺牲常驻的阅读宽度不划算。
 *
 *  于是行内只剩「勾选框 + 文字」：文字最多两行，超出省略；
 *  鼠标停在该行时，按行位置浮出气泡显示全文（见 maybeTip）。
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
import { Drawer, TipBubble, useTip } from './Overlays'
import { IconCheck } from './icons'

interface Props {
  /** 当前正文。抽屉不持有状态，改完往上抛。 */
  draft: string
  onChange: (next: string) => void
  onClose: () => void
}

export function TodoDrawer({ draft, onChange, onClose }: Props) {
  // 只解析、不排序：顺序恒等于正文顺序，见文件头「位置：勾选前后都不动」
  const todos = useMemo(() => parseTodos(draft), [draft])
  const done = todos.filter((t) => t.done).length
  const { tip, show, hide } = useTip()

  /** 整行点击 = 切换勾选。
   *
   *  用点击行容器而不是只点文字：勾选框与文字之间的空隙也该响应，
   *  否则「点到缝里没反应」又变回需要瞄准的老问题。
   */
  const rowToggle = (line: number, next: boolean) => onChange(toggleTodo(draft, line, next))

  /** 只给「真被截断」的行出提示。
   *
   *  两行以内的待办整条都看得见，再盖一个同样的气泡只是噪声；
   *  而出省略号恰恰意味着用户看不到全文，这里是唯一能确认的办法。
   *
   *  判据用 scrollHeight/clientHeight 而不是字数：宽度、字号、中英文混排
   *  都会影响换行，只有量一次才准。气泡挂在该行上，跟着行走 ——
   *  抽屉里可能同时有好几条被截断，固定角落的提示说不清是哪一条。
   */
  const maybeTip = (row: HTMLElement, text: string) => {
    const label = row.querySelector<HTMLElement>('.todo-label')
    if (!label) return
    if (label.scrollHeight > label.clientHeight + 1) show(row, text)
  }

  return (
    /* 进度条**不放在 Drawer 的 footer 里**。
     *
     * 放在 footer 时它贴在窗口最底部，而这个抽屉绝大多数时候只有三五条待办 ——
     * 于是列表下面空出一大片，进度条孤零零挂在最下沿，看着像"和列表没关系的东西"。
     * footer 贴底本身是有理由的（设置页的「完成」按钮必须常驻可见，见 index.css
     * 的 .drawer-foot 注释），但那条理由只对长内容成立，不该套到只有几行的列表上。
     *
     * 移到列表上方并 sticky 吸顶：条目少时它紧贴标题、不再孤立；条目多到要滚动时
     * 它仍然留在视野里，不重蹈"跟着内容滚走就等于没有"的覆辙。 */
    <Drawer title={`待办 ${done}/${todos.length}`} onClose={onClose}>
      {todos.length === 0 ? (
        <div className="list-empty" style={{ paddingTop: 40 }}>
          <div>这条便笺还没有待办</div>
          <div className="todo-empty-hint">
            在正文里按 <kbd>Ctrl</kbd> <kbd>Enter</kbd> 把当前行变成待办
          </div>
        </div>
      ) : (
        <div className="todo-list">
          <div className="todo-foot is-sticky">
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

          {/* 滚动时收起气泡由 useTip 自己监听（document 捕获阶段 + resize），
              这里不再重复挂 onWheel —— 那只盖住鼠标滚轮，键盘滚动仍会留下飘浮的块。 */}
          {todos.map((t) => {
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
                // 显式可访问名。role="checkbox" 的默认可访问名会把所有后代
                // 文本拼进来，不加这条这一行会被读成「买牛奶 点击标记为完成」。
                aria-label={label}
                tabIndex={0}
                onMouseEnter={(e) => maybeTip(e.currentTarget, label)}
                onMouseLeave={hide}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    rowToggle(t.line, !t.done)
                  }
                }}
              >
                <span className={`todo-box${t.done ? ' done' : ''}`} aria-hidden="true">
                  <IconCheck />
                </span>
                <span className="todo-label">{label}</span>
              </div>
            )
          })}
        </div>
      )}
      <TipBubble tip={tip} />
    </Drawer>
  )
}

