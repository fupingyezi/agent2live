import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { live2dLayerDocumentStateSchema } from '@agent2live/contracts'
import {
  intersectLayerMask,
  resolveSplitParams,
  splitLayerByColor,
  type LayerSplitOperatorDeps
} from '../split-operator'

interface StoredAsset {
  bytes: Buffer
  mediaType: string
  width: number
  height: number
  sourceRef: string | null
}

function layerState(bbox: [number, number, number, number], locked = false) {
  return live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 100,
    height: 100,
    bindingReadyPsdAssetId: 'ast_binding',
    previewSpace: 'layer',
    items: [
      {
        id: 'l_layer',
        name: 'layer',
        role: 'body',
        bbox,
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'ast_pixel',
        pixelAssetId: 'ast_pixel',
        locked
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
}

async function png(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number] | null
): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = paint(x, y)
      if (color === null) continue
      const offset = (y * width + x) * 4
      data[offset] = color[0]
      data[offset + 1] = color[1]
      data[offset + 2] = color[2]
      data[offset + 3] = color[3]
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
}

async function fixture(
  bbox: [number, number, number, number],
  layerPaint: (x: number, y: number) => [number, number, number, number] | null,
  options: { locked?: boolean } = {}
) {
  const width = bbox[2] - bbox[0]
  const height = bbox[3] - bbox[1]
  const assets = new Map<string, StoredAsset>()
  assets.set('ast_pixel', {
    bytes: await png(width, height, layerPaint),
    mediaType: 'image/png',
    width,
    height,
    sourceRef: null
  })
  let seq = 0
  const deps: LayerSplitOperatorDeps = {
    documents: {
      get: () => ({ id: 'doc_layers', kind: 'layers', state: layerState(bbox, options.locked) })
    } as unknown as LayerSplitOperatorDeps['documents'],
    assets: {
      getAsset(assetId: string) {
        const asset = assets.get(assetId)
        if (!asset) throw new Error(`missing ${assetId}`)
        return { id: assetId, mediaType: asset.mediaType, width: asset.width, height: asset.height }
      },
      openContent(assetId: string) {
        const asset = assets.get(assetId)
        if (!asset) throw new Error(`missing ${assetId}`)
        return { bytes: asset.bytes, asset: { id: assetId, mediaType: asset.mediaType } }
      },
      async ingestGenerated(input: {
        bytes: Buffer
        mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
        sourceRef: string
        modelRef: string
      }) {
        seq += 1
        const id = `ast_gen_${seq}`
        const metadata = await sharp(input.bytes).metadata()
        assets.set(id, {
          bytes: input.bytes,
          mediaType: input.mimeType,
          width: metadata.width ?? 0,
          height: metadata.height ?? 0,
          sourceRef: input.sourceRef
        })
        return {
          created: true,
          asset: { id, mediaType: input.mimeType, width: metadata.width, height: metadata.height }
        }
      }
    } as unknown as LayerSplitOperatorDeps['assets']
  }
  void height
  return { deps, assets }
}

describe('layer.intersect_mask', () => {
  it('maps a document-space mask into target layer local coordinates', async () => {
    const { deps, assets } = await fixture([10, 20, 30, 40], () => [100, 100, 100, 255])
    const mask = await png(100, 100, (x, y) =>
      x >= 15 && x < 25 && y >= 25 && y < 35 ? [255, 255, 255, 255] : null
    )
    assets.set('ast_mask', { bytes: mask, mediaType: 'image/png', width: 100, height: 100, sourceRef: null })
    const result = await intersectLayerMask(
      deps,
      { documentId: 'doc_layers', layerId: 'l_layer', maskAssetId: 'ast_mask', selectionLayerId: null },
      { runId: 'arun_mask' }
    )
    expect(result).toMatchObject({
      schemaVersion: 'live2d-mask-intersection/1',
      origin: [10, 20],
      width: 20,
      height: 20,
      bbox: [5, 5, 15, 15],
      pixelCount: 100,
      coverage: 0.25,
      outsideRatio: 0
    })
    const generated = assets.get(result.maskAssetId)!
    expect(generated).toMatchObject({ width: 20, height: 20, sourceRef: 'live2d-layer-mask:arun_mask' })
  })
})

describe('layer.intersect_mask rejections', () => {
  it('rejects masks outside the layer and empty intersections', async () => {
    const { deps, assets } = await fixture([10, 20, 30, 40], (x) => (x < 10 ? [10, 20, 30, 255] : null))
    assets.set('ast_outside', {
      bytes: await png(100, 100, (x, y) => (x < 5 && y < 5 ? [255, 255, 255, 255] : null)),
      mediaType: 'image/png',
      width: 100,
      height: 100,
      sourceRef: null
    })
    await expect(
      intersectLayerMask(
        deps,
        { documentId: 'doc_layers', layerId: 'l_layer', maskAssetId: 'ast_outside', selectionLayerId: null },
        { runId: 'arun_mask' }
      )
    ).rejects.toMatchObject({ code: 'MASK_OUTSIDE' })
    assets.set('ast_transparent_overlap', {
      bytes: await png(100, 100, (x, y) =>
        x >= 20 && x < 25 && y >= 25 && y < 30 ? [255, 255, 255, 255] : null
      ),
      mediaType: 'image/png',
      width: 100,
      height: 100,
      sourceRef: null
    })
    await expect(
      intersectLayerMask(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          maskAssetId: 'ast_transparent_overlap',
          selectionLayerId: null
        },
        { runId: 'arun_mask' }
      )
    ).rejects.toMatchObject({ code: 'NO_REGION' })
  })
})

describe('layer.intersect_mask validation', () => {
  it('rejects wrong mask dimensions and locked target layers', async () => {
    const { deps, assets } = await fixture([10, 20, 30, 40], () => [10, 20, 30, 255])
    assets.set('ast_small', {
      bytes: await png(5, 5, () => [255, 255, 255, 255]),
      mediaType: 'image/png',
      width: 5,
      height: 5,
      sourceRef: null
    })
    await expect(
      intersectLayerMask(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          maskAssetId: 'ast_small',
          selectionLayerId: 'l_layer'
        },
        { runId: 'arun_mask' }
      )
    ).rejects.toMatchObject({ code: 'ASSET_INVALID' })
    const locked = await fixture([10, 20, 30, 40], () => [10, 20, 30, 255], { locked: true })
    await expect(
      intersectLayerMask(
        locked.deps,
        { documentId: 'doc_layers', layerId: 'l_layer', maskAssetId: 'ast_pixel', selectionLayerId: null },
        { runId: 'arun_mask' }
      )
    ).rejects.toMatchObject({ code: 'LAYER_OPERATION_INVALID' })
  })
})

describe('layer.split_by_color', () => {
  it('splits distinct colors into two same-canvas fragments with provenance', async () => {
    const { deps, assets } = await fixture([10, 20, 14, 24], (x) =>
      x < 2 ? [220, 30, 30, 255] : [30, 40, 220, 255]
    )
    const result = await splitLayerByColor(
      deps,
      {
        documentId: 'doc_layers',
        layerId: 'l_layer',
        maskAssetId: null,
        strategy: 'ciede2000',
        threshold: 6,
        initCluster: 4,
        featherRadius: 0,
        minRegionArea: 0
      },
      { runId: 'arun_split' }
    )
    expect(result).toMatchObject({
      schemaVersion: 'live2d-layer-split/1',
      width: 4,
      height: 4,
      fragments: [
        { slot: 'a', bbox: [10, 20, 14, 24] },
        { slot: 'b', bbox: [10, 20, 14, 24] }
      ]
    })
    for (const fragment of result.fragments) {
      const pixel = assets.get(fragment.pixelAssetId)!
      const preview = assets.get(fragment.previewAssetId)!
      const mask = assets.get(fragment.maskAssetId)!
      expect(pixel).toMatchObject({ width: 4, height: 4, sourceRef: 'live2d-layer-asset:arun_split' })
      expect(preview).toMatchObject({ width: 4, height: 4, sourceRef: 'live2d-layer-asset:arun_split' })
      expect(mask).toMatchObject({ width: 4, height: 4, sourceRef: 'live2d-layer-mask:arun_split' })
      expect(fragment.pixelCount).toBeGreaterThan(0)
      expect(fragment.contentBbox[0]).toBeGreaterThanOrEqual(10)
      expect(fragment.contentBbox[2]).toBeLessThanOrEqual(14)
    }
    expect(result.fragments[0]!.pixelCount + result.fragments[1]!.pixelCount).toBe(16)
  })

  it('keeps unselected pixels in fragment a and splits only the mask region', async () => {
    const { deps, assets } = await fixture([0, 0, 6, 2], (x) =>
      x < 4 ? [220, 30, 30, 255] : [30, 40, 220, 255]
    )
    assets.set('ast_mask', {
      bytes: await png(6, 2, (x) => (x >= 2 ? [255, 255, 255, 255] : null)),
      mediaType: 'image/png',
      width: 6,
      height: 2,
      sourceRef: null
    })
    const result = await splitLayerByColor(
      deps,
      {
        documentId: 'doc_layers',
        layerId: 'l_layer',
        maskAssetId: 'ast_mask',
        strategy: 'ciede2000',
        threshold: 6,
        initCluster: 2,
        featherRadius: 0,
        minRegionArea: 0
      },
      { runId: 'arun_masked' }
    )
    const [a, b] = result.fragments
    expect(a!.pixelCount).toBe(8)
    expect(b!.pixelCount).toBe(4)
    expect(b!.contentBbox).toEqual([2, 0, 4, 2])
  })
})

describe('layer.split_by_color validation', () => {
  it('validates strategy parameters and unsupported single-color regions', async () => {
    const { deps, assets } = await fixture([0, 0, 2, 2], () => [80, 80, 80, 255])
    await expect(
      splitLayerByColor(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          maskAssetId: null,
          strategy: 'luma',
          initCluster: 4
        },
        { runId: 'arun_bad' }
      )
    ).rejects.toMatchObject({ code: 'LAYER_OPERATION_INVALID' })
    await expect(
      splitLayerByColor(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          maskAssetId: null,
          strategy: 'ciede2000',
          threshold: 101
        },
        { runId: 'arun_bad' }
      )
    ).rejects.toMatchObject({ code: 'LAYER_OPERATION_INVALID' })
    await expect(
      splitLayerByColor(
        deps,
        { documentId: 'doc_layers', layerId: 'l_layer', maskAssetId: null, strategy: 'luma', threshold: 10 },
        { runId: 'arun_bad' }
      )
    ).rejects.toMatchObject({ code: 'LAYER_SPLIT_UNSUPPORTED' })
    assets.set('ast_empty', {
      bytes: await png(2, 2, () => null),
      mediaType: 'image/png',
      width: 2,
      height: 2,
      sourceRef: null
    })
    await expect(
      splitLayerByColor(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          maskAssetId: 'ast_empty',
          strategy: 'ciede2000'
        },
        { runId: 'arun_bad' }
      )
    ).rejects.toMatchObject({ code: 'NO_REGION' })
  })

  it('uses bounded default parameters per strategy', () => {
    const ciede = resolveSplitParams({
      documentId: 'd',
      layerId: 'l',
      maskAssetId: null,
      strategy: 'ciede2000'
    })
    const luma = resolveSplitParams({ documentId: 'd', layerId: 'l', maskAssetId: null, strategy: 'luma' })
    expect(ciede).toMatchObject({ threshold: 6, initCluster: 16, minRegionArea: 24, featherRadius: 1 })
    expect(luma).toMatchObject({ threshold: 32, minRegionArea: 24, featherRadius: 1 })
  })
})
