import { describe, expect, it } from 'vitest'
import { isNewer } from './version'

/**
 * 与 Rust `core::update::is_newer` 的测试一一对应
 * （见 src-tauri/src/core/update.rs 的 is_newer_* 一组）。
 *
 * 两边语义必须一致：后端决定「要不要显示更新」，前端决定
 * 「缓存里的包还算不算数」。判据一旦分叉，就会出现
 * 「说已是最新、却又提示有包可装」这种自相矛盾的界面。
 */
describe('isNewer', () => {
  it('比较主干数字', () => {
    expect(isNewer('0.1.3', '0.1.2')).toBe(true)
    expect(isNewer('0.2.0', '0.1.9')).toBe(true)
    expect(isNewer('1.0.0', '0.99.99')).toBe(true)
    expect(isNewer('0.1.1', '0.1.1')).toBe(false)
    expect(isNewer('0.1.0', '0.1.1')).toBe(false)
  })

  it('忽略 v 前缀', () => {
    expect(isNewer('v0.1.3', '0.1.2')).toBe(true)
    expect(isNewer('0.1.3', 'v0.1.2')).toBe(true)
    expect(isNewer('v0.1.2', 'v0.1.2')).toBe(false)
  })

  it('按数字比较而非字符串', () => {
    // 字符串比较会认为 "0.1.10" < "0.1.9"
    expect(isNewer('0.1.10', '0.1.9')).toBe(true)
    expect(isNewer('0.10.0', '0.9.0')).toBe(true)
    expect(isNewer('0.1.9', '0.1.10')).toBe(false)
  })

  it('缺失的 patch 按 0 处理', () => {
    expect(isNewer('1.0', '1.0.0')).toBe(false)
    expect(isNewer('1.0.1', '1.0')).toBe(true)
  })

  it('脏数据一律视为「没有更新」', () => {
    // 宁可少提示一次，也不要因为解析异常反复弹更新框
    expect(isNewer('abc', '0.1.1')).toBe(false)
    expect(isNewer('0.1.1', 'abc')).toBe(false)
    expect(isNewer('', '0.1.1')).toBe(false)
    expect(isNewer('0.1.1', '')).toBe(false)
  })

  it('只有一段数字视为非法', () => {
    // "1" 这种既不是完整版本号也推不出 major/minor，按脏数据处理。
    // 与之相对，"1.0" 只缺 patch，规则是补 0（见上一条），不要混为一谈。
    expect(isNewer('1', '0.1.1')).toBe(false)
    expect(isNewer('0.1.1', '1')).toBe(false)
  })

  it('段内带非数字视为非法', () => {
    expect(isNewer('0.1.x', '0.1.1')).toBe(false)
    expect(isNewer('0.1.1', 'v0.1.beta')).toBe(false)
  })

  it('忽略预发布后缀', () => {
    expect(isNewer('0.2.0-beta', '0.1.1')).toBe(true)
    expect(isNewer('0.1.2-beta.1', '0.1.2')).toBe(false)
  })

  it('缓存版本等于当前版本 → 不算更新（升级后清缓存的核心判据）', () => {
    // 这条就是用户报的那个 bug：装完 0.1.4 后重启，
    // pending 里还躺着 0.1.4，必须判定为「不新了」
    expect(isNewer('0.1.4', '0.1.4')).toBe(false)
  })
})
