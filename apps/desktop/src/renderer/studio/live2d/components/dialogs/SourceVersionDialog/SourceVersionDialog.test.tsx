// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { ArtVersionDto } from '@studio/api'
import { formatDateTime } from '@studio/format'
import type { Live2DProjectVersionDto } from '../../../api/types'
import { SourceVersionDialog } from './SourceVersionDialog'

afterEach(() => {
  cleanup()
})

function makeArtVersion(id: string, versionNumber: number, createdAt: string): ArtVersionDto {
  return {
    id,
    artProjectId: 'artp_1',
    versionNumber,
    artworkAssetId: `asset_${id}`,
    promptVersionId: 'prompt_v1',
    generationId: null,
    parentVersionId: null,
    originVersionId: null,
    sourceKind: 'generated',
    source: {},
    validation: {},
    canvasTransform: {},
    contentHash: `hash_${id}`,
    createdAt
  }
}

function makeLive2DVersion(
  id: string,
  sourceArtVersionId: string,
  sourceArtVersionNumber: number,
  versionNumber: number,
  updatedAt: string
): Live2DProjectVersionDto {
  return {
    id,
    live2dProjectId: 'l2d_project_1',
    parentVersionId: null,
    sourceArtVersionId,
    sourceArtVersionNumber,
    versionNumber,
    stage: 'preparation',
    createdAt: '2026-11-20T01:00:00.000Z',
    updatedAt,
    rowVersion: 1
  }
}

const firstUpdatedAt = '2026-11-20T02:30:00.000Z'

const secondUpdatedAt = '2026-11-22T08:15:00.000Z'

const activeArtCreatedAt = '2026-11-24T11:45:00.000Z'

const currentArt = makeArtVersion('art_1', 1, '2026-11-18T09:00:00.000Z')

const nextArt = makeArtVersion('art_2', 2, activeArtCreatedAt)

const thirdArt = makeArtVersion('art_3', 3, '2026-11-26T10:00:00.000Z')

const historicalVersions = [
  makeLive2DVersion('l2dv_1', 'art_1', 1, 1, firstUpdatedAt),
  makeLive2DVersion('l2dv_2', 'art_2', 2, 2, secondUpdatedAt)
]

const handlers = {
  onCancel: vi.fn(),
  onOpenExisting: vi.fn(),
  onCreate: vi.fn()
}

function renderDialog(overrides: Partial<React.ComponentProps<typeof SourceVersionDialog>> = {}) {
  return render(
    <SourceVersionDialog
      open
      currentSourceArtVersionId={currentArt.id}
      activeArtVersion={nextArt}
      historicalVersions={historicalVersions}
      projectRowVersion={4}
      busy={false}
      error={null}
      {...handlers}
      {...overrides}
    />
  )
}

describe('SourceVersionDialog', () => {
  it('shows no version or creation action when the source is unchanged', () => {
    renderDialog({ activeArtVersion: currentArt })

    expect(screen.getByText(/当前 Live2D 版本已经使用活动来源立绘/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开已有 Live2D 版本' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '创建新的 Live2D 版本' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })

  it('opens the historical version that already uses the new source', async () => {
    const user = userEvent.setup()
    renderDialog()

    expect(screen.getByTestId('source-current')).toHaveTextContent('来源立绘 第 1 版')
    expect(screen.getByTestId('source-target')).toHaveTextContent('来源立绘 第 2 版')
    expect(screen.getByTestId('source-target')).toHaveTextContent(formatDateTime(activeArtCreatedAt))
    expect(screen.getByTestId('source-existing')).toHaveTextContent('Live2D 第 2 版')
    expect(screen.getByTestId('source-existing')).toHaveTextContent(formatDateTime(secondUpdatedAt))

    await user.click(screen.getByRole('button', { name: '打开已有 Live2D 版本' }))

    expect(handlers.onOpenExisting).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenExisting).toHaveBeenCalledWith('l2dv_2')
    expect(handlers.onCreate).not.toHaveBeenCalled()
  })

  it('creates a fresh version when no historical version matches the new source', async () => {
    const user = userEvent.setup()
    renderDialog({ activeArtVersion: thirdArt })

    expect(screen.queryByRole('button', { name: '打开已有 Live2D 版本' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '创建新的 Live2D 版本' }))

    expect(handlers.onCreate).toHaveBeenCalledTimes(1)
    expect(handlers.onCreate).toHaveBeenCalledWith('art_3', false)
    expect(handlers.onOpenExisting).not.toHaveBeenCalled()
  })

  it('requires explicit confirmation before creating a duplicate source', async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByRole('button', { name: '创建新的 Live2D 版本' }))

    expect(handlers.onCreate).not.toHaveBeenCalled()
    expect(screen.getByText(/继续会创建一个新的副本/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '创建新的 Live2D 版本' }))

    expect(handlers.onCreate).toHaveBeenCalledTimes(1)
    expect(handlers.onCreate).toHaveBeenCalledWith('art_2', true)
  })

  it('switches to the server-reported existing version after a duplicate conflict', async () => {
    const user = userEvent.setup()
    renderDialog({ activeArtVersion: thirdArt, existingVersionId: 'l2dv_9' })

    expect(screen.queryByTestId('source-existing')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '打开已有 Live2D 版本' }))

    expect(handlers.onOpenExisting).toHaveBeenCalledWith('l2dv_9')
  })

  it('cancels without producing a mutation', async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(handlers.onCancel).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenExisting).not.toHaveBeenCalled()
    expect(handlers.onCreate).not.toHaveBeenCalled()
  })

  it('surfaces an inline error and disables actions while busy', () => {
    renderDialog({ busy: true, error: '切换来源立绘失败' })

    expect(screen.getByRole('alert')).toHaveTextContent('切换来源立绘失败')
    expect(screen.getByRole('button', { name: '打开已有 Live2D 版本' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '创建新的 Live2D 版本' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
  })

  it('waits for the source data before showing a decision', () => {
    renderDialog({ loading: true, activeArtVersion: null })

    expect(screen.getByRole('status')).toHaveTextContent('正在读取来源立绘')
    expect(screen.queryByRole('button', { name: '打开已有 Live2D 版本' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '创建新的 Live2D 版本' })).not.toBeInTheDocument()
  })

  it('explains an absent active artwork and offers only cancel', () => {
    renderDialog({ activeArtVersion: null })

    expect(screen.getByText(/还没有活动立绘版本/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开已有 Live2D 版本' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '创建新的 Live2D 版本' })).not.toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' })).toBeInTheDocument()
  })
})
