// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { StageGateStrip } from './StageGateStrip'
import type { StageGateItem } from '../stage-gates'

afterEach(() => {
  cleanup()
})

const ITEMS: StageGateItem[] = [
  { id: 'source', label: '来源立绘', status: 'pass', detail: '第 2 版' },
  { id: 'canvas', label: '画布尺寸', status: 'warning', detail: '低于推荐分辨率' },
  { id: 'layers', label: '图层数量', status: 'blocked', detail: '缺少脸部图层' },
  { id: 'audit', label: '审计状态', status: 'pending' }
]

describe('StageGateStrip', () => {
  it('renders every gate with visible text and an accessible status label', () => {
    render(<StageGateStrip items={ITEMS} summary="立绘准备验收" />)

    expect(screen.getByTestId('live2d-stage-gate-strip')).toBeInTheDocument()
    expect(screen.getByText('立绘准备验收')).toBeInTheDocument()

    expect(screen.getByText('来源立绘')).toBeInTheDocument()
    expect(screen.getByText('第 2 版')).toBeInTheDocument()
    expect(screen.getByText('✓ 通过')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '通过' })).toBeInTheDocument()

    expect(screen.getByText('画布尺寸')).toBeInTheDocument()
    expect(screen.getByText('! 警告')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '警告' })).toBeInTheDocument()

    expect(screen.getByText('图层数量')).toBeInTheDocument()
    expect(screen.getByText('! 阻塞')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '阻塞' })).toBeInTheDocument()

    expect(screen.getByText('审计状态')).toBeInTheDocument()
    expect(screen.getByText('· 待处理')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '待处理' })).toBeInTheDocument()
  })

  it('wraps a long detail in its own element without truncating the gate label', () => {
    const longDetail =
      '图层「脸部_左眼_高光」与「脸部_右眼_高光」存在重叠标记，需要先合并后再进入图层工作台，否则导出后会出现重复描边。'

    render(
      <StageGateStrip
        items={[{ id: 'layers', label: '图层数量', status: 'blocked', detail: longDetail }]}
        summary="分层验收"
      />
    )

    const label = screen.getByTestId('live2d-stage-gate-layers-label')
    const detail = screen.getByTestId('live2d-stage-gate-layers-detail')

    expect(label).toHaveTextContent('图层数量')
    expect(label.textContent).not.toContain(longDetail)
    expect(detail).toHaveTextContent(longDetail)
    expect(detail).not.toBe(label)
    expect(detail.className).toMatch(/detail/i)
    expect(label.className).toMatch(/label/i)
  })
})
