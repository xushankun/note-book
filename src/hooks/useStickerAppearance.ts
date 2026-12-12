/** 贴纸窗的外观（主题 / 字号 / 字体）。
 *
 *  单独一个 hook 而不是塞进 useStickerWindow：那一份装的是「数据与写入语义」
 *  （只读态、勾待办、跨窗口同步），外观是另一件事，混在一起会让两边
 *  的单测都必须同时搭好另一半的环境。
 *
 *  ## 为什么贴纸窗需要自己管这个
 *
 *  主题一直由 `useStore` 写在**主窗**的 document 上。贴纸窗是独立 WebView2、
 *  独立 document，它的 `<html>` 上只有 `sticker.html` 里写死的
 *  `data-theme="dark"`。结果：深色用户看不出问题，浅色用户每贴一张
 *  就得到一块深色板子 —— 而这是「跟随主题」这个设置本该覆盖到的地方。
 */

import { listen } from '@tauri-apps/api/event'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import {
  EVENT_APPEARANCE_CHANGED,
  applyAppearance,
  resolveAppearance,
  prefersDarkNow,
} from '../lib/appearance'
import type { Appearance } from '../lib/appearance'
import type { FontFamily, FontSize, ThemeMode } from '../types'

/** 后端给的是裸字符串，这里是唯一把它收窄成前端联合类型的地方。
 *
 *  不收窄也能跑（CSS 只认字符串），但 `data-size` 会接受任意值 ——
 *  写错一个档位名时表现为「字号设置没反应」，而且完全没有报错。
 */
function asTheme(v: string | undefined): ThemeMode {
  return v === 'dark' || v === 'light' ? v : 'system'
}

function asFontSize(v: string | undefined): FontSize {
  return v === 'sm' || v === 'lg' ? v : 'md'
}

/**
 * 字体标识收敛。
 *
 * v0.6.0 移除了自导入字体，`FontFamily` 从"任意字符串"收窄成 5 个字面量。
 * 但**旧数据库里可能还留着 `custom:xxx`**（用户之前导入过字体，后来功能删了）：
 * 直接断言会得到一个已经不存在的字体名，浏览器静默回退 —— 表现为"设置里
 * 选的那个字体不见了"，而设置页的下拉根本显示不出这个值。
 * 所以这里把认不出的一律收敛成 `system`，让界面与行为一致。
 */
function asFontFamily(v: string | undefined): FontFamily {
  return v === 'yahei' || v === 'source' || v === 'kaiti' || v === 'dengxian'
    ? v
    : 'system'
}

/** 从命令返回的宽松 JSON 里取出外观。
 *
 *  后端返回的是 `serde_json::Value`，字段是 String —— 这里不做类型断言，
 *  而是显式挑选并给默认值：字段缺失时宁可退回一个可读的外观，
 *  也不要让整个贴纸窗因为一行错误的外观数据白屏。
 */
export function appearanceFrom(raw: {
  theme?: string
  fontSize?: string
  fontFamily?: string
} | null): Appearance {
  return resolveAppearance(
    {
      theme: asTheme(raw?.theme),
      fontSize: asFontSize(raw?.fontSize),
      fontFamily: asFontFamily(raw?.fontFamily),
    },
    prefersDarkNow(),
  )
}

/**
 * 贴上外观，并跟随主窗后续的改动。
 *
 * 返回「真实设置是否已到手」。`sticker.tsx` 用它来决定何时 `sticker_ready`：
 * 窗口建出来时是 `visible: false`，等外观和正文都就位再显示，用户就不会
 * 看到「先闪一下深色/系统字体再变成设置里的样子」。等不到也不会卡死 ——
 * 后端有 2.5 秒的强制显示兜底。
 */
export function useStickerAppearance(): boolean {
  const [settled, setSettled] = useState(false)

  useEffect(() => {
    let alive = true

    const apply = (a: Appearance) => {
      if (alive) applyAppearance(document.documentElement, a)
    }

    // 先按当前系统偏好立刻上一次色 —— 万一 IPC 慢，至少不是一块写死的深色，
    // 而且深色用户在加载期间也不会先白一帧。
    apply(appearanceFrom(null))

    void (async () => {
      try {
        apply(appearanceFrom(await api.stickerAppearance()))
      } catch {
        // 读不到就保持上面那个按系统偏好猜的外观。贴纸的核心职责是
        // 显示便笺内容，外观降级不该让它变成错误页。
      } finally {
        if (alive) setSettled(true)
      }
    })()

    // 主窗改了设置 → 跟着变。载荷只有三项，字段直接来自后端。
    const un = listen<{ theme?: string; fontSize?: string; fontFamily?: string }>(
      EVENT_APPEARANCE_CHANGED,
      (ev) => apply(appearanceFrom(ev.payload)),
    )

    return () => {
      alive = false
      void un.then((f) => f())
    }
  }, [])

  return settled
}
