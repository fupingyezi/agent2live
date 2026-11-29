// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import {
  Live2DProjectTopbar,
  type Live2DProjectTopbarProps,
  type Live2DSaveState
} from './Live2DProjectTopbar'

afterEach(() => {
  cleanup()
})

const SAVE_STATES: Array<{ state: Live2DSaveState; label: string }> = [
  { state: 'saved', label: '已保存' },
  { state: 'dirty', label: '有未保存修改' },
  { state: 'busy', label: '正在处理' }
]

function renderTopbar(overrides: Partial<Live2DProjectTopbarProps> = {}): Live2DProjectTopbarProps {
  const props: Live2DProjectTopbarProps = {
    characterId: 'chr_1',
    characterTitle: '凛',
    projectTitle: 'Live2D 制作',
    versionNumber: 2,
    sourceArtVersionNumber: 3,
    stage: 'layers',
    saveState: 'saved',
    onBack: vi.fn(),
    onSelectStage: vi.fn(),
    onOpenHistory: vi.fn(),
    onSwitchSource: vi.fn(),
    ...overrides
  }
  render(<Live2DProjectTopbar {...props} />)
  return props
}

describe('Live2DProjectTopbar', () => {
  it('shows the back entry and project, version and source identity', () => {
    renderTopbar()

    const topbar = screen.getByTestId('live2d-project-topbar')
    expect(topbar).toHaveAttribute('data-character-id', 'chr_1')
    expect(within(topbar).getByRole('button', { name: '返回角色驾驶舱' })).toBeInTheDocument()
    expect(within(topbar).getByText('角色 · 凛')).toBeInTheDocument()
    expect(within(topbar).getByText('Live2D 制作')).toBeInTheDocument()
    expect(within(topbar).getByText('当前版本 第 2 版 · 来源立绘 第 3 版')).toBeInTheDocument()
  })

  it('falls back to the Live2D workbench identity without a character title', () => {
    renderTopbar({ characterTitle: null })

    expect(screen.getByText('Live2D 工作台')).toBeInTheDocument()
  })

  it('renders exactly one stage rail anchored on the current page', () => {
    renderTopbar({ stage: 'psd' })

    const rails = screen.getAllByRole('navigation', { name: '制作阶段进度' })
    expect(rails).toHaveLength(1)
    const steps = within(rails[0]!).getAllByRole('listitem')
    expect(steps.map((step) => step.getAttribute('data-state'))).toEqual([
      'complete',
      'complete',
      'current',
      'upcoming'
    ])
    expect(within(rails[0]!).getByText('PSD')).toBeInTheDocument()
    expect(within(rails[0]!).getAllByRole('button')).toHaveLength(4)
    expect(screen.getByTestId('live2d-stage-psd')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('live2d-stage-prepare')).not.toHaveAttribute('aria-current')
  })

  it('selects a stage from the rail by click and keyboard', async () => {
    const user = userEvent.setup()
    const props = renderTopbar({ stage: 'prepare' })

    await user.click(screen.getByTestId('live2d-stage-layers'))
    expect(props.onSelectStage).toHaveBeenCalledWith('layers')

    screen.getByTestId('live2d-stage-rig').focus()
    await user.keyboard('{Enter}')
    expect(props.onSelectStage).toHaveBeenCalledWith('rig')
    expect(props.onSelectStage).toHaveBeenCalledTimes(2)
  })

  describe.each(SAVE_STATES)('save state $state', ({ state, label }) => {
    it(`labels the save state as ${label}`, () => {
      renderTopbar({ saveState: state })

      expect(screen.getByText(label)).toBeInTheDocument()
    })
  })

  it('invokes the back, history and source callbacks', async () => {
    const user = userEvent.setup()
    const props = renderTopbar()

    await user.click(screen.getByRole('button', { name: '返回角色驾驶舱' }))
    await user.click(screen.getByRole('button', { name: '版本历史' }))
    await user.click(screen.getByRole('button', { name: '切换来源立绘' }))

    expect(props.onBack).toHaveBeenCalledTimes(1)
    expect(props.onOpenHistory).toHaveBeenCalledTimes(1)
    expect(props.onSwitchSource).toHaveBeenCalledTimes(1)
  })
})
