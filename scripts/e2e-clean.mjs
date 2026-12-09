#!/usr/bin/env node
/**
 * 清掉仓库里的测试实例（`src-tauri/target/debug/notes-book.exe`）。
 *
 * 只按**可执行文件路径**判定，绝不按进程名。原因：
 * `taskkill /F /IM notes-book.exe` 会把用户正在用的正式版
 * （`%LOCALAPPDATA%\便笺\notes-book.exe`）一起杀掉，未保存的正文直接丢。
 *
 * 用法：
 *   npm run e2e:clean
 */

import { prepareTestApp, listAppProcesses, TEST_EXE } from '../.shots/lib/testenv.mjs'

const all = listAppProcesses()
const killed = prepareTestApp()

if (killed) {
  console.log(`已清理 ${killed} 个测试实例`)
  for (const p of all) console.log(`  PID ${p.pid}  ${p.exe}`)
} else {
  console.log('没有需要清理的测试实例')
  console.log(`  测试可执行文件：${TEST_EXE}`)
}
