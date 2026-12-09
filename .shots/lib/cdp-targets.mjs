/**
 * CDP target 选择。
 *
 * 为什么需要单独一个模块：多窗口之后，`/json/list` 会同时列出主窗和每个
 * 贴纸窗。原来的写法是
 *
 *     const page = list.find((t) => t.type === 'page')
 *
 * 它拿的是**列表里的第一个**，而顺序由浏览器给，不保证稳定。
 * 多窗口之后这条会在「有时连到主窗、有时连到贴纸窗」之间随机漂移 ——
 * 表现为断言莫名其妙地红，重跑又绿，是最难查的那种失败。
 *
 * 所以这里把「我要连哪个窗口」显式化，调用方必须说明意图。
 *
 * 判据不用 `index.html`：Tauri 生产构建下主窗 URL 是 `http://tauri.localhost/`，
 * 路径里根本没有 index.html。反过来判断更稳 —— **不含 sticker 的那个就是主窗**。
 */

/** 贴纸页的相对路径，构建产物里与 index.html 同级。 */
export const STICKER_PAGE = 'sticker.html'

/** 从 target 列表里挑主窗（不含 sticker 的那个 page）。 */
export function pickMainTarget(list) {
  const pages = (list || []).filter((t) => t.type === 'page')
  return pages.find((t) => !(t.url || '').includes(STICKER_PAGE)) || null
}

/**
 * 从 target 列表里挑贴纸窗。
 * 传了 noteId 就要求 URL 的查询串里也带它 —— 多个贴纸窗同时存在时，
 * 「第一个贴纸窗」不是任何调用方想要的东西。
 */
export function pickStickerTarget(list, noteId) {
  const pages = (list || []).filter(
    (t) => t.type === 'page' && (t.url || '').includes(STICKER_PAGE),
  )
  if (!noteId) return pages[0] || null
  return pages.find((t) => (t.url || '').includes(`note=${noteId}`)) || null
}

/** 当前有几个贴纸窗（用来断言「点 × 之后真的少一个」）。 */
export function countStickerTargets(list) {
  return (list || []).filter(
    (t) => t.type === 'page' && (t.url || '').includes(STICKER_PAGE),
  ).length
}
