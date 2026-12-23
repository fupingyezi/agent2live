import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import {
  cutPathFragmentModelRef,
  cutPathHashOf,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../../../platform/errors'
import {
  applyLayerOperationBatch,
  createKnownImageAssetLookup,
  createLayerOperationAssetLookup,
  validateLayerEvidenceAssets,
  type LayerOperationAssetLookup,
  type KnownLayerImageAsset
} from '../operation-validator'

const RUN_ID = 'arun_layer_test'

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

const PNG_100_200: KnownLayerImageAsset = {
  id: 'ast_pixels',
  width: 100,
  height: 200,
  sourceRef: `live2d-layer-asset:${RUN_ID}`
}

function knownAssets(): LayerOperationAssetLookup {
  return createKnownImageAssetLookup([
    PNG_100_200,
    { id: 'ast_mask', width: 100, height: 200 },
    { id: 'ast_preview_new', width: 100, height: 200, sourceRef: `live2d-layer-asset:${RUN_ID}` },
    { id: 'ast_pixels_new', width: 100, height: 200, sourceRef: `live2d-layer-asset:${RUN_ID}` },
    { id: 'ast_selection_new', width: 100, height: 200 },
    { id: 'ast_preview_body', width: 100, height: 200 },
    { id: 'ast_jpeg', mediaType: 'image/jpeg', width: 100, height: 200 },
    { id: 'ast_webp', mediaType: 'image/webp', width: 100, height: 200 },
    { id: 'ast_wrong_size', width: 10, height: 10, sourceRef: `live2d-layer-asset:${RUN_ID}` },
    { id: 'ast_ai_selection', width: 100, height: 200, sourceRef: `live2d-layer-asset:${RUN_ID}` },
    { id: 'ast_other_doc_preview', width: 100, height: 200, sourceRef: 'live2d-layer-preview:l2ddoc_other' },
    { id: 'ast_sandbox', width: 100, height: 200, sourceRef: 'sandbox:asin_1' },
    { id: 'ast_sandbox_foreign', width: 100, height: 200, sourceRef: 'sandbox:asin_foreign' }
  ])
}

const AI_RUN = { id: RUN_ID }

function captureAppError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected operation validation to fail')
}

function replaceOperation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'replace_layer_pixels',
    layerId: 'l1',
    assetId: 'ast_pixels',
    width: 100,
    height: 200,
    ...overrides
  }
}

describe('applyLayerOperationBatch', () => {
  it('parses the stored document and applies a user batch', () => {
    const stored = layerDocument()
    const next = applyLayerOperationBatch({
      storedState: stored,
      actor: 'user',
      lookupAsset: knownAssets(),
      operations: [
        { type: 'rename_layer', layerId: 'l1', name: 'torso' },
        replaceOperation(),
        { type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_mask' }
      ]
    })
    expect(next.items[0]).toMatchObject({
      id: 'l1',
      name: 'torso',
      pixelAssetId: 'ast_pixels'
    })
    expect(next.items[1]?.selectionMaskAssetId).toBe('ast_mask')
    expect(stored.items[0]?.name).toBe('body')
    expect(stored.items[0]?.pixelAssetId).toBeUndefined()
  })

  it('replaces the preview together with pixels when the operation declares one', () => {
    const next = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'user',
      lookupAsset: knownAssets(),
      operations: [replaceOperation({ previewAssetId: 'ast_pixels' })]
    })
    expect(next.items[0]).toMatchObject({
      pixelAssetId: 'ast_pixels',
      previewAssetId: 'ast_pixels'
    })
  })

  it('rejects a stored state that is not a layer document', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: { schema: LIVE2D_LAYER_DOCUMENT_SCHEMA, items: [] },
        lookupAsset: knownAssets(),
        operations: [{ type: 'rename_layer', layerId: 'l1', name: 'x' }]
      })
    )
    expect(error.code).toBe('REQUEST_INVALID')
    expect(error.details.reason).toContain('stored layer document state')
  })

  it('rejects malformed operation payloads with field issues', () => {
    const missingField = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [{ type: 'rename_layer', layerId: 'l1' }]
      })
    )
    expect(missingField.code).toBe('REQUEST_INVALID')
    expect(Array.isArray(missingField.details.issues)).toBe(true)

    const emptyBatch = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: []
      })
    )
    expect(emptyBatch.code).toBe('REQUEST_INVALID')

    const extraKey = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [{ type: 'rename_layer', layerId: 'l1', name: 'x', extra: true }]
      })
    )
    expect(extraKey.code).toBe('REQUEST_INVALID')
  })

  it('enforces the locked-layer rule for the AI actor', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'ai',
        run: AI_RUN,
        lookupAsset: knownAssets(),
        operations: [{ type: 'rename_layer', layerId: 'l4', name: 'smile' }]
      })
    )
    expect(error.code).toBe('REQUEST_INVALID')
    expect(String(error.details.reason)).toContain('LAYER_LOCKED')
  })

  it('lets the user unlock a layer before an AI edit', () => {
    const unlocked = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'user',
      lookupAsset: knownAssets(),
      operations: [{ type: 'set_locked', layerId: 'l4', locked: false }]
    })
    expect(unlocked.items.find((item) => item.id === 'l4')?.locked).toBe(false)

    const renamed = applyLayerOperationBatch({
      storedState: unlocked,
      actor: 'ai',
      run: AI_RUN,
      lookupAsset: knownAssets(),
      operations: [{ type: 'rename_layer', layerId: 'l4', name: 'smile' }]
    })
    expect(renamed.items.find((item) => item.id === 'l4')?.name).toBe('smile')
  })

  it('reports contract blockers as request errors', () => {
    const missingLayer = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [{ type: 'remove_layer', layerId: 'missing' }]
      })
    )
    expect(String(missingLayer.details.reason)).toContain('LAYER_NOT_FOUND')

    const sizeMismatch = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [replaceOperation({ width: 10, height: 10 })]
      })
    )
    expect(String(sizeMismatch.details.reason)).toContain('expected 10x10')
  })
})

describe('asset registration', () => {
  it('rejects unregistered pixel replacement assets', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [replaceOperation({ assetId: 'ast_unknown' })]
      })
    )
    expect(error.code).toBe('REQUEST_INVALID')
    expect(String(error.details.reason)).toContain('ast_unknown')
  })

  it('rejects JPEG and WebP assets for pixels, previews and selections', () => {
    for (const assetId of ['ast_jpeg', 'ast_webp']) {
      const error = captureAppError(() =>
        applyLayerOperationBatch({
          storedState: layerDocument(),
          lookupAsset: knownAssets(),
          operations: [replaceOperation({ assetId })]
        })
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(String(error.details.reason)).toContain('image/png')
    }
    const selection = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [{ type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_jpeg' }]
      })
    )
    expect(String(selection.details.reason)).toContain('image/png')
  })

  it('requires the actual asset dimensions to equal the declared and target sizes', () => {
    const wrongAsset = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [replaceOperation({ assetId: 'ast_wrong_size' })]
      })
    )
    expect(String(wrongAsset.details.reason)).toContain('10x10')

    const wrongBbox = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [replaceOperation({ layerId: 'l3', assetId: 'ast_wrong_size', width: 80, height: 30 })]
      })
    )
    expect(String(wrongBbox.details.reason)).toContain('10x10')
  })

  it('checks selection masks, added layers and their asset references', () => {
    const missingMask = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [{ type: 'set_selection_result', layerId: 'l1', maskAssetId: 'ast_mask_new' }]
      })
    )
    expect(String(missingMask.details.reason)).toContain('ast_mask_new')

    const added = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'user',
      lookupAsset: knownAssets(),
      operations: [
        {
          type: 'add_layer',
          layer: layerItem({
            id: 'l5',
            name: 'hair',
            role: 'hair_front',
            previewAssetId: 'ast_preview_new',
            pixelAssetId: 'ast_pixels_new',
            selectionMaskAssetId: 'ast_selection_new'
          })
        }
      ]
    })
    expect(added.items.at(-1)).toMatchObject({ id: 'l5', pixelAssetId: 'ast_pixels_new' })

    const missingPreview = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [
          {
            type: 'add_layer',
            layer: layerItem({
              id: 'l5',
              name: 'hair',
              role: 'hair_front',
              previewAssetId: 'ast_preview_missing'
            })
          }
        ]
      })
    )
    expect(String(missingPreview.details.reason)).toContain('ast_preview_missing')
  })

  it('rejects added layers whose assets do not match the new bbox', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'user',
        lookupAsset: knownAssets(),
        operations: [
          {
            type: 'add_layer',
            layer: layerItem({
              id: 'l5',
              name: 'hair',
              role: 'hair_front',
              previewAssetId: 'ast_wrong_size',
              pixelAssetId: 'ast_wrong_size',
              bbox: [0, 0, 100, 200]
            })
          }
        ]
      })
    )
    expect(String(error.details.reason)).toContain('ast_wrong_size')
  })
})

describe('AI asset provenance', () => {
  it('rejects newly referenced assets that are neither run-generated nor in the frozen base', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'ai',
        run: AI_RUN,
        lookupAsset: knownAssets(),
        operations: [replaceOperation({ assetId: 'ast_other_doc_preview' })]
      })
    )
    expect(String(error.details.reason)).toContain('not generated by this run')

    const upload = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'ai',
        run: AI_RUN,
        lookupAsset: createKnownImageAssetLookup([
          { id: 'ast_pixels', width: 100, height: 200, sourceRef: null }
        ]),
        operations: [replaceOperation()]
      })
    )
    expect(String(upload.details.reason)).toContain('not generated by this run')
  })

  it('accepts base-referenced assets and run-generated assets', () => {
    const baseReferenced = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'ai',
      run: AI_RUN,
      lookupAsset: knownAssets(),
      operations: [replaceOperation({ assetId: 'ast_preview_body' })]
    })
    expect(baseReferenced.items[0]?.pixelAssetId).toBe('ast_preview_body')

    const generated = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'ai',
      run: { id: RUN_ID, assetRunIds: ['arun_child_script'] },
      lookupAsset: createKnownImageAssetLookup([
        {
          id: 'ast_pixels',
          width: 100,
          height: 200,
          sourceRef: 'live2d-layer-asset:arun_child_script'
        }
      ]),
      operations: [replaceOperation()]
    })
    expect(generated.items[0]?.pixelAssetId).toBe('ast_pixels')

    const foreign = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'ai',
        run: { id: RUN_ID, assetRunIds: ['arun_child_script'] },
        lookupAsset: createKnownImageAssetLookup([
          {
            id: 'ast_foreign',
            width: 100,
            height: 200,
            sourceRef: 'live2d-layer-asset:arun_other'
          }
        ]),
        operations: [replaceOperation({ assetId: 'ast_foreign' })]
      })
    )
    expect(String(foreign.details.reason)).toContain('not generated by this run')
  })

  it('rejects AI-generated selection masks but accepts user-provided ones', () => {
    const aiMask = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        actor: 'ai',
        run: AI_RUN,
        lookupAsset: knownAssets(),
        operations: [{ type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_ai_selection' }]
      })
    )
    expect(String(aiMask.details.reason)).toContain('user-provided')

    const userMask = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'ai',
      run: AI_RUN,
      lookupAsset: knownAssets(),
      operations: [{ type: 'set_selection_result', layerId: 'l2', maskAssetId: 'ast_mask' }]
    })
    expect(userMask.items[1]?.selectionMaskAssetId).toBe('ast_mask')
  })
})

describe('layer evidence assets', () => {
  it('accepts previews for the same document and run-generated assets', () => {
    const lookup = createKnownImageAssetLookup([
      { id: 'ast_before', width: 100, height: 200, sourceRef: 'live2d-layer-preview:l2ddoc_one' },
      {
        id: 'ast_generated',
        width: 100,
        height: 200,
        sourceRef: 'live2d-layer-asset:arun_child_script'
      }
    ])
    expect(() =>
      validateLayerEvidenceAssets(['ast_before', 'ast_generated'], lookup, {
        documentId: 'l2ddoc_one',
        run: { id: RUN_ID, assetRunIds: ['arun_child_script'] }
      })
    ).not.toThrow()
    const foreign = captureAppError(() =>
      validateLayerEvidenceAssets(['ast_generated'], lookup, {
        documentId: 'l2ddoc_one',
        run: { id: RUN_ID, assetRunIds: ['arun_other'] }
      })
    )
    expect(foreign.code).toBe('REQUEST_INVALID')
  })

  it('rejects uploads, other-document previews and non-PNG evidence', () => {
    const lookup = createKnownImageAssetLookup([
      { id: 'ast_upload', width: 100, height: 200 },
      { id: 'ast_other', width: 100, height: 200, sourceRef: 'live2d-layer-preview:l2ddoc_other' },
      { id: 'ast_jpeg', mediaType: 'image/jpeg', width: 100, height: 200, sourceRef: 'sandbox:asin_1' }
    ])
    for (const assetId of ['ast_upload', 'ast_other', 'ast_jpeg']) {
      const error = captureAppError(() =>
        validateLayerEvidenceAssets([assetId], lookup, { documentId: 'l2ddoc_one' })
      )
      expect(error.code).toBe('REQUEST_INVALID')
    }
  })
})

describe('createLayerOperationAssetLookup', () => {
  it('reads media type, dimensions and the full provenance source chain', () => {
    const db = new Database(':memory:')
    try {
      db.exec(
        'create table assets (id text primary key, media_type text not null, width integer, height integer)'
      )
      db.exec(
        `create table asset_provenance (id text primary key, asset_id text not null,
         source_kind text not null, original_name text, source_ref text, license text,
         consent text, model_ref text, created_at integer not null)`
      )
      const insertAsset = db.prepare('insert into assets (id, media_type, width, height) values (?, ?, ?, ?)')
      insertAsset.run('ast_png', 'image/png', 100, 200)
      insertAsset.run('ast_text', 'text/plain', null, null)
      const insertProvenance = db.prepare(
        `insert into asset_provenance
         (id, asset_id, source_kind, original_name, source_ref, license, consent, model_ref, created_at)
         values (?, ?, 'ai_generated', null, ?, null, null, null, ?)`
      )
      insertProvenance.run('p1', 'ast_png', 'live2d-layer-asset:arun_one', 1)
      insertProvenance.run('p2', 'ast_png', 'live2d-layer-asset:arun_two', 2)
      insertProvenance.run('p3', 'ast_png', 'live2d-layer-preview:l2ddoc_one', 3)
      const lookup = createLayerOperationAssetLookup(db)
      expect(lookup('ast_png')).toEqual({
        mediaType: 'image/png',
        width: 100,
        height: 200,
        sourceRefs: [
          'live2d-layer-asset:arun_one',
          'live2d-layer-asset:arun_two',
          'live2d-layer-preview:l2ddoc_one'
        ],
        modelRefs: [null, null, null]
      })
      expect(lookup('ast_text')).toEqual({
        mediaType: 'text/plain',
        width: null,
        height: null,
        sourceRefs: [],
        modelRefs: []
      })
      expect(lookup('ast_missing')).toBeNull()
    } finally {
      db.close()
    }
  })
})

const GATE_CUT_PATH: Live2DLayerCutPath = {
  targetLayerId: 'l1',
  points: [
    { x: 50, y: 0 },
    { x: 50, y: 200 }
  ],
  frontPoint: { x: 25, y: 100 }
}
const GATE_HASH = cutPathHashOf(GATE_CUT_PATH)
const gateMarker = (slot: 'a' | 'b', hash = GATE_HASH) =>
  cutPathFragmentModelRef({ width: 100, height: 200, slot, cutPathHash: hash })

function gateCutPathAssets(): LayerOperationAssetLookup {
  return createKnownImageAssetLookup([
    {
      id: 'ast_front_px',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: [gateMarker('a')]
    },
    {
      id: 'ast_front_preview',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: [gateMarker('a')]
    },
    {
      id: 'ast_back_px',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: [gateMarker('b')]
    },
    {
      id: 'ast_back_preview',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: [gateMarker('b')]
    },
    {
      id: 'ast_other_hash_px',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: [gateMarker('a', 'f'.repeat(64))]
    },
    {
      id: 'ast_split_by_color_px',
      width: 100,
      height: 200,
      sourceRef: `live2d-layer-asset:${RUN_ID}`,
      modelRefs: ['live2d-layer-split@100x200']
    }
  ])
}

function gateBackLayer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'l1_back',
    name: 'body back',
    role: 'other',
    bbox: [0, 0, 100, 200],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: 'ast_back_preview',
    pixelAssetId: 'ast_back_px',
    locked: false,
    ...overrides
  }
}

function gateValidOperations(): Array<Record<string, unknown>> {
  return [
    {
      type: 'replace_layer_pixels',
      layerId: 'l1',
      assetId: 'ast_front_px',
      previewAssetId: 'ast_front_preview',
      width: 100,
      height: 200
    },
    { type: 'add_layer', layer: gateBackLayer() },
    { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
  ]
}

function applyGateCutPath(operations: unknown[], cutPath: Live2DLayerCutPath = GATE_CUT_PATH) {
  return applyLayerOperationBatch({
    storedState: layerDocument(),
    actor: 'ai',
    run: AI_RUN,
    cutPath,
    lookupAsset: gateCutPathAssets(),
    operations
  })
}

describe('cut path operation gate', () => {
  it('accepts the deterministic front/back mapping with the back layer adjacent below', () => {
    const next = applyGateCutPath(gateValidOperations())
    expect(next.items.map((item) => item.id)).toEqual(['l1_back', 'l1', 'l2', 'l3', 'l4'])
    expect(next.items[1]).toMatchObject({
      pixelAssetId: 'ast_front_px',
      previewAssetId: 'ast_front_preview'
    })
    expect(next.items[0]).toMatchObject({
      id: 'l1_back',
      role: 'other',
      pixelAssetId: 'ast_back_px',
      previewAssetId: 'ast_back_preview'
    })
  })

  it('rejects assets not produced by the frozen cut path or with swapped slots', () => {
    for (const assetId of ['ast_split_by_color_px', 'ast_other_hash_px']) {
      const error = captureAppError(() =>
        applyGateCutPath([
          {
            type: 'replace_layer_pixels',
            layerId: 'l1',
            assetId,
            width: 100,
            height: 200
          },
          { type: 'add_layer', layer: gateBackLayer() },
          { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
        ])
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(String(error.details.reason)).toContain('cut path')
    }
    const swapped = captureAppError(() =>
      applyGateCutPath([
        {
          type: 'replace_layer_pixels',
          layerId: 'l1',
          assetId: 'ast_back_px',
          width: 100,
          height: 200
        },
        { type: 'add_layer', layer: gateBackLayer({ pixelAssetId: 'ast_front_px' }) },
        { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
      ])
    )
    expect(swapped.code).toBe('REQUEST_INVALID')
  })
})

describe('cut path operation gate shape rejections', () => {
  it('rejects missing pieces, wrong back layer shape and wrong ordering', () => {
    const noReplace = captureAppError(() =>
      applyGateCutPath([
        { type: 'add_layer', layer: gateBackLayer() },
        { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
      ])
    )
    expect(noReplace.code).toBe('REQUEST_INVALID')
    const noAdd = captureAppError(() =>
      applyGateCutPath([
        {
          type: 'replace_layer_pixels',
          layerId: 'l1',
          assetId: 'ast_front_px',
          width: 100,
          height: 200
        }
      ])
    )
    expect(noAdd.code).toBe('REQUEST_INVALID')
    const wrongBbox = captureAppError(() =>
      applyGateCutPath([
        ...gateValidOperations().slice(0, 2),
        { type: 'add_layer', layer: gateBackLayer({ bbox: [0, 0, 50, 200] }) },
        { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
      ])
    )
    expect(wrongBbox.code).toBe('REQUEST_INVALID')
    const wrongRole = captureAppError(() =>
      applyGateCutPath([
        ...gateValidOperations().slice(0, 2),
        { type: 'add_layer', layer: gateBackLayer({ role: 'body' }) },
        { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
      ])
    )
    expect(wrongRole.code).toBe('REQUEST_INVALID')
    const wrongOrder = captureAppError(() =>
      applyGateCutPath([
        {
          type: 'replace_layer_pixels',
          layerId: 'l1',
          assetId: 'ast_front_px',
          width: 100,
          height: 200
        },
        { type: 'add_layer', layer: gateBackLayer() }
      ])
    )
    expect(wrongOrder.code).toBe('REQUEST_INVALID')
    expect(String(wrongOrder.details.reason)).toContain('above')
  })
})

describe('cut path operation gate bypass', () => {
  it('leaves non-cut-path batches unchanged', () => {
    const next = applyLayerOperationBatch({
      storedState: layerDocument(),
      actor: 'ai',
      run: AI_RUN,
      lookupAsset: knownAssets(),
      operations: [replaceOperation()]
    })
    expect(next.items[0]?.pixelAssetId).toBe('ast_pixels')
  })
})

describe('cut path gate coexisting operations', () => {
  it('keeps unrelated target-layer add_layer operations alongside the back fragment', () => {
    const next = applyGateCutPath([
      {
        type: 'replace_layer_pixels',
        layerId: 'l1',
        assetId: 'ast_front_px',
        width: 100,
        height: 200
      },
      {
        type: 'add_layer',
        layer: gateBackLayer({
          id: 'l_extra',
          name: 'other target split',
          pixelAssetId: 'ast_split_by_color_px',
          previewAssetId: 'ast_split_by_color_px'
        })
      },
      { type: 'add_layer', layer: gateBackLayer() },
      { type: 'reorder_layer', layerId: 'l1_back', toIndex: 0 }
    ])
    const ids = next.items.map((item) => item.id)
    expect(ids.indexOf('l1')).toBe(ids.indexOf('l1_back') + 1)
    expect(ids).toContain('l_extra')
  })
})
