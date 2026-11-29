import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import {
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../errors'
import {
  applyLayerOperationBatch,
  createKnownImageAssetLookup,
  createLayerOperationAssetLookup,
  type LayerOperationAssetLookup
} from './operation-validator'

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
    items: [
      layerItem(),
      layerItem({ id: 'l2', name: 'face', role: 'face' }),
      layerItem({ id: 'l3', name: 'eyes', role: 'eyes', bbox: [0, 0, 80, 30] }),
      layerItem({ id: 'l4', name: 'mouth', role: 'mouth', bbox: [0, 0, 40, 20], locked: true })
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function knownAssets(): LayerOperationAssetLookup {
  return createKnownImageAssetLookup([
    'ast_pixels',
    'ast_mask',
    'ast_preview_new',
    'ast_pixels_new',
    'ast_selection_new'
  ])
}

function captureAppError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected operation validation to fail')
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
        {
          type: 'replace_layer_pixels',
          layerId: 'l1',
          assetId: 'ast_pixels',
          width: 100,
          height: 200
        },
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
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'l1',
            assetId: 'ast_pixels',
            width: 10,
            height: 10
          }
        ]
      })
    )
    expect(String(sizeMismatch.details.reason)).toContain('ASSET_INVALID')
  })
})

describe('asset registration', () => {
  it('rejects unregistered pixel replacement assets', () => {
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: knownAssets(),
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'l1',
            assetId: 'ast_unknown',
            width: 100,
            height: 200
          }
        ]
      })
    )
    expect(error.code).toBe('REQUEST_INVALID')
    expect(String(error.details.reason)).toContain('ast_unknown')
  })

  it('rejects registered assets that are not images', () => {
    const lookup: LayerOperationAssetLookup = (assetId) =>
      assetId === 'ast_pixels' ? { mediaType: 'application/octet-stream' } : null
    const error = captureAppError(() =>
      applyLayerOperationBatch({
        storedState: layerDocument(),
        lookupAsset: lookup,
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'l1',
            assetId: 'ast_pixels',
            width: 100,
            height: 200
          }
        ]
      })
    )
    expect(error.code).toBe('REQUEST_INVALID')
    expect(String(error.details.reason)).toContain('not a registered image')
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
})

describe('createLayerOperationAssetLookup', () => {
  it('reads media types from the assets table', () => {
    const db = new Database(':memory:')
    try {
      db.exec('create table assets (id text primary key, media_type text not null)')
      const insert = db.prepare('insert into assets (id, media_type) values (?, ?)')
      insert.run('ast_png', 'image/png')
      insert.run('ast_text', 'text/plain')
      const lookup = createLayerOperationAssetLookup(db)
      expect(lookup('ast_png')).toEqual({ mediaType: 'image/png' })
      expect(lookup('ast_text')).toEqual({ mediaType: 'text/plain' })
      expect(lookup('ast_missing')).toBeNull()
    } finally {
      db.close()
    }
  })
})
