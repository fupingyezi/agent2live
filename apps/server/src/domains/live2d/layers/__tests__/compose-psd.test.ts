import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { live2dLayerDocumentStateSchema, type Live2DLayerDocumentItem } from '@agent2live/contracts'
import type { AssetService } from '../../../../platform/services/assets'
import { composeLayerDocumentPsd } from '../compose-psd'
import { parsePsdBytes } from '../psd-parser'

async function solidPng(width: number, height: number, color: [number, number, number, number]) {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: color[0], g: color[1], b: color[2], alpha: color[3] / 255 }
    }
  })
    .png()
    .toBuffer()
}

function item(
  overrides: Partial<Live2DLayerDocumentItem> & Pick<Live2DLayerDocumentItem, 'id' | 'name' | 'role' | 'bbox'>
): Live2DLayerDocumentItem {
  return {
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview_${overrides.id}`,
    locked: false,
    ...overrides
  }
}

async function fixture() {
  const contents = new Map<string, Buffer>([
    ['ast_bottom', await solidPng(3, 3, [200, 20, 20, 255])],
    ['ast_top', await solidPng(4, 4, [20, 200, 20, 255])]
  ])
  const assets = {
    openContent(assetId: string) {
      const bytes = contents.get(assetId)
      if (bytes === undefined) throw new Error(`missing ${assetId}`)
      return { asset: { id: assetId, mediaType: 'image/png' }, bytes }
    }
  } as unknown as Pick<AssetService, 'openContent'>
  const state = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 8,
    height: 8,
    bindingReadyPsdAssetId: 'psd_source',
    previewSpace: 'layer',
    items: [
      item({ id: 'bottom', name: 'bottom', role: 'body', bbox: [2, 2, 5, 5], pixelAssetId: 'ast_bottom' }),
      item({
        id: 'top',
        name: 'top',
        role: 'face',
        bbox: [0, 0, 4, 4],
        pixelAssetId: 'ast_top',
        visible: false,
        opacity: 0.5,
        blendMode: 'multiply'
      })
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
  return { assets, state }
}

describe('composeLayerDocumentPsd', () => {
  it('writes layers in document bottom-to-top order with bounds, flags and pixels', async () => {
    const { assets, state } = await fixture()
    const composed = await composeLayerDocumentPsd({ assets }, state)
    const parsed = parsePsdBytes({ bytes: composed })
    expect(parsed.layers.map((layer) => layer.name)).toEqual(['bottom', 'top'])
    expect(parsed.layers[0]).toMatchObject({
      bounds: { left: 2, top: 2, right: 5, bottom: 5 },
      visible: true,
      opacity: 1,
      blendMode: 'normal'
    })
    expect(parsed.layers[1]).toMatchObject({
      bounds: { left: 0, top: 0, right: 4, bottom: 4 },
      visible: false,
      blendMode: 'multiply'
    })
    expect(parsed.layers[1]!.opacity).toBeCloseTo(0.5, 2)
    const { data } = await sharp(parsed.layers[0]!.pixel!).raw().toBuffer({ resolveWithObject: true })
    expect(Array.from(data.subarray(0, 4))).toEqual([200, 20, 20, 255])
  })

  it('rejects pixel assets whose dimensions do not match the layer bounds', async () => {
    const { assets, state } = await fixture()
    const wrong = {
      ...state,
      items: [{ ...state.items[0]!, bbox: [2, 2, 6, 5] as [number, number, number, number] }]
    }
    await expect(composeLayerDocumentPsd({ assets }, wrong)).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_FAILED',
      details: { step: 'worker', reason: expect.stringContaining('bottom') }
    })
  })
})

describe('composeLayerDocumentPsd layer states', () => {
  it('keeps state-only and missing layers in the composed PSD', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_bottom', await solidPng(3, 3, [200, 20, 20, 255])],
      ['ast_state', await solidPng(2, 2, [20, 200, 20, 255])],
      ['ast_missing', await solidPng(2, 2, [20, 20, 200, 255])]
    ])
    const assets = {
      openContent(assetId: string) {
        const bytes = contents.get(assetId)
        if (bytes === undefined) throw new Error(`missing ${assetId}`)
        return { asset: { id: assetId, mediaType: 'image/png' }, bytes }
      }
    } as unknown as Pick<AssetService, 'openContent'>
    const document = live2dLayerDocumentStateSchema.parse({
      schema: 'live2d-layer-document/1',
      sourceKind: 'psd_import',
      width: 8,
      height: 8,
      bindingReadyPsdAssetId: 'psd_source',
      previewSpace: 'layer',
      items: [
        item({ id: 'body', name: 'body', role: 'body', bbox: [0, 0, 3, 3], pixelAssetId: 'ast_bottom' }),
        item({
          id: 'hair_back',
          name: 'hair back',
          role: 'hair_back',
          bbox: [1, 1, 3, 3],
          pixelAssetId: 'ast_missing',
          source: { kind: 'missing_layer' }
        }),
        item({
          id: 'eyes_closed',
          name: 'eyes closed',
          role: 'eyes',
          bbox: [2, 2, 4, 4],
          pixelAssetId: 'ast_state',
          visible: false,
          source: { kind: 'layer_state' }
        })
      ],
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['eyes_closed'],
          hideLayerIds: [],
          source: 'auto',
          editRunId: 'l2drun_1'
        }
      ],
      validation: { passed: true, blockers: [], warnings: [] }
    })
    const composed = await composeLayerDocumentPsd({ assets }, document)
    const parsed = parsePsdBytes({ bytes: composed })
    expect(parsed.layers.map((layer) => layer.name)).toEqual(['body', 'hair back', 'eyes closed'])
    expect(parsed.layers.map((layer) => layer.visible)).toEqual([true, true, false])
  })
})

describe('composeLayerDocumentPsd missing pixels', () => {
  it('rebuilds missing native pixels from the injected source and keeps transparent layers empty', async () => {
    const { assets, state } = await fixture()
    const legacy = {
      ...state,
      items: [
        { ...state.items[0]!, pixelAssetId: undefined },
        { ...state.items[1]!, pixelAssetId: undefined }
      ]
    }
    const resolved: string[] = []
    const composed = await composeLayerDocumentPsd(
      {
        assets,
        resolveMissingPixels: async (item) => {
          resolved.push(item.id)
          return item.id === 'bottom' ? 'ast_bottom' : null
        }
      },
      legacy
    )
    expect(resolved).toEqual(['bottom', 'top'])
    const parsed = parsePsdBytes({ bytes: composed })
    expect(parsed.layers.map((layer) => layer.name)).toEqual(['bottom', 'top'])
    expect(parsed.layers[0]!.pixel).not.toBeNull()
    expect(parsed.layers[1]!.pixel).toBeNull()
    const { data } = await sharp(parsed.layers[0]!.pixel!).raw().toBuffer({ resolveWithObject: true })
    expect(Array.from(data.subarray(0, 4))).toEqual([200, 20, 20, 255])
  })

  it('fails instead of returning null when missing pixels cannot be resolved', async () => {
    const { assets, state } = await fixture()
    const legacy = {
      ...state,
      items: [{ ...state.items[0]!, pixelAssetId: undefined }]
    }
    await expect(
      composeLayerDocumentPsd(
        {
          assets,
          resolveMissingPixels: async () => {
            throw new Error('cannot rebuild')
          }
        },
        legacy
      )
    ).rejects.toThrow('cannot rebuild')
    await expect(composeLayerDocumentPsd({ assets }, legacy)).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_FAILED'
    })
  })
})
