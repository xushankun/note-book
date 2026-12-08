/**
 * 版本号比较。与 Rust `core::update::is_newer` 保持同一套语义，
 * 改一处要同步另一处。
 *
 * 为什么前端也要一份：后端启动时会清掉「已装过」的更新缓存，但如果那次
 * 清理失败了（目录只读、文件被占用），设置页仍会读到旧 pending 并显示
 * 「v0.1.4 已下载 · 待安装」—— 而运行的正是 v0.1.4。前端多挡一道，
 * 至少界面不会骗人。
 */

/** "v0.1.2" / "0.1.2" / "0.1.2-beta.1" → [0,1,2]；解析失败返回 null。 */
function parseVersion(v: string): [number, number, number] | null {
  // 丢掉预发布/构建后缀，只比主干数字。
  // 用 replace 而不是 split(...)[0] ——split 在 noUncheckedIndexedAccess 下
  // 必须写成 `[0] ?? ''`，而 split 必定返回至少一个元素，那个 `?? ''` 是
  // 永远为假的分支，覆盖率会一直挂着一条不可能是真事的红行。
  const core = v.trim().replace(/^[vV]/, '').replace(/[-+].*$/, '')
  const parts = core.split('.')
  if (parts.length < 2) return null
  const nums: number[] = []
  for (const p of parts.slice(0, 3)) {
    if (!/^\d+$/.test(p)) return null
    nums.push(Number(p))
  }
  // "1.0" 视同 "1.0.0"
  while (nums.length < 3) nums.push(0)
  return [nums[0]!, nums[1]!, nums[2]!]
}

/**
 * `remote` 是否比 `local` 新。
 *
 * 任一侧解析失败返回 false —— 宁可「不提示更新」，也不要因为脏数据
 * 让界面反复弹更新框。
 */
export function isNewer(remote: string, local: string): boolean {
  const r = parseVersion(remote)
  const l = parseVersion(local)
  if (!r || !l) return false
  for (let i = 0; i < 3; i++) {
    if (r[i]! > l[i]!) return true
    if (r[i]! < l[i]!) return false
  }
  return false
}
