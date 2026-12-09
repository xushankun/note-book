/** 贴纸窗 label 的编解码。
 *
 *  窗口 label 形如 `sticker-<noteId>`，贴纸页面靠它知道自己是哪条便笺。
 *  为什么用 label 而不是 URL 查询串：Tauri 的 `WebviewUrl::App` 带 query
 *  在自定义协议下的解析行为不够可靠（base 是相对路径），而 label 是
 *  建窗时我们自己给的，一定是准的，也不需要额外权限。
 *
 *  与 Rust 侧 `core::window_policy` 的两个函数一一对应，改一边要同步。
 */

export const STICKER_PREFIX = 'sticker-'

export function stickerLabel(noteId: string): string {
  return `${STICKER_PREFIX}${noteId}`
}

/** 从 label 反推便笺 id。不是贴纸窗返回 null。 */
export function noteIdFromLabel(label: string): string | null {
  if (!label.startsWith(STICKER_PREFIX)) return null
  const rest = label.slice(STICKER_PREFIX.length)
  // 空 id 是残缺 label，不能当成「id 为空的便笺」
  return rest.length > 0 ? rest : null
}
