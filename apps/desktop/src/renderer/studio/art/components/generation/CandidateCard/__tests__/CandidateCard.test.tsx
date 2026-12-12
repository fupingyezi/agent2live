// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { GenerationCandidateDto } from '@studio/api'
import { CandidateCard } from '../CandidateCard'

vi.mock('@studio/hooks', () => ({
  useAssetUrl: () => ({
    url: 'blob:candidate',
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

afterEach(() => {
  cleanup()
})

const candidate: GenerationCandidateDto = {
  id: 'candidate-1',
  generationId: 'generation-1',
  assetId: 'asset-1',
  asset: {
    id: 'asset-1',
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    byteSize: 1024,
    width: 512,
    height: 896,
    createdAt: '2026-12-02T00:00:00.000Z'
  },
  status: 'ready',
  validation: {},
  acceptedArtVersionId: null,
  createdAt: '2026-12-02T00:00:00.000Z'
}

describe('CandidateCard', () => {
  it('uses a radio selection surface and exposes the selected state', () => {
    render(
      <CandidateCard
        candidate={candidate}
        index={0}
        selected
        accepted={false}
        saving={false}
        selectionName="candidate-selection"
        seconds={null}
        onSelect={vi.fn()}
        onSave={vi.fn()}
        onView={vi.fn()}
        onRetrySlot={vi.fn()}
      />
    )

    expect(screen.getByRole('radio', { name: '选择第 1 张' })).toBeChecked()
    expect(screen.getByTestId('wb3-candidate-card')).toHaveAttribute('data-state', 'selected')
    expect(screen.getByText('已选')).toBeVisible()
  })

  it('selects a candidate from the media radio without a button wrapper', async () => {
    const onSelect = vi.fn()
    const { container } = render(
      <CandidateCard
        candidate={candidate}
        index={1}
        selected={false}
        accepted={false}
        saving={false}
        selectionName="candidate-selection"
        seconds={null}
        onSelect={onSelect}
        onSave={vi.fn()}
        onView={vi.fn()}
        onRetrySlot={vi.fn()}
      />
    )

    const radio = screen.getByRole('radio', { name: '选择第 2 张' })
    expect(radio).not.toBeChecked()
    expect(container.querySelector('label > button')).toBeNull()

    await userEvent.click(radio)
    expect(onSelect).toHaveBeenCalledOnce()
  })
})
