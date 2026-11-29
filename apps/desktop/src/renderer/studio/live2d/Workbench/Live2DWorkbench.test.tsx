// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { WorkbenchLayout } from '@agent2live/design-system'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '../api/types'
import { Live2DWorkbench, type Live2DWorkbenchProps } from './Live2DWorkbench'

afterEach(() => {
  cleanup()
})

const project: Live2DProjectDto = {
  id: 'l2d_1',
  artProjectId: 'artp_1',
  title: 'Live2D 制作',
  activeVersionId: 'l2dv_1',
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 2
}

const version: Live2DProjectVersionDto = {
  id: 'l2dv_1',
  live2dProjectId: 'l2d_1',
  parentVersionId: null,
  sourceArtVersionId: 'art_1',
  sourceArtVersionNumber: 3,
  versionNumber: 2,
  stage: 'layers',
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 1
}

type ShellProps = Omit<Live2DWorkbenchProps, 'children'>

function renderShell(overrides: Partial<ShellProps> = {}): ShellProps {
  const props: ShellProps = {
    characterId: 'chr_1',
    characterTitle: '凛',
    project,
    version,
    stage: 'layers',
    versions: [version],
    saveState: 'saved',
    onBack: vi.fn(),
    onSelectStage: vi.fn(),
    onOpenVersion: vi.fn(),
    onSwitchSource: vi.fn(),
    ...overrides
  }
  render(
    <Live2DWorkbench {...props}>
      <WorkbenchLayout actionBar={<span>阶段动作</span>}>
        <div data-testid="stage-canvas">阶段内容</div>
      </WorkbenchLayout>
    </Live2DWorkbench>
  )
  return props
}

describe('Live2DWorkbench', () => {
  it('renders one project topbar above the single page workbench layout', () => {
    renderShell()

    expect(screen.getAllByTestId('live2d-project-topbar')).toHaveLength(1)
    expect(screen.getAllByTestId('workbench-layout')).toHaveLength(1)
    expect(screen.getAllByTestId('workbench-actions')).toHaveLength(1)
    expect(screen.getAllByRole('navigation', { name: '制作阶段进度' })).toHaveLength(1)
    expect(screen.queryByRole('navigation', { name: '切换制作页面' })).not.toBeInTheDocument()
    expect(screen.getByTestId('live2d-shell')).toHaveAttribute('data-stage', 'layers')
    expect(screen.getByTestId('stage-canvas')).toBeInTheDocument()
    for (const stage of ['prepare', 'layers', 'psd', 'rig']) {
      expect(screen.getByTestId(`live2d-stage-${stage}`)).toBeInTheDocument()
    }
  })

  it('forwards stage selection from the rail without changing the shell stage itself', async () => {
    const user = userEvent.setup()
    const props = renderShell()

    await user.click(screen.getByTestId('live2d-stage-rig'))

    expect(props.onSelectStage).toHaveBeenCalledWith('rig')
    expect(screen.getByTestId('live2d-shell')).toHaveAttribute('data-stage', 'layers')
  })

  it('opens the version history drawer and closes it with Escape without changing stage', async () => {
    const user = userEvent.setup()
    const props = renderShell()

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    await user.click(screen.getByTestId('live2d-toggle-history'))

    const dialog = await screen.findByRole('dialog', { name: '版本历史' })
    expect(dialog).toBeInTheDocument()
    expect(screen.getByTestId('version-history')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('live2d-shell')).toHaveAttribute('data-stage', 'layers')
    expect(screen.getByTestId('live2d-project-topbar')).toHaveTextContent('来源立绘 第 3 版')
    expect(screen.getByText('Live2D 第 2 版')).toBeInTheDocument()
    expect(props.onOpenVersion).not.toHaveBeenCalled()
  })

  it('closes the drawer and opens the selected version', async () => {
    const user = userEvent.setup()
    const older = { ...version, id: 'l2dv_0', versionNumber: 1, stage: 'preparation' as const }
    const props = renderShell({ versions: [version, older] })

    await user.click(screen.getByTestId('live2d-topbar-overflow'))
    await user.click(screen.getByTestId('live2d-toggle-history'))
    const olderRow = (await screen.findAllByTestId('version-history-row')).find(
      (row) => row.getAttribute('data-version-id') === 'l2dv_0'
    )
    expect(olderRow).toBeDefined()
    await user.click(olderRow!)

    expect(props.onOpenVersion).toHaveBeenCalledWith('l2dv_0')
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })
})
