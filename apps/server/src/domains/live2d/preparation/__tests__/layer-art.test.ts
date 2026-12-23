import { describe, expect, it } from 'vitest'
import { preparationLayerArtAssetId, withoutLegacyLayerArtKey } from '../layer-art'

describe('preparationLayerArtAssetId', () => {
  it('reads only a non-empty board art asset id', () => {
    expect(preparationLayerArtAssetId({ boardArtAssetId: 'asset_board' })).toBe('asset_board')
    expect(preparationLayerArtAssetId({ boardArtAssetId: '' })).toBeNull()
    expect(preparationLayerArtAssetId({ boardArtAssetId: null })).toBeNull()
    expect(preparationLayerArtAssetId({ boardArtAssetId: 42 })).toBeNull()
    expect(preparationLayerArtAssetId({})).toBeNull()
  })

  it('ignores the retired legacy layer-ready key', () => {
    expect(preparationLayerArtAssetId({ layerReadyArtAssetId: 'asset_legacy' })).toBeNull()
    expect(
      preparationLayerArtAssetId({ boardArtAssetId: '', layerReadyArtAssetId: 'asset_legacy' })
    ).toBeNull()
  })

  it('keeps the current board art when both keys disagree', () => {
    expect(
      preparationLayerArtAssetId({ boardArtAssetId: 'asset_board', layerReadyArtAssetId: 'asset_legacy' })
    ).toBe('asset_board')
  })
})

describe('withoutLegacyLayerArtKey', () => {
  it('drops the legacy key without mutating the source state', () => {
    const state = { boardArtAssetId: 'asset_board', layerReadyArtAssetId: 'asset_legacy' }
    expect(withoutLegacyLayerArtKey(state)).toEqual({ boardArtAssetId: 'asset_board' })
    expect(state).toHaveProperty('layerReadyArtAssetId')
  })

  it('returns the same state when no legacy key is present', () => {
    const state = { boardArtAssetId: 'asset_board' }
    expect(withoutLegacyLayerArtKey(state)).toBe(state)
  })
})
