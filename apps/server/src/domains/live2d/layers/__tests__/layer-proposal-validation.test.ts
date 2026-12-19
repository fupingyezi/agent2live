import { describe, expect, it } from 'vitest'
import {
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentItem,
  type LayerOperation
} from '@agent2live/contracts'
import { createKnownImageAssetLookup } from '../operation-validator'
import { evaluateLayerProposal, type LayerProposalFacts } from '../layer-proposal-validation'

function item(id: string, role: Live2DLayerDocumentItem['role'], locked = false): Live2DLayerDocumentItem {
  return {
    id,
    name: id,
    role,
    bbox: [0, 0, 10, 10],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `ast_${id}`,
    pixelAssetId: `ast_pixel_${id}`,
    locked
  }
}

function facts(overrides: Partial<LayerProposalFacts> = {}): LayerProposalFacts {
  return {
    documentId: 'doc_layers',
    targetLayerIds: ['face'],
    cutPath: null,
    state: live2dLayerDocumentStateSchema.parse({
      schema: 'live2d-layer-document/1',
      sourceKind: 'psd_import',
      width: 10,
      height: 10,
      bindingReadyPsdAssetId: 'ast_binding',
      items: [
        item('body', 'body'),
        item('face', 'face'),
        item('eyes', 'eyes'),
        item('mouth', 'mouth'),
        item('pin', 'clothes', true)
      ],
      validation: { passed: true, blockers: [], warnings: [] }
    }),
    ...overrides
  }
}

const lookup = createKnownImageAssetLookup(
  [
    'ast_binding',
    'ast_body',
    'ast_pixel_body',
    'ast_face',
    'ast_pixel_face',
    'ast_eyes',
    'ast_pixel_eyes',
    'ast_mouth',
    'ast_pixel_mouth',
    'ast_pin',
    'ast_pixel_pin'
  ].map((id) => ({ id, width: 10, height: 10 }))
)

function evaluate(operations: unknown, overrides: Partial<LayerProposalFacts> = {}) {
  return evaluateLayerProposal({
    operations,
    facts: facts(overrides),
    runScope: { id: 'arun_1', assetRunIds: [] },
    lookupAsset: lookup
  })
}

describe('evaluateLayerProposal', () => {
  it('returns ok for a valid operation', () => {
    const result = evaluate([{ type: 'rename_layer', layerId: 'face', name: 'Face' }])
    expect(result.issues).toEqual([])
    expect(result.candidateState?.items.find((entry) => entry.id === 'face')?.name).toBe('Face')
  })

  it('blocks invalid operations and locked layers', () => {
    const invalid = evaluate([{ type: 'unknown_operation', layerId: 'face' }])
    expect(invalid.issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'OPERATIONS_INVALID' })
    ])
    expect(invalid.candidateState).toBeNull()

    const locked = evaluate([{ type: 'rename_layer', layerId: 'pin', name: 'Pin' }])
    expect(locked.candidateState).toBeNull()
    expect(locked.issues).toContainEqual(
      expect.objectContaining({ severity: 'block', code: 'OPERATION_REJECTED' })
    )
  })

  it('blocks empty operations', () => {
    const result = evaluate([])
    expect(result.issues).toEqual([expect.objectContaining({ severity: 'block', code: 'OPERATIONS_EMPTY' })])
  })
})

describe('evaluateLayerProposal warnings and evidence', () => {
  it('reports out-of-scope existing layers as warnings without blocking', () => {
    const result = evaluate([{ type: 'set_visibility', layerId: 'body', visible: false }], {
      targetLayerIds: ['face']
    })
    expect(result.issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'TARGET_OUT_OF_SCOPE',
        layerId: 'body'
      })
    ])
    expect(result.candidateState?.items.find((entry) => entry.id === 'body')?.visible).toBe(false)
  })

  it('allows operations on a layer introduced by the same proposal', () => {
    const operations: LayerOperation[] = [
      {
        type: 'add_layer',
        layer: {
          id: 'face_new',
          name: 'face_new',
          role: 'clothes',
          bbox: [0, 0, 10, 10],
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          previewAssetId: 'ast_face',
          locked: false
        }
      },
      { type: 'set_visibility', layerId: 'face_new', visible: false }
    ]
    const result = evaluate(operations, { targetLayerIds: ['face'] })
    expect(result.issues).toEqual([])
    expect(result.candidateState?.items.find((entry) => entry.id === 'face_new')?.visible).toBe(false)
  })

  it('reports document validation blockers as warnings without blocking', () => {
    const result = evaluate([{ type: 'remove_layer', layerId: 'mouth' }], {
      targetLayerIds: ['mouth']
    })
    expect(result.candidateState?.validation.passed).toBe(false)
    expect(result.issues).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'DOCUMENT_VALIDATION_BLOCKER' })
    ])
  })

  it('blocks evidence assets that are not verified for the document', () => {
    const result = evaluateLayerProposal({
      operations: [{ type: 'rename_layer', layerId: 'face', name: 'Face' }],
      previewAssetIds: ['ast_unverified'],
      facts: facts(),
      runScope: { id: 'arun_1', assetRunIds: [] },
      lookupAsset: lookup
    })
    expect(result.issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'EVIDENCE_ASSET_REJECTED' })
    ])
  })
})
