// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { GenerationCandidateDto } from '@studio/api'
import { CandidateGrid } from '../CandidateGrid'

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

const renderGrid = (selected: boolean, onSelect = vi.fn()) =>
  render(
    <CandidateGrid
      candidates={[candidate]}
      requestedCount={1}
      selectedId={selected ? candidate.id : null}
      savingId={null}
      onSelect={onSelect}
      onSave={vi.fn()}
      onViewArtVersion={vi.fn()}
      onRetrySlot={vi.fn()}
    />
  )

describe('CandidateGrid', () => {
  it('exposes the selected state on the card without an inner radio', () => {
    const { container } = renderGrid(true)

    expect(container.querySelector('input[type="radio"]')).toBeNull()
    expect(screen.getByTestId('wb3-candidate-card')).toHaveAttribute('data-state', 'selected')
    expect(screen.queryByText('已选')).not.toBeInTheDocument()
    expect(screen.queryByText(/秒/)).not.toBeInTheDocument()
  })

  it('selects a candidate by clicking the card', async () => {
    const onSelect = vi.fn()
    renderGrid(false, onSelect)

    const card = screen.getByTestId('wb3-candidate-card')
    expect(card).toHaveAttribute('data-state', 'default')

    await userEvent.click(card)
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledWith('candidate-1')
  })
})
