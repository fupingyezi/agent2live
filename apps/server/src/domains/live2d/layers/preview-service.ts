import sharp from 'sharp'
import {
  applyLayerOperations,
  LayerOperationError,
  resolveLayerVisibility,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'

/**
 * 预览按用途分级：卡片展示复用同一张图，模型自检需要看清边缘，所以取 1024；
 * 图层索引缩略图仍是 256（导入期生成，不在这里）。三档各自独立，不再共用一个常量。
 */
const PREVIEW_MAX_EDGE = 1024

interface PreviewGeometry {
  width: number
  height: number
  scale: number
}

export interface PreviewRenderInput {
  documentId: string
  state: Live2DLayerDocumentState
  operations: readonly LayerOperation[] | null
  /** 预览合成后激活的图层状态；缺省或 null 表示中性态。 */
  activeLayerStateId?: string | null
}

export interface PreviewLayerAsset {
  layerId: string
  assetId: string
}

export interface PreviewRenderResult {
  beforeAssetId: string
  afterAssetId: string
  width: number
  height: number
  layerPreviews: PreviewLayerAsset[]
}

export interface LayerPreviewServiceDeps {
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
}

interface CompositeLayer {
  input: Buffer
  left: number
  top: number
}

function previewGeometry(width: number, height: number): PreviewGeometry {
  const fit = Math.min(1, PREVIEW_MAX_EDGE / Math.max(width, height))
  const previewWidth = Math.max(1, Math.round(width * fit))
  const previewHeight = Math.max(1, Math.round(height * fit))
  const scale = Math.min(previewWidth / width, previewHeight / height)
  return { width: previewWidth, height: previewHeight, scale }
}

/** 仅替换像素和新增图层会改变单个图层的可见内容；拆分产物合成后纹理相同，需要单独查看。 */
function changedLayerIds(operations: readonly LayerOperation[]): string[] {
  const ids: string[] = []
  for (const operation of operations) {
    const layerId =
      operation.type === 'replace_layer_pixels'
        ? operation.layerId
        : operation.type === 'add_layer'
          ? operation.layer.id
          : null
    if (layerId !== null && !ids.includes(layerId)) ids.push(layerId)
  }
  return ids.slice(0, 2)
}

function scaledLayerSize(
  state: Live2DLayerDocumentState,
  bbox: readonly number[]
): {
  left: number
  top: number
  width: number
  height: number
} {
  const geometry = previewGeometry(state.width, state.height)
  const left = Math.round((bbox[0] ?? 0) * geometry.scale)
  const top = Math.round((bbox[1] ?? 0) * geometry.scale)
  return {
    left,
    top,
    width: Math.max(1, Math.round(((bbox[2] ?? 0) - (bbox[0] ?? 0)) * geometry.scale)),
    height: Math.max(1, Math.round(((bbox[3] ?? 0) - (bbox[1] ?? 0)) * geometry.scale))
  }
}

/** 透明度直接折算到 alpha 通道；混合模式暂按普通叠加处理，预览不代表绑定结果。 */
async function opacityAdjusted(bytes: Buffer, opacity: number): Promise<Buffer> {
  if (opacity >= 1) return sharp(bytes).ensureAlpha().png().toBuffer()
  return sharp(bytes).ensureAlpha().linear([1, 1, 1, opacity], [0, 0, 0, 0]).png().toBuffer()
}

/**
 * 预览以图层素材合成：图层空间（自身像素资产或包围盒尺寸预览）按缩放贴合到原位置，
 * 只有旧文档的整篇文档尺寸预览才铺满画布。items 自下而上，合成顺序与画布一致，
 * 隐藏与全透明层跳过；非 normal 混合模式仍按普通 alpha 叠加，预览只表达大致覆盖关系。
 */
export class LayerPreviewService {
  constructor(private readonly deps: LayerPreviewServiceDeps) {}

  async render(input: PreviewRenderInput): Promise<PreviewRenderResult> {
    const geometry = previewGeometry(input.state.width, input.state.height)
    const before = await this.composite(input.state, geometry, input.state.items, null)
    let afterState = input.state
    if (input.operations !== null && input.operations.length > 0) {
      try {
        afterState = applyLayerOperations(input.state, input.operations, { actor: 'ai' })
      } catch (error) {
        if (error instanceof LayerOperationError) {
          throw new AppError('REQUEST_INVALID', {
            reason: `layer preview operations were rejected: ${error.blockers[0]?.code ?? 'UNKNOWN'}`
          })
        }
        throw error
      }
    }
    const after = await this.composite(
      afterState,
      geometry,
      afterState.items,
      input.activeLayerStateId ?? null
    )
    const beforeAsset = await this.ingest(input.documentId, before, geometry)
    const afterAsset = await this.ingest(input.documentId, after, geometry)
    const layerPreviews = await this.renderLayerPreviews(input, afterState, geometry)
    return {
      beforeAssetId: beforeAsset,
      afterAssetId: afterAsset,
      width: geometry.width,
      height: geometry.height,
      layerPreviews
    }
  }

  private async renderLayerPreviews(
    input: PreviewRenderInput,
    afterState: Live2DLayerDocumentState,
    geometry: PreviewGeometry
  ): Promise<PreviewLayerAsset[]> {
    if (input.operations === null) return []
    const previews: PreviewLayerAsset[] = []
    for (const layerId of changedLayerIds(input.operations)) {
      const item = afterState.items.find((candidate) => candidate.id === layerId)
      if (item === undefined) continue
      const isolated = { ...item, visible: true, opacity: 1 }
      const bytes = await this.composite(afterState, geometry, [isolated], new Set([isolated.id]))
      previews.push({ layerId, assetId: await this.ingest(input.documentId, bytes, geometry) })
    }
    return previews
  }

  private async composite(
    state: Live2DLayerDocumentState,
    geometry: PreviewGeometry,
    items: readonly Live2DLayerDocumentItem[],
    activeLayerStateId: string | null | ReadonlySet<string>
  ): Promise<Buffer> {
    const visible =
      activeLayerStateId === null || typeof activeLayerStateId === 'string'
        ? resolveLayerVisibility({ items, layerStates: state.layerStates }, activeLayerStateId)
        : activeLayerStateId
    const layers: CompositeLayer[] = []
    for (const item of items) {
      if (item.opacity <= 0 || !visible.has(item.id)) continue
      const layerSized = item.pixelAssetId !== undefined || state.previewSpace === 'layer'
      const sourceAssetId = item.pixelAssetId ?? item.previewAssetId
      const source = this.deps.assets.openContent(sourceAssetId)
      if (!layerSized) {
        const resized = await sharp(source.bytes)
          .resize(geometry.width, geometry.height, { fit: 'fill' })
          .ensureAlpha()
          .png()
          .toBuffer()
        layers.push({ input: await opacityAdjusted(resized, item.opacity), left: 0, top: 0 })
        continue
      }
      const box = scaledLayerSize(state, item.bbox)
      const resized = await sharp(source.bytes)
        .resize(box.width, box.height, { fit: 'fill' })
        .ensureAlpha()
        .png()
        .toBuffer()
      layers.push({ input: await opacityAdjusted(resized, item.opacity), left: box.left, top: box.top })
    }
    const base = sharp({
      create: {
        width: geometry.width,
        height: geometry.height,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      }
    })
    return base.composite(layers).png().toBuffer()
  }

  private async ingest(documentId: string, bytes: Buffer, geometry: PreviewGeometry): Promise<string> {
    const ingested = await this.deps.assets.ingestGenerated({
      bytes,
      mimeType: 'image/png',
      sourceRef: `live2d-layer-preview:${documentId}`,
      modelRef: `live2d-layer-preview@${geometry.width}x${geometry.height}`
    })
    return ingested.asset.id
  }
}
