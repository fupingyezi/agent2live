import {
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../api/types'
import type { PsdSelection } from './psd-store'

export interface CanvasPoint {
  x: number
  y: number
}

export interface CanvasRect {
  left: number
  top: number
  width: number
  height: number
}

export interface LayerOrigin {
  left: number
  top: number
  width: number
  height: number
}

export type LayerCandidateChangeKind = 'added' | 'removed' | 'modified'

export interface LayerCandidateChange {
  layerId: string
  name: string
  kind: LayerCandidateChangeKind
}

export interface LayerCandidateDiff {
  changes: LayerCandidateChange[]
  changedPixels: number
}

/** 选区 mask 宽度必须与图层包围盒一致，而不是与画布或缩略图一致。 */
export function layerSizeOf(item: Live2DLayerDocumentItem): { width: number; height: number } {
  return { width: item.bbox[2] - item.bbox[0], height: item.bbox[3] - item.bbox[1] }
}

/** 画布尺寸的缩略图铺满文档，像素替换资产只覆盖图层包围盒。 */
export function layerDrawOrigin(state: Live2DLayerDocumentState, item: Live2DLayerDocumentItem): LayerOrigin {
  if (item.pixelAssetId === undefined) {
    return { left: 0, top: 0, width: state.width, height: state.height }
  }
  return { left: item.bbox[0], top: item.bbox[1], ...layerSizeOf(item) }
}

/** 选区始终使用原图层包围盒原点，像素资产与缩略图共享同一局部坐标系。 */
export function layerSelectionOrigin(item: Live2DLayerDocumentItem): LayerOrigin {
  return { left: item.bbox[0], top: item.bbox[1], ...layerSizeOf(item) }
}

/** 客户端坐标按画布显示矩形缩放到文档像素空间；尚未布局的画布不产生点。 */
export function documentPointFromClient(
  rect: CanvasRect,
  documentWidth: number,
  documentHeight: number,
  clientX: number,
  clientY: number
): CanvasPoint | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    documentWidth <= 0 ||
    documentHeight <= 0 ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY)
  ) {
    return null
  }
  const x = ((clientX - rect.left) * documentWidth) / rect.width
  const y = ((clientY - rect.top) * documentHeight) / rect.height
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y }
}

export function documentPointToLayer(point: CanvasPoint, item: Live2DLayerDocumentItem): CanvasPoint {
  return { x: point.x - item.bbox[0], y: point.y - item.bbox[1] }
}

export function layerPointToDocument(point: CanvasPoint, item: Live2DLayerDocumentItem): CanvasPoint {
  return { x: point.x + item.bbox[0], y: point.y + item.bbox[1] }
}

/** mask 的透明度通道承载选中状态，颜色固定白色以便任何叠加背景都能辨认。 */
export function maskRgba(selection: PsdSelection): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(selection.mask.length * 4)
  for (let index = 0; index < selection.mask.length; index += 1) {
    const selected = (selection.mask[index] ?? 0) !== 0
    const offset = index * 4
    rgba[offset] = selected ? 255 : 0
    rgba[offset + 1] = selected ? 255 : 0
    rgba[offset + 2] = selected ? 255 : 0
    rgba[offset + 3] = selected ? 255 : 0
  }
  return rgba
}

export interface MaskPngSurface {
  putImageData(data: Uint8ClampedArray, width: number, height: number): void
  toBlob(): Promise<Blob>
}

export type MaskPngSurfaceFactory = (width: number, height: number) => MaskPngSurface

function browserMaskSurface(width: number, height: number): MaskPngSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) throw new Error('selection mask canvas is unavailable')
  return {
    putImageData(data, surfaceWidth, surfaceHeight) {
      const image = context.createImageData(surfaceWidth, surfaceHeight)
      image.data.set(data)
      context.putImageData(image, 0, 0)
    },
    toBlob() {
      return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob === null) reject(new Error('selection mask png encoding failed'))
          else resolve(blob)
        }, 'image/png')
      })
    }
  }
}

export function maskPngBlob(
  selection: PsdSelection,
  createSurface: MaskPngSurfaceFactory = browserMaskSurface
): Promise<Blob> {
  const surface = createSurface(selection.width, selection.height)
  surface.putImageData(maskRgba(selection), selection.width, selection.height)
  return surface.toBlob()
}

export function readLayerDocumentState(
  value: Record<string, unknown> | null | undefined
): Live2DLayerDocumentState | null {
  if (value === null || value === undefined) return null
  const parsed = live2dLayerDocumentStateSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * 候选只能写入它冻结的基底；状态、归属、内容 hash、row version 与候选内容
 * 任何一项不符都保留候选但禁止采用。
 */
export function layerCandidateAcceptBlockReason(
  candidate: Live2DEditRunDto,
  document: Live2DDocumentDto | null
): string | null {
  if (candidate.status === 'stale') return '候选基于旧的图层内容，请重新运行图层助手。'
  if (candidate.status !== 'preview_ready') return '候选尚未就绪。'
  if (document === null) return '图层文档尚未加载。'
  if (candidate.documentId !== document.id) return '候选不属于当前图层文档。'
  if (candidate.baseContentHash !== document.contentHash) {
    return '候选基于旧的图层内容，请重新运行图层助手。'
  }
  if (candidate.baseRowVersion !== document.rowVersion) {
    return '候选基于旧的图层版本，请重新运行图层助手。'
  }
  if (readLayerDocumentState(candidate.candidateState) === null) return '候选内容无法读取。'
  return null
}

function sameItem(left: Live2DLayerDocumentItem, right: Live2DLayerDocumentItem): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.role === right.role &&
    left.visible === right.visible &&
    left.opacity === right.opacity &&
    left.blendMode === right.blendMode &&
    left.previewAssetId === right.previewAssetId &&
    left.locked === right.locked &&
    left.pixelAssetId === right.pixelAssetId &&
    left.selectionMaskAssetId === right.selectionMaskAssetId &&
    left.bbox[0] === right.bbox[0] &&
    left.bbox[1] === right.bbox[1] &&
    left.bbox[2] === right.bbox[2] &&
    left.bbox[3] === right.bbox[3]
  )
}

function itemPixels(item: Live2DLayerDocumentItem): number {
  return (item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1])
}

/** 变更按图层 id 对齐后比较，新增层与已删除层也计入被影响的像素面积。 */
export function layerCandidateDiff(
  base: Live2DLayerDocumentState | null,
  candidate: Live2DLayerDocumentState | null
): LayerCandidateDiff {
  if (candidate === null) return { changes: [], changedPixels: 0 }
  const baseItems = new Map((base?.items ?? []).map((item) => [item.id, item]))
  const changes: LayerCandidateChange[] = []
  let changedPixels = 0
  const candidateIds = new Set<string>()

  for (const item of candidate.items) {
    candidateIds.add(item.id)
    const previous = baseItems.get(item.id)
    if (previous === undefined) {
      changes.push({ layerId: item.id, name: item.name, kind: 'added' })
      changedPixels += itemPixels(item)
      continue
    }
    if (!sameItem(previous, item)) {
      changes.push({ layerId: item.id, name: item.name, kind: 'modified' })
      changedPixels += itemPixels(item)
    }
  }

  for (const item of baseItems.values()) {
    if (candidateIds.has(item.id)) continue
    changes.push({ layerId: item.id, name: item.name, kind: 'removed' })
    changedPixels += itemPixels(item)
  }

  return { changes, changedPixels }
}
