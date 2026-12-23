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

export interface FacialPreviewMetrics {
  holes: number
  changedOutsideRegion: number
  protectedChanged: number
  actionRegionChanged: number
  residualOriginal: number
}

export interface FacialPreviewRenderInput {
  documentId: string
  state: Live2DLayerDocumentState
  operations: readonly LayerOperation[]
  activeLayerStateId: string
  hideLayerIds: readonly string[]
  groupBbox: readonly [number, number, number, number]
  newLayerBboxes: readonly (readonly [number, number, number, number])[]
  occluderLayerIds: readonly string[]
}

export interface FacialPreviewRenderResult {
  defaultAssetId: string
  hiddenAssetId: string
  finalAssetId: string
  width: number
  height: number
  metrics: FacialPreviewMetrics
}

interface ScaledRect {
  left: number
  top: number
  right: number
  bottom: number
}

const COLOR_DIFF_THRESHOLD = 8

function scaledRect(geometry: PreviewGeometry, bbox: readonly [number, number, number, number]): ScaledRect {
  const left = Math.round(bbox[0] * geometry.scale)
  const top = Math.round(bbox[1] * geometry.scale)
  const right = left + Math.max(1, Math.round((bbox[2] - bbox[0]) * geometry.scale))
  const bottom = top + Math.max(1, Math.round((bbox[3] - bbox[1]) * geometry.scale))
  return { left, top, right, bottom }
}

function rectContains(rect: ScaledRect, x: number, y: number): boolean {
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

function pixelDiffers(left: Buffer, right: Buffer, offset: number): boolean {
  return (
    Math.abs((left[offset] ?? 0) - (right[offset] ?? 0)) > COLOR_DIFF_THRESHOLD ||
    Math.abs((left[offset + 1] ?? 0) - (right[offset + 1] ?? 0)) > COLOR_DIFF_THRESHOLD ||
    Math.abs((left[offset + 2] ?? 0) - (right[offset + 2] ?? 0)) > COLOR_DIFF_THRESHOLD ||
    Math.abs((left[offset + 3] ?? 0) - (right[offset + 3] ?? 0)) > COLOR_DIFF_THRESHOLD
  )
}

async function decodeRaw(bytes: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const decoded = await sharp(bytes, { failOn: 'error' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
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

  /**
   * 脸部状态预览同时产出默认、仅隐藏原组与最终三帧，并核对保护区域、编辑区外差异、
   * 透明穿孔与动作区域有效变化；像素指标只判定变化范围，不替代用户对动作语义的确认。
   */
  async renderFacial(input: FacialPreviewRenderInput): Promise<FacialPreviewRenderResult> {
    const geometry = previewGeometry(input.state.width, input.state.height)
    const cache = new Map<string, CompositeLayer | null>()
    const defaultBytes = await this.composite(input.state, geometry, input.state.items, null, cache)
    const neutralVisible = resolveLayerVisibility(
      { items: input.state.items, layerStates: input.state.layerStates },
      null
    )
    const hiddenVisible = new Set(neutralVisible)
    for (const layerId of input.hideLayerIds) hiddenVisible.delete(layerId)
    const hiddenBytes = await this.composite(input.state, geometry, input.state.items, hiddenVisible, cache)
    let finalState: Live2DLayerDocumentState
    try {
      finalState = applyLayerOperations(input.state, input.operations, { actor: 'ai' })
    } catch (error) {
      if (error instanceof LayerOperationError) {
        throw new AppError('REQUEST_INVALID', {
          reason: `layer preview operations were rejected: ${error.blockers[0]?.code ?? 'UNKNOWN'}`
        })
      }
      throw error
    }
    const finalBytes = await this.composite(
      finalState,
      geometry,
      finalState.items,
      input.activeLayerStateId,
      cache
    )
    const groupVisible = new Set(input.hideLayerIds.filter((layerId) => neutralVisible.has(layerId)))
    const groupBytes = await this.composite(input.state, geometry, input.state.items, groupVisible, cache)
    const occluderVisible = new Set(input.occluderLayerIds.filter((layerId) => neutralVisible.has(layerId)))
    const occluderBytes = await this.composite(
      input.state,
      geometry,
      input.state.items,
      occluderVisible,
      cache
    )

    const [defaultRaw, finalRaw, groupRaw, occluderRaw] = await Promise.all([
      decodeRaw(defaultBytes),
      decodeRaw(finalBytes),
      decodeRaw(groupBytes),
      decodeRaw(occluderBytes)
    ])
    const groupRect = scaledRect(geometry, input.groupBbox)
    const newLayerRects = input.newLayerBboxes.map((bbox) => scaledRect(geometry, bbox))
    const allowedRects = [groupRect, ...newLayerRects]
    const metrics: FacialPreviewMetrics = {
      holes: 0,
      changedOutsideRegion: 0,
      protectedChanged: 0,
      actionRegionChanged: 0,
      residualOriginal: 0
    }
    for (let y = 0; y < finalRaw.height; y += 1) {
      for (let x = 0; x < finalRaw.width; x += 1) {
        const offset = (y * finalRaw.width + x) * 4
        const diff = pixelDiffers(defaultRaw.data, finalRaw.data, offset)
        const inGroup = rectContains(groupRect, x, y)
        const inAllowed = allowedRects.some((rect) => rectContains(rect, x, y))
        const inNewLayer = newLayerRects.some((rect) => rectContains(rect, x, y))
        const groupAlpha = (groupRaw.data[offset + 3] ?? 0) / 255
        const occluderAlpha = (occluderRaw.data[offset + 3] ?? 0) / 255
        const defaultAlpha = (defaultRaw.data[offset + 3] ?? 0) / 255
        const finalAlpha = (finalRaw.data[offset + 3] ?? 0) / 255
        if (!inAllowed && diff) metrics.changedOutsideRegion += 1
        if (occluderAlpha >= 0.5 && diff) metrics.protectedChanged += 1
        if (inAllowed && diff) metrics.actionRegionChanged += 1
        if (inGroup && defaultAlpha >= 0.5 && finalAlpha <= 0.05) metrics.holes += 1
        if (groupAlpha >= 0.5 && occluderAlpha < 0.5 && !inNewLayer && !diff) {
          metrics.residualOriginal += 1
        }
      }
    }
    const defaultAssetId = await this.ingest(input.documentId, defaultBytes, geometry)
    const hiddenAssetId = await this.ingest(input.documentId, hiddenBytes, geometry)
    const finalAssetId = await this.ingest(input.documentId, finalBytes, geometry)
    return {
      defaultAssetId,
      hiddenAssetId,
      finalAssetId,
      width: geometry.width,
      height: geometry.height,
      metrics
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
    activeLayerStateId: string | null | ReadonlySet<string>,
    cache?: Map<string, CompositeLayer | null>
  ): Promise<Buffer> {
    const visible =
      activeLayerStateId === null || typeof activeLayerStateId === 'string'
        ? resolveLayerVisibility({ items, layerStates: state.layerStates }, activeLayerStateId)
        : activeLayerStateId
    const layers: CompositeLayer[] = []
    for (const item of items) {
      if (item.opacity <= 0 || !visible.has(item.id)) continue
      const cacheKey = `${item.id}:${item.pixelAssetId ?? item.previewAssetId}:${item.opacity}`
      let layer: CompositeLayer | null
      if (cache?.has(cacheKey) === true) {
        layer = cache.get(cacheKey) ?? null
      } else {
        layer = await this.prepareLayer(state, geometry, item)
        cache?.set(cacheKey, layer)
      }
      if (layer !== null) layers.push(layer)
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

  private async prepareLayer(
    state: Live2DLayerDocumentState,
    geometry: PreviewGeometry,
    item: Live2DLayerDocumentItem
  ): Promise<CompositeLayer | null> {
    const layerSized = item.pixelAssetId !== undefined || state.previewSpace === 'layer'
    const sourceAssetId = item.pixelAssetId ?? item.previewAssetId
    const source = this.deps.assets.openContent(sourceAssetId)
    if (!layerSized) {
      const resized = await sharp(source.bytes)
        .resize(geometry.width, geometry.height, { fit: 'fill' })
        .ensureAlpha()
        .png()
        .toBuffer()
      return { input: await opacityAdjusted(resized, item.opacity), left: 0, top: 0 }
    }
    const box = scaledLayerSize(state, item.bbox)
    const resized = await sharp(source.bytes)
      .resize(box.width, box.height, { fit: 'fill' })
      .ensureAlpha()
      .png()
      .toBuffer()
    return { input: await opacityAdjusted(resized, item.opacity), left: box.left, top: box.top }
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
