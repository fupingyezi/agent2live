import { describe, expect, it } from 'vitest'
import { startLive2DLayerAgentRunInputSchema } from '../live2d-layer-agent'

const baseInput = {
  intent: '调整整层明暗',
  targetLayerIds: ['face', 'body'],
  expectedDocumentRowVersion: 4
}

describe('startLive2DLayerAgentRunInputSchema', () => {
  it('accepts a full-layer run without a pixel selection', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: null,
        selectionLayerId: null
      })
    ).toMatchObject({
      selectionMaskAssetId: null,
      selectionLayerId: null,
      targetLayerIds: ['face', 'body']
    })
  })

  it('still accepts a layer-local pixel selection', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: 'ast_mask',
        selectionLayerId: 'face'
      })
    ).toMatchObject({
      selectionMaskAssetId: 'ast_mask',
      selectionLayerId: 'face'
    })
  })

  it('accepts a document-space mask without a selection layer', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: 'ast_mask',
        selectionLayerId: null
      })
    ).toMatchObject({
      selectionMaskAssetId: 'ast_mask',
      selectionLayerId: null
    })
  })
})
