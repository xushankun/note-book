/** 命令层：所有 invoke 调用集中在这里，参数名用 camelCase 对应 Rust 的 snake_case。 */

import { invoke } from '@tauri-apps/api/core'
import type {
  AppInfo,
  BackupResult,
  BackupStatus,
  ColorKey,
  FontEntry,
  ImportReport,
  Note,
  NoteSummary,
  PendingUpdate,
  RestoreResult,
  Settings,
  StickerRow,
  StickerToggle,
  UpdateCheck,
  UsageSummary,
  VersionItem,
} from '../types'

export const api = {
  // 便笺
  listNotes: (query = '', color: ColorKey | 'none' | null = null, includeTrash = false) =>
    invoke<NoteSummary[]>('list_notes', {
      query,
      color: color ?? undefined,
      includeTrash,
    }),

  getNote: (id: string) => invoke<Note | null>('get_note', { id }),

  saveNote: (id: string, content: string) => invoke<boolean>('save_note', { id, content }),

  /**
   * 新建便笺。
   *
   * `allowEmpty` 必须由调用方想清楚再传：
   *   - 「快速记录」浮层：false。空内容按 Enter 不能产生空便笺。
   *   - 「新建一条」/ Ctrl+N：true。用户要的就是一张白纸，得先有记录才能写。
   *
   * 默认 false，保持后端原有的严格校验；漏传时最坏结果是"新建被拒并提示"，
   * 而不是悄悄多出一堆空便笺。
   */
  createNote: (content: string, color: ColorKey | null = null, allowEmpty = false) =>
    invoke<Note>('create_note', { content, color, allowEmpty }),

  deleteNote: (id: string) => invoke<void>('delete_note', { id }),

  restoreNote: (id: string) => invoke<void>('restore_note', { id }),

  purgeNote: (id: string) => invoke<void>('purge_note', { id }),

  emptyTrash: () => invoke<number>('empty_trash'),

  listTrash: () => invoke<NoteSummary[]>('list_trash'),

  setColor: (id: string, color: ColorKey | null) =>
    invoke<void>('set_color', { id, color }),

  togglePin: (id: string) => invoke<boolean>('toggle_pin', { id }),

  /**
   * 拖动排序：传拖动结束后**当前列表从上到下**的完整 id 顺序。
   *
   * 不传「从哪挪到哪」是因为插入点算错会静默写错位置，
   * 而整段顺序就是用户眼睛看到的结果。
   */
  reorderNotes: (ids: string[]) => invoke<void>('reorder_notes', { ids }),

  /**
   * 清掉没写过一个字的空白草稿，返回清掉的条数（0 = 无事可做）。
   * `keep` 是当前正在编辑的那条，必须豁免。
   */
  dropEmptyDrafts: (keep: string | null) =>
    invoke<number>('drop_empty_drafts', { keep }),

  // 提醒
  setReminder: (id: string, at: number) => invoke<void>('set_reminder', { id, at }),

  clearReminder: (id: string) => invoke<void>('clear_reminder', { id }),

  dueReminders: (now: number) => invoke<Note[]>('due_reminders', { now }),

  markReminderFired: (id: string) => invoke<void>('mark_reminder_fired', { id }),

  markReminderMissed: (id: string) => invoke<void>('mark_reminder_missed', { id }),

  /** 提醒到点：让托盘图标闪几下（约 5 秒）。只负责闪，去重与通知在前端。 */
  blinkTray: () => invoke<void>('blink_tray'),

  // 历史
  listVersions: (id: string) => invoke<VersionItem[]>('list_versions', { id }),

  restoreVersion: (id: string, content: string) =>
    invoke<void>('restore_version', { id, content }),

  // 设置
  getSettings: () => invoke<Settings>('get_settings'),

  /** 返回警告文案（如自启写入失败）；设置本身一定已保存。 */
  updateSettings: (settings: Settings) =>
    invoke<string | null>('update_settings', { settings }),

  // 批量整理
  /** 批量移到回收站，返回实际移动条数。一个事务，要么全成要么不动 */
  deleteNotes: (ids: string[]) => invoke<number>('delete_notes', { ids }),
  /** 批量改色；传 null 表示清空颜色 */
  setColorMany: (ids: string[], color: ColorKey | null) =>
    invoke<number>('set_color_many', { ids, color }),

  // 本地使用统计（PRD NFR-11）
  /** 上报一次使用事件。开关在后端再判一次，关掉后不写入 */
  recordUsage: (event: 'search' | 'searchFollowedOpen' | 'recordCreated') =>
    invoke<void>('record_usage', { event }),
  usageStats: () => invoke<UsageSummary>('usage_stats'),
  clearUsage: () => invoke<void>('clear_usage'),

  // 数据
  exportAll: (path: string) => invoke<number>('export_all', { path }),

  /** 单条便笺存成纯文本（UTF-8 with BOM，CRLF）。不带 front matter。 */
  exportNoteTxt: (id: string, path: string) => invoke<void>('export_note_txt', { id, path }),

  /**
   * 从拖放进来的文件批量导入。一个文件建一条便笺。
   *
   * 部分失败不会整体失败：`errors` 里是被跳过的文件及原因，
   * `imported` 里的已经落库了。调用方两个都要看。
   */
  importFiles: (paths: string[]) => invoke<ImportReport>('import_files', { paths }),

  backupDatabase: (path: string) => invoke<BackupResult>('backup_database', { path }),

  /** 自动备份现状（最近一份在哪、多大、什么时候）。只读，不触发备份。 */
  backupStatus: () => invoke<BackupStatus>('backup_status'),

  restoreBackup: (path: string) => invoke<RestoreResult>('restore_backup', { path }),

  checkpointWal: () => invoke<void>('checkpoint_wal'),

  revealDataDir: () => invoke<void>('reveal_data_dir'),

  // ---------- 自导入字体 ----------

  listFonts: () => invoke<FontEntry[]>('list_fonts'),

  importFont: (path: string) => invoke<FontEntry>('import_font', { path }),

  /**
   * 读字体字节，供 `new FontFace()` 注册。
   *
   * Tauri 的二进制通道会把 `Vec<u8>` 还原成 `ArrayBuffer`（不是 number[]），
   * 所以这里直接标成 ArrayBuffer —— 交给 FontFace 正好不用转换。
   */
  readFont: (id: string) => invoke<ArrayBuffer>('read_font', { id }),

  removeFont: (id: string) => invoke<void>('remove_font', { id }),

  appInfo: () => invoke<AppInfo>('app_info'),

  frontendReady: () => invoke<boolean>('frontend_ready'),

  // ---------- 应用更新 ----------

  /** 查远程 Release。联网请求，失败会抛错（调用方要给出可操作提示）。 */
  checkUpdate: () => invoke<UpdateCheck>('check_update'),

  /** 读磁盘上已下载的更新。null = 没有缓存。 */
  pendingUpdate: () => invoke<PendingUpdate | null>('pending_update'),

  /**
   * 下载更新。进度通过 `update://progress` 事件推送，不在这里返回。
   * notes 会被一并存进缓存，供「暂不更新」之后再次查看。
   */
  downloadUpdate: (u: { version: string; url: string; size: number; sha256: string | null; notes: string }) =>
    invoke<PendingUpdate>('download_update', u),

  /** 启动安装器。返回后应立即退出进程，否则安装器覆盖不了 exe。 */
  installUpdate: () => invoke<void>('install_update'),

  /**
   * 安装器进程还活着吗。退出前探一次，用来识别「被安全软件拦下」。
   *
   * - `true`  还在跑 → 正常，可以退出让位
   * - `false` 已经退了 → 没装上，不要退出（否则程序凭空消失）
   * - `null`  没启动过 / 无从判断 → 按原逻辑退出
   */
  installerAlive: () => invoke<boolean | null>('installer_alive'),

  /**
   * 真正退出进程。调用前必须先 `flush()` —— 这条命令只负责退，
   * 不会替你落盘（托盘「退出应用」走的就是这条路）。
   */
  exitApp: () => invoke<void>('exit_app'),

  /** 丢掉已下载的更新（连同安装包）。 */
  discardUpdate: () => invoke<void>('discard_update'),

  /** 退出进程。与关窗不同：关窗只是收进托盘，进程还在。 */
  quitForUpdate: () => invoke<void>('quit_for_update'),

  // ---------- 桌面贴纸窗 ----------

  /** 已贴在桌面上的便笺。 */
  listStickers: () => invoke<StickerRow[]>('list_stickers'),

  /** 把一条便笺贴到桌面。已贴着则只是提到前面。 */
  openSticker: (noteId: string) => invoke<void>('open_sticker', { noteId }),

  /** 撕掉一个贴纸（连记录一起删）。 */
  closeSticker: (noteId: string) => invoke<void>('close_sticker', { noteId }),

  closeAllStickers: () => invoke<void>('close_all_stickers'),

  /** 贴纸窗自己上报位置与尺寸（拖动结束后）。 */
  saveStickerGeometry: (noteId: string, x: number, y: number, width: number, height: number) =>
    invoke<void>('save_sticker_geometry', { noteId, x, y, width, height }),

  setStickerPinned: (noteId: string, onTop: boolean) =>
    invoke<void>('set_sticker_pinned', { noteId, onTop }),

  /** 贴纸页面就绪：这时才显示窗口（防白屏）。 */
  stickerReady: (noteId: string) => invoke<void>('sticker_ready', { noteId }),

  /** 这条便笺此刻能不能写（主窗正在看它时为 false）。 */
  stickerCanWrite: (noteId: string) => invoke<boolean>('sticker_can_write', { noteId }),

  /** 把主窗藏起来（关到托盘）。
   *
   *  **不要用 `getCurrentWindow().hide()` 代替。** 隐藏后 WebView2 不会触发
   *  visibilitychange（实测），只有后端知道主窗不在屏幕上了；
   * 绕过这条命令，贴纸就永远等不到「可以写了」的通知。 */
  hideMainWindow: () => invoke<void>('hide_main_window'),

  /** 贴纸窗启动时读外部观（主题 / 字号 / 字体标识）。
   *
   *  单独一个命令而不是 getSettings：贴纸窗只要这三项，
   *  拿到整份 Settings 会让它对着不该关心的字段写代码。 */
  stickerAppearance: () =>
    invoke<{ theme: string; fontSize: string; fontFamily: string }>('sticker_appearance'),

  /**
   * 告诉后端「主窗正在看哪条」。切走时传 null。
   *
   * 只影响内存里的 `active_note`，不落库。贴纸据此判断自己该不该只读。
   */
  setActiveNote: (noteId: string | null) => invoke<void>('set_active_note', { noteId }),

  /**
   * 贴纸窗勾掉一行待办。
   *
   * 传行号 + 该行正文两个定位条件：行号可能因为主窗编辑而漂移，
   * 后端两者对不上时会按文字回退，都对不上才报错。
   */
  toggleStickerTodo: (noteId: string, lineIndex: number, lineText: string) =>
    invoke<StickerToggle>('toggle_sticker_todo', { noteId, lineIndex, lineText }),

  /** 贴纸窗「在主窗打开这条」：抬起主窗并切过去。 */
  showNoteInMain: (noteId: string) => invoke<void>('show_note_in_main', { noteId }),
}
