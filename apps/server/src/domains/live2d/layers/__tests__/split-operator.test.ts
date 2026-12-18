import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import {
  cutPathFragmentModelRef,
  cutPathHashOf,
  LAYER_OCCLUSION_SPLIT_DEFAULTS,
  live2dLayerDocumentStateSchema,
  type LayerSplitByOcclusionInput,
  type Live2DLayerCutPath
} from '@agent2live/contracts'
import {
  intersectLayerMask,
  resolveOcclusionSplitParams,
  resolveSplitParams,
  splitLayerByColor,
  splitLayerByOcclusion,
  splitLayerByPath,
  type LayerSplitOperatorDeps
} from '../split-operator'

interface StoredAsset {
  bytes: Buffer
  mediaType: string
  width: number
  height: number
  sourceRef: string | null
  modelRef?: string | null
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

function operatorDeps(
  state: ReturnType<typeof layerState>,
  assets: Map<string, StoredAsset>
): LayerSplitOperatorDeps {
  let seq = 0
  return {
    documents: {
      get: () => ({ id: 'doc_layers', kind: 'layers', state })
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
          sourceRef: input.sourceRef,
          modelRef: input.modelRef
        })
        return {
          created: true,
          asset: { id, mediaType: input.mimeType, width: metadata.width, height: metadata.height }
        }
      }
    } as unknown as LayerSplitOperatorDeps['assets']
  }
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
    sourceRef: null,
    modelRef: null
  })
  return { deps: operatorDeps(layerState(bbox, options.locked), assets), assets }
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

describe('layer split alpha recombination', () => {
  it('recombines feathered color fragments into original alpha and color', async () => {
    const { deps, assets } = await fixture([0, 0, 8, 4], (x) =>
      x < 4 ? [230, 230, 230, 255] : [30, 30, 30, 255]
    )
    const original = await rawRgba(assets.get('ast_pixel')!.bytes)
    const result = await splitLayerByColor(
      deps,
      {
        documentId: 'doc_layers',
        layerId: 'l_layer',
        maskAssetId: null,
        strategy: 'luma',
        threshold: 32,
        featherRadius: 1,
        minRegionArea: 0
      },
      { runId: 'arun_feather' }
    )
    const front = await rawRgba(assets.get(result.fragments[0]!.pixelAssetId)!.bytes)
    const back = await rawRgba(assets.get(result.fragments[1]!.pixelAssetId)!.bytes)
    for (let offset = 0; offset < original.data.length; offset += 4) {
      assertRecombinedPixel(original, front, back, offset)
    }
  })

  it('recombines feathered occlusion fragments without a transparent seam', async () => {
    const { deps, assets } = await occlusionFixture({
      targetBbox: [0, 0, 8, 4],
      referenceBbox: [0, 0, 4, 4],
      targetPaint: opaque,
      referencePaint: opaque
    })
    const original = await rawRgba(assets.get('ast_pixel')!.bytes)
    const result = await splitLayerByOcclusion(deps, occlusionInput({ featherRadius: 1 }), {
      runId: 'arun_occlusion_feather'
    })
    const front = await rawRgba(assets.get(result.fragments[0]!.pixelAssetId)!.bytes)
    const back = await rawRgba(assets.get(result.fragments[1]!.pixelAssetId)!.bytes)
    for (let offset = 0; offset < original.data.length; offset += 4) {
      assertRecombinedPixel(original, front, back, offset)
    }
  })
})

function assertRecombinedPixel(
  original: { data: Buffer },
  front: { data: Buffer },
  back: { data: Buffer },
  offset: number
): void {
  const frontAlpha = front.data[offset + 3] ?? 0
  const backAlpha = back.data[offset + 3] ?? 0
  const outAlpha = frontAlpha + backAlpha * (1 - frontAlpha / 255)
  expect(Math.abs(outAlpha - (original.data[offset + 3] ?? 0))).toBeLessThanOrEqual(1)
  if (outAlpha <= 0) return
  for (let channel = 0; channel < 3; channel += 1) {
    const value =
      ((front.data[offset + channel] ?? 0) * frontAlpha +
        (back.data[offset + channel] ?? 0) * backAlpha * (1 - frontAlpha / 255)) /
      outAlpha
    expect(Math.abs(value - (original.data[offset + channel] ?? 0))).toBeLessThanOrEqual(2)
  }
}

async function rawRgba(bytes: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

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

interface OcclusionFixtureInput {
  targetBbox: [number, number, number, number]
  referenceBbox: [number, number, number, number]
  targetPaint: (x: number, y: number) => [number, number, number, number] | null
  referencePaint: (x: number, y: number) => [number, number, number, number] | null
  generatedPaint?: (x: number, y: number) => [number, number, number, number] | null
  locked?: boolean
}

async function occlusionFixture(input: OcclusionFixtureInput) {
  const targetWidth = input.targetBbox[2] - input.targetBbox[0]
  const targetHeight = input.targetBbox[3] - input.targetBbox[1]
  const referenceWidth = input.referenceBbox[2] - input.referenceBbox[0]
  const referenceHeight = input.referenceBbox[3] - input.referenceBbox[1]
  const assets = new Map<string, StoredAsset>()
  assets.set('ast_pixel', {
    bytes: await png(targetWidth, targetHeight, input.targetPaint),
    mediaType: 'image/png',
    width: targetWidth,
    height: targetHeight,
    sourceRef: null
  })
  assets.set('ast_ref', {
    bytes: await png(referenceWidth, referenceHeight, input.referencePaint),
    mediaType: 'image/png',
    width: referenceWidth,
    height: referenceHeight,
    sourceRef: null
  })
  if (input.generatedPaint !== undefined) {
    assets.set('ast_generated', {
      bytes: await png(targetWidth, targetHeight, input.generatedPaint),
      mediaType: 'image/png',
      width: targetWidth,
      height: targetHeight,
      sourceRef: null
    })
  }
  const itemOf = (
    id: string,
    role: 'body' | 'other',
    bbox: [number, number, number, number],
    assetId: string,
    locked: boolean
  ) => ({
    id,
    name: id,
    role,
    bbox,
    visible: true,
    opacity: 1,
    blendMode: 'normal' as const,
    previewAssetId: assetId,
    pixelAssetId: assetId,
    locked
  })
  const state = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 100,
    height: 100,
    bindingReadyPsdAssetId: 'ast_binding',
    previewSpace: 'layer',
    items: [
      itemOf('l_layer', 'body', input.targetBbox, 'ast_pixel', input.locked ?? false),
      itemOf('l_ref', 'other', input.referenceBbox, 'ast_ref', false)
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  })
  return { deps: operatorDeps(state, assets), assets }
}

const opaque = (): [number, number, number, number] => [120, 140, 160, 255]

function occlusionInput(overrides: Partial<LayerSplitByOcclusionInput> = {}): LayerSplitByOcclusionInput {
  return {
    documentId: 'doc_layers',
    layerId: 'l_layer',
    referenceLayerId: 'l_ref',
    frontRegion: 'overlap',
    featherRadius: 0,
    minRegionArea: 0,
    ...overrides
  }
}

describe('layer.split_by_occlusion partition', () => {
  it('splits the target along the reference contour with frontRegion=overlap', async () => {
    const { deps, assets } = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: opaque
    })
    const result = await splitLayerByOcclusion(deps, occlusionInput(), { runId: 'arun_occlusion' })
    expect(result).toMatchObject({
      schemaVersion: 'live2d-layer-split/1',
      width: 4,
      height: 2,
      fragments: [
        { slot: 'a', contentBbox: [0, 0, 2, 2], pixelCount: 4 },
        { slot: 'b', contentBbox: [2, 0, 4, 2], pixelCount: 4 }
      ]
    })
    for (const fragment of result.fragments) {
      expect(assets.get(fragment.pixelAssetId)).toMatchObject({
        width: 4,
        height: 2,
        sourceRef: 'live2d-layer-asset:arun_occlusion'
      })
      expect(assets.get(fragment.maskAssetId)).toMatchObject({
        width: 4,
        height: 2,
        sourceRef: 'live2d-layer-mask:arun_occlusion'
      })
    }
  })

  it('maps reference origins into canvas coordinates for frontRegion=outside', async () => {
    const { deps } = await occlusionFixture({
      targetBbox: [10, 20, 14, 22],
      referenceBbox: [12, 20, 16, 22],
      targetPaint: opaque,
      referencePaint: opaque
    })
    const result = await splitLayerByOcclusion(deps, occlusionInput({ frontRegion: 'outside' }), {
      runId: 'arun_offset'
    })
    expect(result.fragments[0]).toMatchObject({ slot: 'a', contentBbox: [10, 20, 12, 22], pixelCount: 4 })
    expect(result.fragments[1]).toMatchObject({ slot: 'b', contentBbox: [12, 20, 14, 22], pixelCount: 4 })
  })
})

describe('layer.split_by_occlusion missing pixels', () => {
  it('fills missing back pixels from generatedAssetId', async () => {
    const base = {
      targetBbox: [0, 0, 4, 2] as [number, number, number, number],
      referenceBbox: [0, 0, 2, 2] as [number, number, number, number],
      targetPaint: (x: number): [number, number, number, number] | null => (x >= 2 ? opaque() : null),
      referencePaint: opaque
    }
    const withoutGenerated = await occlusionFixture(base)
    await expect(
      splitLayerByOcclusion(withoutGenerated.deps, occlusionInput({ frontRegion: 'outside' }), {
        runId: 'arun_missing'
      })
    ).rejects.toMatchObject({ code: 'MISSING_PIXELS_UNSUPPORTED' })

    const withGenerated = await occlusionFixture({ ...base, generatedPaint: opaque })
    const result = await splitLayerByOcclusion(
      withGenerated.deps,
      occlusionInput({ frontRegion: 'outside', generatedAssetId: 'ast_generated' }),
      { runId: 'arun_filled' }
    )
    expect(result.fragments[0]).toMatchObject({ slot: 'a', contentBbox: [2, 0, 4, 2], pixelCount: 4 })
    expect(result.fragments[1]).toMatchObject({ slot: 'b', contentBbox: [0, 0, 2, 2], pixelCount: 4 })
  })
})

describe('layer.split_by_occlusion rejections', () => {
  it('rejects self references and locked targets', async () => {
    const { deps } = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: opaque
    })
    await expect(
      splitLayerByOcclusion(deps, occlusionInput({ referenceLayerId: 'l_layer' }), { runId: 'arun_self' })
    ).rejects.toMatchObject({ code: 'BOUNDARY_INVALID' })
    await expect(
      splitLayerByOcclusion(deps, occlusionInput({ referenceLayerId: 'l_missing' }), {
        runId: 'arun_unknown_ref'
      })
    ).rejects.toMatchObject({ code: 'LAYER_OPERATION_INVALID' })
    const locked = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: opaque,
      locked: true
    })
    await expect(
      splitLayerByOcclusion(locked.deps, occlusionInput(), { runId: 'arun_locked' })
    ).rejects.toMatchObject({ code: 'LAYER_OPERATION_INVALID' })
  })

  it('rejects transparent references and wrong-sized generated assets', async () => {
    const { deps, assets } = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: opaque
    })
    assets.set('ast_small_generated', {
      bytes: await png(2, 2, opaque),
      mediaType: 'image/png',
      width: 2,
      height: 2,
      sourceRef: null,
      modelRef: null
    })
    await expect(
      splitLayerByOcclusion(deps, occlusionInput({ generatedAssetId: 'ast_small_generated' }), {
        runId: 'arun_bad_generated'
      })
    ).rejects.toMatchObject({ code: 'ASSET_INVALID' })
    const transparentReference = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: () => null
    })
    await expect(
      splitLayerByOcclusion(transparentReference.deps, occlusionInput(), { runId: 'arun_no_contour' })
    ).rejects.toMatchObject({ code: 'NO_REFERENCE_CONTOUR' })
  })
})

describe('layer.split_by_occlusion determinism', () => {
  it('is deterministic for identical inputs and resolves bounded defaults', async () => {
    const { deps, assets } = await occlusionFixture({
      targetBbox: [0, 0, 4, 2],
      referenceBbox: [0, 0, 2, 2],
      targetPaint: opaque,
      referencePaint: opaque
    })
    const first = await splitLayerByOcclusion(deps, occlusionInput(), { runId: 'arun_det_1' })
    const second = await splitLayerByOcclusion(deps, occlusionInput(), { runId: 'arun_det_2' })
    for (const slot of [0, 1] as const) {
      expect(
        assets
          .get(first.fragments[slot]!.pixelAssetId)!
          .bytes.equals(assets.get(second.fragments[slot]!.pixelAssetId)!.bytes)
      ).toBe(true)
    }
    expect(
      resolveOcclusionSplitParams({
        documentId: 'd',
        layerId: 'l',
        referenceLayerId: 'r',
        frontRegion: 'overlap'
      })
    ).toEqual({
      featherRadius: LAYER_OCCLUSION_SPLIT_DEFAULTS.featherRadius,
      minRegionArea: LAYER_OCCLUSION_SPLIT_DEFAULTS.minRegionArea
    })
  })
})

function horizontalPath(frontPoint: { x: number; y: number }): Live2DLayerCutPath {
  return {
    targetLayerId: 'l_layer',
    points: [
      { x: 0, y: 2 },
      { x: 4, y: 2 }
    ],
    frontPoint
  }
}

describe('layer.split_by_path', () => {
  it('splits the target layer by the frozen cut path with slot a as front', async () => {
    const { deps, assets } = await fixture([0, 0, 4, 4], opaque)
    const cutPath = horizontalPath({ x: 2, y: 1 })
    const result = await splitLayerByPath(
      deps,
      { documentId: 'doc_layers', layerId: 'l_layer', cutPath },
      { runId: 'arun_path' }
    )
    expect(result).toMatchObject({
      schemaVersion: 'live2d-layer-split/1',
      documentId: 'doc_layers',
      layerId: 'l_layer',
      width: 4,
      height: 4,
      fragments: [
        { slot: 'a', bbox: [0, 0, 4, 4] },
        { slot: 'b', bbox: [0, 0, 4, 4] }
      ]
    })
    const frontPixels = await sharp(assets.get(result.fragments[0]!.pixelAssetId)!.bytes)
      .ensureAlpha()
      .raw()
      .toBuffer()
    const backPixels = await sharp(assets.get(result.fragments[1]!.pixelAssetId)!.bytes)
      .ensureAlpha()
      .raw()
      .toBuffer()
    expect(frontPixels[3]).toBe(255)
    expect(backPixels[3]).toBe(0)
    const last = (4 * 4 - 1) * 4
    expect(frontPixels[last + 3]).toBe(0)
    expect(backPixels[last + 3]).toBe(255)
    for (let index = 0; index < 16; index += 1) {
      const offset = index * 4
      expect(frontPixels[offset + 3]! + backPixels[offset + 3]!).toBeGreaterThanOrEqual(255)
    }
    const hash = cutPathHashOf(cutPath)
    for (const [fragment, slot] of [
      [result.fragments[0]!, 'a'],
      [result.fragments[1]!, 'b']
    ] as const) {
      const expected = cutPathFragmentModelRef({ width: 4, height: 4, slot, cutPathHash: hash })
      expect(assets.get(fragment.pixelAssetId)).toMatchObject({
        sourceRef: 'live2d-layer-asset:arun_path',
        modelRef: expected
      })
      expect(assets.get(fragment.previewAssetId)?.modelRef).toBe(expected)
      expect(assets.get(fragment.maskAssetId)?.modelRef).toBe(expected)
    }
  })
})

describe('layer.split_by_path side selection', () => {
  it('swaps pixel sides when the front point chooses the other side', async () => {
    const top = await fixture([0, 0, 4, 4], opaque)
    const bottom = await fixture([0, 0, 4, 4], opaque)
    const topResult = await splitLayerByPath(
      top.deps,
      { documentId: 'doc_layers', layerId: 'l_layer', cutPath: horizontalPath({ x: 2, y: 1 }) },
      { runId: 'arun_top' }
    )
    const bottomResult = await splitLayerByPath(
      bottom.deps,
      { documentId: 'doc_layers', layerId: 'l_layer', cutPath: horizontalPath({ x: 2, y: 3 }) },
      { runId: 'arun_bottom' }
    )
    const topFront = await sharp(top.assets.get(topResult.fragments[0]!.pixelAssetId)!.bytes)
      .ensureAlpha()
      .raw()
      .toBuffer()
    const bottomFront = await sharp(bottom.assets.get(bottomResult.fragments[0]!.pixelAssetId)!.bytes)
      .ensureAlpha()
      .raw()
      .toBuffer()
    // 4x4 像素：首行属于上方一侧，末行属于下方一侧。
    expect(topFront[3]).toBe(255)
    expect(topFront[(4 * 4 - 1) * 4 + 3]).toBe(0)
    expect(bottomFront[3]).toBe(0)
    expect(bottomFront[(4 * 4 - 1) * 4 + 3]).toBe(255)
  })

  it('is deterministic for identical inputs', async () => {
    const one = await fixture([0, 0, 4, 4], opaque)
    const two = await fixture([0, 0, 4, 4], opaque)
    const cutPath = horizontalPath({ x: 2, y: 1 })
    const first = await splitLayerByPath(
      one.deps,
      { documentId: 'doc_layers', layerId: 'l_layer', cutPath },
      { runId: 'arun_det_path' }
    )
    const second = await splitLayerByPath(
      two.deps,
      { documentId: 'doc_layers', layerId: 'l_layer', cutPath },
      { runId: 'arun_det_path' }
    )
    expect(
      one.assets
        .get(first.fragments[0]!.pixelAssetId)!
        .bytes.equals(two.assets.get(second.fragments[0]!.pixelAssetId)!.bytes)
    ).toBe(true)
    expect(
      one.assets
        .get(first.fragments[1]!.pixelAssetId)!
        .bytes.equals(two.assets.get(second.fragments[1]!.pixelAssetId)!.bytes)
    ).toBe(true)
  })
})

describe('layer.split_by_path rejections', () => {
  it('rejects target mismatches, invalid paths and empty sides', async () => {
    const { deps } = await fixture([0, 0, 4, 4], opaque)
    await expect(
      splitLayerByPath(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          cutPath: { ...horizontalPath({ x: 2, y: 1 }), targetLayerId: 'l_other' }
        },
        { runId: 'arun_mismatch' }
      )
    ).rejects.toMatchObject({ code: 'CUT_PATH_TARGET_MISMATCH' })
    await expect(
      splitLayerByPath(
        deps,
        {
          documentId: 'doc_layers',
          layerId: 'l_layer',
          cutPath: {
            targetLayerId: 'l_layer',
            points: [
              { x: -1, y: 2 },
              { x: 4, y: 2 }
            ],
            frontPoint: { x: 2, y: 1 }
          }
        },
        { runId: 'arun_invalid_path' }
      )
    ).rejects.toMatchObject({ code: 'CUT_PATH_INVALID' })
    const topOnly = await fixture([0, 0, 4, 4], (x, y) => (y < 2 ? opaque() : null))
    await expect(
      splitLayerByPath(
        topOnly.deps,
        { documentId: 'doc_layers', layerId: 'l_layer', cutPath: horizontalPath({ x: 2, y: 3 }) },
        { runId: 'arun_empty' }
      )
    ).rejects.toMatchObject({ code: 'NO_REGION' })
  })
})
