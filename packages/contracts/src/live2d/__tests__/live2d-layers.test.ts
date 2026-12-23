import { describe, expect, it } from 'vitest'
import { buildProblem } from '../../system/errors'
import { ID_PREFIXES, isId, newId } from '../../system/ids'
import {
  LAYER_ROLES,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  PSD_IMPORT_MAX_LAYERS,
  PSD_IMPORT_SCHEMA_VERSION,
  REQUIRED_LAYER_ROLES,
  live2dLayerDecompositionSchema,
  live2dLayerDocumentStateSchema,
  psdImportMetadataSchema,
  startLive2DSeeThroughRunInputSchema
} from '../live2d-layers'

const layer = {
  id: 'l1',
  name: 'body',
  kind: 'raster' as const,
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  left: 0,
  top: 0,
  right: 1024,
  bottom: 1024
}

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: PSD_IMPORT_SCHEMA_VERSION,
    originalName: 'character.psd',
    layers: [layer],
    ...overrides
  }
}

describe('live2d PSD asset ids', () => {
  it('reserves the psd prefix for imported PSD assets', () => {
    expect(ID_PREFIXES.live2dPsdAsset).toBe('psd')
    const id = newId('live2dPsdAsset')
    expect(id).toMatch(/^psd_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(isId('live2dPsdAsset', id)).toBe(true)
    expect(isId('asset', id)).toBe(false)
    expect(isId('live2dPsdAsset', newId('asset'))).toBe(false)
  })
})

describe('psdImportMetadataSchema', () => {
  it('accepts parsed layer facts with optional preview and pixel references', () => {
    const pixelAssetId = newId('asset')
    const parsed = psdImportMetadataSchema.parse(
      metadata({
        layers: [
          { ...layer, previewAssetId: newId('asset'), pixelAssetId },
          { ...layer, id: 'l2', kind: 'group', right: 0, bottom: 0 },
          { ...layer, id: 'l3', kind: 'text', left: -20, top: -10, right: 300, bottom: 80 }
        ],
        compositePreviewAssetId: newId('asset')
      })
    )
    expect(parsed.schemaVersion).toBe('live2d-psd-import/1')
    expect(parsed.layers).toHaveLength(3)
    expect(parsed.layers[0]?.pixelAssetId).toBe(pixelAssetId)
    expect(parsed.layers[2]).toMatchObject({ left: -20, top: -10, right: 300, bottom: 80 })
  })

  it('rejects unknown fields instead of preserving raw PSD data', () => {
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, pixels: [1, 2, 3] }] }))
    ).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ extra: true }))).toThrow()
  })

  it('rejects unknown schema versions and malformed names', () => {
    expect(() => psdImportMetadataSchema.parse(metadata({ schemaVersion: 'live2d-psd-import/2' }))).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ originalName: '' }))).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ originalName: 'a'.repeat(256) }))).toThrow()
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, name: 'face/left' }] }))
    ).toThrow()
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, name: 'face\\left' }] }))
    ).toThrow()
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, name: 'a'.repeat(256) }] }))
    ).toThrow()
  })

  it('bounds layer fields to values a parse can produce', () => {
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, kind: 'smart_object' }] }))
    ).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, opacity: 1.2 }] }))).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, opacity: -0.1 }] }))).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, right: -1 }] }))).toThrow()
    expect(() => psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, left: 1.5 }] }))).toThrow()
    expect(() =>
      psdImportMetadataSchema.parse(metadata({ layers: [{ ...layer, blendMode: 'x'.repeat(41) }] }))
    ).toThrow()
  })

  it('caps the layer list at the parser limit', () => {
    const layers = Array.from({ length: PSD_IMPORT_MAX_LAYERS + 1 }, (_, index) => ({
      ...layer,
      id: `l${index + 1}`
    }))
    expect(PSD_IMPORT_MAX_LAYERS).toBe(256)
    expect(() => psdImportMetadataSchema.parse(metadata({ layers }))).toThrow()
    expect(
      psdImportMetadataSchema.parse(metadata({ layers: layers.slice(0, PSD_IMPORT_MAX_LAYERS) })).layers
    ).toHaveLength(PSD_IMPORT_MAX_LAYERS)
  })
})

const layerItem = {
  id: 'l1',
  name: 'body',
  role: 'body',
  bbox: [0, 0, 1024, 1024],
  visible: true,
  opacity: 1,
  blendMode: 'normal',
  previewAssetId: 'ast_preview',
  locked: false
}

function layerDocument(overrides: Record<string, unknown> = {}) {
  return {
    schema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    sourceKind: 'psd_import',
    width: 1024,
    height: 1024,
    bindingReadyPsdAssetId: 'psd_source',
    items: [layerItem],
    validation: { passed: true, blockers: [], warnings: [] },
    ...overrides
  }
}

describe('live2dLayerDocumentStateSchema', () => {
  it('accepts the canonical layer document and fixes the required role minimum', () => {
    const parsed = live2dLayerDocumentStateSchema.parse(layerDocument())
    expect(parsed.schema).toBe('live2d-layer-document/1')
    expect(parsed.items[0]?.bbox).toEqual([0, 0, 1024, 1024])
    expect(parsed.previewSpace).toBe('document')
    expect([...REQUIRED_LAYER_ROLES]).toEqual(['body', 'face', 'eyes', 'mouth'])
    expect(LAYER_ROLES).toContain('other')
    expect(LAYER_ROLES).toContain('hair_front')
  })

  it('records the preview coordinate space and rejects unknown spaces', () => {
    const parsed = live2dLayerDocumentStateSchema.parse(layerDocument({ previewSpace: 'layer' }))
    expect(parsed.previewSpace).toBe('layer')
    expect(() => live2dLayerDocumentStateSchema.parse(layerDocument({ previewSpace: 'tile' }))).toThrow()
  })

  it('normalizes a legacy document to whole-canvas previews with an empty layer state list', () => {
    const parsed = live2dLayerDocumentStateSchema.parse(layerDocument())
    expect(parsed.previewSpace).toBe('document')
    expect(parsed.layerStates).toEqual([])
  })

  it('leaves pixel, selection and source fields absent on untouched layers', () => {
    const parsed = live2dLayerDocumentStateSchema.parse(layerDocument())
    expect(parsed.items[0]?.pixelAssetId).toBeUndefined()
    expect(parsed.items[0]?.selectionMaskAssetId).toBeUndefined()
    expect(parsed.items[0]?.source).toBeUndefined()
  })

  it('rejects unknown fields, duplicate ids and invalid layer facts', () => {
    expect(() => live2dLayerDocumentStateSchema.parse({ ...layerDocument(), extra: true })).toThrow()
    expect(() =>
      live2dLayerDocumentStateSchema.parse(layerDocument({ items: [layerItem, { ...layerItem }] }))
    ).toThrow()
    expect(() =>
      live2dLayerDocumentStateSchema.parse(layerDocument({ items: [{ ...layerItem, role: 'hair' }] }))
    ).toThrow()
    expect(() =>
      live2dLayerDocumentStateSchema.parse(layerDocument({ items: [{ ...layerItem, bbox: [10, 0, 0, 10] }] }))
    ).toThrow()
    expect(() =>
      live2dLayerDocumentStateSchema.parse(layerDocument({ items: [{ ...layerItem, opacity: 1.2 }] }))
    ).toThrow()
  })
})

describe('live2dLayerDecompositionSchema evidence', () => {
  function decomposition(overrides: Record<string, unknown> = {}) {
    return {
      schemaVersion: LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
      psdAssetId: 'psd_asset',
      providerMode: 'private_worker',
      providerVersion: '1.2.0',
      elapsedMs: 1200,
      parametersHash: 'a'.repeat(64),
      warnings: [],
      candidate: layerDocument(),
      ...overrides
    }
  }

  it('requires elapsed time for current decomposition candidates', () => {
    const { elapsedMs: _elapsed, ...withoutElapsed } = decomposition()
    expect(() => live2dLayerDecompositionSchema.parse(withoutElapsed)).toThrow()
  })

  it('keeps provider revision optional for providers that do not report one', () => {
    expect(live2dLayerDecompositionSchema.parse(decomposition()).providerRevision).toBeUndefined()
    expect(
      live2dLayerDecompositionSchema.parse(decomposition({ providerRevision: 'rev-1' })).providerRevision
    ).toBe('rev-1')
  })
})

describe('startLive2DSeeThroughRunInputSchema', () => {
  it('accepts a partial per-run provider config without plaintext secrets', () => {
    expect(
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'private_worker',
        providerConfig: { baseUrl: 'http://127.0.0.1:8080' }
      })
    ).toEqual({
      providerMode: 'private_worker',
      providerConfig: { baseUrl: 'http://127.0.0.1:8080' }
    })
  })

  it('rejects insecure provider URLs and plaintext tokens', () => {
    expect(() =>
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'hf_space',
        providerConfig: { token: 'hf_secret' }
      })
    ).toThrow()
    expect(() =>
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'hf_space',
        providerConfig: { baseUrl: 'ftp://example.com' }
      })
    ).toThrow()
    expect(() =>
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'hf_space',
        providerConfig: { baseUrl: 'https://example.com/\nspace' }
      })
    ).toThrow()
    expect(() =>
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'hf_space',
        providerConfig: {}
      })
    ).toThrow()
  })

  it('rejects the retired consentHash request field', () => {
    expect(() =>
      startLive2DSeeThroughRunInputSchema.parse({
        providerMode: 'hf_space',
        consentHash: 'a'.repeat(64)
      })
    ).toThrow()
  })
})

const base = {
  requestId: 'req_01J0000000000000000000000',
  traceId: 'trc_01J0000000000000000000000',
  instance: '/api/v1/live2d-project-versions/psd/import'
}

describe('live2d PSD error codes', () => {
  it('maps invalid PSD input to a validation problem', () => {
    const problem = buildProblem({ ...base, code: 'LIVE2D_PSD_INVALID', details: { reasons: ['bad'] } })
    expect(problem.status).toBe(422)
    expect(problem.error.category).toBe('validation')
    expect(problem.error.userAction).toBe('fix_input')
  })

  it('maps resource guards to a 413 problem with explicit limits', () => {
    const problem = buildProblem({
      ...base,
      code: 'LIVE2D_PSD_LIMIT_EXCEEDED',
      details: { limit: 'decodedPixels', value: 400_000_000, max: 268_435_456 }
    })
    expect(problem.status).toBe(413)
    expect(problem.error.category).toBe('resource')
    expect(problem.error.details).toEqual({
      limit: 'decodedPixels',
      value: 400_000_000,
      max: 268_435_456
    })
    expect(() =>
      buildProblem({
        ...base,
        code: 'LIVE2D_PSD_LIMIT_EXCEEDED',
        details: { limit: 'whatever', value: 1, max: 1 }
      })
    ).toThrow()
  })

  it('maps parser dependency failures without reusing image asset errors', () => {
    const problem = buildProblem({
      ...base,
      code: 'LIVE2D_PSD_PARSE_FAILED',
      details: { reason: 'unexpected end of file' }
    })
    expect(problem.status).toBe(422)
    expect(problem.error.category).toBe('dependency')
    expect(problem.error.code).not.toBe('ASSET_INVALID')
  })
})
