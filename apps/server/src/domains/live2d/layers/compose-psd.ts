import sharp from 'sharp'
import { writePsdBuffer, type BlendMode, type Layer, type PixelData } from 'ag-psd'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'

const PSD_BLEND_MODES: ReadonlySet<string> = new Set<BlendMode>([
  'pass through',
  'normal',
  'dissolve',
  'darken',
  'multiply',
  'color burn',
  'linear burn',
  'darker color',
  'lighten',
  'screen',
  'color dodge',
  'linear dodge',
  'lighter color',
  'overlay',
  'soft light',
  'hard light',
  'vivid light',
  'linear light',
  'pin light',
  'hard mix',
  'difference',
  'exclusion',
  'subtract',
  'divide',
  'hue',
  'saturation',
  'color',
  'luminosity',
  'linear height',
  'height',
  'subtraction'
])

/**
 * 缺少原生像素的图层由调用方提供像素来源：返回重建出的图层像素资产 id，
 * 返回 null 表示原图层本身是透明空层；无法可靠重建时必须抛错而不是静默降级。
 */
export type MissingLayerPixelsResolver = (item: Live2DLayerDocumentItem) => Promise<string | null>

export interface ComposeLayerDocumentPsdDeps {
  assets: Pick<AssetService, 'openContent'>
  resolveMissingPixels?: MissingLayerPixelsResolver
}

function invalidLayerPixels(layerId: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', {
    step: 'worker',
    reason: `layer pixel asset is invalid: ${layerId}`.slice(0, 200)
  })
}

function missingLayerPixels(layerId: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', {
    step: 'worker',
    reason: `layer pixel asset is missing: ${layerId}`.slice(0, 200)
  })
}

function blendModeOf(value: string): BlendMode {
  return PSD_BLEND_MODES.has(value) ? (value as BlendMode) : 'normal'
}

async function layerPixelData(
  deps: ComposeLayerDocumentPsdDeps,
  item: Live2DLayerDocumentItem,
  assetId: string
): Promise<PixelData> {
  let bytes: Buffer
  try {
    bytes = deps.assets.openContent(assetId).bytes
  } catch {
    throw invalidLayerPixels(item.id)
  }
  const expectedWidth = item.bbox[2] - item.bbox[0]
  const expectedHeight = item.bbox[3] - item.bbox[1]
  const decoded = await sharp(bytes, { failOn: 'error' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
    .catch(() => {
      throw invalidLayerPixels(item.id)
    })
  if (decoded.info.width !== expectedWidth || decoded.info.height !== expectedHeight) {
    throw invalidLayerPixels(item.id)
  }
  const pixels = new Uint8ClampedArray(expectedWidth * expectedHeight * 4)
  pixels.set(decoded.data)
  return { width: expectedWidth, height: expectedHeight, data: pixels }
}

function psdLayerOf(item: Live2DLayerDocumentItem, pixels: PixelData | null): Layer {
  const [left, top, right, bottom] = item.bbox
  const layer: Layer = {
    name: item.name,
    left,
    top,
    right,
    bottom,
    hidden: !item.visible,
    opacity: item.opacity,
    blendMode: blendModeOf(item.blendMode)
  }
  if (pixels !== null) layer.imageData = pixels
  return layer
}

/**
 * 把当前图层文档合成为可交给 PSD2Live 的 PSD 字节：children 与图层文档一致按自下而上排列，
 * 每个非空图层读取原生像素资产还原包围盒位置。缺少原生像素的图层通过解析回调从绑定 PSD
 * 重建，透明空层保持无像素；无法重建时抛错，不允许退回导入时的原始 PSD。
 */
export async function composeLayerDocumentPsd(
  deps: ComposeLayerDocumentPsdDeps,
  state: Live2DLayerDocumentState
): Promise<Buffer> {
  const children: Layer[] = []
  for (const item of state.items) {
    const width = item.bbox[2] - item.bbox[0]
    const height = item.bbox[3] - item.bbox[1]
    const hasArea = width > 0 && height > 0
    let pixelAssetId = item.pixelAssetId
    if (hasArea && pixelAssetId === undefined) {
      if (deps.resolveMissingPixels === undefined) throw missingLayerPixels(item.id)
      const resolved = await deps.resolveMissingPixels(item)
      if (resolved === null) {
        children.push(psdLayerOf(item, null))
        continue
      }
      pixelAssetId = resolved
    }
    const pixels =
      hasArea && pixelAssetId !== undefined ? await layerPixelData(deps, item, pixelAssetId) : null
    children.push(psdLayerOf(item, pixels))
  }
  const bytes = writePsdBuffer(
    {
      width: state.width,
      height: state.height,
      children
    },
    { noBackground: true }
  )
  return Buffer.from(bytes)
}
