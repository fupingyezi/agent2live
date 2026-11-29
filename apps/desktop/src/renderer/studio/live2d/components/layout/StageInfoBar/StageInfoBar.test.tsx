// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { StageInfoBar } from './StageInfoBar'

afterEach(() => {
  cleanup()
})

describe('StageInfoBar', () => {
  it('renders the title, label-value metadata and right-side actions', () => {
    render(
      <StageInfoBar
        title="立绘准备"
        metadata={[
          { label: '来源立绘', value: '第 2 版' },
          { label: '画布', value: '2048 × 2048' }
        ]}
        actions={<button type="button">刷新审计</button>}
      />
    )

    expect(screen.getByTestId('stage-info-bar')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: '立绘准备' })).toBeInTheDocument()
    expect(screen.getByText('来源立绘')).toBeInTheDocument()
    expect(screen.getByText('第 2 版')).toBeInTheDocument()
    expect(screen.getByText('画布')).toBeInTheDocument()
    expect(screen.getByText('2048 × 2048')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新审计' })).toBeInTheDocument()
    expect(screen.getByTestId('stage-info-bar').tagName).toBe('HEADER')
  })

  it('can render as a div inside an existing page header', () => {
    render(<StageInfoBar as="div" title="图层文档" metadata={[{ label: '画布', value: '32 × 32' }]} />)

    expect(screen.getByTestId('stage-info-bar').tagName).toBe('DIV')
    expect(screen.getByRole('heading', { level: 1, name: '图层文档' })).toBeInTheDocument()
  })

  it('omits the action region when no actions are supplied', () => {
    render(<StageInfoBar title="图层" metadata={[{ label: '模式', value: '候选审查' }]} />)

    expect(screen.getByText('模式')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
