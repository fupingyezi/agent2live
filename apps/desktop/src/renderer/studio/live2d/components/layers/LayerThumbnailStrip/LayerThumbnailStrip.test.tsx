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
  it('heads the strip with 图层缩略 and 按图层顺序排列, capped at eight entries', () => {
    const items = Array.from({ length: 10 }, (_, index) => layerItem(index))
    render(<LayerThumbnailStrip items={items} />)

    expect(screen.getByTestId('layer-thumbnail-strip')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: '图层缩略' })).toBeInTheDocument()
    expect(screen.getByText('按图层顺序排列')).toBeInTheDocument()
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

  it('shows eight skeleton placeholders while decomposition is still running', () => {
    render(<LayerThumbnailStrip items={[]} loading />)

    expect(screen.getAllByTestId('layer-thumbnail-skeleton')).toHaveLength(8)
    expect(screen.getByTestId('layer-thumbnail-count')).toHaveTextContent('计算中')
    expect(screen.getByText('分解完成后生成')).toBeInTheDocument()
    expect(screen.queryByText('没有可展示的图层预览。')).not.toBeInTheDocument()
  })

  it('explains an empty thumbnail area after a failed decomposition', () => {
    render(<LayerThumbnailStrip items={[]} failed />)

    expect(screen.getByText('分解失败，没有缩略')).toBeInTheDocument()
    expect(screen.getByText('没有图层缩略可以对照 先重新分层，或导入自己的 PSD。')).toBeInTheDocument()
    expect(screen.queryByTestId('layer-thumbnail-skeleton')).not.toBeInTheDocument()
  })

  it('flags layers implicated by the composition check', () => {
    const face = { ...layerItem(1), role: 'face' as const }
    const clothes = { ...layerItem(2), role: 'clothes' as const }
    render(<LayerThumbnailStrip items={[face, clothes]} flaggedRoles={['face', 'clothes']} />)

    expect(screen.getAllByTestId('layer-thumbnail')[0]).toHaveAttribute('data-flagged', 'true')
    expect(screen.getAllByTestId('layer-thumbnail')[1]).toHaveAttribute('data-flagged', 'true')
  })
})
