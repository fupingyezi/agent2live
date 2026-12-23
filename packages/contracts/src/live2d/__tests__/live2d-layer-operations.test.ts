import { describe, expect, it } from 'vitest'
import {
  LAYER_OPERATION_BATCH_LIMIT,
  LayerOperationError,
  applyLayerOperations,
  layerOperationSchema,
  layerOperationsSchema,
  validateLayerOperations,
  type LayerOperation
} from '../live2d-layer-operations'
import {
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '../live2d-layers'

const baseItem = {
  id: 'l1',
  name: 'body',
  role: 'body' as const,
  bbox: [0, 0, 100, 200] as [number, number, number, number],
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  previewAssetId: 'ast_preview_body',
  locked: false
}

function layerItem(overrides: Partial<Live2DLayerDocumentItem> = {}): Live2DLayerDocumentItem {
  return { ...baseItem, ...overrides }
}

function layerDocument(): Live2DLayerDocumentState {
  return {
    schema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    sourceKind: 'psd_import',
    width: 100,
    height: 200,
    bindingReadyPsdAssetId: 'psd_source',
    previewSpace: 'document',
    layerStates: [],
    items: [
      layerItem(),
      layerItem({ id: 'l2', name: 'face', role: 'face' }),
      layerItem({ id: 'l3', name: 'eyes', role: 'eyes', bbox: [0, 0, 80, 30] }),
      layerItem({ id: 'l4', name: 'mouth', role: 'mouth', bbox: [0, 0, 40, 20], locked: true })
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

function idsOf(state: Live2DLayerDocumentState): string[] {
  return state.items.map((item) => item.id)
}

function itemById(state: Live2DLayerDocumentState, id: string): Live2DLayerDocumentItem {
  const item = state.items.find((candidate) => candidate.id === id)
  if (item === undefined) throw new Error(`missing layer in test state: ${id}`)
  return item
}

describe('layerOperationSchema', () => {
  it('accepts every operation variant', () => {
    const operations: LayerOperation[] = [
      { type: 'rename_layer', layerId: 'l1', name: 'torso' },
      { type: 'set_visibility', layerId: 'l1', visible: false },
      { type: 'set_locked', layerId: 'l1', locked: true },
      { type: 'set_opacity', layerId: 'l1', opacity: 0.5 },
      { type: 'reorder_layer', layerId: 'l1', toIndex: 2 },
      { type: 'remove_layer', layerId: 'l1' },
      { type: 'add_layer', layer: layerItem({ id: 'l5', name: 'hair' }) },
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_pixels',
        width: 100,
        height: 200
      },
      { type: 'set_selection_result', layerId: 'l1', maskAssetId: 'ast_mask' }
    ]
    expect(layerOperationsSchema.parse(operations)).toHaveLength(operations.length)
    expect(
      layerOperationSchema.parse({ type: 'set_selection_result', layerId: 'l1', maskAssetId: null })
    ).toEqual({ type: 'set_selection_result', layerId: 'l1', maskAssetId: null })
  })

  it('rejects unknown fields and out-of-range values', () => {
    const invalid = [
      { type: 'rename_layer', layerId: 'l1', name: 'x', extra: true },
      { type: 'rename_layer', layerId: 'l1', name: '' },
      { type: 'rename_layer', layerId: 'l1', name: 'a'.repeat(256) },
      { type: 'rename_layer', layerId: '', name: 'x' },
      { type: 'set_visibility', layerId: 'l1', visible: 'yes' },
      { type: 'set_opacity', layerId: 'l1', opacity: 1.5 },
      { type: 'set_opacity', layerId: 'l1', opacity: -0.1 },
      { type: 'reorder_layer', layerId: 'l1', toIndex: -1 },
      { type: 'reorder_layer', layerId: 'l1', toIndex: 1.5 },
      { type: 'replace_layer_pixels', layerId: 'l1', assetId: 'ast_x', width: 0, height: 10 },
      { type: 'replace_layer_pixels', layerId: 'l1', assetId: 'ast_x', width: 10, height: 0 },
      { type: 'replace_layer_pixels', layerId: 'l1', assetId: '', width: 10, height: 10 },
      { type: 'set_selection_result', layerId: 'l1', maskAssetId: '' },
      { type: 'unknown_operation', layerId: 'l1' }
    ]
    for (const operation of invalid) {
      expect(layerOperationSchema.safeParse(operation).success).toBe(false)
    }
  })

  it('validates the whole layer item when adding a layer', () => {
    expect(
      layerOperationSchema.safeParse({
        type: 'add_layer',
        layer: { ...layerItem(), role: 'hair' }
      }).success
    ).toBe(false)
    expect(
      layerOperationSchema.safeParse({
        type: 'add_layer',
        layer: { ...layerItem(), opacity: 2 }
      }).success
    ).toBe(false)
    expect(
      layerOperationSchema.safeParse({
        type: 'add_layer',
        layer: { ...layerItem(), bbox: [10, 10, 0, 0] }
      }).success
    ).toBe(false)
    expect(
      layerOperationSchema.safeParse({
        type: 'add_layer',
        layer: { ...layerItem(), extra: true }
      }).success
    ).toBe(false)
    expect(
      layerOperationSchema.safeParse({
        type: 'add_layer',
        layer: { ...layerItem(), blendMode: 'x'.repeat(41) }
      }).success
    ).toBe(false)
  })

  it('bounds a single batch', () => {
    const operation = { type: 'remove_layer', layerId: 'l1' }
    expect(layerOperationsSchema.safeParse([]).success).toBe(false)
    expect(
      layerOperationsSchema.safeParse(Array.from({ length: LAYER_OPERATION_BATCH_LIMIT }, () => operation))
        .success
    ).toBe(true)
    expect(
      layerOperationsSchema.safeParse(
        Array.from({ length: LAYER_OPERATION_BATCH_LIMIT + 1 }, () => operation)
      ).success
    ).toBe(false)
    expect(LAYER_OPERATION_BATCH_LIMIT).toBe(100)
  })
})

describe('layer document item asset references', () => {
  it('accepts optional pixel and selection references on a layer item', () => {
    const parsed = live2dLayerDocumentStateSchema.parse({
      ...layerDocument(),
      items: [
        layerItem({
          pixelAssetId: 'ast_pixels',
          selectionMaskAssetId: null
        }),
        layerItem({ id: 'l2', name: 'face', role: 'face', selectionMaskAssetId: 'ast_mask' })
      ]
    })
    expect(parsed.items[0]?.pixelAssetId).toBe('ast_pixels')
    expect(parsed.items[0]?.selectionMaskAssetId).toBeNull()
    expect(parsed.items[1]?.selectionMaskAssetId).toBe('ast_mask')
    expect(parsed.items[1]?.pixelAssetId).toBeUndefined()
  })

  it('still rejects unknown item fields', () => {
    expect(() =>
      live2dLayerDocumentStateSchema.parse({
        ...layerDocument(),
        items: [{ ...layerItem(), paintedPixels: true }]
      })
    ).toThrow()
  })
})

describe('applyLayerOperations', () => {
  it('does not mutate the input state or operations', () => {
    const state = deepFreeze(layerDocument())
    const operations = deepFreeze([
      { type: 'rename_layer', layerId: 'l1', name: 'torso' },
      { type: 'set_opacity', layerId: 'l1', opacity: 0.25 },
      { type: 'reorder_layer', layerId: 'l1', toIndex: 1 },
      { type: 'remove_layer', layerId: 'l3' },
      { type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_mask' }
    ])
    const next = applyLayerOperations(state, operations)
    expect(next).not.toBe(state)
    expect(state.items[0]?.name).toBe('body')
    expect(state.items).toHaveLength(4)
    expect(idsOf(state)).toEqual(['l1', 'l2', 'l3', 'l4'])
    expect(idsOf(next)).toEqual(['l2', 'l1', 'l4'])
  })

  it('replaces pixels and the preview reference together when declared', () => {
    const replaced = applyLayerOperations(layerDocument(), [
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_pixels',
        previewAssetId: 'ast_preview_pixels',
        width: 100,
        height: 200
      }
    ])
    expect(itemById(replaced, 'l1')).toMatchObject({
      pixelAssetId: 'ast_pixels',
      previewAssetId: 'ast_preview_pixels'
    })

    const pixelsOnly = applyLayerOperations(layerDocument(), [
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_pixels',
        width: 100,
        height: 200
      }
    ])
    expect(itemById(pixelsOnly, 'l1').previewAssetId).toBe('ast_preview_body')
  })

  it('renames, toggles visibility, opacity and locking in place', () => {
    const renamed = applyLayerOperations(layerDocument(), [
      { type: 'rename_layer', layerId: 'l1', name: 'torso' }
    ])
    expect(itemById(renamed, 'l1')).toMatchObject({
      id: 'l1',
      name: 'torso',
      role: 'body',
      previewAssetId: 'ast_preview_body',
      locked: false
    })
    expect(idsOf(renamed)).toEqual(['l1', 'l2', 'l3', 'l4'])

    const hidden = applyLayerOperations(layerDocument(), [
      { type: 'set_visibility', layerId: 'l2', visible: false }
    ])
    expect(itemById(hidden, 'l2').visible).toBe(false)

    const transparent = applyLayerOperations(layerDocument(), [
      { type: 'set_opacity', layerId: 'l1', opacity: 0 }
    ])
    expect(itemById(transparent, 'l1').opacity).toBe(0)

    const locked = applyLayerOperations(layerDocument(), [
      { type: 'set_locked', layerId: 'l1', locked: true }
    ])
    expect(itemById(locked, 'l1').locked).toBe(true)
  })

  it('reorders layers by final index while keeping item identity', () => {
    const forward = applyLayerOperations(layerDocument(), [
      { type: 'reorder_layer', layerId: 'l1', toIndex: 3 }
    ])
    expect(idsOf(forward)).toEqual(['l2', 'l3', 'l4', 'l1'])
    expect(itemById(forward, 'l1').name).toBe('body')

    const backward = applyLayerOperations(layerDocument(), [
      { type: 'reorder_layer', layerId: 'l4', toIndex: 0 }
    ])
    expect(idsOf(backward)).toEqual(['l4', 'l1', 'l2', 'l3'])

    const stationary = applyLayerOperations(layerDocument(), [
      { type: 'reorder_layer', layerId: 'l2', toIndex: 1 }
    ])
    expect(idsOf(stationary)).toEqual(['l1', 'l2', 'l3', 'l4'])

    const last = applyLayerOperations(layerDocument(), [{ type: 'reorder_layer', layerId: 'l1', toIndex: 3 }])
    expect(itemById(last, 'l1').id).toBe('l1')
  })

  it('removes a layer and recomputes the state validation', () => {
    const next = applyLayerOperations(layerDocument(), [{ type: 'remove_layer', layerId: 'l2' }])
    expect(idsOf(next)).toEqual(['l1', 'l3', 'l4'])
    expect(next.validation.passed).toBe(false)
    expect(next.validation.blockers).toContain('missing required layer role: face')
  })

  it('adds the provided layer item at the end', () => {
    const added = layerItem({ id: 'l5', name: 'hair', role: 'hair_front', bbox: [0, 0, 50, 50] })
    const next = applyLayerOperations(layerDocument(), [{ type: 'add_layer', layer: added }])
    expect(idsOf(next)).toEqual(['l1', 'l2', 'l3', 'l4', 'l5'])
    expect(itemById(next, 'l5')).toEqual(added)
    expect(next.validation.warnings).not.toContain('layer has no semantic role: l5')
  })

  it('replaces pixels only when the asset size matches the layer bbox', () => {
    const next = applyLayerOperations(layerDocument(), [
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_pixels',
        width: 100,
        height: 200
      }
    ])
    expect(itemById(next, 'l1')).toMatchObject({
      pixelAssetId: 'ast_pixels',
      previewAssetId: 'ast_preview_body'
    })
    expect(live2dLayerDocumentStateSchema.parse(next)).toEqual(next)

    const validation = validateLayerOperations(layerDocument(), [
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_pixels',
        width: 99,
        height: 200
      }
    ])
    expect(validation.valid).toBe(false)
    expect(validation.blockers[0]?.code).toBe('ASSET_INVALID')
    expect(() =>
      applyLayerOperations(layerDocument(), [
        {
          type: 'replace_layer_pixels',
          layerId: 'l1',
          assetId: 'ast_pixels',
          width: 99,
          height: 200
        }
      ])
    ).toThrow(LayerOperationError)
  })

  it('stores and clears a selection mask reference', () => {
    const selected = applyLayerOperations(layerDocument(), [
      { type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_mask' }
    ])
    expect(itemById(selected, 'l2').selectionMaskAssetId).toBe('ast_mask')

    const cleared = applyLayerOperations(selected, [
      { type: 'set_selection_result', layerId: 'l2', maskAssetId: null }
    ])
    expect(itemById(cleared, 'l2').selectionMaskAssetId).toBeNull()
  })

  it('applies a batch sequentially against the evolving state', () => {
    const next = applyLayerOperations(layerDocument(), [
      { type: 'add_layer', layer: layerItem({ id: 'l5', name: 'hair', role: 'hair_back' }) },
      { type: 'rename_layer', layerId: 'l5', name: 'back hair' },
      { type: 'remove_layer', layerId: 'l3' },
      { type: 'reorder_layer', layerId: 'l5', toIndex: 0 }
    ])
    expect(idsOf(next)).toEqual(['l5', 'l1', 'l2', 'l4'])
    expect(itemById(next, 'l5').name).toBe('back hair')
  })
})

describe('validateLayerOperations', () => {
  it('reports unknown layer ids without throwing', () => {
    const validation = validateLayerOperations(layerDocument(), [
      { type: 'rename_layer', layerId: 'missing', name: 'x' },
      { type: 'remove_layer', layerId: 'missing' },
      { type: 'set_opacity', layerId: 'missing', opacity: 0.5 }
    ])
    expect(validation.valid).toBe(false)
    expect(validation.blockers.map((blocker) => blocker.code)).toEqual([
      'LAYER_NOT_FOUND',
      'LAYER_NOT_FOUND',
      'LAYER_NOT_FOUND'
    ])
    expect(validation.warnings).toEqual([])
    expect(() =>
      applyLayerOperations(layerDocument(), [{ type: 'rename_layer', layerId: 'missing', name: 'x' }])
    ).toThrow(LayerOperationError)
  })

  it('reports malformed and unknown operations with stable codes', () => {
    const validation = validateLayerOperations(layerDocument(), [
      { type: 'explode_layer', layerId: 'l1' },
      { type: 'add_layer', layer: { ...layerItem({ id: 'l5' }), previewAssetId: '' } },
      { type: 'add_layer', layer: { ...layerItem({ id: 'l6' }), role: 'hair' } },
      { type: 'set_opacity', layerId: 'l1', opacity: 3 }
    ])
    expect(validation.blockers.map((blocker) => blocker.code)).toEqual([
      'OPERATION_UNKNOWN',
      'ASSET_INVALID',
      'OPERATION_UNKNOWN',
      'OPERATION_UNKNOWN'
    ])
  })

  it('rejects duplicate ids when adding a layer', () => {
    const validation = validateLayerOperations(layerDocument(), [
      { type: 'add_layer', layer: layerItem({ id: 'l2' }) }
    ])
    expect(validation.blockers[0]?.code).toBe('LAYER_DUPLICATE_ID')
    expect(validation.blockers[0]?.layerId).toBe('l2')
  })

  it('rejects out-of-range reorder targets and removing the last layer', () => {
    const outOfRange = validateLayerOperations(layerDocument(), [
      { type: 'reorder_layer', layerId: 'l1', toIndex: 4 }
    ])
    expect(outOfRange.blockers[0]?.code).toBe('INVALID_INDEX')

    const singleLayer: Live2DLayerDocumentState = {
      ...layerDocument(),
      items: [layerItem()]
    }
    const lastLayer = validateLayerOperations(singleLayer, [{ type: 'remove_layer', layerId: 'l1' }])
    expect(lastLayer.blockers[0]?.code).toBe('INVALID_INDEX')
  })

  it('prevents AI edits of locked layers but lets the user unlock them', () => {
    const lockedTargets: LayerOperation[] = [
      { type: 'rename_layer', layerId: 'l4', name: 'smile' },
      { type: 'set_visibility', layerId: 'l4', visible: false },
      { type: 'set_opacity', layerId: 'l4', opacity: 0.5 },
      { type: 'reorder_layer', layerId: 'l4', toIndex: 0 },
      { type: 'remove_layer', layerId: 'l4' },
      {
        type: 'replace_layer_pixels',
        layerId: 'l4',
        assetId: 'ast_pixels',
        width: 40,
        height: 20
      },
      { type: 'set_selection_result', layerId: 'l4', maskAssetId: 'ast_mask' },
      { type: 'set_locked', layerId: 'l4', locked: false }
    ]
    for (const operation of lockedTargets) {
      const validation = validateLayerOperations(layerDocument(), [operation], { actor: 'ai' })
      expect(validation.valid).toBe(false)
      expect(validation.blockers[0]?.code).toBe('LAYER_LOCKED')
      expect(() => applyLayerOperations(layerDocument(), [operation], { actor: 'ai' })).toThrow(
        LayerOperationError
      )
    }

    const unlocked = applyLayerOperations(
      layerDocument(),
      [{ type: 'set_locked', layerId: 'l4', locked: false }],
      { actor: 'user' }
    )
    expect(itemById(unlocked, 'l4').locked).toBe(false)
    const renamed = applyLayerOperations(unlocked, [{ type: 'rename_layer', layerId: 'l4', name: 'smile' }], {
      actor: 'ai'
    })
    expect(itemById(renamed, 'l4').name).toBe('smile')
  })

  it('defaults the actor to user', () => {
    const next = applyLayerOperations(layerDocument(), [{ type: 'set_locked', layerId: 'l4', locked: false }])
    expect(itemById(next, 'l4').locked).toBe(false)
  })

  it('lets AI edit unlocked layers and add unlocked layers', () => {
    const next = applyLayerOperations(
      layerDocument(),
      [
        { type: 'rename_layer', layerId: 'l1', name: 'torso' },
        { type: 'add_layer', layer: layerItem({ id: 'l5', name: 'hair', role: 'hair_front' }) }
      ],
      { actor: 'ai' }
    )
    expect(itemById(next, 'l1').name).toBe('torso')
    expect(itemById(next, 'l5').role).toBe('hair_front')
  })

  it('reports missing required roles and other-role warnings after edits', () => {
    const withoutEyes = applyLayerOperations(layerDocument(), [
      { type: 'remove_layer', layerId: 'l3' },
      { type: 'add_layer', layer: layerItem({ id: 'l5', name: 'misc', role: 'other' }) }
    ])
    expect(withoutEyes.validation).toEqual({
      passed: false,
      blockers: ['missing required layer role: eyes'],
      warnings: ['layer has no semantic role: l5']
    })
    expect(withoutEyes.validation.passed).toBe(false)
  })
})

describe('remove_layer and layer states', () => {
  function stateDocument(): Live2DLayerDocumentState {
    const base = layerDocument()
    return {
      ...base,
      items: [
        ...base.items,
        layerItem({
          id: 'l5',
          name: 'closed eyes',
          role: 'eyes',
          source: { kind: 'layer_state' }
        })
      ],
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['l5'],
          hideLayerIds: ['l3'],
          source: 'auto',
          editRunId: 'run-1'
        }
      ]
    }
  }

  it('drops a state whose only visible layer is removed', () => {
    const next = applyLayerOperations(stateDocument(), [{ type: 'remove_layer', layerId: 'l5' }])
    expect(next.items.some((item) => item.id === 'l5')).toBe(false)
    expect(next.layerStates).toEqual([])
    expect(live2dLayerDocumentStateSchema.safeParse(next).success).toBe(true)
  })

  it('prunes removed base layers from state visibility lists', () => {
    const next = applyLayerOperations(stateDocument(), [{ type: 'remove_layer', layerId: 'l3' }])
    expect(next.layerStates).toEqual([
      {
        id: 'eyes.closed',
        label: '闭眼',
        showLayerIds: ['l5'],
        hideLayerIds: [],
        source: 'auto',
        editRunId: 'run-1'
      }
    ])
    expect(live2dLayerDocumentStateSchema.safeParse(next).success).toBe(true)
  })
})
