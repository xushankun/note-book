/**
 * 首启引导条。
 *
 * **它要解决的问题**：产品的核心价值是「按一下快捷键，在任何地方记一句」
 * （PRD S-01、红线 1「从想记到能打字不超过 1 次操作」）。但首启时用户看到的
 * 是一个已经装了 6 条示例便笺的列表 —— 示例演示了「便笺能记什么」，
 * 却没有一句告诉用户「怎么最快地记」。
 *
 * 结果就是：用户在应用内点「+」新建，一路用得很顺，**永远不知道有全局快捷键**，
 * 于是这个产品退化成「又一个记事本」—— 它区别于记事本的那部分价值完全没被触达。
 *
 * **为什么放在侧栏顶部而不是弹窗**：
 *   - 弹窗与「零摩擦」的定位冲突，且会被习惯性关掉（PRD 红线 5：不改设置也能用完）；
 *   - 侧栏顶部正是「+」按钮所在的位置，提示放在它下面才解释了「+ 与快捷键的区别」；
 *   - 不遮输入框、不抢焦点，不打断任何操作。
 *
 * **为什么是一次性的**：只出现到用户关掉为止，关掉后写进 settings 永不再现。
 * 长期挂着的提示会变成视觉噪声，用户会学会无视它 —— 那时它连一次性的效果都没有。
 */
import { IconBolt, IconX } from './icons'

interface Props {
  /** 用户实际设置的全局快捷键；空串表示用户主动关闭了它 */
  shortcut: string
  onDismiss: () => void
}

export function FirstRunTip({ shortcut, onDismiss }: Props) {
  // 快捷键可能被用户改过，甚至被清空。写死 Ctrl+Alt+N 会在那两种情况下
  // 给出**错误指引** —— 用户照着按没反应，比不提示更糟。
  const hasShortcut = shortcut.trim().length > 0

  return (
    <div className="first-run-tip" role="note">
      <div className="fr-body">
        <div className="fr-row">
          <IconBolt size={13} />
          <span className="fr-key">{hasShortcut ? shortcut : '未设置'}</span>
          <span className="fr-text">{hasShortcut ? '随手记一句' : '全局快捷键已关闭'}</span>
        </div>
        {/* 「+」与快捷键的区别是这里第二个必须说清的点：
            两者都能新建，但一个要把窗口叫到前面，另一个不用。
            不说清的话，用户会以为它们是同一件事。 */}
        <div className="fr-sub">
          {hasShortcut ? '「+」是开新的一条，不会跳到前台' : '可在「设置 → 全局快捷键」重新开启'}
        </div>
      </div>
      <button className="icon-btn xs fr-close" onClick={onDismiss} title="知道了，不再提示">
        <IconX size={12} />
      </button>
    </div>
  )
}
