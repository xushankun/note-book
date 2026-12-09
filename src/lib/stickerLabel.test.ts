import { describe, expect, it } from 'vitest'
import { noteIdFromLabel, stickerLabel, STICKER_PREFIX } from './stickerLabel'

describe('贴纸窗 label', () => {
  it('生成与解析互逆', () => {
    const l = stickerLabel('n18ef')
    expect(l).toBe('sticker-n18ef')
    expect(noteIdFromLabel(l)).toBe('n18ef')
  })

  it('主窗 label 不是贴纸窗', () => {
    expect(noteIdFromLabel('main')).toBeNull()
  })

  it('残缺 label 不认', () => {
    // 只有前缀没有 id：当成「id 为空」会让贴纸去查一条不存在的便笺
    expect(noteIdFromLabel(STICKER_PREFIX)).toBeNull()
  })

  it('前缀必须完整匹配', () => {
    // stickerx-1 之类的 label 不该被认成贴纸窗
    expect(noteIdFromLabel('stickerx-1')).toBeNull()
    expect(noteIdFromLabel('anchor-sticker-1')).toBeNull()
  })

  it('id 里带连字符也能正确还原', () => {
    expect(noteIdFromLabel('sticker-n-a-b')).toBe('n-a-b')
  })
})
