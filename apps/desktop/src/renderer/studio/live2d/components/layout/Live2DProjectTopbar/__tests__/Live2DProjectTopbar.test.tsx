// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { Live2DProjectTopbar, type Live2DProjectTopbarProps } from '../Live2DProjectTopbar'

afterEach(() => {
  cleanup()
})

function renderTopbar(overrides: Partial<Live2DProjectTopbarProps> = {}): Live2DProjectTopbarProps {
  const props: Live2DProjectTopbarProps = {
    characterId: 'chr_1',
    characterTitle: '凛',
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
  it('shows the back entry, character identity and page name', () => {
    renderTopbar()

    const topbar = screen.getByTestId('live2d-project-topbar')
    expect(topbar).toHaveAttribute('data-character-id', 'chr_1')
    const back = within(topbar).getByRole('button', { name: '返回角色驾驶舱' })
    expect(back).toBeInTheDocument()
    expect(back).toHaveAttribute('data-size', '26')
    expect(back).toHaveAttribute('data-glyph-size', '15')
    expect(within(topbar).getByText('凛')).toBeInTheDocument()
    expect(within(topbar).getByText('Live2D')).toBeInTheDocument()
  })

  it('renders only the page name when the character title is missing', () => {
    renderTopbar({ characterTitle: null })

    const topbar = screen.getByTestId('live2d-project-topbar')
    expect(within(topbar).getByText('Live2D')).toBeInTheDocument()
    expect(topbar).not.toHaveTextContent('凛')
  })

  it('switches stages from the segmented control anchored on the current stage', async () => {
    const user = userEvent.setup()
    const props = renderTopbar({ stage: 'psd' })

    const stages = screen.getByRole('tablist', { name: '制作阶段' })
    expect(within(stages).getAllByRole('tab')).toHaveLength(4)
    expect(screen.getByTestId('live2d-stage-psd')).toHaveTextContent('图层工作台')
    expect(screen.getByTestId('live2d-stage-psd')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('live2d-stage-prepare')).toHaveAttribute('aria-selected', 'false')

    await user.click(screen.getByTestId('live2d-stage-layers'))
    expect(props.onSelectStage).toHaveBeenCalledWith('layers')

    screen.getByTestId('live2d-stage-rig').focus()
    await user.keyboard('{Enter}')
    expect(props.onSelectStage).toHaveBeenCalledWith('rig')
    expect(props.onSelectStage).toHaveBeenCalledTimes(2)
  })

  it('disables the overflow menu while the version is busy', () => {
    renderTopbar({ saveState: 'busy' })

    expect(screen.getByTestId('live2d-topbar-overflow')).toBeDisabled()
  })

  it('keeps history and source actions in the overflow menu and invokes them', async () => {
    const user = userEvent.setup()
    const props = renderTopbar()

    expect(screen.queryByRole('menuitem', { name: /版本历史/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /切换来源立绘/ })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '返回角色驾驶舱' }))
    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    expect(await screen.findByRole('dialog', { name: '更多操作' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /版本历史/ })).toHaveTextContent('版本历史')
    expect(screen.getByRole('menuitem', { name: /切换来源立绘/ })).toHaveTextContent('切换来源立绘')

    await user.click(screen.getByRole('menuitem', { name: /版本历史/ }))
    expect(screen.queryByRole('dialog', { name: '更多操作' })).not.toBeInTheDocument()

    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    await user.click(screen.getByRole('menuitem', { name: /切换来源立绘/ }))

    expect(props.onBack).toHaveBeenCalledTimes(1)
    expect(props.onOpenHistory).toHaveBeenCalledTimes(1)
    expect(props.onSwitchSource).toHaveBeenCalledTimes(1)
  })
})
