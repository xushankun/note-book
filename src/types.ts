/** 与 Rust 侧 model.rs 一一对应的类型定义。改字段名必须两边同步。 */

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
export type FontFamily = 'system' | 'yahei' | 'source' | 'kaiti' | 'dengxian'

export interface Note {
  id: string
  title: string
  content: string
  color: ColorKey | null
  pinned: boolean
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface NoteSummary {
  id: string
  title: string
  color: ColorKey | null
  pinned: boolean
  updatedAt: number
  deletedAt: number | null
  snippet: string | null
  openTodos: number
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

/**
 * 后端请求把主窗收进托盘（托盘左键 / 全局热键）。
 *
 * 不直接由 Rust 隐藏：前端必须先确认自动保存队列已落盘，失败时保持窗口可见并提示，
 * 所以后端只发意图事件，真正 hide 统一走 App 的 closeToTray()。
 */
export const EVENT_HIDE_REQUESTED = 'app://hide-requested'

/** 贴纸要求在主窗打开某条。由后端 `show_note_in_main` 定向发给主窗。 */
export const EVENT_OPEN_NOTE = 'app://open-note'

/** ---------- GitHub 登录与同步 ---------- */

export interface GithubUser {
  login: string
  id: number
  name: string | null
}

export interface RepoRef {
  owner: string
  name: string
  defaultBranch: string
}

export interface DeviceLogin {
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

/** 正在等待浏览器授权的设备码（后端内存里保存，重开设置页可恢复等待界面）。 */
export interface PendingLogin {
  userCode: string
  verificationUri: string
  /** UTC 毫秒时间戳 */
  expiresAt: number
}

export interface SyncStatus {
  configured: boolean
  clientIdFromConfig: boolean
  loggedIn: boolean
  user: GithubUser | null
  repo: RepoRef | null
  auto: boolean
  syncing: boolean
  lastSyncAt: number | null
  lastResult: 'ok' | 'error' | null
  lastError: string | null
  lastMessage: string | null
  pending: PendingLogin | null
  noteCount: number
}

export interface SyncResult {
  pulled: number
  pushed: boolean
  totalNotes: number
  commit: string | null
  message: string
}

/** 一次同步完成后广播给窗口的事件载荷。 */
export interface SyncDone {
  pulled: number
  pushed: boolean
  settingsChanged: boolean
  message: string
  /** 被同步彻底删除（墓碑/清除）的本地便笺 id；当前便笺命中时要处理脏草稿。 */
  removedIds?: string[]
  /**
   * 云恢复也会广播 sync://done，但带 source:'restore'。
   * App 必须忽略它、只走 SyncSection 的 onRestoreRefresh，否则恢复会刷新两次，
   * 两次异步刷新还可能互相覆盖当前便笺。
   */
  source?: 'restore'
}

/** 同步完成事件（主窗据此刷新列表/设置/当前便笺）。 */
export const EVENT_SYNC_DONE = 'sync://done'

/** 同步状态变化（含失败、绑定仓库），设置页据此刷新。 */
export const EVENT_SYNC_STATUS = 'sync://status'

/** GitHub 后台设备流登录的终态事件。 */
export type GithubLoginEvent =
  | { status: 'authorized'; user: GithubUser }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'error'; message: string }

export const EVENT_GITHUB_LOGIN = 'github://login'

/** 一次涉及 notes-book/notes.json 的历史提交（从云端恢复用）。 */
export interface SnapshotInfo {
  sha: string
  shortSha: string
  message: string
  dateMs: number
}

/** 从云端历史版本恢复的结果。 */
export interface RestoreSnapshotResult {
  /** 恢复前本地数据的自动备份路径 */
  backupPath: string
  noteCount: number
  commit: string | null
  message: string
}
