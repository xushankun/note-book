/** 内联图标。不引图标库：原型仅需十余个，手写更小且完全可控。 */

interface P {
  size?: number
  sw?: number
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
})

export const IconSearch = ({ size = 13, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-3.6-3.6" />
  </svg>
)

export const IconX = ({ size = 13, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)

export const IconPin = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 17v5" />
    <path d="M9 10.8V4h6v6.8l2.4 3.2H6.6L9 10.8z" />
  </svg>
)

export const IconPinOff = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 17v5" />
    <path d="M9 10.8V4h6v6.8l2.4 3.2H6.6L9 10.8z" />
    <path d="M3 3l18 18" />
  </svg>
)

export const IconBell = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 8a6 6 0 10-12 0c0 5-2 6-2 6h16s-2-1-2-6" />
    <path d="M10.3 19a2 2 0 003.4 0" />
  </svg>
)

export const IconClock = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 1.8" />
  </svg>
)

export const IconTrash = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 7h16M9 7V5.2A1.2 1.2 0 0110.2 4h3.6A1.2 1.2 0 0115 5.2V7" />
    <path d="M6.4 7l.8 12.1A1.9 1.9 0 009.1 21h5.8a1.9 1.9 0 001.9-1.9L17.6 7" />
    <path d="M10 11v6M14 11v6" />
  </svg>
)

export const IconHistory = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 12a8.5 8.5 0 108.5-8.5A8.5 8.5 0 005.3 6.8" />
    <path d="M3.5 3.5v3.6h3.6" />
    <path d="M12 7.5V12l3.2 2" />
  </svg>
)

export const IconSettings = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <circle cx="12" cy="12" r="3.1" />
    <path d="M19.4 15a1.6 1.6 0 00.3 1.8l.1.1a1.9 1.9 0 11-2.7 2.7l-.1-.1a1.6 1.6 0 00-1.8-.3 1.6 1.6 0 00-1 1.5V21a1.9 1.9 0 11-3.8 0v-.1a1.6 1.6 0 00-1-1.5 1.6 1.6 0 00-1.8.3l-.1.1A1.9 1.9 0 113.8 17l.1-.1a1.6 1.6 0 00.3-1.8 1.6 1.6 0 00-1.5-1H2.6a1.9 1.9 0 110-3.8h.1a1.6 1.6 0 001.5-1 1.6 1.6 0 00-.3-1.8L3.8 7A1.9 1.9 0 116.5 4.3l.1.1a1.6 1.6 0 001.8.3H8.5a1.6 1.6 0 001-1.5V2.9a1.9 1.9 0 013.8 0v.1a1.6 1.6 0 001 1.5 1.6 1.6 0 001.8-.3l.1-.1A1.9 1.9 0 1120.2 7l-.1.1a1.6 1.6 0 00-.3 1.8v.1a1.6 1.6 0 001.5 1h.1a1.9 1.9 0 110 3.8h-.1a1.6 1.6 0 00-1.5 1z" />
  </svg>
)

export const IconDownload = ({ size = 14, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 3.5v11" />
    <path d="M7.5 10.5L12 15l4.5-4.5" />
    <path d="M4 17v2.2A1.8 1.8 0 005.8 21h12.4A1.8 1.8 0 0020 19.2V17" />
  </svg>
)

export const IconPlus = ({ size = 14, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M12 5v14M5 12h14" />
  </svg>
)

export const IconCheck = ({ size = 9, sw = 3.4 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4.5 12.5L9.5 17.5L19.5 6.5" />
  </svg>
)

export const IconChevronDown = ({ size = 14, sw = 2 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M6 9l6 6 6-6" />
  </svg>
)

export const IconMinimize = ({ size = 10, sw = 1.3 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M4 12h16" />
  </svg>
)

export const IconMaximize = ({ size = 10, sw = 1.3 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <rect x="5" y="5" width="14" height="14" rx="1.5" />
  </svg>
)

export const IconRestoreDown = ({ size = 10, sw = 1.3 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <rect x="4" y="8" width="12" height="12" rx="1.5" />
    <path d="M8 8V5.5A1.5 1.5 0 019.5 4H18a1.5 1.5 0 011.5 1.5V14a1.5 1.5 0 01-1.5 1.5h-2.5" />
  </svg>
)

export const IconClose = ({ size = 10, sw = 1.3 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)

export const IconInbox = ({ size = 26, sw = 1.4 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 12.6l2.6-7.3A2 2 0 018 4h8a2 2 0 011.9 1.3l2.6 7.3" />
    <path d="M3.5 12.6h4.2l1.2 2.4h6.2l1.2-2.4h4.2v5.6a2 2 0 01-2 2H5.5a2 2 0 01-2-2v-5.6z" />
  </svg>
)

export const IconBolt = ({ size = 13, sw = 1.9 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M13 2.5L4.6 13.2h6l-1.6 8.3 8.4-10.7h-6l1.6-8.3z" />
  </svg>
)

export const IconFolder = ({ size = 13, sw = 1.8 }: P) => (
  <svg {...base(size)} strokeWidth={sw}>
    <path d="M3.5 7.2a1.7 1.7 0 011.7-1.7h3.4l2 2.2h7.2a1.7 1.7 0 011.7 1.7v8.9a1.7 1.7 0 01-1.7 1.7H5.2a1.7 1.7 0 01-1.7-1.7V7.2z" />
  </svg>
)
