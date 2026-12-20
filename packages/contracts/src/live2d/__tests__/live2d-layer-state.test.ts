import { describe, expect, it } from 'vitest'
import {
  LayerOperationError,
  applyLayerOperations,
  validateLayerOperations,
  type LayerOperation
} from '../live2d-layer-operations'
import {
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  live2dLayerDocumentStateSchema,
  resolveLayerVisibility,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '../live2d-layers'
import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  live2dLayerStateOutputSchema,
  startLive2DLayerStateRunInputSchema
} from '../live2d-layer-agent'

function item(overrides: Partial<Live2DLayerDocumentItem> = {}): Live2DLayerDocumentItem {
  return {
    id: 'body',
    name: 'body',
    role: 'body',
    bbox: [0, 0, 10, 10],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: 'ast_preview_body',
    pixelAssetId: 'ast_pixel_body',
    locked: false,
    ...overrides
  }
}

function state(overrides: Partial<Live2DLayerDocumentState> = {}): Live2DLayerDocumentState {
  return live2dLayerDocumentStateSchema.parse({
    schema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    sourceKind: 'psd_import',
    width: 10,
    height: 10,
    bindingReadyPsdAssetId: 'psd_source',
    items: [
      item({ id: 'body', name: 'body', role: 'body' }),
      item({ id: 'face', name: 'face', role: 'face' }),
      item({ id: 'eyes', name: 'eyes', role: 'eyes' }),
      item({ id: 'mouth', name: 'mouth', role: 'mouth' }),
      item({
        id: 'eyes_closed',
        name: 'closed',
        role: 'eyes',
        visible: false,
        source: { kind: 'layer_state' }
      })
    ],
    layerStates: [
      {
        id: 'eyes.closed',
        label: '闭眼',
        showLayerIds: ['eyes_closed'],
        hideLayerIds: ['eyes'],
        source: 'auto',
        editRunId: 'l2drun_pending'
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] },
    ...overrides
  })
}

describe('layer state definitions', () => {
  it('rejects duplicate state ids and missing or conflicting layer references', () => {
    const base = state()
    expect(() =>
      live2dLayerDocumentStateSchema.parse({
        ...base,
        layerStates: [base.layerStates![0]!, base.layerStates![0]!]
      })
    ).toThrow(/duplicate layer state id/)

    expect(() =>
      live2dLayerDocumentStateSchema.parse({
        ...base,
        layerStates: [
          {
            id: 'broken',
            label: '坏状态',
            showLayerIds: ['missing_layer'],
            hideLayerIds: [],
            source: 'manual',
            editRunId: 'l2drun_1'
          }
        ]
      })
    ).toThrow(/layer state show layer not found/)

    expect(() =>
      live2dLayerDocumentStateSchema.parse({
        ...base,
        layerStates: [
          {
            id: 'overlap',
            label: '冲突',
            showLayerIds: ['eyes'],
            hideLayerIds: ['eyes'],
            source: 'manual',
            editRunId: 'l2drun_1'
          }
        ]
      })
    ).toThrow(/shows and hides the same layer/)
  })

  it('resolves neutral and active-state visibility without mutating the document', () => {
    const document = state()
    const neutral = resolveLayerVisibility(document, null)
    expect([...neutral].sort()).toEqual(['body', 'eyes', 'face', 'mouth'])

    const closed = resolveLayerVisibility(document, 'eyes.closed')
    expect([...closed].sort()).toEqual(['body', 'eyes_closed', 'face', 'mouth'])
    expect(document.items.find((entry) => entry.id === 'eyes')?.visible).toBe(true)
    expect(document.items.find((entry) => entry.id === 'eyes_closed')?.visible).toBe(false)

    expect([...resolveLayerVisibility(document, 'unknown')].sort()).toEqual([...neutral].sort())
  })

  it('excludes state-only layers from required role validation', () => {
    const withoutBaseEyes = state({
      items: state().items.filter((entry) => entry.id !== 'eyes'),
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['eyes_closed'],
          hideLayerIds: [],
          source: 'auto',
          editRunId: 'l2drun_pending'
        }
      ]
    })
    const recomputed = applyLayerOperations(withoutBaseEyes, [
      { type: 'set_opacity', layerId: 'body', opacity: 1 }
    ])
    expect(recomputed.validation.blockers).toEqual(['missing required layer role: eyes'])
  })
})

describe('layer state operations', () => {
  it('inserts add_layer after the requested anchor and rejects missing anchors', () => {
    const base = state()
    const added: Live2DLayerDocumentItem = item({
      id: 'hair_back',
      name: 'back hair',
      role: 'hair_back',
      visible: true,
      source: { kind: 'missing_layer' }
    })
    const next = applyLayerOperations(base, [{ type: 'add_layer', layer: added, afterLayerId: 'face' }])
    expect(next.items.map((entry) => entry.id)).toEqual([
      'body',
      'face',
      'hair_back',
      'eyes',
      'mouth',
      'eyes_closed'
    ])
    const validation = validateLayerOperations(base, [
      { type: 'add_layer', layer: added, afterLayerId: 'missing' }
    ])
    expect(validation.blockers).toContainEqual(
      expect.objectContaining({ code: 'LAYER_NOT_FOUND', layerId: 'missing' })
    )
  })

  it('adds a layer state with source defaults and validates show/hide references', () => {
    const base = state({ layerStates: undefined })
    const operations: LayerOperation[] = [
      {
        type: 'add_layer',
        layer: item({
          id: 'mouth_open',
          name: 'open',
          role: 'mouth',
          visible: false,
          source: { kind: 'layer_state' }
        })
      },
      {
        type: 'add_layer_state',
        state: {
          id: 'mouth.open',
          label: '张嘴',
          showLayerIds: ['mouth_open'],
          hideLayerIds: ['mouth']
        }
      }
    ]
    const next = applyLayerOperations(base, operations, { actor: 'ai' })
    expect(next.layerStates).toEqual([
      {
        id: 'mouth.open',
        label: '张嘴',
        showLayerIds: ['mouth_open'],
        hideLayerIds: ['mouth'],
        source: 'manual',
        editRunId: 'pending'
      }
    ])
    expect(resolveLayerVisibility(next, 'mouth.open').has('mouth_open')).toBe(true)
    expect(resolveLayerVisibility(next, 'mouth.open').has('mouth')).toBe(false)

    expect(() =>
      applyLayerOperations(base, [
        {
          type: 'add_layer_state',
          state: {
            id: 'bad',
            label: '坏',
            showLayerIds: ['missing'],
            hideLayerIds: []
          }
        }
      ])
    ).toThrow(LayerOperationError)

    const duplicate = validateLayerOperations(base, [
      {
        type: 'add_layer_state',
        state: {
          id: 'mouth.open',
          label: '张嘴',
          showLayerIds: ['mouth'],
          hideLayerIds: []
        }
      },
      {
        type: 'add_layer_state',
        state: {
          id: 'mouth.open',
          label: '张嘴2',
          showLayerIds: ['mouth'],
          hideLayerIds: []
        }
      }
    ])
    expect(duplicate.valid).toBe(false)
    expect(duplicate.blockers[0]?.code).toBe('LAYER_STATE_INVALID')
  })
})

describe('layer state output contract', () => {
  it('requires ready results to provide layers and failed results to give a reason', () => {
    expect(
      live2dLayerStateOutputSchema.parse({
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [
          {
            id: 'eyes.closed',
            kind: 'add_layer_state',
            label: '闭眼',
            status: 'ready',
            hideLayerIds: ['eyes'],
            newLayers: [
              {
                role: 'eyes',
                name: '闭眼',
                bbox: [0, 0, 10, 10],
                pixelAssetId: 'ast_pixel',
                previewAssetId: 'ast_preview'
              }
            ]
          },
          {
            id: 'smile',
            kind: 'add_layer_state',
            label: '微笑',
            status: 'failed',
            failureReason: '参考图不足',
            evidence: { referenceAssetIds: [] }
          }
        ]
      }).results
    ).toHaveLength(2)

    expect(
      live2dLayerStateOutputSchema.safeParse({
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [{ id: 'smile', kind: 'add_layer_state', label: '微笑', status: 'failed' }]
      }).success
    ).toBe(false)

    expect(
      live2dLayerStateOutputSchema.safeParse({
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [
          {
            id: 'hair.back',
            kind: 'add_layer',
            label: '后发',
            status: 'ready',
            newLayers: [
              {
                role: 'hair_back',
                name: '后发',
                bbox: [0, 0, 10, 10],
                pixelAssetId: 'ast_pixel',
                previewAssetId: 'ast_preview'
              }
            ]
          }
        ]
      }).success
    ).toBe(false)

    expect(
      live2dLayerStateOutputSchema.safeParse({
        schemaVersion: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        results: [
          {
            id: 'eyes.closed',
            kind: 'add_layer_state',
            label: '闭眼',
            status: 'ready',
            hideLayerIds: [],
            newLayers: [
              {
                role: 'eyes',
                name: '闭眼',
                bbox: [0, 0, 10, 10],
                pixelAssetId: 'ast_pixel',
                previewAssetId: 'ast_preview',
                afterLayerId: 'eyes'
              }
            ]
          }
        ]
      }).success
    ).toBe(false)
  })

  it('validates the state run request without requiring target layers', () => {
    expect(
      startLive2DLayerStateRunInputSchema.parse({
        intent: '生成闭眼和微笑表情',
        expectedDocumentRowVersion: 3
      })
    ).toMatchObject({ intent: '生成闭眼和微笑表情', expectedDocumentRowVersion: 3 })
    expect(
      startLive2DLayerStateRunInputSchema.safeParse({
        intent: 'x',
        expectedDocumentRowVersion: 0
      }).success
    ).toBe(false)
  })
})
