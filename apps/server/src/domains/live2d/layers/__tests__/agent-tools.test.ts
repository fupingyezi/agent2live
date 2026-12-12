import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { live2dLayerDocumentStateSchema, sha256Hex } from '@agent2live/contracts'
import {
  createLayerAssetGenerateCallback,
  inspectSelectionMask,
  layerSelectionInspectInputSchema,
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
    const image = Buffer.from('not-decoded-by-this-test')
    const callback = createLayerAssetGenerateCallback({
      connections,
      registry: {
        async image(_connectionId: string, selection: { modelId: string }) {
          selectedModel = selection.modelId
          return {
            generate: async () => ({
              model: selection.modelId,
              images: [
                {
                  data: image,
                  mimeType: 'image/png',
                  sha256: sha256Hex(image),
                  width: 100,
                  height: 100
                }
              ]
            })
          }
        }
      } as unknown as LayerAssetGenerateCallbackDeps['registry'],
      assets: {
        openContent() {
          throw new Error('no references expected')
        },
        async ingestGenerated() {
          return {
            asset: { id: 'ast_generated', mediaType: 'image/png', width: 100, height: 100 }
          }
        }
      } as unknown as LayerAssetGenerateCallbackDeps['assets']
    })

    await callback(
      { documentId: 'doc_layers', prompt: 'generate', width: 100, height: 100 },
      { runId: 'arun_layer', signal: new AbortController().signal }
    )

    expect(selectedModel).toBe('image-default')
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
