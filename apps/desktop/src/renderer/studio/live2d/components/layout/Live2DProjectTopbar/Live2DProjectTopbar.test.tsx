// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { Live2DUIStage } from '../../../view-state'
import {
  Live2DProjectTopbar,
  type Live2DProjectTopbarProps,
  type Live2DSaveState
} from './Live2DProjectTopbar'

afterEach(() => {
  cleanup()
})

const SAVE_STATES: Array<{ stage: Live2DUIStage; state: Live2DSaveState; label: string }> = [
  { stage: 'prepare', state: 'saved', label: '准备文档已保存' },
  { stage: 'layers', state: 'saved', label: '图层文档已保存' },
  { stage: 'psd', state: 'saved', label: '图层文档已保存' },
  { stage: 'rig', state: 'saved', label: '绑定文档已保存' },
  { stage: 'prepare', state: 'dirty', label: '准备文档有未保存修改' },
  { stage: 'rig', state: 'dirty', label: '绑定需要重做' },
  { stage: 'psd', state: 'busy', label: '正在处理' },
  { stage: 'prepare', state: 'running', label: '正在生成角色板' }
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
  it('shows the back entry, character and project identity, source and version', () => {
    renderTopbar()

    const topbar = screen.getByTestId('live2d-project-topbar')
    expect(topbar).toHaveAttribute('data-character-id', 'chr_1')
    expect(within(topbar).getByRole('button', { name: '返回角色驾驶舱' })).toBeInTheDocument()
    expect(within(topbar).getByText('凛')).toBeInTheDocument()
    expect(within(topbar).getByText('Live2D 制作')).toBeInTheDocument()
    expect(within(topbar).getByText('来源立绘 第 3 版')).toBeInTheDocument()
    expect(within(topbar).getByText('Live2D 第 2 版')).toBeInTheDocument()
  })

  it('renders only the project identity when the character title is missing', () => {
    renderTopbar({ characterTitle: null })

    expect(screen.getByText('Live2D 制作')).toBeInTheDocument()
    expect(screen.getByText('来源立绘 第 3 版')).toBeInTheDocument()
    expect(screen.getByTestId('live2d-project-topbar')).not.toHaveTextContent('角色 ·')
  })

  it('renders exactly one compact stage rail anchored on the current page', () => {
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
    expect(within(rails[0]!).getAllByRole('button')).toHaveLength(4)
    expect(screen.getByTestId('live2d-stage-psd')).toHaveTextContent('图层工作台')
    expect(screen.getByText(/3 \/ 4\s*图层工作台/)).toBeInTheDocument()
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

  describe.each(SAVE_STATES)('$stage $state', ({ stage, state, label }) => {
    it(`labels the ${stage} save state as ${label}`, () => {
      renderTopbar({ stage, saveState: state })

      expect(screen.getByTestId('live2d-project-topbar')).toHaveAttribute('data-save-state', state)
      expect(screen.getByText(label)).toBeInTheDocument()
    })
  })

  it('prefers the stage-provided status label over the generic save state', () => {
    renderTopbar({ stage: 'prepare', saveState: 'saved', statusLabel: '提案待应用' })

    expect(screen.getByText('提案待应用')).toBeInTheDocument()
    expect(screen.queryByText('准备文档已保存')).not.toBeInTheDocument()
  })

  it('keeps history and source actions in the overflow menu and invokes them', async () => {
    const user = userEvent.setup()
    const props = renderTopbar()

    expect(screen.queryByTestId('live2d-toggle-history')).not.toBeInTheDocument()
    expect(screen.queryByTestId('live2d-switch-source')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '返回角色驾驶舱' }))
    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    expect(await screen.findByRole('dialog', { name: '更多操作' })).toBeInTheDocument()
    expect(screen.getByTestId('live2d-toggle-history')).toHaveTextContent('版本历史')
    expect(screen.getByTestId('live2d-switch-source')).toHaveTextContent('切换来源立绘')

    await user.click(screen.getByTestId('live2d-toggle-history'))
    expect(screen.queryByRole('dialog', { name: '更多操作' })).not.toBeInTheDocument()

    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    await user.click(screen.getByTestId('live2d-switch-source'))

    expect(props.onBack).toHaveBeenCalledTimes(1)
    expect(props.onOpenHistory).toHaveBeenCalledTimes(1)
    expect(props.onSwitchSource).toHaveBeenCalledTimes(1)
  })
})
