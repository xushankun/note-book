/**
 * 生成 Tauri 所需图标，零依赖（自己写 PNG 编码 + ICO 封装）。
 * 图形：圆角便签纸，右上角折角，中间三条横线。
 * 之所以手写而不引 sharp/canvas：项目要「零额外依赖」，且图形极简。
 */

import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, '..', 'src-tauri', 'icons')
mkdirSync(out, { recursive: true })

/* ---------- 简单光栅器（4x 超采样抗锯齿） ---------- */

const SS = 4 // supersample

function hexToRgb(h) {
  const s = h.replace('#', '')
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}

/** 判断点是否在圆角矩形内 */
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false
  const cx = Math.min(Math.max(x, x0 + r), x1 - r)
  const cy = Math.min(Math.max(y, y0 + r), y1 - r)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= r * r
}

/** 判断点是否在多边形内（射线法） */
function inPoly(x, y, pts) {
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]
    const [xj, yj] = pts[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/** 画一个尺寸的图标，返回 RGBA Buffer */
function render(size) {
  const W = size * SS
  const buf = new Float32Array(W * W * 4) // 预乘前的累积

  const paper = hexToRgb('#F2C14E')
  const paperDark = hexToRgb('#D9A21F')
  const ink = hexToRgb('#4A3A12')
  const fold = hexToRgb('#FFF4D6')

  // 留白从 14% 收到 5%。
  //
  // 原来 14% 的边距意味着整张图只有 72%×72% 是实心图形，Windows 任务栏
  // 在 16px 下把图标缩到那 11px 里，视觉上比旁边原生图标小一圈。
  // 系统图标的通行做法是「图形铺满到接近画布边缘」，只留出防止圆角被裁的余量。
  const pad = W * 0.05
  const x0 = pad
  const y0 = pad
  const x1 = W - pad
  const y1 = W - pad
  const r = W * 0.16
  const foldSize = W * 0.28
  // 线宽下限按 4x 采样空间给到 4px，即下采样后约 1 个物理像素。
  // 低于这个值时抗锯齿会把整条线摊成一片半透明灰，16px 下直接看不见。
  const lineH = Math.max(4, W * 0.045)

  for (let py = 0; py < W; py++) {
    for (let px = 0; px < W; px++) {
      const i = (py * W + px) * 4

      // 纸张主体：右上角切掉一个三角，形成折角
      const cornerTri = [
        [x1 - foldSize, y0],
        [x1, y0],
        [x1, y0 + foldSize],
      ]
      const inPaper = inRoundRect(px, py, x0, y0, x1, y1, r) && !inPoly(px, py, cornerTri)
      if (!inPaper) continue

      // 底色：从上到下轻微渐变，避免纯色发闷
      const t = (py - y0) / (y1 - y0)
      let col = [
        paper[0] + (paperDark[0] - paper[0]) * t * 0.55,
        paper[1] + (paperDark[1] - paper[1]) * t * 0.55,
        paper[2] + (paperDark[2] - paper[2]) * t * 0.55,
      ]

      // 折角：一个亮色三角
      const foldTri = [
        [x1 - foldSize, y0],
        [x1 - foldSize, y0 + foldSize],
        [x1, y0 + foldSize],
      ]
      if (inPoly(px, py, foldTri)) col = fold

      // 横线。
      //
      // 16/24px 下只画两行：三条线在这个尺寸下每条只剩 1px 左右，
      // 间距又只有 2px，抗锯齿一糊就成了一块灰斑，反而比少画一条更脏。
      // 这也是系统小图标的通行取舍 —— 小尺寸画简化版，不是等比缩小。
      const small = size <= 24
      const rows = small ? 2 : 3
      const ly0 = small ? y0 + (y1 - y0) * 0.36 : y0 + (y1 - y0) * 0.4
      const gap = small ? (y1 - y0) * 0.28 : (y1 - y0) * 0.17
      for (let k = 0; k < rows; k++) {
        const ly = ly0 + k * gap
        const lx0 = x0 + (x1 - x0) * 0.18
        const lx1 = x1 - (x1 - x0) * (k === rows - 1 ? 0.4 : 0.18)
        if (py >= ly && py <= ly + lineH && px >= lx0 && px <= lx1) {
          // 折角区域不画线，保持干净
          if (!inPoly(px, py, foldTri)) col = ink
        }
      }

      buf[i] = col[0]
      buf[i + 1] = col[1]
      buf[i + 2] = col[2]
      buf[i + 3] = 255
    }
  }

  // 下采样：SS×SS 盒式平均，得到抗锯齿
  const outBuf = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r0 = 0
      let g0 = 0
      let b0 = 0
      let a0 = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const si = ((y * SS + sy) * W + (x * SS + sx)) * 4
          const a = buf[si + 3]
          r0 += buf[si] * a
          g0 += buf[si + 1] * a
          b0 += buf[si + 2] * a
          a0 += a
        }
      }
      const oi = (y * size + x) * 4
      if (a0 === 0) {
        outBuf[oi] = 0
        outBuf[oi + 1] = 0
        outBuf[oi + 2] = 0
        outBuf[oi + 3] = 0
      } else {
        outBuf[oi] = Math.round(r0 / a0)
        outBuf[oi + 1] = Math.round(g0 / a0)
        outBuf[oi + 2] = Math.round(b0 / a0)
        outBuf[oi + 3] = Math.round(a0 / (SS * SS))
      }
    }
  }
  return outBuf
}

/* ---------- PNG 编码 ---------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crcBuf])
}

function encodePng(rgba, size) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  // 每行前面加 filter byte 0
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }

  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ---------- ICO 封装 ---------- */

function encodeIco(pngs) {
  // pngs: [{ size, data }]，全部用 PNG 压缩格式（Vista+ 支持）
  const count = pngs.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(count, 4)

  const entries = Buffer.alloc(16 * count)
  let offset = 6 + 16 * count
  pngs.forEach((p, i) => {
    const b = i * 16
    entries[b] = p.size >= 256 ? 0 : p.size
    entries[b + 1] = p.size >= 256 ? 0 : p.size
    entries[b + 2] = 0
    entries[b + 3] = 0
    entries.writeUInt16LE(1, b + 4)
    entries.writeUInt16LE(32, b + 6)
    entries.writeUInt32LE(p.data.length, b + 8)
    entries.writeUInt32LE(offset, b + 12)
    offset += p.data.length
  })

  return Buffer.concat([header, entries, ...pngs.map((p) => p.data)])
}

/* ---------- 输出 ---------- */

const sizes = [
  [32, '32x32.png'],
  [128, '128x128.png'],
  [256, '128x128@2x.png'],
  [512, 'icon.png'],
  [30, 'Square30x30Logo.png'],
  [44, 'Square44x44Logo.png'],
  [71, 'Square71x71Logo.png'],
  [89, 'Square89x89Logo.png'],
  [107, 'Square107x107Logo.png'],
  [142, 'Square142x142Logo.png'],
  [150, 'Square150x150Logo.png'],
  [284, 'Square284x284Logo.png'],
  [310, 'Square310x310Logo.png'],
]

const cache = new Map()
const getPng = (s) => {
  if (!cache.has(s)) cache.set(s, encodePng(render(s), s))
  return cache.get(s)
}

for (const [s, name] of sizes) {
  writeFileSync(join(out, name), getPng(s))
}

// ICO 内嵌多尺寸，任务栏/资源管理器/Alt-Tab 各自取最合适的
writeFileSync(
  join(out, 'icon.ico'),
  encodeIco([16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, data: getPng(s) }))),
)

console.log(`已生成 ${sizes.length + 1} 个图标 → ${out}`)
