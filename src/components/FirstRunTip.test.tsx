// @vitest-environment jsdom
/** 首启引导条：两个分支（有快捷键 / 快捷键被关）+ 关闭回调。 */

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FirstRunTip } from './FirstRunTip'

describe('FirstRunTip', () => {
  it('显示用户实际设置的快捷键，而不是写死 Ctrl+Alt+N', () => {
    render(<FirstRunTip shortcut="Ctrl+Shift+J" onDismiss={() => {}} />)
    expect(screen.getByText('Ctrl+Shift+J')).toBeTruthy()
    // 写死的话用户照着按没反应，比不提示更糟
    expect(screen.queryByText('Ctrl+Alt+N')).toBeNull()
  })

  it('说清「+」与快捷键的区别（两者都能新建，容易混）', () => {
    render(<FirstRunTip shortcut="Ctrl+Alt+N" onDismiss={() => {}} />)
    expect(screen.getByText(/「\+」是开新的一条/)).toBeTruthy()
  })

  it('快捷键被用户关掉时，如实说关闭并指路到设置', () => {
    render(<FirstRunTip shortcut="" onDismiss={() => {}} />)
    expect(screen.getByText('全局快捷键已关闭')).toBeTruthy()
    expect(screen.getByText(/设置 → 全局快捷键/)).toBeTruthy()
  })

  it('只有空白字符也按「已关闭」处理，不显示一个空键帽', () => {
    render(<FirstRunTip shortcut="   " onDismiss={() => {}} />)
    expect(screen.getByText('全局快捷键已关闭')).toBeTruthy()
    expect(screen.getByText('未设置')).toBeTruthy()
  })

  it('点关闭按钮触发 onDismiss', () => {
    const onDismiss = vi.fn()
    render(<FirstRunTip shortcut="Ctrl+Alt+N" onDismiss={onDismiss} />)
    fireEvent.click(screen.getByTitle('知道了，不再提示'))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
