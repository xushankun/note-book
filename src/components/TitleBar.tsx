/** 自绘标题栏。PRD 决策：decorations:false，自己画窗口按钮。
 *  拖拽区用 data-tauri-drag-region，按钮区必须 no-drag。
 */

import { useEffect, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api } from '../lib/api'
import {
  IconClose,
  IconMaximize,
  IconMinimize,
  IconRestoreDown,
} from './icons'

interface Props {
  /**
   * 关闭到托盘。由 App 注入统一实现（先落盘再隐藏）；不传时退回仅隐藏，
   * 保持标题栏可独立渲染（fatal 页与测试都依赖这个入口）。
   */
  onClose?: () => void | Promise<void>
}

export function TitleBar({ onClose }: Props = {}) {
  const [maxed, setMaxed] = useState(false)
  const win = getCurrentWindow()

  useEffect(() => {
    let alive = true
    const sync = async () => {
      try {
        const m = await win.isMaximized()
        if (alive) setMaxed(m)
      } catch {
        /* 开发期非 Tauri 环境下忽略 */
      }
    }
    void sync()
    const un = win.onResized(() => void sync())
    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [win])

  return (
    <div className="titlebar" data-tauri-drag-region>
      {/* 窗口标识：图标 + 名称。
          图标是内联 SVG 矢量，不是引 src-tauri/icons 里的 PNG ——
          那套 PNG 是给任务栏/安装包用的位图资产（不同尺寸各自手绘，
          16/24px 下刻意少画一条横线），在这里当 <img> 用既拿不到
          正确的尺寸版本，缩小后边缘也会发虚。

          几何与配色按 generate-icons.mjs 换算：画布 24×24、留白 5%（1.2）、
          圆角 16%（3.84）、折角 28%（6.72）、线高 4.5%。改脚本要同步这里。

          渐变终点是 #E4B034 而不是脚本里的 paperDark #D9A21F：
          脚本走的是 paper + 0.55*(paperDark - paper)，只插值到 55%，
          算下来正好 #E4B034。直接写 paperDark 会比任务栏那个更沉。 */}
      <span className="tb-brand" data-tauri-drag-region>
        <svg
          className="tb-logo"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <linearGradient id="tb-logo-paper" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#F2C14E" />
              <stop offset="1" stopColor="#E4B034" />
            </linearGradient>
            {/* 纸张剪影：圆角矩形，右上角沿 (16.08,1.2)→(22.8,7.92) 斜切掉一角。
                必须真的用 clipPath 裁 —— 底下是满幅渐变矩形，
                不裁就看不出「缺了一角」。 */}
            <clipPath id="tb-logo-clip">
              <path d="M5.04 1.2h11.04L22.8 7.92v11.04a3.84 3.84 0 0 1-3.84 3.84H5.04a3.84 3.84 0 0 1-3.84-3.84V5.04a3.84 3.84 0 0 1 3.84-3.84z" />
            </clipPath>
          </defs>
          <g clipPath="url(#tb-logo-clip)">
            <rect x="1.2" y="1.2" width="21.6" height="21.6" fill="url(#tb-logo-paper)" />
            {/* 折角：缺口**下方**那个三角，斜边与缺口严丝合缝。
                方向极易写反 —— 写成缺口上方那块（顶点落在 (22.8,1.2) 那半），
                整块会落在剪影之外被裁光，表现为「折角凭空消失、右上露背景」。
                三个顶点写成显式 L（不用 V/H 隐式坐标），
                视觉核对要靠它算重心，隐式坐标取不出三个点。

                视觉核对里有一条专门守这个：
                折角重心是否落在剪影内。上一版就是漏了这条才发出去的。 */}
            <path d="M16.08 1.2L16.08 7.92L22.8 7.92Z" fill="#FFF4D6" />
            {/* 只画两条横线，与脚本在 ≤24px 时的取舍一致：
                三条线在 16px 下每条不足 1px，抗锯齿一糊就成灰斑。
                x 与 y 都按脚本算：起 0.36、间距 0.28、末行缩到 0.4 处。

                线高是唯一一处**故意**偏离脚本的量：脚本给 4.5%（即 1.08），
                但它自己还有一条 4px@4x 的下限（等价 1.0），
                两者都按「24px 画布上落满 1 物理像素」定的。
                标题栏把同一个图形画到 16px，1.08 只剩 0.72px，
                正好落进脚本注释里警告的「摊成一片半透明灰」。
                所以这里提到 1.4（约 5.8%），在 16px 下约 0.93px。 */}
            <rect x="5.088" y="8.976" width="13.824" height="1.4" rx="0.7" fill="#4A3A12" />
            <rect x="5.088" y="15.024" width="9.072" height="1.4" rx="0.7" fill="#4A3A12" />
          </g>
        </svg>
        <span className="tb-name">便笺</span>
      </span>
      <span className="tb-spacer" data-tauri-drag-region />
      <div className="win-controls">
        <button className="win-btn" title="最小化" onClick={() => void win.minimize()}>
          <IconMinimize />
        </button>
        <button
          className="win-btn"
          title={maxed ? '向下还原' : '最大化'}
          onClick={() => void win.toggleMaximize()}
        >
          {maxed ? <IconRestoreDown /> : <IconMaximize />}
        </button>
        <button
          className="win-btn close"
          title="关闭到托盘"
          // App 注入的 onClose 会先 flush 再 hide；没有注入时退回后端命令。
          // 无论哪条都必须走 hide_main_window：直接 win.hide() 会让贴纸永远停在只读态。
          onClick={() => {
            if (onClose) void onClose()
            else void api.hideMainWindow()
          }}
        >
          <IconClose />
        </button>
      </div>
    </div>
  )
}
