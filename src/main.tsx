import React, { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { perfMark } from './lib/perf'
import './index.css'

const el = document.getElementById('root')
if (!el) throw new Error('#root 缺失')

// 依赖（含 CSS）已加载完、首次渲染之前。
// `ready` 与它相减 = 「从脚本就绪到界面可输入」的耗时。
perfMark('boot')

createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 开发期提示：不要在 WebView 里打开右键菜单
if (import.meta.env.PROD) {
  window.addEventListener('contextmenu', (e) => e.preventDefault())
}

void React
