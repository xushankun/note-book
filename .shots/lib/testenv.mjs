/**
 * 测试数据目录与环境：所有端到端脚本共用。
 *
 * 为什么需要这个文件：e2e 与备份测试启动前都要「清空数据目录，从干净状态开始」。
 * 原来的实现直接删 `%LOCALAPPDATA%\NotesBook` —— 那是真实用户的便笺目录。
 * README 又写着可以直接 `node .shots/e2e.mjs`，等于提供了一个一键删数据的命令。
 *
 * 现在改成：测试进程通过 `NOTESBOOK_DATA_DIR` 指向仓库内的临时目录，
 * 应用侧 `db::data_dir()` 认这个变量（见 src-tauri/src/core/db.rs）。
 * 于是「清空」删的只是测试自己的残留，碰不到真实数据。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const ROOT = path.resolve(__dirname, '../..')

/** 测试专用数据目录，落在仓库内，已在 .gitignore 里忽略 */
export const TEST_DATA_DIR = path.join(ROOT, '.shots', '.tmp', 'data')

/** 端到端产物（截图、临时备份）根目录 */
export const TEST_TMP_DIR = path.join(ROOT, '.shots', '.tmp')

/**
 * 启动被应用前的兜底检查。
 *
 * 正常情况下 TEST_DATA_DIR 在仓库内，不可能等于真实数据目录。
 * 但如果有人手动改了环境变量、或把仓库放在 %LOCALAPPDATA%\NotesBook 下面，
 * 这里必须拦住 —— 删数据是不可逆的，宁可测试不跑。
 */
export function assertSafeDataDir(dir = TEST_DATA_DIR) {
  const real = path.resolve(process.env.LOCALAPPDATA || '', 'NotesBook')
  const target = path.resolve(dir)

  if (target === real) {
    throw new Error(
      `拒绝运行：测试数据目录指向真实数据目录 ${real}\n` +
        '请检查 NOTESBOOK_DATA_DIR 是否被外部环境变量覆盖。',
    )
  }
  // 反过来也要拦：真实目录在测试目录内部时，删测试目录会连带删掉它
  if (real.startsWith(target + path.sep)) {
    throw new Error(`拒绝运行：真实数据目录 ${real} 位于测试目录 ${target} 内部`)
  }
  return target
}

/**
 * 清空并重建测试数据目录。
 * 只允许作用于 assertSafeDataDir 认可的路径。
 */
export function resetTestDataDir() {
  const dir = assertSafeDataDir()
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 给子进程用的环境变量：注入数据目录覆盖。
 * 被启动的 exe 会把它当作自己的数据根目录。
 */
export function childEnv(extra = {}) {
  return {
    ...process.env,
    NOTESBOOK_DATA_DIR: assertSafeDataDir(),
    ...extra,
  }
}

/** 应用实际使用的数据库路径（测试目录下） */
export const TEST_DB = path.join(TEST_DATA_DIR, 'notes.db')