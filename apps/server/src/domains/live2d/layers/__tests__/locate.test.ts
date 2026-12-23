import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { live2dLayerDocumentStateSchema } from '@agent2live/contracts'
import { locateLayerOnArtwork, type LayerLocateDeps } from '../locate'
import type { Live2DDocumentService } from '../../documents'

interface StoredAsset {
  bytes: Buffer
  mediaType: string
  width: number | null
  height: number | null
}

function assetStore() {
  const assets = new Map<string, StoredAsset>()
  // 测试替身只实现定位用到的三件事，资产 DTO 的其余字段与本次逻辑无关。
  const deps = {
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
    },
    async ingestGenerated(input: { bytes: Buffer; mimeType: string }) {
      const id = `ast_generated_${assets.size}`
      assets.set(id, {
        bytes: Buffer.from(input.bytes),
        mediaType: input.mimeType,
        width: null,
        height: null
      })
      return { asset: { id, mediaType: input.mimeType, width: null, height: null }, created: true }
    }
  } as unknown as LayerLocateDeps['assets']
  return { assets, deps }
}

async function solidPng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 40, g: 80, b: 120, alpha: 1 } }
  })
    .png()
    .toBuffer()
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
        id: 'l_face',
        name: 'face',
        role: 'face',
        bbox: [40, 20, 60, 40],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_thumb_face',
        locked: false
      },
      {
        id: 'l_selection',
        name: 'selection',
        role: 'other',
        bbox: [30, 10, 50, 30],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_thumb_selection',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
}

function depsWith(options: { preparation: Record<string, unknown> | null }): {
  deps: LayerLocateDeps
  assets: ReturnType<typeof assetStore>
} {
  const store = assetStore()
  const documents = {
    get() {
      return { id: 'doc_layers', kind: 'layers', live2dProjectVersionId: 'ver_1', state: layerState() }
    },
    listVersionDocuments() {
      return options.preparation === null
        ? []
        : [
            {
              id: 'doc_prep',
              kind: 'preparation',
              state: options.preparation
            }
          ]
    }
  } as unknown as Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  return { deps: { documents, assets: store.deps }, assets: store }
}

describe('locateLayerOnArtwork', () => {
  it('rejects a layer-local mask supplied without a selection layer', async () => {
    const { deps, assets } = depsWith({ preparation: null })
    assets.assets.set('ast_mask', {
      bytes: await solidPng(20, 20),
      mediaType: 'image/png',
      width: 20,
      height: 20
    })
    await expect(
      locateLayerOnArtwork(deps, {
        documentId: 'doc_layers',
        layerIds: ['l_face'],
        maskAssetId: 'ast_mask'
      })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('canvas size') }
    })
  })

  it('measures a document-space mask without applying a layer origin', async () => {
    const { deps, assets } = depsWith({ preparation: null })
    assets.assets.set('ast_mask', {
      bytes: await solidPng(100, 100),
      mediaType: 'image/png',
      width: 100,
      height: 100
    })
    const result = await locateLayerOnArtwork(deps, {
      documentId: 'doc_layers',
      layerIds: ['l_face'],
      maskAssetId: 'ast_mask'
    })
    expect(result.insideRatio).toBe(0.04)
    expect(result.outsideRatio).toBe(0.96)
  })

  it('measures a cross-layer document selection against the union of target boxes', async () => {
    const { deps, assets } = depsWith({ preparation: null })
    assets.assets.set('ast_mask', {
      bytes: await solidPng(100, 100),
      mediaType: 'image/png',
      width: 100,
      height: 100
    })
    const result = await locateLayerOnArtwork(deps, {
      documentId: 'doc_layers',
      layerIds: ['l_face', 'l_selection'],
      maskAssetId: 'ast_mask'
    })
    // 两层包围盒并集 [30,60)×[10,40) 面积 900，占画布 0.09。
    expect(result.insideRatio).toBe(0.09)
    expect(result.outsideRatio).toBe(0.91)
  })

  it('renders the selection and layer boxes onto the artwork', async () => {
    const { deps, assets } = depsWith({
      preparation: { boardArtAssetId: 'ast_art' }
    })
    assets.assets.set('ast_mask', {
      bytes: await solidPng(100, 100),
      mediaType: 'image/png',
      width: 100,
      height: 100
    })
    assets.assets.set('ast_art', {
      bytes: await solidPng(100, 100),
      mediaType: 'image/png',
      width: 100,
      height: 100
    })
    const result = await locateLayerOnArtwork(deps, {
      documentId: 'doc_layers',
      layerIds: ['l_face'],
      maskAssetId: 'ast_mask'
    })
    expect(result.sourceArtAssetId).toBe('ast_art')
    expect(result.overlayAssetId).not.toBeNull()
    expect(result.width).toBe(100)
    expect(result.height).toBe(100)
    // 叠加图必须入库且是 PNG，卡片与下一轮请求才拿得到。
    const overlay = assets.assets.get(result.overlayAssetId!)
    expect(overlay?.mediaType).toBe('image/png')
  })

  it('rejects a mask that does not match the canvas size', async () => {
    const { deps, assets } = depsWith({ preparation: null })
    assets.assets.set('ast_mask', {
      bytes: await solidPng(20, 20),
      mediaType: 'image/png',
      width: 20,
      height: 20
    })
    await expect(
      locateLayerOnArtwork(deps, {
        documentId: 'doc_layers',
        layerIds: ['l_face'],
        maskAssetId: 'ast_mask'
      })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('canvas size') }
    })
  })

  it('rejects unknown layer ids instead of silently locating nothing', async () => {
    const { deps } = depsWith({ preparation: null })
    await expect(
      locateLayerOnArtwork(deps, { documentId: 'doc_layers', layerIds: ['l_missing'] })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('not in the document') }
    })
  })

  it('requires at least one of layerIds or maskAssetId', async () => {
    const { deps } = depsWith({ preparation: null })
    await expect(locateLayerOnArtwork(deps, { documentId: 'doc_layers' })).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('needs layerIds or a maskAssetId') }
    })
  })
})

describe('locateLayerOnArtwork candidate operations', () => {
  it('locates a new layer id supplied by candidate operations', async () => {
    const { deps } = depsWith({ preparation: null })
    const result = await locateLayerOnArtwork(deps, {
      documentId: 'doc_layers',
      layerIds: ['l_new'],
      operations: [
        {
          type: 'add_layer',
          layer: {
            id: 'l_new',
            name: 'new layer',
            role: 'other',
            bbox: [10, 10, 20, 20],
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            previewAssetId: 'ast_thumb_new',
            locked: false
          }
        }
      ]
    })
    expect(result.layers).toEqual([{ layerId: 'l_new', bbox: [10, 10, 20, 20], canvasRatio: 0.01 }])
  })
})
