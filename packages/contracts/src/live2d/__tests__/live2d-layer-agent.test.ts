import { describe, expect, it } from 'vitest'
import {
  layerValidateInputSchema,
  layerValidateResultSchema,
  startLive2DLayerAgentRunInputSchema
} from '../live2d-layer-agent'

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

  it('accepts an empty target layer list as document-wide scope', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        targetLayerIds: [],
        selectionMaskAssetId: null,
        selectionLayerId: null
      })
    ).toMatchObject({ targetLayerIds: [] })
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

describe('layerValidate contracts', () => {
  it('accepts operations with optional preview evidence ids', () => {
    expect(
      layerValidateInputSchema.parse({
        documentId: 'doc_layers',
        operations: [{ type: 'set_visibility', layerId: 'face', visible: true }],
        previewAssetIds: ['ast_before', 'ast_after']
      })
    ).toMatchObject({ documentId: 'doc_layers', previewAssetIds: ['ast_before', 'ast_after'] })
  })

  it('rejects unknown issue severities and malformed issues', () => {
    expect(() =>
      layerValidateResultSchema.parse({
        schemaVersion: 'live2d-layer-validation/1',
        documentId: 'doc_layers',
        ok: false,
        issues: [{ severity: 'error', code: 'X', message: 'bad' }]
      })
    ).toThrow()
  })

  it('accepts block and warning issues with optional layer ids', () => {
    expect(
      layerValidateResultSchema.parse({
        schemaVersion: 'live2d-layer-validation/1',
        documentId: 'doc_layers',
        ok: false,
        issues: [
          { severity: 'block', code: 'LAYER_LOCKED', message: 'locked', layerId: 'face' },
          { severity: 'warning', code: 'OUT_OF_SCOPE', message: 'scope' }
        ]
      })
    ).toMatchObject({ ok: false })
  })
})
