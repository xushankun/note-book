/** 内联图标。不引图标库：数量少，手写更小且完全可控。
 *
 *  尺寸阶梯（不是随手写的数字）：
 *    XS = 11  待办勾选（放在 13px 方框里，必须小于框）
 *    SM = 15  列表行内、搜索框、次级按钮
 *    MD = 17  26px 图标按钮（工具栏、侧栏头部）
 *    LG = 24  空状态插画
 *    WIN = 15 窗口控制按钮（最小化/最大化/关闭）
 *
 *  为什么默认值比早期版本大：
 *    图标设计在 24×24 栅格上，但路径内容只占中间约 60%（例如搜索圆 r=7，
 *    直径 14 / 24 ≈ 58%）。渲染成 13~14px 时肉眼能看到的只有 8px 左右，
 *    放在 26px 按钮里留白过多、显得空。17px 才是 24px 图标的常规缩放比例。
 *
 *  描边：strokeWidth 定义在 24 栅格上，实际视觉宽度 = sw × size / 24。
 *    14px 配 sw=2 只有 1.17px，发虚；17px 配 1.8 得到 1.28px，更实但不糊。
 *
 *  窗口按钮为什么单独一档（WIN = 15）：
 *    原来是 11px 配 sw=1.6，渲染出来 0.73px —— 比一个物理像素还细。
 *    抗锯齿把这一像素摊成两三个半透明像素，结果是线条发灰、整体显小发虚。
 *    Windows 自己的标题栏按钮是 10px 图标 + 1px 实线，看起来比原来那个"实"。
 *    改成 15px 配 sw=1.25（渲染 0.78px，但笔画长度增加 36%，视觉重量足够），
 *    既跟 34px 的标题栏成比例，也不至于比系统按钮更抢眼。
 */

interface P {
  size?: number
  sw?: number
}

/** 统一档位，避免各处再写散数字。
 *
 *  **同排图标的铁律**：凡是并排出现在同一行按钮组里的图标，必须用同一档。
 *  侧栏头部的「+ / 闪电 / 齿轮」三个按钮就踩过这条：加号传的是 sm(15)，
 *  另外两个是 md(17)，2px 的差在 28px 按钮里非常明显 —— 加号看着"小一号"，
 *  像是没画满。现在三个都用 md。
 */
export const ICON = {
  xs: 11,
  sm: 15,
  md: 17,
  lg: 24,
  /** 窗口控制按钮专用。见文件头「窗口按钮为什么单独一档」 */
  win: 15,
} as const

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
})

export const IconSearch = ({ size = ICON.sm, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-3.6-3.6" />
  </svg>
)

export const IconX = ({ size = ICON.sm, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)

export const IconPin = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 17v5" />
    <path d="M9 10.8V4h6v6.8l2.4 3.2H6.6L9 10.8z" />
  </svg>
)

export const IconPinOff = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 17v5" />
    <path d="M9 10.8V4h6v6.8l2.4 3.2H6.6L9 10.8z" />
    <path d="M3 3l18 18" />
  </svg>
)

export const IconBell = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 8a6 6 0 10-12 0c0 5-2 6-2 6h16s-2-1-2-6" />
    <path d="M10.3 19a2 2 0 003.4 0" />
  </svg>
)

export const IconClock = ({ size = ICON.sm, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 1.8" />
  </svg>
)

export const IconTrash = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 7h16M9 7V5.2A1.2 1.2 0 0110.2 4h3.6A1.2 1.2 0 0115 5.2V7" />
    <path d="M6.4 7l.8 12.1A1.9 1.9 0 009.1 21h5.8a1.9 1.9 0 001.9-1.9L17.6 7" />
    <path d="M10 11v6M14 11v6" />
  </svg>
)

export const IconHistory = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 12a8.5 8.5 0 108.5-8.5A8.5 8.5 0 005.3 6.8" />
    <path d="M3.5 3.5v3.6h3.6" />
    <path d="M12 7.5V12l3.2 2" />
  </svg>
)

/** 拖放导入用的「文件落进托盘」图标。只在遮罩里出现，默认给 lg。 */
export const IconImport = ({ size = ICON.lg, sw = 1.6 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 15v3.2A1.8 1.8 0 005.8 20h12.4A1.8 1.8 0 0020 18.2V15" />
    <path d="M12 3.5v10" />
    <path d="M8 9.5l4 4 4-4" />
  </svg>
)

export const IconSettings = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="12" cy="12" r="3.1" />
    <path d="M19.4 15a1.6 1.6 0 00.3 1.8l.1.1a1.9 1.9 0 11-2.7 2.7l-.1-.1a1.6 1.6 0 00-1.8-.3 1.6 1.6 0 00-1 1.5V21a1.9 1.9 0 11-3.8 0v-.1a1.6 1.6 0 00-1-1.5 1.6 1.6 0 00-1.8.3l-.1.1A1.9 1.9 0 113.8 17l.1-.1a1.6 1.6 0 00.3-1.8 1.6 1.6 0 00-1.5-1H2.6a1.9 1.9 0 110-3.8h.1a1.6 1.6 0 001.5-1 1.6 1.6 0 00-.3-1.8L3.8 7A1.9 1.9 0 116.5 4.3l.1.1a1.6 1.6 0 001.8.3H8.5a1.6 1.6 0 001-1.5V2.9a1.9 1.9 0 013.8 0v.1a1.6 1.6 0 001 1.5 1.6 1.6 0 001.8-.3l.1-.1A1.9 1.9 0 1120.2 7l-.1.1a1.6 1.6 0 00-.3 1.8v.1a1.6 1.6 0 001.5 1h.1a1.9 1.9 0 110 3.8h-.1a1.6 1.6 0 00-1.5 1z" />
  </svg>
)

export const IconDownload = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 3.5v11" />
    <path d="M7.5 10.5L12 15l4.5-4.5" />
    <path d="M4 17v2.2A1.8 1.8 0 005.8 21h12.4A1.8 1.8 0 0020 19.2V17" />
  </svg>
)

/* 加号默认用 md：它主要出现在侧栏头部的图标按钮组里，
   必须和同排的闪电、齿轮同尺寸。搜索框内那个清除按钮会显式传 sm。 */
export const IconPlus = ({ size = ICON.md, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 5v14M5 12h14" />
  </svg>
)

export const IconCheck = ({ size = ICON.xs, sw = 3 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4.5 12.5L9.5 17.5L19.5 6.5" />
  </svg>
)

/** 圆形感叹号。用来挂「不那么重要的提示」—— 文案进气泡，界面只留一个符号。 */
export const IconInfo = ({ size = ICON.sm, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11.2v5.3" />
    <circle cx="12" cy="7.9" r="0.9" fill="currentColor" stroke="none" />
  </svg>
)

export const IconChevronDown = ({ size = ICON.sm, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M6 9l6 6 6-6" />
  </svg>
)

/** 待办清单。三行方框 + 横线，和正文里的 `- [ ]` 是同一个隐喻。 */
export const IconTodoList = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 6.5l1.4 1.4L8 5.4" />
    <path d="M11 7h9" />
    <path d="M4 12.5l1.4 1.4L8 11.4" />
    <path d="M11 13h9" />
    <path d="M4.6 18h1.6" />
    <path d="M11 18.6h9" />
  </svg>
)

/* 窗口控制：Win11 原生约 10~11px，但描边比 1.3 更实，
 * 否则在深色标题栏上会显得虚。 */
export const IconMinimize = ({ size = ICON.win, sw = 1.25 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 12h16" />
  </svg>
)

export const IconMaximize = ({ size = ICON.win, sw = 1.25 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <rect x="5" y="5" width="14" height="14" rx="1.5" />
  </svg>
)

export const IconRestoreDown = ({ size = ICON.win, sw = 1.25 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <rect x="4" y="8" width="12" height="12" rx="1.5" />
    <path d="M8 8V5.5A1.5 1.5 0 019.5 4H18a1.5 1.5 0 011.5 1.5V14a1.5 1.5 0 01-1.5 1.5h-2.5" />
  </svg>
)

export const IconClose = ({ size = ICON.win, sw = 1.25 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)

export const IconInbox = ({ size = ICON.lg, sw = 1.5 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 12.6l2.6-7.3A2 2 0 018 4h8a2 2 0 011.9 1.3l2.6 7.3" />
    <path d="M3.5 12.6h4.2l1.2 2.4h6.2l1.2-2.4h4.2v5.6a2 2 0 01-2 2H5.5a2 2 0 01-2-2v-5.6z" />
  </svg>
)

export const IconBolt = ({ size = ICON.md, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M13 2.5L4.6 13.2h6l-1.6 8.3 8.4-10.7h-6l1.6-8.3z" />
  </svg>
)

export const IconFolder = ({ size = ICON.sm, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 7.2a1.7 1.7 0 011.7-1.7h3.4l2 2.2h7.2a1.7 1.7 0 011.7 1.7v8.9a1.7 1.7 0 01-1.7 1.7H5.2a1.7 1.7 0 01-1.7-1.7V7.2z" />
  </svg>
)

/** 两个重叠方框：待办行的「复制这一条」。 */
export const IconCopy = ({ size = ICON.sm, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.2" />
    <path d="M15.5 5.6a2 2 0 00-2-1.6H6a2 2 0 00-2 2v7.5a2 2 0 001.6 2" />
  </svg>
)

/** 方框 + 内指箭头：待办行的「跳到正文这一行」。
 *
 *  第一版画的是「方框 + 向下箭头 + 底横线」，14px 下被看成一个带缺口的
 *  方块 —— 横线和箭尾糊在一起，完全读不出"定位"的意思。
 *  改成下面这个：**方框只留三个角**（右下开口），箭头从开口指向框内。
 *  "指向里面"这个动作在 14px 下仍然成立，而破口让形状不再像个方块。
 */
export const IconLocate = ({ size = ICON.sm, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    {/* 三个角：左上、右上、左下。右下留空给箭头 */}
    <path d="M9 4H6a2 2 0 0 0-2 2v12h9" />
    <path d="M15 4h3a2 2 0 0 1 2 2v12h-3.5" />
    {/* 箭头：斜向左上，指向"原文所在的地方" */}
    <path d="M14.5 13.5l-3.6-3.6M10.9 14.1v-4.2h4.2" />
  </svg>
)
