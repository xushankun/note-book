/**
 * 键盘快捷键的**决策**（按了什么键 → 该做什么），与执行分离。
 *
 * 从 `App.tsx` 里那个 175 行的 `onKey` 抽出来，理由不是"文件太长"，
 * 而是那段代码里**每一条 if 都对应一次真实事故**，而它们此前无法被单独验证：
 * 要验"待办抽屉开着时按 Delete 不该删整条"，只能渲染整个 App、摆好状态、派发事件。
 *
 * 抽成纯函数之后，`hotkeys.test.ts` 可以把「按键 × 上下文」的组合穷举出来 ——
 * 这正是这类逻辑唯一可靠的验法（分支多、且错一处的代价是数据丢失）。
 *
 * **调用方约定**：`intent.kind !== 'none'` 时才 `preventDefault()`。
 * 让决策层不碰 DOM 事件，纯函数才好测。
 */

/** 判断按键时能看到的那部分界面状态。**不含任何 DOM 节点**，只用可序列化的值。 */
export interface KeyContext {
  /** 批量整理模式进行中 */
  selectionActive: boolean
  /** 批量整理已勾选几条 */
  selectionCount: number
  /**
   * 有模态弹层开着：确认框 / 右键菜单 / 设置 / 回收站 / 快速记录浮层。
   * **待办抽屉不算** —— 它停在右侧，正文和列表仍看得见点得到，性质是侧栏。
   * （这条区分踩过坑：把待办抽屉当模态挡掉后，"一边看待办一边改正文"时
   * 方向键换条、回车进正文全部失灵，而那正是最需要它们的场景。）
   */
  modalOpen: boolean
  /** 待办抽屉开着。只对 Delete 生效，对方向键不生效 —— 见上面 modalOpen 的说明。 */
  todosOpen: boolean
  /** 当前有打开的便笺 */
  hasCurrent: boolean
  /** 焦点元素的标签名（`TEXTAREA` / `INPUT` / `DIV` …） */
  tag: string | null
  /** 焦点在可选中的富文本里 */
  isContentEditable: boolean
  /** 焦点在搜索框内 */
  inSearch: boolean
  /** 焦点在列表行内 */
  inList: boolean
  /** 列表当前的 id 顺序（导航以此为准，不从 DOM 刮） */
  ids: string[]
  /**
   * **焦点所在行**的便笺 id，不在列表里时为 null。
   *
   * 导航以它为准，而不是"当前打开的便笺"：搜索框里按 ↓ 的语义是
   * 「从搜索结果第一条开始往下翻」，如果拿当前打开的做基准，
   * 会从列表中间某条继续，用户按下 ↓ 却发现跳过了一堆。
   * （这个差异是抽纯函数时才暴露的：原实现用 `activeElement.dataset.id`。）
   */
  focusedId: string | null
  /** 当前打开的便笺 id */
  currentId: string | null
  /** 有可撤销的删除 */
  canUndo: boolean
}

export type HotkeyIntent =
  | { kind: 'exitSelection' }
  | { kind: 'bulkDelete' }
  | { kind: 'capture' }
  | { kind: 'focusSearch' }
  | { kind: 'new' }
  | { kind: 'flush' }
  | { kind: 'undo' }
  /** 选中某条；`reveal` 表示还要让列表把它滚进视野并聚焦 */
  | { kind: 'select'; id: string; reveal: boolean }
  /** 进正文。`id` 有值时先切到那条（搜索框里回车的语义） */
  | { kind: 'edit'; id?: string }
  | { kind: 'deleteCurrent' }
  | { kind: 'none' }

const NONE: HotkeyIntent = { kind: 'none' }

/** 输入类元素里一概不接管 —— 用户按键盘是要打字，不是要操作列表。 */
function typingInField(ctx: KeyContext): boolean {
  if (ctx.isContentEditable) return true
  if (ctx.tag === 'TEXTAREA') return true
  // INPUT 里只有搜索框放行（它是键盘流的入口），其余输入框一律让路
  return ctx.tag === 'INPUT' && !ctx.inSearch
}

/** 会接收文字输入的元素。Ctrl+Z 在这些元素里必须让给原生撤销栈。 */
function isEditableField(ctx: KeyContext): boolean {
  return ctx.isContentEditable || ctx.tag === 'TEXTAREA' || ctx.tag === 'INPUT'
}

export function resolveHotkey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  ctx: KeyContext,
): HotkeyIntent {
  const mod = e.ctrlKey || e.metaKey
  const key = e.key.toLowerCase()

  /* ===== 0. 模态弹层优先于一切 =====
   *
   * 确认框 / 右键菜单 / 设置 / 回收站 / 快速记录 / 批量删除确认 / 云恢复遮罩开着时，
   * 快捷键全部归弹层自己处理（Esc 取消、Tab 陷阱、按钮回车都在弹层内部），
   * 不能让 Ctrl+K/N/S、方向键或 Delete 穿透到被遮住的主界面。 */
  if (ctx.modalOpen) return NONE

  /* ===== 1. 批量整理是「模态」，优先于一切 =====
   *
   * 必须排在所有快捷键之前，尤其是 Delete：选择模式下按 Del 的意图是
   * 「删掉我勾的这几条」，而下面的 Del 处理的是「删掉当前打开的那一条」。
   * 不先拦下来，用户在整理时按一下 Del 会悄无声息地删掉一条他根本没勾的便笺。 */
  if (ctx.selectionActive) {
    if (e.key === 'Escape') return { kind: 'exitSelection' }
    if (e.key === 'Delete' && !mod && !e.altKey && !e.shiftKey) {
      return ctx.selectionCount > 0 ? { kind: 'bulkDelete' } : NONE
    }
    /* 方向键**不拦截**：整理时用户要一边勾选一边上下翻看。
     * 它继续走下面的导航分支去换"当前便笺"，但不改变已勾选的集合。 */
  }

  /* ===== 2. 带修饰键的命令 ===== */
  if (mod) {
    if (key === 'k') return { kind: 'capture' }
    if (key === 'f') return { kind: 'focusSearch' }
    if (key === 'n') return { kind: 'new' }
    // 肌肉记忆会按 Ctrl+S，接了它别让浏览器的保存对话框弹出来
    if (key === 's') return { kind: 'flush' }
    /* Ctrl+Z 只在「不在任何输入框里」时接管：INPUT / TEXTAREA / contenteditable
     * 都有自己的撤销栈，抢过来会把用户刚打的字撤成一次删除恢复，是数据事故。 */
    if (key === 'z' && ctx.canUndo && !isEditableField(ctx)) return { kind: 'undo' }
  }

  /* ===== 3. 列表键盘导航（无修饰键）=====
   *
   * 目标：不碰鼠标能走完「搜索 → 选中 → 改 → 落盘」。
   *
   * 三条边界，每条都对应一个真实的误触：
   *   1. 正文里按 ↑↓ 是移动光标 —— 绝不能接管，否则打字时跳条。
   *   2. 搜索框里按 ↓ 应当进入列表 —— 这正是键盘流的入口，所以 INPUT 只放行搜索框。
   *   3. 模态层开着时方向键属于那一层。待办抽屉不在此列（见 modalOpen 注释）。
   */
  if (!mod && !e.altKey && !e.shiftKey) {
    const arrow = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter'

    if (arrow) {
      if (typingInField(ctx)) return NONE
      // 模态层已在最前面统一拦掉；刻意不查 todosOpen：待办抽屉是侧栏不是模态层

      if (e.key === 'Enter') {
        // 既不在搜索框也不在列表里（比如焦点在侧栏按钮上）→ 不接管
        if (!ctx.inSearch && !ctx.inList) return NONE
        // 搜索框里回车 = 选中第一条并开始编辑，这是最常见的动作
        const first = ctx.inSearch && ctx.ids.length > 0 ? ctx.ids[0] : undefined
        return { kind: 'edit', id: first }
      }

      if (ctx.ids.length === 0) return NONE

      /* 顺序以 `ids`（state.notes）为准，不从 DOM 刮。
       *
       * 列表窗口化之后 DOM 里只有视口附近的行，按 DOM 顺序找「下一行」
       * 会在窗口边界处停住 —— 下面明明还有几百条，方向键却说「到底了」。
       * 数据顺序就是用户看到的顺序，而且与是否渲染无关。 */
      const step = e.key === 'ArrowDown' ? 1 : -1
      const cur = ctx.focusedId ? ctx.ids.indexOf(ctx.focusedId) : -1
      const next =
        cur === -1
          ? step === 1
            ? 0
            : ctx.ids.length - 1
          : Math.min(ctx.ids.length - 1, Math.max(0, cur + step))
      const id = ctx.ids[next]
      // 夹到边界后仍是同一条 → 说明已经到底/到顶，不该产生"重选自己"的意图
      if (!id || id === ctx.focusedId) return NONE
      return { kind: 'select', id, reveal: true }
    }

    /* ===== 4. Del 删除当前选中 =====
     *
     * 最容易错的不是删除本身，而是「什么情况下不该删」：
     *   1. 光标在正文/搜索框里 —— 用户按 Delete 是要删一个字，
     *      绝不能把整条便笺删了。这是数据丢失级事故。
     *   2. 待办抽屉开着 —— 模态弹层已在最前面拦掉，这里只剩侧栏性质的待办抽屉
     *      要单独挡，与方向键的处理刻意不同：删整条代价不可逆
     *      （虽有撤销条兜底），而待办抽屉开着时按 Delete 最多想删一个待办项。
     *      两个方向的代价不对称，宁可少接管。
     *   3. 没有选中任何便笺 —— 无事可做。
     *
     * 只在真正命中时返回非 none：否则会连带吃掉浏览器的默认行为。 */
    if (e.key === 'Delete') {
      /* 注意这里不能复用 typingInField：它对**搜索框**是放行的（方向键需要
       * 从搜索框进入列表），但 Delete 在搜索框里是"删掉搜索词"，
       * 与"删掉整条便笺"完全是两件事。所有 INPUT 一律拦。 */
      if (ctx.isContentEditable) return NONE
      if (ctx.tag === 'TEXTAREA' || ctx.tag === 'INPUT') return NONE
      if (ctx.todosOpen) return NONE
      if (!ctx.hasCurrent || !ctx.currentId) return NONE
      return { kind: 'deleteCurrent' }
    }
  }

  return NONE
}
