// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { Live2DLayerDocumentItem } from '@agent2live/contracts'
import { LayerThumbnailStrip } from './LayerThumbnailStrip'

vi.mock('@studio/hooks', () => ({
  useAssetUrl: () => ({ url: 'blob:mock-asset', mediaType: 'image/png', isLoading: false, error: null })
}))

afterEach(() => {
  cleanup()
})

function layerItem(index: number): Live2DLayerDocumentItem {
  const roles = [
    'body',
    'face',
    'hair_front',
    'hair_back',
    'eyes',
    'mouth',
    'arms',
    'legs',
    'clothes',
    'other'
  ]
  return {
    id: `layer_${index}`,
    name: `图层 ${index}`,
    role: roles[index % roles.length] as Live2DLayerDocumentItem['role'],
    bbox: [0, 0, 1024, 1024],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `ast_layer_${index}`,
    locked: false
  }
}

describe('LayerThumbnailStrip', () => {
  it('caps the strip at eight entries and reports the remainder', () => {
    const items = Array.from({ length: 10 }, (_, index) => layerItem(index))
    render(<LayerThumbnailStrip items={items} />)

    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(8)
    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('共 10 层')
    expect(screen.getByTestId('layer-thumbnail-more')).toHaveTextContent('还有 2 层')
  })

  it('keeps the total count stable when the visible list is rerendered', () => {
    const items = Array.from({ length: 9 }, (_, index) => layerItem(index))
    const { rerender } = render(<LayerThumbnailStrip items={items} />)

    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('共 9 层')
    rerender(<LayerThumbnailStrip items={items} />)
    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(8)
    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('共 9 层')
    expect(screen.getByTestId('layer-thumbnail-more')).toHaveTextContent('还有 1 层')
  })

  it('renders every layer when the candidate has fewer than eight entries', () => {
    render(<LayerThumbnailStrip items={[layerItem(0), layerItem(1), layerItem(2)]} />)

    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(3)
    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('共 3 层')
    expect(screen.queryByTestId('layer-thumbnail-more')).not.toBeInTheDocument()
  })

  it('states that no preview is available for an empty layer list', () => {
    render(<LayerThumbnailStrip items={[]} />)

    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('共 0 层')
    expect(screen.getByText('没有可展示的图层预览。')).toBeInTheDocument()
  })
})
