import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { buildFacialExpressionPlan, live2dLayerDocumentStateSchema, sha256Hex } from '@agent2live/contracts'
import {
  createLayerAssetGenerateCallback,
  cropLayerImage,
  cutPathFromSnapshot,
  enforceGenerateReferenceAllowlist,
  inspectSelectionMask,
  layerSelectionInspectInputSchema,
  readLayerDocumentSummary,
  referenceArtImage,
  splitLayerByPathFromRun,
  type LayerAgentToolDeps,
  type LayerAssetGenerateCallbackDeps
} from '../agent-tools'

interface StoredAsset {
  bytes: Buffer
  mediaType: string
  width: number | null
  height: number | null
}

function layerState() {
  return live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 100,
    height: 100,
    bindingReadyPsdAssetId: 'ast_binding',
    items: [
      {
        id: 'l_arm',
        name: 'arm',
        role: 'arms',
        bbox: [30, 10, 50, 30],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_thumb_arm',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
}

/** 选区图层本地像素；左上 10×10 被选中。 */
async function layerMask(width: number, height: number): Promise<Buffer> {
  const patch = await sharp({
    create: { width: 10, height: 10, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
  })
    .png()
    .toBuffer()
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
    .composite([{ input: patch, left: 0, top: 0 }])
    .png()
    .toBuffer()
}

async function depsWithMask(
  width: number,
  height: number
): Promise<{
  deps: Pick<LayerAgentToolDeps, 'documents' | 'assets'>
  assets: Map<string, StoredAsset>
}> {
  const assets = new Map<string, StoredAsset>()
  assets.set('ast_mask', {
    bytes: await layerMask(width, height),
    mediaType: 'image/png',
    width,
    height
  })
  const documents = {
    get() {
      return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state: layerState() }
    }
  } as unknown as LayerAgentToolDeps['documents']
  const assetService = {
    getAsset(assetId: string) {
      const asset = assets.get(assetId)
      if (!asset) throw new Error(`missing asset ${assetId}`)
      return { id: assetId, mediaType: asset.mediaType, width: asset.width, height: asset.height }
    },
    openContent(assetId: string) {
      const asset = assets.get(assetId)
      if (!asset) throw new Error(`missing asset ${assetId}`)
      return {
        asset: { id: assetId, mediaType: asset.mediaType, width: asset.width, height: asset.height },
        bytes: asset.bytes
      }
    }
  } as unknown as LayerAgentToolDeps['assets']
  return { deps: { documents, assets: assetService }, assets }
}

describe('inspectSelectionMask', () => {
  it('reports a document-space selection without a layer origin', async () => {
    const { deps } = await depsWithMask(100, 100)
    const result = await inspectSelectionMask(deps, {
      documentId: 'doc_layers',
      maskAssetId: 'ast_mask',
      selectionLayerId: null
    })
    expect(result).toMatchObject({
      space: 'document',
      layerId: null,
      origin: [0, 0],
      canvasBbox: [0, 0, 10, 10]
    })
  })

  it('reports the selection layer origin alongside the layer-local bbox', async () => {
    const { deps } = await depsWithMask(20, 20)
    const result = await inspectSelectionMask(deps, {
      documentId: 'doc_layers',
      maskAssetId: 'ast_mask',
      selectionLayerId: 'l_arm'
    })
    expect(result).toMatchObject({
      schemaVersion: 'live2d-selection-inspection/1',
      assetId: 'ast_mask',
      layerId: 'l_arm',
      width: 20,
      height: 20,
      origin: [30, 10],
      bbox: [0, 0, 10, 10],
      canvasBbox: [30, 10, 40, 20],
      pixelCount: 100,
      coverage: 0.25
    })
  })

  it('rejects a selection layer that is not in the document', async () => {
    const { deps } = await depsWithMask(20, 20)
    await expect(
      inspectSelectionMask(deps, {
        documentId: 'doc_layers',
        maskAssetId: 'ast_mask',
        selectionLayerId: 'l_missing'
      })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('selection layer') }
    })
  })

  it('rejects a mask that does not match the selection layer size', async () => {
    const { deps } = await depsWithMask(40, 40)
    await expect(
      inspectSelectionMask(deps, {
        documentId: 'doc_layers',
        maskAssetId: 'ast_mask',
        selectionLayerId: 'l_arm'
      })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('selection layer size') }
    })
  })
})

describe('createLayerAssetGenerateCallback', () => {
  it('prefers the image model configured as the connection default', async () => {
    const connections = {
      list() {
        return [
          {
            id: 'conn_image',
            enabled: true,
            model: 'image-default',
            models: [
              {
                id: 'image-first',
                kind: 'image',
                adapter: 'seedream',
                capabilities: { schemaVersion: 'provider-capabilities/1', image: { sizes: ['1024x1024'] } }
              },
              {
                id: 'image-default',
                kind: 'image',
                adapter: 'seedream',
                capabilities: { schemaVersion: 'provider-capabilities/1', image: { sizes: ['1024x1024'] } }
              }
            ]
          }
        ]
      },
      resolveModel(connectionId: string, kind: 'chat' | 'image', modelId?: string) {
        const model = connections
          .list()[0]!
          .models.find((candidate) => candidate.id === (modelId ?? 'image-first'))!
        return {
          providerConnectionId: connectionId,
          modelId: model.id,
          adapter: model.adapter,
          capabilities: model.capabilities
        }
      }
    } as unknown as LayerAssetGenerateCallbackDeps['connections']
    let selectedModel = ''
    let requestedSize = ''
    const image = await sharp({
      create: { width: 1024, height: 1024, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } }
    })
      .png()
      .toBuffer()
    let ingestedBytes: Buffer | null = null
    const callback = createLayerAssetGenerateCallback({
      connections,
      registry: {
        async image(_connectionId: string, selection: { modelId: string }) {
          selectedModel = selection.modelId
          return {
            generate: async (request: { size: string }) => {
              requestedSize = request.size
              return {
                model: selection.modelId,
                images: [
                  {
                    data: image,
                    mimeType: 'image/png',
                    sha256: sha256Hex(image),
                    width: 1024,
                    height: 1024
                  }
                ]
              }
            }
          }
        }
      } as unknown as LayerAssetGenerateCallbackDeps['registry'],
      assets: {
        openContent() {
          throw new Error('no references expected')
        },
        async ingestGenerated(input: { bytes: Buffer }) {
          ingestedBytes = input.bytes
          return {
            asset: { id: 'ast_generated', mediaType: 'image/png', width: 32, height: 26 }
          }
        }
      } as unknown as LayerAssetGenerateCallbackDeps['assets']
    })

    const result = await callback(
      { documentId: 'doc_layers', prompt: 'generate', width: 32, height: 26 },
      { runId: 'arun_layer', signal: new AbortController().signal }
    )

    expect(selectedModel).toBe('image-default')
    expect(requestedSize).toBe('1024x1024')
    const metadata = await sharp(ingestedBytes!).metadata()
    expect(metadata).toMatchObject({ format: 'png', width: 32, height: 26 })
    expect(result).toMatchObject({ assetId: 'ast_generated', width: 32, height: 26 })
  })
})

describe('layerSelectionInspectInputSchema', () => {
  it('requires the selection layer so the mask can be mapped onto the canvas', () => {
    const parsed = layerSelectionInspectInputSchema.safeParse({
      documentId: 'doc_layers',
      maskAssetId: 'ast_mask'
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts a document-space mask with a null selection layer', () => {
    expect(
      layerSelectionInspectInputSchema.parse({
        documentId: 'doc_layers',
        maskAssetId: 'ast_mask',
        selectionLayerId: null
      }).selectionLayerId
    ).toBeNull()
  })
})

describe('layer pixel access', () => {
  it('exposes pixelAssetId in the summary and crops native pixels into a generated asset', async () => {
    const pixelBytes = await sharp({
      create: { width: 20, height: 30, channels: 4, background: { r: 100, g: 40, b: 20, alpha: 1 } }
    })
      .png()
      .toBuffer()
    const ingested: Array<{ bytes: Buffer; sourceRef: string }> = []
    const assets = {
      openContent(assetId: string) {
        expect(assetId).toBe('ast_pixel')
        return {
          asset: { id: assetId, mediaType: 'image/png', width: 20, height: 30 },
          bytes: pixelBytes
        }
      },
      getAsset(assetId: string) {
        expect(assetId).toBe('ast_pixel')
        return { id: assetId, mediaType: 'image/png', width: 20, height: 30 }
      },
      async ingestGenerated(input: { bytes: Buffer; sourceRef: string; mimeType: string }) {
        ingested.push({ bytes: input.bytes, sourceRef: input.sourceRef })
        return { asset: { id: 'ast_crop', mediaType: input.mimeType, width: 10, height: 10 } }
      }
    } as unknown as LayerAgentToolDeps['assets']
    const state = layerState()
    state.items[0] = { ...state.items[0]!, pixelAssetId: 'ast_pixel' }
    const documents = {
      get() {
        return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state }
      }
    } as unknown as LayerAgentToolDeps['documents']
    const summary = readLayerDocumentSummary(documents, { documentId: 'doc_layers' })
    expect(summary.items[0]).toMatchObject({ pixelAssetId: 'ast_pixel', hasPixelAsset: true })
    const crop = await cropLayerImage(
      { documents, assets },
      { documentId: 'doc_layers', layerId: 'l_arm', region: [2, 3, 12, 13] }
    )
    expect(crop).toMatchObject({
      schemaVersion: 'live2d-layer-crop/1',
      assetId: 'ast_crop',
      sourceAssetId: 'ast_pixel',
      sourceWidth: 20,
      sourceHeight: 30,
      width: 10,
      height: 10,
      region: [2, 3, 12, 13]
    })
    expect(ingested[0]?.sourceRef).toBe('live2d-layer-crop:doc_layers')
    expect(ingested[0]?.bytes.byteLength).toBeGreaterThan(0)
  })
})

async function candidateLayerDeps(): Promise<{
  documents: LayerAgentToolDeps['documents']
  assets: LayerAgentToolDeps['assets']
}> {
  const red = await sharp({
    create: { width: 20, height: 20, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 1 } }
  })
    .png()
    .toBuffer()
  const blue = await sharp({
    create: { width: 20, height: 20, channels: 4, background: { r: 20, g: 20, b: 200, alpha: 1 } }
  })
    .png()
    .toBuffer()
  const green = await sharp({
    create: { width: 10, height: 10, channels: 4, background: { r: 20, g: 200, b: 20, alpha: 1 } }
  })
    .png()
    .toBuffer()
  const stored = new Map<string, { bytes: Buffer; width: number; height: number }>([
    ['ast_red', { bytes: red, width: 20, height: 20 }],
    ['ast_blue', { bytes: blue, width: 20, height: 20 }],
    ['ast_green', { bytes: green, width: 10, height: 10 }]
  ])
  const assets = {
    getAsset(assetId: string) {
      const asset = stored.get(assetId)
      if (!asset) throw new Error(`missing asset ${assetId}`)
      return { id: assetId, mediaType: 'image/png', width: asset.width, height: asset.height }
    },
    openContent(assetId: string) {
      const asset = stored.get(assetId)
      if (!asset) throw new Error(`missing asset ${assetId}`)
      return {
        asset: { id: assetId, mediaType: 'image/png', width: asset.width, height: asset.height },
        bytes: asset.bytes
      }
    },
    async ingestGenerated(input: { bytes: Buffer; mimeType: string }) {
      return { asset: { id: 'ast_crop', mediaType: input.mimeType, width: 1, height: 1 } }
    }
  } as unknown as LayerAgentToolDeps['assets']
  const state = layerState()
  state.items[0] = { ...state.items[0]!, pixelAssetId: 'ast_red' }
  const documents = {
    get() {
      return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state }
    }
  } as unknown as LayerAgentToolDeps['documents']
  return { documents, assets }
}

function candidateOperations() {
  return [
    {
      type: 'replace_layer_pixels' as const,
      layerId: 'l_arm',
      assetId: 'ast_blue',
      width: 20,
      height: 20
    },
    {
      type: 'add_layer' as const,
      layer: {
        id: 'l_new',
        name: 'new layer',
        role: 'other' as const,
        bbox: [0, 0, 10, 10] as [number, number, number, number],
        visible: true,
        opacity: 1,
        blendMode: 'normal' as const,
        previewAssetId: 'ast_green',
        pixelAssetId: 'ast_green',
        locked: false
      }
    }
  ]
}

describe('candidate layer operations', () => {
  it('reads and crops candidate layers that are not persisted in the document', async () => {
    const { documents, assets } = await candidateLayerDeps()
    const operations = candidateOperations()
    const baseSummary = readLayerDocumentSummary(documents, { documentId: 'doc_layers' })
    expect(baseSummary.items.map((item) => item.id)).toEqual(['l_arm'])
    const candidate = readLayerDocumentSummary(documents, {
      documentId: 'doc_layers',
      operations
    })
    expect(candidate.items.find((item) => item.id === 'l_arm')?.pixelAssetId).toBe('ast_blue')
    expect(candidate.items.find((item) => item.id === 'l_new')).toMatchObject({
      bbox: [0, 0, 10, 10],
      hasPixelAsset: true,
      pixelAssetId: 'ast_green'
    })
    const replacedCrop = await cropLayerImage(
      { documents, assets },
      { documentId: 'doc_layers', layerId: 'l_arm', operations, region: [0, 0, 20, 20] }
    )
    expect(replacedCrop).toMatchObject({ sourceAssetId: 'ast_blue', sourceWidth: 20, sourceHeight: 20 })
    const addedCrop = await cropLayerImage(
      { documents, assets },
      { documentId: 'doc_layers', layerId: 'l_new', operations, region: [2, 2, 8, 8] }
    )
    expect(addedCrop).toMatchObject({
      schemaVersion: 'live2d-layer-crop/1',
      sourceAssetId: 'ast_green',
      sourceWidth: 10,
      sourceHeight: 10,
      width: 6,
      height: 6
    })
  })
})

describe('referenceArtImage', () => {
  it('crops the original artwork into a bounded reference asset', async () => {
    const { deps, ingested } = await referenceSourceDeps()
    const result = await referenceArtImage(deps, {
      documentId: 'doc_layers',
      region: [2, 3, 12, 13]
    })
    expect(result).toMatchObject({
      schemaVersion: 'live2d-layer-reference/1',
      documentId: 'doc_layers',
      assetId: 'ast_reference',
      width: 10,
      height: 10,
      sourceAssetId: 'ast_source',
      sourceWidth: 20,
      sourceHeight: 30,
      region: [2, 3, 12, 13]
    })
    expect(ingested[0]?.sourceRef).toBe('live2d-layer-reference:doc_layers')
    expect(ingested[0]?.bytes.byteLength).toBeGreaterThan(0)
  })

  it('rejects missing source art and out-of-bounds regions', async () => {
    const missing = await referenceSourceDeps({ boardArt: null })
    await expect(
      referenceArtImage(missing.deps, { documentId: 'doc_layers', region: [0, 0, 4, 4] })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('source art is not available') }
    })
    const present = await referenceSourceDeps()
    await expect(
      referenceArtImage(present.deps, { documentId: 'doc_layers', region: [0, 0, 40, 40] })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('reference region') }
    })
  })
})

async function referenceSourceDeps(options: { boardArt?: string | null } = {}) {
  const sourceBytes = await sharp({
    create: { width: 20, height: 30, channels: 4, background: { r: 120, g: 80, b: 40, alpha: 1 } }
  })
    .png()
    .toBuffer()
  const ingested: Array<{ bytes: Buffer; sourceRef: string }> = []
  const documents = {
    get() {
      return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state: layerState() }
    },
    listVersionDocuments() {
      return [
        {
          id: 'doc_prep',
          kind: 'preparation',
          state: options.boardArt === null ? {} : { boardArtAssetId: options.boardArt ?? 'ast_source' }
        }
      ]
    }
  } as unknown as LayerAgentToolDeps['documents']
  const assets = {
    openContent(assetId: string) {
      expect(assetId).toBe('ast_source')
      return {
        asset: { id: assetId, mediaType: 'image/png', width: 20, height: 30 },
        bytes: sourceBytes
      }
    },
    async ingestGenerated(input: { bytes: Buffer; sourceRef: string; mimeType: string }) {
      ingested.push({ bytes: input.bytes, sourceRef: input.sourceRef })
      const metadata = await sharp(input.bytes).metadata()
      return {
        asset: {
          id: 'ast_reference',
          mediaType: input.mimeType,
          width: metadata.width,
          height: metadata.height
        }
      }
    }
  } as unknown as LayerAgentToolDeps['assets']
  return { deps: { documents, assets }, ingested }
}

async function pathDeps() {
  const pixels = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 100, g: 120, b: 140, alpha: 1 } }
  })
    .png()
    .toBuffer()
  const state = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 4,
    height: 4,
    bindingReadyPsdAssetId: 'ast_binding',
    previewSpace: 'layer',
    items: [
      {
        id: 'l_skirt',
        name: 'skirt',
        role: 'clothes',
        bbox: [0, 0, 4, 4],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_pixels',
        pixelAssetId: 'ast_pixels',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const assets = new Map<string, { bytes: Buffer; width: number; height: number }>([
    ['ast_pixels', { bytes: pixels, width: 4, height: 4 }]
  ])
  let seq = 0
  const deps = {
    documents: {
      get() {
        return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state }
      }
    },
    assets: {
      getAsset(assetId: string) {
        const asset = assets.get(assetId)
        if (!asset) throw new Error(`missing asset ${assetId}`)
        return { id: assetId, mediaType: 'image/png', width: asset.width, height: asset.height }
      },
      openContent(assetId: string) {
        const asset = assets.get(assetId)
        if (!asset) throw new Error(`missing asset ${assetId}`)
        return {
          asset: { id: assetId, mediaType: 'image/png', width: asset.width, height: asset.height },
          bytes: asset.bytes
        }
      },
      async ingestGenerated(input: { bytes: Buffer; mimeType: string }) {
        seq += 1
        const id = `ast_path_${seq}`
        const metadata = await sharp(input.bytes).metadata()
        assets.set(id, { bytes: input.bytes, width: metadata.width ?? 0, height: metadata.height ?? 0 })
        return { asset: { id, mediaType: input.mimeType, width: metadata.width, height: metadata.height } }
      }
    },
    previews: {
      async render() {
        throw new Error('previews are not rendered in this test')
      }
    },
    async generateAsset() {
      throw new Error('asset.generate is not used in this test')
    }
  } as unknown as LayerAgentToolDeps
  return deps
}

describe('layer.split_by_path tool input', () => {
  it('reads the cut path only from the frozen run snapshot', async () => {
    const deps = await pathDeps()
    const cutPath = {
      targetLayerId: 'l_skirt',
      points: [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      frontPoint: { x: 2, y: 1 }
    }
    expect(cutPathFromSnapshot({ cutPath })).toEqual(cutPath)
    expect(cutPathFromSnapshot(null)).toBeNull()
    expect(cutPathFromSnapshot({ cutPath: { targetLayerId: 'l_skirt' } })).toBeNull()
    await expect(
      splitLayerByPathFromRun(
        deps,
        { documentId: 'doc_layers', layerId: 'l_skirt' },
        {},
        { runId: 'arun_path' }
      )
    ).rejects.toMatchObject({ code: 'CUT_PATH_REQUIRED' })
    await expect(
      splitLayerByPathFromRun(
        deps,
        { documentId: 'doc_layers', layerId: 'l_skirt' },
        { cutPath: { ...cutPath, targetLayerId: 'l_other' } },
        { runId: 'arun_path' }
      )
    ).rejects.toMatchObject({ code: 'CUT_PATH_TARGET_MISMATCH' })
    const result = await splitLayerByPathFromRun(
      deps,
      { documentId: 'doc_layers', layerId: 'l_skirt' },
      { cutPath },
      { runId: 'arun_path' }
    )
    expect(result.fragments.map((fragment) => fragment.slot)).toEqual(['a', 'b'])
  })
})

function thrownBy(run: () => void): unknown {
  try {
    run()
    return null
  } catch (error) {
    return error
  }
}

describe('asset.generate reference allowlist', () => {
  const facialPlan = buildFacialExpressionPlan({
    entry: 'layers',
    basePose: { eyes: 'open', mouth: 'closed' }
  })

  it('rejects facial plan runs whose frozen allowlist is missing', () => {
    expect(thrownBy(() => enforceGenerateReferenceAllowlist({ facialPlan }, ['ast_ref']))).toMatchObject({
      code: 'ASSET_INVALID'
    })
    expect(thrownBy(() => enforceGenerateReferenceAllowlist({ facialPlan }, undefined))).toMatchObject({
      code: 'ASSET_INVALID'
    })
    expect(
      thrownBy(() =>
        enforceGenerateReferenceAllowlist({ facialPlan, layerStateReferenceAssetIds: null }, ['ast_ref'])
      )
    ).toMatchObject({ code: 'ASSET_INVALID' })
  })

  it('rejects facial plan runs whose frozen allowlist is malformed', () => {
    for (const malformed of ['ast_ref', [42], ['']]) {
      expect(
        thrownBy(() =>
          enforceGenerateReferenceAllowlist({ facialPlan, layerStateReferenceAssetIds: malformed }, [
            'ast_ref'
          ])
        )
      ).toMatchObject({ code: 'ASSET_INVALID' })
    }
  })

  it('allows only calls without references when the frozen allowlist is empty', () => {
    const snapshot = { facialPlan, layerStateReferenceAssetIds: [] }
    expect(thrownBy(() => enforceGenerateReferenceAllowlist(snapshot, undefined))).toBeNull()
    expect(thrownBy(() => enforceGenerateReferenceAllowlist(snapshot, []))).toBeNull()
    expect(thrownBy(() => enforceGenerateReferenceAllowlist(snapshot, ['ast_ref']))).toMatchObject({
      code: 'ASSET_INVALID'
    })
  })

  it('accepts listed references and rejects out-of-bounds references', () => {
    const snapshot = { facialPlan, layerStateReferenceAssetIds: ['ast_allowed'] }
    expect(thrownBy(() => enforceGenerateReferenceAllowlist(snapshot, ['ast_allowed']))).toBeNull()
    expect(thrownBy(() => enforceGenerateReferenceAllowlist(snapshot, ['ast_other']))).toMatchObject({
      code: 'ASSET_INVALID'
    })
  })

  it('keeps the existing authorization scope for ordinary layer-state complements', () => {
    expect(thrownBy(() => enforceGenerateReferenceAllowlist({}, ['ast_any']))).toBeNull()
    expect(
      thrownBy(() =>
        enforceGenerateReferenceAllowlist({ layerStateReferenceAssetIds: 'broken' }, ['ast_any'])
      )
    ).toBeNull()
    expect(
      thrownBy(() =>
        enforceGenerateReferenceAllowlist({ layerStateReferenceAssetIds: ['ast_allowed'] }, ['ast_other'])
      )
    ).toMatchObject({ code: 'ASSET_INVALID' })
    expect(
      thrownBy(() => enforceGenerateReferenceAllowlist({ layerStateReferenceAssetIds: [] }, ['ast_other']))
    ).toMatchObject({ code: 'ASSET_INVALID' })
  })
})
