/** 与 Rust 侧 model.rs 一一对应的类型定义。改字段名必须两边同步。 */

export type RemindState = 'none' | 'pending' | 'fired' | 'missed'
export type ColorKey = 'yellow' | 'blue' | 'green' | 'pink' | 'orange' | 'purple'
export type FontSize = 'sm' | 'md' | 'lg'
export type ThemeMode = 'system' | 'light' | 'dark'
/** 正文字体标识。
 *
 *  内置预设是固定几个字符串；用户自导入的字体用 `custom:<id>` 前缀，
 *  `<id>` 对应 `fonts/index.json` 里的条目。这样「预设」和「自导入」
 *  共用一个字段，settings 结构不用分叉。
 *
 *  写成模板字面量类型而不是裸 `string`：让 `'system'` 这类常量仍有
 *  字面量补全，同时允许任意 `custom:` 开头的值。
 */
export type FontFamily = 'system' | 'yahei' | 'source' | 'kaiti' | 'dengxian' | (string & {})

export interface Note {
  id: string
  title: string
  content: string
  color: ColorKey | null
  pinned: boolean
  remindAt: number | null
  remindState: RemindState
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface NoteSummary {
  id: string
  title: string
  color: ColorKey | null
  pinned: boolean
  remindAt: number | null
  remindState: RemindState
  updatedAt: number
  deletedAt: number | null
  snippet: string | null
  openTodos: number
}

export interface VersionItem {
  content: string
  createdAt: number
}

/** 一条桌面贴纸窗的记录。 */
export interface StickerRow {
  noteId: string
  title: string
  x: number | null
  y: number | null
  width: number
  height: number
  alwaysOnTop: boolean
  /** 便笺进了回收站时非空：窗口该关，但记录留着等恢复。 */
  deletedAt: number | null
}

/** 贴纸窗勾掉一行待办后的结果。 */
export interface StickerToggle {
  done: boolean
  content: string
}

export interface Settings {
  theme: ThemeMode
  fontSize: FontSize
  /** 界面与正文字体。老版本存下来的 settings 里没有这个字段，后端有 serde default 兜底 */
  fontFamily: FontFamily
  sidebarWidth: number
  closeToTrayHintShown: boolean
  /** 唤出窗口的全局快捷键，如 `Ctrl+Alt+N`；空串表示关闭 */
  globalShortcut: string
  /** 首启引导条是否已被关掉。false 时主窗顶部显示一次快捷键提示 */
  firstRunTipShown: boolean
  /** 本地使用统计开关（仅存本地、不含正文）。关掉后不再写入 */
  usageStatsEnabled: boolean
}

/** 本地使用统计的原始计数与推导指标（PRD M-06 / M-07） */
export interface UsageStats {
  firstUseDate: string | null
  searchCount: number
  searchFollowedOpenCount: number
  activeDays: string[]
  recordsCreated: number
}

export interface UsageSummary {
  stats: UsageStats
  /** M-06 找回成功率，0~1；样本为 0 时 null（不代表 0%） */
  recallRate: number | null
  /** M-07 周留存；数据不足以判断时 null */
  week2Retained: boolean | null
  activeDaysLast7: number
  since: string | null
}

export interface AppInfo {
  version: string
  dataDir: string
  dbPath: string
  noteCount: number
  trashCount: number
}

export interface BackupResult {
  path: string
  noteCount: number
  sizeBytes: number
  integrityOk: boolean
}

/** 自导入字体。与 Rust 的 `FontEntry` 一一对应。 */
export interface FontEntry {
  id: string
  /** 展示名，默认取文件名 */
  name: string
  /** 小写扩展名，不带点。决定 FontFace 的 format 参数 */
  ext: string
  size: number
  addedAt: number
}

/** 自动备份现状。与 Rust 的 `BackupStatus` 一一对应。 */
export interface BackupStatus {
  /** 备份目录（绝对路径） */
  dir: string
  /** 目录里的备份份数 */
  count: number
  /** 最新一份的绝对路径；一份都没有时为 null */
  latestPath: string | null
  latestName: string | null
  latestSize: number | null
  /** 文件修改时间（毫秒时间戳） */
  latestAt: number | null
}

export interface RestoreResult {
  noteCount: number
  /** 恢复前自动生成的备份路径，出事能退回 */
  autoBackup: string
  /** 备份文件里原本的条数 */
  sourceCount: number
}

/** 检查更新的结果。与 Rust 的 UpdateCheck 一一对应。 */
export interface UpdateCheck {
  /** 远端是否有比当前更新的版本 */
  available: boolean
  /** 本地版本 */
  current: string
  /** 远端最新版本（已去掉 v 前缀） */
  latest: string
  /** Release 正文，即更新日志；可能为空 */
  notes: string
  /** 安装包下载地址 */
  url: string
  /** 安装包字节数 */
  size: number
  /** 安装包 SHA256（可能为空：老版本 Release 没有 digest） */
  sha256: string | null
  /** 该版本是否已经在本地缓存 */
  downloaded: boolean
}

/** 已下载但尚未安装的更新。缓存常驻，随时可装。 */
export interface PendingUpdate {
  version: string
  /** 安装包绝对路径 */
  installer: string
  size: number
  sha256: string | null
  /** 下载时一并存下的更新日志，暂不更新也还能看到改了什么 */
  notes: string
  downloadedAt: number
}

/** 下载进度（事件 payload） */
export interface DownloadProgress {
  downloaded: number
  total: number
}

/** 单个文件导入成功后的信息（不含正文，正文已落库）。 */
export interface ImportedNote {
  name: string
  id: string
  title: string
  chars: number
}

/** 批量导入结果。`errors` 非空不代表整体失败。 */
export interface ImportReport {
  imported: ImportedNote[]
  errors: string[]
}

export const COLORS: ColorKey[] = ['yellow', 'blue', 'green', 'pink', 'orange', 'purple']

export const COLOR_LABEL: Record<ColorKey, string> = {
  yellow: '黄',
  blue: '蓝',
  green: '绿',
  pink: '粉',
  orange: '橙',
  purple: '紫',
}

/** 后端事件名。与 tray.rs 的常量保持一致。 */
export const EVENT_CAPTURE = 'tray://capture'

/** 托盘点了「退出应用」。前端落盘后再调 `exit_app` 真正退出。 */
export const EVENT_QUIT_REQUESTED = 'tray://quit-requested'

/** 下载进度事件。与 commands.rs 的 EVENT_UPDATE_PROGRESS 保持一致。 */
export const EVENT_UPDATE_PROGRESS = 'update://progress'

/**
 * 某条便笺的正文被改动（主窗保存、贴纸勾待办、改颜色）。
 *
 * 载荷 `{ noteId, source }`。`source` 是写入者的窗口 label ——
 * 各窗口必须比对自己是不是写入者，否则会把自己刚做的改动再刷一遍，
 * 光标和滚动位置都会跳。
 */
export const EVENT_NOTE_CHANGED = 'note://changed'

/** 主窗切换了「正在看哪条」。贴纸据此切换只读 / 可写。 */
export const EVENT_ACTIVE_CHANGED = 'note://active'

/**
 * 主窗被藏起来了（托盘、热键、点 × ）。
 *
 * 必须由后端发：**实测 WebView2 在 `hide()` 之后 `visibilityState` 仍是
 * `'visible'`，也不触发 `visibilitychange`**，前端自己没法知道。
 *
 * 「重新显示」没有对应的事件 —— 唤出路径太多（托盘、热键、单实例、
 * Alt+Tab、点任务栏图标），后端只能覆盖它自己处理的那几条。
 * 前端改用窗口焦点变化判断，那是所有路径的共同终点。
 */
export const EVENT_MAIN_HIDDEN = 'app://main-hidden'

/** 贴纸要求在主窗打开某条。由后端 `show_note_in_main` 定向发给主窗。 */
export const EVENT_OPEN_NOTE = 'app://open-note'
