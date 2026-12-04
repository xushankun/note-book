/** 与 Rust 侧 model.rs 一一对应的类型定义。改字段名必须两边同步。 */

export type RemindState = 'none' | 'pending' | 'fired' | 'missed'
export type ColorKey = 'yellow' | 'blue' | 'green' | 'pink' | 'orange' | 'purple'
export type FontSize = 'sm' | 'md' | 'lg'
export type ThemeMode = 'system' | 'light' | 'dark'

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

export interface Settings {
  theme: ThemeMode
  fontSize: FontSize
  sidebarWidth: number
  autostart: boolean
  closeToTrayHintShown: boolean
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
