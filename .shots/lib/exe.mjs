/**
 * 被测程序路径。
 *
 * 三个断言脚本（e2e / probe-sticker / verify-v032）原来都把路径写死成
 * `src-tauri/target/debug/notes-book.exe`，于是「验 release 版」只能靠人眼看 ——
 * 而这恰好是 release 才能暴露的问题（资源路径、权限清单、白屏）最容易漏的地方。
 *
 * 现在统一从这里取，优先级：--exe <path> > NOTESBOOK_E2E_EXE > 默认 debug 产物。
 *
 * 注意：能只桥 CDP 的前提是该 exe 带 `--remote-debugging-port`，也就是用
 * `.shots/tauri.e2e.conf.json` 构建出来的产物（debug 或 release 都可以）。
 * 正式发布包**没有**调试端口，也不应该有 —— 那一层只能人工验。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from './testenv.mjs'

export const DEFAULT_EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')

function fromArgv() {
  const i = process.argv.indexOf('--exe')
  return i > -1 ? process.argv[i + 1] : null
}

/** 解析出真实存在的被测程序；找不到就报一条能照着做的错。 */
export function resolveExe(def = DEFAULT_EXE) {
  const raw = process.env.NOTESBOOK_E2E_EXE || fromArgv() || def
  const p = path.resolve(ROOT, raw)
  if (!fs.existsSync(p)) {
    throw new Error(
      `找不到被测程序：${p}\n` +
        `用 --exe <path> 或环境变量 NOTESBOOK_E2E_EXE 指定；默认是 ${def}\n` +
        '提示：release 版要先用 .shots/tauri.e2e.conf.json 构建（否则没有调试端口，连不上 CDP）。',
    )
  }
  return p
}
