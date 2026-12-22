/** 命令层：所有 invoke 调用集中在这里，参数名用 camelCase 对应 Rust 的 snake_case。 */

import { invoke } from '@tauri-apps/api/core'
import type {
  AppInfo,
  BackupResult,
  ColorKey,
  DeviceLogin,
  ImportReport,
  Note,
  NoteSummary,
  PendingUpdate,
  RepoRef,
  RestoreResult,
  RestoreSnapshotResult,
  Settings,
  SnapshotInfo,
  StickerRow,
  StickerToggle,
  SyncResult,
  SyncStatus,
  UpdateCheck,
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

  /* 历史版本：界面在 v0.6.0 移除，后端整条链路在 v0.7.1 一并删除
   * （`list_versions` / `restore_version` / push / prune 与分层档位常量）。
   *
   * `versions` 表与存量数据仍在库里 —— 删表要重建 SQLite 结构，为一个已死
   * 功能动用户数据不值得。需要找旧内容时，用任意 SQLite 客户端直接读
   * `SELECT content, created_at FROM versions WHERE note_id = ?` 即可，
   * 不必由应用背一条永远不会被点到的命令。 */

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

  restoreBackup: (path: string) => invoke<RestoreResult>('restore_backup', { path }),


  /* `checkpoint_wal` 没有前端封装：v0.6.1 起 WAL 归零改成自动的 ——
   * 关窗到托盘与退出前各做一次 TRUNCATE（见 tray::hide_main_window 的注释）。
   * 命令本身保留，纯为排障时手工调用。 */
  revealDataDir: () => invoke<void>('reveal_data_dir'),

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

  // ---------- GitHub 登录与同步 ----------

  /** 开始设备流登录：返回一次性码，后端同时会尝试打开浏览器。 */
  githubLoginStart: () => invoke<DeviceLogin>('github_login_start'),

  /** 重新复制设备码并在默认浏览器打开 GitHub 设备页。 */
  githubOpenLoginPage: () => invoke<void>('github_open_login_page'),

  githubLoginCancel: () => invoke<void>('github_login_cancel'),

  /** 登录态、绑定仓库、上次同步结果。 */
  githubStatus: () => invoke<SyncStatus>('github_status'),

  githubLogout: () => invoke<void>('github_logout'),

  /** 保存用户填写的 OAuth App client_id（传 null 清空）。 */
  syncSetClientId: (clientId: string | null) => invoke<void>('sync_set_client_id', { clientId }),

  syncListRepos: () => invoke<RepoRef[]>('sync_list_repos'),

  /** 新建私有仓库并直接绑定。 */
  syncCreateRepo: (name: string) => invoke<RepoRef>('sync_create_repo', { name }),

  /** 绑定已有私有仓库（后端会核对 private）。 */
  syncBindRepo: (owner: string, name: string) =>
    invoke<RepoRef>('sync_bind_repo', { owner, name }),

  syncSetAuto: (on: boolean) => invoke<void>('sync_set_auto', { on }),

  /** 手动立即同步。调用前先 flushPending()。 */
  syncNow: () => invoke<SyncResult>('sync_now'),

  /** 自动同步入口：未开启/未绑定/未到间隔时返回 null。 */
  syncMaybe: () => invoke<SyncResult | null>('sync_maybe'),

  /** 列出 notes-book/notes.json 的最近历史提交（从云端恢复用）。 */
  syncListSnapshots: () => invoke<SnapshotInfo[]>('sync_list_snapshots'),

  /** 用选中的历史版本覆盖本地并推回云端（调用前前端已 flushPending）。 */
  syncRestoreSnapshot: (sha: string) =>
    invoke<RestoreSnapshotResult>('sync_restore_snapshot', { sha }),
}
