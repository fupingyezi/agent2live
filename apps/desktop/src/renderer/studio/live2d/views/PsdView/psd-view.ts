import {
  REQUIRED_LAYER_ROLES,
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type RequiredLive2DLayerRole
} from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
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

export interface ImageSourceRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * 画布尺寸预览是整篇文档的缩放图，读取魔棒像素时必须把文档坐标的包围盒按预览
 * 实际像素尺寸缩放；像素替换资产本身已经是图层尺寸，直接取整图。
 */
export function layerImageSourceRect(
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentItem,
  imageWidth: number,
  imageHeight: number
): ImageSourceRect {
  if (item.pixelAssetId !== undefined) {
    return { left: 0, top: 0, width: imageWidth, height: imageHeight }
  }
  const scaleX = state.width > 0 ? imageWidth / state.width : 1
  const scaleY = state.height > 0 ? imageHeight / state.height : 1
  return {
    left: item.bbox[0] * scaleX,
    top: item.bbox[1] * scaleY,
    width: (item.bbox[2] - item.bbox[0]) * scaleX,
    height: (item.bbox[3] - item.bbox[1]) * scaleY
  }
}

export interface LayerPaintSurface {
  globalAlpha: number
  drawImage(image: CanvasImageSource, left: number, top: number, width: number, height: number): void
}

/**
 * 画布按 items 数组顺序绘制，索引 0 是最底层、末尾是最顶层；隐藏与全透明图层跳过。
 * 抽成纯函数让合成顺序可以用记录 drawImage 调用的表面直接验证。
 */
export function paintDocumentLayers(
  surface: LayerPaintSurface,
  state: Live2DLayerDocumentState,
  imageOf: (assetId: string) => CanvasImageSource | undefined
): void {
  for (const item of state.items) {
    if (!item.visible || item.opacity <= 0) continue
    const image = imageOf(item.pixelAssetId ?? item.previewAssetId)
    if (image === undefined) continue
    const origin = layerDrawOrigin(state, item)
    surface.globalAlpha = item.opacity
    surface.drawImage(image, origin.left, origin.top, origin.width, origin.height)
  }
  surface.globalAlpha = 1
}

/** 手工新增图层使用随机稳定 id，并在碰撞时重试；长度满足文档 schema 的 64 字符上限。 */
export function manualLayerId(
  existingIds: Iterable<string>,
  random: () => string = () => crypto.randomUUID()
): string {
  const existing = new Set(existingIds)
  for (;;) {
    const id = `layer-${random()}`
    if (!existing.has(id)) return id
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** 只读取 PNG 的 IHDR 宽高；用于上传前拒绝与图层包围盒不匹配的像素。 */
export function pngDimensions(bytes: ArrayBuffer): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null
  const view = new Uint8Array(bytes)
  for (const [index, byte] of PNG_SIGNATURE.entries()) {
    if (view[index] !== byte) return null
  }
  const header = new DataView(bytes)
  const width = header.getUint32(16)
  const height = header.getUint32(20)
  if (width <= 0 || height <= 0) return null
  return { width, height }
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

function missingRequiredRoles(state: Live2DLayerDocumentState): RequiredLive2DLayerRole[] {
  const present = new Set(state.items.map((item) => item.role))
  return REQUIRED_LAYER_ROLES.filter((role) => !present.has(role))
}

/**
 * 候选只能写入它冻结的基底；状态、归属、内容 hash、row version、验证结论与必需角色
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
  const candidateState = readLayerDocumentState(candidate.candidateState)
  if (candidateState === null) return '候选内容无法读取。'
  const missing = missingRequiredRoles(candidateState)
  if (missing.length > 0) return `候选缺少必需角色：${missing.join('、')}。`
  if (!candidateState.validation.passed) return '候选未通过图层验证，请重新运行图层助手。'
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

/** 变更按图层 id 对齐后比较；位置变化同样改变合成结果，因此顺序调整也计入受影响项。 */
export function layerCandidateDiff(
  base: Live2DLayerDocumentState | null,
  candidate: Live2DLayerDocumentState | null
): LayerCandidateDiff {
  if (candidate === null) return { changes: [], changedPixels: 0 }
  const baseItems = new Map((base?.items ?? []).map((item) => [item.id, item]))
  const basePositions = new Map((base?.items ?? []).map((item, index) => [item.id, index]))
  const changes: LayerCandidateChange[] = []
  let changedPixels = 0
  const candidateIds = new Set<string>()

  for (const [position, item] of candidate.items.entries()) {
    candidateIds.add(item.id)
    const previous = baseItems.get(item.id)
    if (previous === undefined) {
      changes.push({ layerId: item.id, name: item.name, kind: 'added' })
      changedPixels += itemPixels(item)
      continue
    }
    const moved = basePositions.get(item.id) !== position
    if (moved || !sameItem(previous, item)) {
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
