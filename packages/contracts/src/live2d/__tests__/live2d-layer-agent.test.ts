import { describe, expect, it } from 'vitest'
import {
  layerIntersectMaskInputSchema,
  layerValidateInputSchema,
  layerValidateResultSchema,
  startLive2DLayerAgentRunInputSchema,
  startLive2DLayerStateRunInputSchema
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
        selectionMaskAssetId: null
      })
    ).toMatchObject({
      selectionMaskAssetId: null,
      targetLayerIds: ['face', 'body']
    })
  })

  it('accepts an empty target layer list as document-wide scope', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        targetLayerIds: [],
        selectionMaskAssetId: null
      })
    ).toMatchObject({ targetLayerIds: [] })
  })

  it('accepts a document-space selection mask', () => {
    expect(
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: 'ast_mask'
      })
    ).toMatchObject({
      selectionMaskAssetId: 'ast_mask'
    })
  })
})

describe('document-space selection inputs', () => {
  it('rejects the retired selectionLayerId request field', () => {
    expect(() =>
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: 'ast_mask',
        selectionLayerId: null
      })
    ).toThrow()
    expect(() =>
      startLive2DLayerAgentRunInputSchema.parse({
        ...baseInput,
        selectionMaskAssetId: null
      })
    ).not.toThrow()
  })

  it('rejects selectionLayerId on the mask intersection tool input', () => {
    expect(
      layerIntersectMaskInputSchema.parse({
        documentId: 'doc_layers',
        layerId: 'l_face',
        maskAssetId: 'ast_mask'
      })
    ).toEqual({
      documentId: 'doc_layers',
      layerId: 'l_face',
      maskAssetId: 'ast_mask'
    })
    expect(() =>
      layerIntersectMaskInputSchema.parse({
        documentId: 'doc_layers',
        layerId: 'l_face',
        maskAssetId: 'ast_mask',
        selectionLayerId: null
      })
    ).toThrow()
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

describe('startLive2DLayerStateRunInputSchema', () => {
  it('accepts optional facial mode, explicit actions and base pose', () => {
    expect(
      startLive2DLayerStateRunInputSchema.parse({
        intent: '生成脸部表情',
        mode: 'facial_expressions',
        actions: ['张嘴', 'eyes.closed'],
        basePose: { eyes: 'open', mouth: 'closed' },
        expectedDocumentRowVersion: 3
      })
    ).toMatchObject({
      mode: 'facial_expressions',
      actions: ['张嘴', 'eyes.closed'],
      basePose: { eyes: 'open', mouth: 'closed' }
    })
  })

  it('keeps legacy inputs without mode valid and rejects unknown modes', () => {
    expect(
      startLive2DLayerStateRunInputSchema.parse({
        intent: '补充后发',
        expectedDocumentRowVersion: 1
      })
    ).not.toHaveProperty('mode')
    expect(() =>
      startLive2DLayerStateRunInputSchema.parse({
        intent: '生成脸部表情',
        mode: 'facial',
        expectedDocumentRowVersion: 1
      })
    ).toThrow()
  })
})
