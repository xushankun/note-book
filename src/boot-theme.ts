/**
 * 首帧主题。
 *
 * 真实主题要等 Rust 返回设置才知道（useStore 会写 data-theme）；在那之前先按
 * 系统偏好定一次，避免「浅色用户先看到一块深色、再刷成浅色」。
 *
 * 这段逻辑原来写在两个入口页的 head 里当内联脚本。收紧 CSP 时内联脚本会被
 * script-src self 拦掉（表现是白屏或主题永远不生效），所以搬成独立模块。
 * 时序上不吃亏：主窗与贴纸窗都是 visible:false、等 frontend_ready / sticker_ready
 * 才 show，模块脚本执行完时窗口还没显示。
 */

document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches
  ? 'dark'
  : 'light'

export {}
