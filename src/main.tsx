import React, { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './index.css'

const el = document.getElementById('root')
if (!el) throw new Error('#root 缺失')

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
