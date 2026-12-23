import sharp from 'sharp'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { BlobStore } from '../../../platform/services/blobs'
import type { MissingLayerPixelsResolver } from '../layers/compose-psd'
import type { PsdAssetService } from '../layers/psd-assets'

export interface BoundPsdLayerPixelDeps {
  assets: Pick<AssetService, 'openContent'>
  psdAssets: Pick<PsdAssetService, 'get' | 'ingest'>
  blobs: Pick<BlobStore, 'openRead'>
}

function layerPixelFailure(reason: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', { step: 'worker', reason: reason.slice(0, 200) })
}

async function previewIsTransparent(
  assets: Pick<AssetService, 'openContent'>,
  item: Live2DLayerDocumentItem
): Promise<boolean> {
  try {
    const decoded = await sharp(assets.openContent(item.previewAssetId).bytes, { failOn: 'error' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    for (let offset = 3; offset < decoded.data.length; offset += 4) {
      if ((decoded.data[offset] ?? 0) > 0) return false
    }
    return true
  } catch {
    return false
  }
}

async function resolveLayerPixels(
  assets: Pick<AssetService, 'openContent'>,
  metadata: {
    layers: readonly {
      id: string
      left: number
      top: number
      right: number
      bottom: number
      pixelAssetId?: string | undefined
    }[]
  },
  item: Live2DLayerDocumentItem
): Promise<string | null> {
  const layer = metadata.layers.find(
    (candidate) =>
      candidate.id === item.id &&
      candidate.left === item.bbox[0] &&
      candidate.top === item.bbox[1] &&
      candidate.right === item.bbox[2] &&
      candidate.bottom === item.bbox[3]
  )
  if (layer !== undefined) return layer.pixelAssetId ?? null
  if (await previewIsTransparent(assets, item)) return null
  throw layerPixelFailure(`layer has no native pixels and cannot be rebuilt from the bound PSD: ${item.id}`)
}

/**
 * 旧图层缺少原生像素时按冻结图层几何从绑定 PSD 元数据重建：旧解析器元数据先按当前解析器
 * 重解析并写回资产行；几何或来源无法对应时失败，禁止静默回退原始 PSD。
 */
export async function boundPsdLayerPixels(
  deps: BoundPsdLayerPixelDeps,
  state: Live2DLayerDocumentState,
  psdAssetId: string
): Promise<MissingLayerPixelsResolver> {
  let psd = deps.psdAssets.get(psdAssetId)
  const hasMissingPixels = state.items.some((item) => {
    const hasArea = item.bbox[2] > item.bbox[0] && item.bbox[3] > item.bbox[1]
    return hasArea && item.pixelAssetId === undefined
  })
  if (hasMissingPixels && psd.metadata.parserVersion === undefined) {
    try {
      psd = await deps.psdAssets.ingest({
        bytes: deps.blobs.openRead(psd.sha256),
        originalName: psd.metadata.originalName
      })
    } catch (error) {
      throw layerPixelFailure(
        `bound PSD cannot rebuild missing layer pixels: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  const metadata = psd.metadata
  return (item) => resolveLayerPixels(deps.assets, metadata, item)
}
