/** 命令层契约测试。
 *
 *  这层代码全是 `invoke('cmd', { ... })` 的薄封装，看着没什么可测的 ——
 *  但它承载的是一份**跨语言契约**：字符串命令名要和 Rust 的
 *  `#[tauri::command] fn` 对得上，参数键要和 Rust 的形参名对得上
 *  （Tauri 自己把 camelCase 转 snake_case）。两边任何一头打错，
 *  症状都是运行时的 `not found` 或参数为 null，而且**只有恰好走到那条路径
 *  才会暴露**——e2e 能守住常用的几条，其余得等到用户点下去。
 *
 *  所以这里不做「调用后返回什么」的测试（返回什么由后端决定），
 *  只钉死两件事：
 *    1. 每个方法发出的**命令名**精确等于约定的字符串；
 *    2. 交给后端的**参数键**精确等于约定的名字，不多不少。
 *
 *  最后一条用例是防腐的：新增方法却忘了在这里补断言，会直接失败。
 *  否则这份契约会随时间悄悄失效，又变回「测了但没测全」。
 */

import { describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { api } from './api'
import type { Settings } from '../types'

/** 每个方法期望发出的（命令名, 参数）。`null` 表示不传第二个参数。 */
type Case = {
  name: keyof typeof api
  args: unknown[]
  cmd: string
  params: Record<string, unknown> | null
}

const settings = { fontSize: 'normal' } as unknown as Settings

const cases: Case[] = [
  // ---------- 便笺 ----------
  // listNotes 的三个参数都有默认值，空参调用是「不带筛选」的最常见形态
  { name: 'listNotes', args: [], cmd: 'list_notes', params: { query: '', color: undefined, includeTrash: false } },
  { name: 'listNotes', args: ['买菜', 'red', true], cmd: 'list_notes', params: { query: '买菜', color: 'red', includeTrash: true } },
  { name: 'getNote', args: ['n1'], cmd: 'get_note', params: { id: 'n1' } },
  { name: 'saveNote', args: ['n1', '正文'], cmd: 'save_note', params: { id: 'n1', content: '正文' } },
  // allowEmpty 默认 false —— 漏传时必须保持后端严格校验，不能被悄悄改成 true
  { name: 'createNote', args: ['内容'], cmd: 'create_note', params: { content: '内容', color: null, allowEmpty: false } },
  { name: 'createNote', args: ['', 'blue', true], cmd: 'create_note', params: { content: '', color: 'blue', allowEmpty: true } },
  { name: 'deleteNote', args: ['n1'], cmd: 'delete_note', params: { id: 'n1' } },
  { name: 'restoreNote', args: ['n1'], cmd: 'restore_note', params: { id: 'n1' } },
  { name: 'purgeNote', args: ['n1'], cmd: 'purge_note', params: { id: 'n1' } },
  { name: 'emptyTrash', args: [], cmd: 'empty_trash', params: null },
  { name: 'listTrash', args: [], cmd: 'list_trash', params: null },
  // color 传 null 是「清除颜色」，不是「不改」—— 两者语义不同，必须原样送过去
  { name: 'setColor', args: ['n1', null], cmd: 'set_color', params: { id: 'n1', color: null } },
  { name: 'togglePin', args: ['n1'], cmd: 'toggle_pin', params: { id: 'n1' } },
  { name: 'reorderNotes', args: [['a', 'b', 'c']], cmd: 'reorder_notes', params: { ids: ['a', 'b', 'c'] } },
  { name: 'dropEmptyDrafts', args: [null], cmd: 'drop_empty_drafts', params: { keep: null } },
  { name: 'dropEmptyDrafts', args: ['n1'], cmd: 'drop_empty_drafts', params: { keep: 'n1' } },

  // ---------- 提醒 ----------
  { name: 'setReminder', args: ['n1', 1700000000000], cmd: 'set_reminder', params: { id: 'n1', at: 1700000000000 } },
  { name: 'clearReminder', args: ['n1'], cmd: 'clear_reminder', params: { id: 'n1' } },
  { name: 'dueReminders', args: [1700000000000], cmd: 'due_reminders', params: { now: 1700000000000 } },
  { name: 'markReminderFired', args: ['n1'], cmd: 'mark_reminder_fired', params: { id: 'n1' } },
  { name: 'markReminderMissed', args: ['n1'], cmd: 'mark_reminder_missed', params: { id: 'n1' } },
  { name: 'blinkTray', args: [], cmd: 'blink_tray', params: null },

  // ---------- 历史 ----------
  { name: 'listVersions', args: ['n1'], cmd: 'list_versions', params: { id: 'n1' } },
  { name: 'restoreVersion', args: ['n1', '旧正文'], cmd: 'restore_version', params: { id: 'n1', content: '旧正文' } },

  // ---------- 设置 ----------
  { name: 'getSettings', args: [], cmd: 'get_settings', params: null },
  { name: 'updateSettings', args: [settings], cmd: 'update_settings', params: { settings } },

  // ---------- 批量整理 ----------
  // 参数名是 ids/color：后端签名 delete_notes(ids) / set_color_many(ids, color)，
  // 拼错不会被 TS 拦（invoke 的 params 是 any），只会在运行时"删不掉"。
  { name: 'deleteNotes', args: [['n1', 'n2']], cmd: 'delete_notes', params: { ids: ['n1', 'n2'] } },
  { name: 'setColorMany', args: [['n1'], 'blue'], cmd: 'set_color_many', params: { ids: ['n1'], color: 'blue' } },
  { name: 'setColorMany', args: [['n1'], null], cmd: 'set_color_many', params: { ids: ['n1'], color: null } },

  // ---------- 本地使用统计 ----------
  { name: 'recordUsage', args: ['search'], cmd: 'record_usage', params: { event: 'search' } },
  { name: 'recordUsage', args: ['searchFollowedOpen'], cmd: 'record_usage', params: { event: 'searchFollowedOpen' } },
  { name: 'recordUsage', args: ['recordCreated'], cmd: 'record_usage', params: { event: 'recordCreated' } },
  { name: 'usageStats', args: [], cmd: 'usage_stats', params: null },
  { name: 'clearUsage', args: [], cmd: 'clear_usage', params: null },

  // ---------- 数据 ----------
  { name: 'exportAll', args: ['D:/out'], cmd: 'export_all', params: { path: 'D:/out' } },
  { name: 'exportNoteTxt', args: ['n1', 'D:/out/a.txt'], cmd: 'export_note_txt', params: { id: 'n1', path: 'D:/out/a.txt' } },
  { name: 'importFiles', args: [['a.txt', 'b.md']], cmd: 'import_files', params: { paths: ['a.txt', 'b.md'] } },
  { name: 'backupDatabase', args: ['D:/out/x.nbbackup'], cmd: 'backup_database', params: { path: 'D:/out/x.nbbackup' } },
  { name: 'backupStatus', args: [], cmd: 'backup_status', params: null },
  { name: 'restoreBackup', args: ['D:/out/x.nbbackup'], cmd: 'restore_backup', params: { path: 'D:/out/x.nbbackup' } },
  { name: 'checkpointWal', args: [], cmd: 'checkpoint_wal', params: null },
  { name: 'revealDataDir', args: [], cmd: 'reveal_data_dir', params: null },
  { name: 'appInfo', args: [], cmd: 'app_info', params: null },
  { name: 'frontendReady', args: [], cmd: 'frontend_ready', params: null },

  // ---------- 自导入字体 ----------
  { name: 'listFonts', args: [], cmd: 'list_fonts', params: null },
  {
    name: 'importFont',
    args: ['D:/dl/思源黑体.otf'],
    cmd: 'import_font',
    params: { path: 'D:/dl/思源黑体.otf' },
  },
  { name: 'readFont', args: ['f1700000000000'], cmd: 'read_font', params: { id: 'f1700000000000' } },
  { name: 'removeFont', args: ['f1700000000000'], cmd: 'remove_font', params: { id: 'f1700000000000' } },

  // ---------- 应用更新 ----------
  { name: 'checkUpdate', args: [], cmd: 'check_update', params: null },
  { name: 'pendingUpdate', args: [], cmd: 'pending_update', params: null },
  // 注意：downloadUpdate 是把对象**展开**成参数传的（`invoke(cmd, u)`），
  // 不是 `{ u }`。包一层会让后端收不到字段，这条用例专门守住。
  {
    name: 'downloadUpdate',
    args: [{ version: '0.2.0', url: 'https://x/a.exe', size: 1024, sha256: 'ab', notes: '修复' }],
    cmd: 'download_update',
    params: { version: '0.2.0', url: 'https://x/a.exe', size: 1024, sha256: 'ab', notes: '修复' },
  },
  { name: 'installUpdate', args: [], cmd: 'install_update', params: null },
  { name: 'installerAlive', args: [], cmd: 'installer_alive', params: null },
  { name: 'exitApp', args: [], cmd: 'exit_app', params: null },
  { name: 'discardUpdate', args: [], cmd: 'discard_update', params: null },
  { name: 'quitForUpdate', args: [], cmd: 'quit_for_update', params: null },

  // ---------- 桌面贴纸窗 ----------
  { name: 'listStickers', args: [], cmd: 'list_stickers', params: null },
  { name: 'openSticker', args: ['n1'], cmd: 'open_sticker', params: { noteId: 'n1' } },
  { name: 'closeSticker', args: ['n1'], cmd: 'close_sticker', params: { noteId: 'n1' } },
  { name: 'closeAllStickers', args: [], cmd: 'close_all_stickers', params: null },
  {
    name: 'saveStickerGeometry',
    args: ['n1', 100, 200, 260, 300],
    cmd: 'save_sticker_geometry',
    params: { noteId: 'n1', x: 100, y: 200, width: 260, height: 300 },
  },
  {
    name: 'setStickerPinned',
    args: ['n1', false],
    cmd: 'set_sticker_pinned',
    params: { noteId: 'n1', onTop: false },
  },
  { name: 'stickerReady', args: ['n1'], cmd: 'sticker_ready', params: { noteId: 'n1' } },
  { name: 'stickerCanWrite', args: ['n1'], cmd: 'sticker_can_write', params: { noteId: 'n1' } },
  { name: 'stickerAppearance', args: [], cmd: 'sticker_appearance', params: null },
  { name: 'hideMainWindow', args: [], cmd: 'hide_main_window', params: null },
  // 传 null 是「主窗切走了」，必须原样发出去而不是省略键 ——
  // 省略键后端会收到 None，虽然结果一样，但契约要显式
  { name: 'setActiveNote', args: ['n1'], cmd: 'set_active_note', params: { noteId: 'n1' } },
  { name: 'setActiveNote', args: [null], cmd: 'set_active_note', params: { noteId: null } },
  {
    name: 'toggleStickerTodo',
    args: ['n1', 3, '买牛奶'],
    cmd: 'toggle_sticker_todo',
    params: { noteId: 'n1', lineIndex: 3, lineText: '买牛奶' },
  },
  { name: 'showNoteInMain', args: ['n1'], cmd: 'show_note_in_main', params: { noteId: 'n1' } },
]

describe('api 命令契约', () => {
  it.each(cases)('$name → $cmd', async (c) => {
    invoke.mockClear()
    await (api[c.name] as (...a: unknown[]) => Promise<unknown>)(...c.args)

    expect(invoke).toHaveBeenCalledTimes(1)
    const call = invoke.mock.calls[0] as unknown[]
    expect(call[0]).toBe(c.cmd)

    if (c.params === null) {
      // 零参命令不能多传一个 undefined，否则 Tauri 会当成有载荷
      expect(call).toHaveLength(1)
    } else {
      expect(call[1]).toEqual(c.params)
      // 键必须精确对上：多了会被后端忽略、少了会收到 null，两种都是静默错误
      expect(Object.keys(call[1] as object).sort()).toEqual(Object.keys(c.params).sort())
    }
  })

  it('每个 api 方法都必须在上面有断言（新增方法忘了补就会红）', () => {
    const covered = new Set(cases.map((c) => c.name as string))
    const all = Object.keys(api)
    const missing = all.filter((k) => !covered.has(k))
    expect(missing).toEqual([])
  })
})
