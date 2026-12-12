// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { formatDateTime } from '@studio/format'
import type { Live2DProjectVersionDto } from '../../../../api/types'
import { VersionHistory, versionHistoryRows } from '../VersionHistory'

afterEach(() => {
  cleanup()
})

function makeVersion(
  id: string,
  versionNumber: number,
  sourceArtVersionNumber: number,
  stage: Live2DProjectVersionDto['stage'],
  updatedAt: string
): Live2DProjectVersionDto {
  return {
    id,
    live2dProjectId: 'l2d_project_1',
    parentVersionId: null,
    sourceArtVersionId: `art_${sourceArtVersionNumber}`,
    sourceArtVersionNumber,
    versionNumber,
    stage,
    createdAt: '2026-11-20T01:00:00.000Z',
    updatedAt,
    rowVersion: 1
  }
}

const firstUpdatedAt = '2026-11-20T02:30:00.000Z'

const secondUpdatedAt = '2026-11-22T08:15:00.000Z'

const thirdUpdatedAt = '2026-11-24T11:45:00.000Z'

const versions = [
  makeVersion('l2dv_1', 1, 11, 'preparation', firstUpdatedAt),
  makeVersion('l2dv_2', 2, 14, 'layers', secondUpdatedAt),
  makeVersion('l2dv_3', 3, 17, 'handed_off', thirdUpdatedAt)
]

describe('versionHistoryRows', () => {
  it('orders versions descending and marks the active row', () => {
    const rows = versionHistoryRows(versions, 'l2dv_2')

    expect(rows.map((row) => row.id)).toEqual(['l2dv_3', 'l2dv_2', 'l2dv_1'])
    expect(rows.filter((row) => row.active).map((row) => row.id)).toEqual(['l2dv_2'])
  })

  it('carries source art version, stage label and formatted update time', () => {
    const [latest] = versionHistoryRows(versions, 'l2dv_3')

    expect(latest).toMatchObject({
      id: 'l2dv_3',
      versionNumber: 3,
      sourceArtVersionNumber: 17,
      stage: 'handed_off',
      stageLabel: '已交付',
      updatedAt: formatDateTime(thirdUpdatedAt),
      active: true
    })
  })
})

describe('VersionHistory', () => {
  it('renders rows newest first with source art version, stage and update time', () => {
    render(<VersionHistory versions={versions} activeVersionId="l2dv_2" onSelect={() => undefined} />)

    const rows = screen.getAllByTestId('version-history-row')
    expect(rows.map((row) => row.getAttribute('data-version-id'))).toEqual(['l2dv_3', 'l2dv_2', 'l2dv_1'])

    const activeRow = rows[1]!
    expect(within(activeRow).getByText('当前')).toBeInTheDocument()
    expect(activeRow).toHaveAttribute('aria-current', 'true')

    expect(screen.getByText(/来源立绘 第 17 版/)).toBeInTheDocument()
    expect(screen.getByText(/已交付/)).toBeInTheDocument()
    expect(screen.getByText(formatDateTime(thirdUpdatedAt))).toBeInTheDocument()
    expect(screen.getByText(formatDateTime(firstUpdatedAt))).toBeInTheDocument()
  })

  it('calls onSelect with the clicked version id', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<VersionHistory versions={versions} activeVersionId="l2dv_3" onSelect={onSelect} />)

    await user.click(screen.getByRole('button', { name: /第 2 版/ }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith('l2dv_2')
  })

  it('disables every row while a switch is in progress', () => {
    render(<VersionHistory versions={versions} activeVersionId="l2dv_3" onSelect={() => undefined} busy />)

    for (const row of screen.getAllByTestId('version-history-row')) {
      expect(row).toBeDisabled()
    }
    expect(screen.getByRole('status')).toHaveTextContent('正在切换版本')
  })

  it('shows only the rows of the newly selected version set', () => {
    const { rerender } = render(
      <VersionHistory versions={versions} activeVersionId="l2dv_3" onSelect={() => undefined} />
    )

    const otherVersions = [
      makeVersion('l2dv_9', 9, 21, 'psd', '2026-11-26T09:00:00.000Z'),
      makeVersion('l2dv_8', 8, 20, 'rig', '2026-11-25T09:00:00.000Z')
    ]
    rerender(<VersionHistory versions={otherVersions} activeVersionId="l2dv_9" onSelect={() => undefined} />)

    const rows = screen.getAllByTestId('version-history-row')
    expect(rows.map((row) => row.getAttribute('data-version-id'))).toEqual(['l2dv_9', 'l2dv_8'])
    expect(screen.queryByText(/第 3 版/)).not.toBeInTheDocument()
    expect(screen.getByText('当前').closest('[data-version-id]')).toHaveAttribute('data-version-id', 'l2dv_9')
  })
})
