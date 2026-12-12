import { describe, expect, it } from 'vitest'
import { preparationLayerArtAssetId } from '../layer-art'

describe('preparationLayerArtAssetId', () => {
  it('prefers the accepted board and falls back to the legacy layer-ready field', () => {
    expect(preparationLayerArtAssetId({ boardArtAssetId: 'asset_board' })).toBe('asset_board')
    expect(preparationLayerArtAssetId({ layerReadyArtAssetId: 'asset_legacy' })).toBe('asset_legacy')
    expect(preparationLayerArtAssetId({ boardArtAssetId: '', layerReadyArtAssetId: 'asset_legacy' })).toBe(
      'asset_legacy'
    )
    expect(preparationLayerArtAssetId({})).toBeNull()
  })
})
