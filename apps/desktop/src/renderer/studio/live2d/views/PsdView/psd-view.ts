import {
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  REQUIRED_LAYER_ROLES,
  applyLayerOperations,
  live2dLayerDocumentStateSchema,
  resolveLayerVisibility,
  type LayerCutPathPoint,
  type Live2DLayerCutPath,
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

/** 画布无法解析 CSS 变量：绘制前取设计 token 的计算值，缺失时回退透明。 */
export function cssTokenColor(element: HTMLElement, name: string): string {
  const value = window.getComputedStyle(element).getPropertyValue(name).trim()
  return value.length > 0 ? value : 'transparent'
}

/** 选区 mask 宽度必须与图层包围盒一致，而不是与画布或缩略图一致。 */
export function layerSizeOf(item: Live2DLayerDocumentItem): { width: number; height: number } {
  return { width: item.bbox[2] - item.bbox[0], height: item.bbox[3] - item.bbox[1] }
}

/**
 * 图层空间的素材（像素资产、或按包围盒生成的预览）只覆盖图层包围盒；
 * 旧文档的整篇文档尺寸预览才铺满画布。
 */
export function layerDrawOrigin(state: Live2DLayerDocumentState, item: Live2DLayerDocumentItem): LayerOrigin {
  if (item.pixelAssetId === undefined && state.previewSpace !== 'layer') {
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
 * 图层空间的素材本身已经是图层尺寸，读取魔棒像素时直接取整图；只有整篇文档尺寸
 * 的预览才需要把文档坐标的包围盒按预览实际像素尺寸缩放。
 */
export function layerImageSourceRect(
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentItem,
  imageWidth: number,
  imageHeight: number
): ImageSourceRect {
  if (item.pixelAssetId !== undefined || state.previewSpace === 'layer') {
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
  imageSmoothingQuality?: ImageSmoothingQuality
  drawImage(image: CanvasImageSource, left: number, top: number, width: number, height: number): void
}

/** 预览显隐覆盖只影响页面内画布与图层树，不改变文档里的 visible。 */
export function resolvePreviewVisibility(
  state: Pick<Live2DLayerDocumentState, 'items' | 'layerStates'>,
  activeLayerStateId: string | null,
  overrides: ReadonlyMap<string, boolean> | undefined
): ReadonlySet<string> {
  const visible = new Set(resolveLayerVisibility(state, activeLayerStateId))
  if (overrides === undefined) return visible
  for (const item of state.items) {
    const override = overrides.get(item.id)
    if (override === undefined) continue
    if (override) visible.add(item.id)
    else visible.delete(item.id)
  }
  return visible
}

/**
 * 画布按 items 数组顺序绘制，索引 0 是最底层、末尾是最顶层；隐藏与全透明图层跳过。
 * 抽成纯函数让合成顺序可以用记录 drawImage 调用的表面直接验证。
 */
export function paintDocumentLayers(
  surface: LayerPaintSurface,
  state: Live2DLayerDocumentState,
  imageOf: (assetId: string) => CanvasImageSource | undefined,
  activeLayerStateId: string | null = null,
  visibilityOverrides?: ReadonlyMap<string, boolean>
): void {
  surface.imageSmoothingQuality = 'high'
  const visible = resolvePreviewVisibility(state, activeLayerStateId, visibilityOverrides)
  for (const item of state.items) {
    if (!visible.has(item.id) || item.opacity <= 0) continue
    const image = imageOf(item.pixelAssetId ?? item.previewAssetId)
    if (image === undefined) continue
    const origin = layerDrawOrigin(state, item)
    surface.globalAlpha = item.opacity
    surface.drawImage(image, origin.left, origin.top, origin.width, origin.height)
  }
  surface.globalAlpha = 1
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

/**
 * 候选只能写入它冻结的基底；状态、归属、内容 hash 与 row version 校验失败时保留候选但禁止采用。
 * 文档质量与内部校验结论不在这里阻断，由用户看预览决定是否接受。
 */
export function layerCandidateAcceptBlockReason(
  candidate: Live2DEditRunDto,
  document: Live2DDocumentDto | null
): string | null {
  if (candidate.status === 'stale') return '改动基于旧的图层内容，请重新运行图层助手。'
  if (candidate.status !== 'preview_ready') return '改动尚未就绪。'
  if (document === null) return '图层尚未加载。'
  if (candidate.documentId !== document.id) return '改动不属于当前图层。'
  if (candidate.candidateOperations !== null) {
    if (candidate.candidateOperations.length === 0) return '改动内容无法读取。'
    const currentState = readLayerDocumentState(document.state)
    if (currentState === null) return '图层内容无法读取。'
    if (candidateOperationsPreview(currentState, candidate) === null) {
      return '候选操作无法应用到当前图层。'
    }
    if (candidate.afterAssetIds.length === 0) return '改动预览尚未生成。'
    return null
  }
  if (candidate.baseContentHash !== document.contentHash) {
    return '改动基于旧的图层内容，请重新运行图层助手。'
  }
  if (candidate.baseRowVersion !== document.rowVersion) {
    return '改动基于旧的图层内容，请重新运行图层助手。'
  }
  if (readLayerDocumentState(candidate.candidateState) === null) return '改动内容无法读取。'
  if (candidate.afterAssetIds.length === 0) return '改动预览尚未生成。'
  return null
}

export interface CandidateOperationsPreview {
  state: Live2DLayerDocumentState
  activeLayerStateId: string | null
  kind: 'add_layer_state' | 'add_layer'
}

/** 补层候选把增量操作套到当前文档上；状态候选激活新增状态，缺失层候选走中性合成。 */
export function candidateOperationsPreview(
  baseState: Live2DLayerDocumentState,
  candidate: Live2DEditRunDto
): CandidateOperationsPreview | null {
  if (candidate.candidateOperations === null || candidate.candidateOperations.length === 0) return null
  try {
    const state = applyLayerOperations(baseState, candidate.candidateOperations, { actor: 'ai' })
    const stateOperation = candidate.candidateOperations.find(
      (operation) => operation.type === 'add_layer_state'
    )
    return {
      state,
      activeLayerStateId: stateOperation === undefined ? null : stateOperation.state.id,
      kind: stateOperation === undefined ? 'add_layer' : 'add_layer_state'
    }
  } catch {
    return null
  }
}

export function isLayerStateCandidate(candidate: Live2DEditRunDto): boolean {
  return candidate.proposalSchema === LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA
}

export interface LayerStateCandidateInfo {
  candidateId: string
  resultId: string
  label: string
  kind: 'add_layer_state' | 'add_layer'
  status: Live2DEditRunDto['status']
  failureReason: string | null
}

/** 状态切换需要的最小候选信息；失败结果没有操作时仍从上下文保留文案与失败原因。 */
export function layerStateCandidateInfo(candidate: Live2DEditRunDto): LayerStateCandidateInfo | null {
  if (!isLayerStateCandidate(candidate)) return null
  const stateOperation = candidate.candidateOperations?.find(
    (operation) => operation.type === 'add_layer_state'
  )
  const contextResultId =
    typeof candidate.context['resultId'] === 'string' ? candidate.context['resultId'] : null
  const resultId = stateOperation?.state.id ?? contextResultId
  if (resultId === null) return null
  const contextKind = candidate.context['kind']
  const kind: 'add_layer_state' | 'add_layer' =
    stateOperation !== undefined
      ? 'add_layer_state'
      : contextKind === 'add_layer'
        ? 'add_layer'
        : 'add_layer_state'
  const contextLabel = typeof candidate.context['label'] === 'string' ? candidate.context['label'] : null
  const evidenceLabel = typeof candidate.evidence['label'] === 'string' ? candidate.evidence['label'] : null
  const label = stateOperation?.state.label ?? contextLabel ?? evidenceLabel ?? resultId
  const failureReason =
    typeof candidate.evidence['failureReason'] === 'string' && candidate.evidence['failureReason'].length > 0
      ? candidate.evidence['failureReason']
      : null
  return {
    candidateId: candidate.id,
    resultId,
    label,
    kind,
    status: candidate.status,
    failureReason
  }
}

/** 画布视图：当前文档或 AI 候选。 */
export type PsdViewMode = 'current' | 'candidate'

export interface PsdViewModeOption {
  id: PsdViewMode
  label: string
  disabled: boolean
}

/** 候选视图只在存在候选时可用，当前视图永远可选。 */
export function psdViewModes(hasCandidate: boolean): PsdViewModeOption[] {
  return [
    { id: 'current', label: '当前', disabled: false },
    { id: 'candidate', label: 'AI 改动', disabled: !hasCandidate }
  ]
}

export interface SelectionBounds {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SelectionSummary {
  pixels: number
  /** 图层局部坐标的闭区间包围盒；没有选中像素时为 null。 */
  bounds: SelectionBounds | null
}

/** 把选区局部包围盒换算到文档坐标；无选区或选区图层缺失时返回 null。 */
export function selectionDocumentBounds(
  selection: PsdSelection | null,
  summaryBounds: SelectionBounds | null,
  selectionLayer: Live2DLayerDocumentItem | null
): SelectionBounds | null {
  if (selection === null || summaryBounds === null) return null
  if (selection.layerId === null) return summaryBounds
  if (selectionLayer === null) return null
  return {
    left: selectionLayer.bbox[0] + summaryBounds.left,
    top: selectionLayer.bbox[1] + summaryBounds.top,
    right: selectionLayer.bbox[0] + summaryBounds.right,
    bottom: selectionLayer.bbox[1] + summaryBounds.bottom
  }
}

export function selectionSummary(selection: PsdSelection | null): SelectionSummary {
  if (selection === null) return { pixels: 0, bounds: null }
  let pixels = 0
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (let row = 0; row < selection.height; row += 1) {
    for (let column = 0; column < selection.width; column += 1) {
      if ((selection.mask[row * selection.width + column] ?? 0) === 0) continue
      pixels += 1
      left = Math.min(left, column)
      top = Math.min(top, row)
      right = Math.max(right, column)
      bottom = Math.max(bottom, row)
    }
  }
  if (pixels === 0) return { pixels: 0, bounds: null }
  return { pixels, bounds: { left, top, right, bottom } }
}

/** 状态条上的像素数按千位分组，与画布 chip 和候选摘要保持一致。 */
export function formatPixelCount(count: number): string {
  const value = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function candidateTargetLayerIds(candidate: Live2DEditRunDto): string[] {
  const value = candidate.context['targetLayerIds']
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

export interface LayerCandidateReview {
  blockReason: string | null
  blocked: boolean
  stale: boolean
}

/** 候选审查只判断是否具备可接受状态；内部质量校验与越界提示不再阻断用户接受。 */
export function layerCandidateReview(
  candidate: Live2DEditRunDto,
  document: Live2DDocumentDto | null
): LayerCandidateReview {
  const blockReason = layerCandidateAcceptBlockReason(candidate, document)
  return {
    blockReason,
    blocked: candidate.status === 'preview_ready' && blockReason !== null,
    stale: candidate.status === 'stale'
  }
}

export interface LayerCandidateDiffCounts {
  addedPixels: number
  removedPixels: number
  modifiedPixels: number
  /** 文档坐标的闭区间包围盒；所有改动层的包围盒并集。 */
  bbox: SelectionBounds | null
}

/** 差异视图按图层包围盒估算新增、删除和修改面积，不伪造像素级噪声。 */
export function layerCandidateDiffCounts(
  base: Live2DLayerDocumentState | null,
  candidate: Live2DLayerDocumentState | null
): LayerCandidateDiffCounts {
  const counts: LayerCandidateDiffCounts = {
    addedPixels: 0,
    removedPixels: 0,
    modifiedPixels: 0,
    bbox: null
  }
  if (candidate === null) return counts
  const baseItems = new Map((base?.items ?? []).map((item) => [item.id, item]))
  const candidateItems = new Map(candidate.items.map((item) => [item.id, item]))
  for (const change of layerCandidateDiff(base, candidate).changes) {
    const item =
      change.kind === 'removed' ? baseItems.get(change.layerId) : candidateItems.get(change.layerId)
    if (item === undefined) continue
    const pixels = (item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1])
    if (change.kind === 'added') counts.addedPixels += pixels
    else if (change.kind === 'removed') counts.removedPixels += pixels
    else counts.modifiedPixels += pixels
    const bbox = counts.bbox
    counts.bbox = {
      left: bbox === null ? item.bbox[0] : Math.min(bbox.left, item.bbox[0]),
      top: bbox === null ? item.bbox[1] : Math.min(bbox.top, item.bbox[1]),
      right: bbox === null ? item.bbox[2] - 1 : Math.max(bbox.right, item.bbox[2] - 1),
      bottom: bbox === null ? item.bbox[3] - 1 : Math.max(bbox.bottom, item.bbox[3] - 1)
    }
  }
  return counts
}

/** 选区之外的图层按文档包围盒相交计数，作为助手上下文里的“相交 N 层”。 */
export function layerSelectionIntersectionCount(
  state: Live2DLayerDocumentState,
  selection: PsdSelection | null
): number {
  if (selection === null) return 0
  const summary = selectionSummary(selection)
  const layer = selection.layerId === null ? null : state.items.find((item) => item.id === selection.layerId)
  if (summary.bounds === null || (selection.layerId !== null && layer === undefined)) return 0
  const originX = layer?.bbox[0] ?? 0
  const originY = layer?.bbox[1] ?? 0
  const left = originX + summary.bounds.left
  const top = originY + summary.bounds.top
  const right = originX + summary.bounds.right
  const bottom = originY + summary.bounds.bottom
  let count = 0
  for (const item of state.items) {
    if (item.id === selection.layerId) continue
    if (item.bbox[0] > right || item.bbox[2] - 1 < left) continue
    if (item.bbox[1] > bottom || item.bbox[3] - 1 < top) continue
    count += 1
  }
  return count
}

export type PsdGateStatus = 'pass' | 'warning' | 'blocked' | 'pending'

export interface PsdGateItem {
  id: string
  label: string
  status: PsdGateStatus
  detail?: string
}

/** 阶段验收条只汇总可被当前数据证明的结论，不用颜色替代文字。 */
export function psdGateItems(
  state: Live2DLayerDocumentState,
  selection: PsdSelection | null,
  dirty: boolean,
  candidate: Live2DEditRunDto | null
): PsdGateItem[] {
  return [
    {
      id: 'layer-document',
      label: '图层',
      status: state.validation.passed ? 'pass' : 'blocked',
      ...(state.validation.passed ? {} : { detail: '图层验证未通过' })
    },
    {
      id: 'required-roles',
      label: '必需角色',
      status: state.validation.blockers.length === 0 ? 'pass' : 'blocked',
      ...(state.validation.blockers.length === 0 ? {} : { detail: state.validation.blockers.join('、') })
    },
    {
      id: 'selection',
      label: '选区',
      status: selection === null ? 'warning' : 'pass',
      ...(selection === null ? { detail: '还没有选区' } : {})
    },
    {
      id: 'saved',
      label: '保存状态',
      status: dirty ? 'warning' : 'pass',
      ...(dirty ? { detail: '有未保存的修改' } : {})
    },
    {
      id: 'ai-candidate',
      label: 'AI 改动',
      status:
        candidate === null
          ? 'pending'
          : candidate.status === 'preview_ready'
            ? 'pass'
            : candidate.status === 'stale'
              ? 'warning'
              : 'blocked'
    }
  ]
}

export function psdGateSummaryLabel(items: readonly PsdGateItem[]): string {
  let pass = 0
  let warning = 0
  let blocked = 0
  for (const item of items) {
    if (item.status === 'pass') pass += 1
    else if (item.status === 'warning') warning += 1
    else if (item.status === 'blocked') blocked += 1
  }
  let label = `本页验收 ${String(pass)} 通过`
  if (warning > 0) label += ` ${String(warning)} 提示`
  if (blocked > 0) label += ` ${String(blocked)} 阻塞`
  return label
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

/** 变更按图层 id 对齐后比较；相对次序变化计入受影响项，插入/删除不改变既有图层的相对排名。 */
export function layerCandidateDiff(
  base: Live2DLayerDocumentState | null,
  candidate: Live2DLayerDocumentState | null
): LayerCandidateDiff {
  if (candidate === null) return { changes: [], changedPixels: 0 }
  const baseItems = new Map((base?.items ?? []).map((item) => [item.id, item]))
  const candidateIds = new Set(candidate.items.map((item) => item.id))
  const commonBaseOrder = (base?.items ?? []).filter((item) => candidateIds.has(item.id))
  const baseRanks = new Map(commonBaseOrder.map((item, index) => [item.id, index]))
  const commonCandidateOrder = candidate.items.filter((item) => baseItems.has(item.id))
  const candidateRanks = new Map(commonCandidateOrder.map((item, index) => [item.id, index]))
  const changes: LayerCandidateChange[] = []
  let changedPixels = 0
  const candidateItemIds = new Set<string>()

  for (const item of candidate.items) {
    candidateItemIds.add(item.id)
    const previous = baseItems.get(item.id)
    if (previous === undefined) {
      changes.push({ layerId: item.id, name: item.name, kind: 'added' })
      changedPixels += itemPixels(item)
      continue
    }
    const moved = baseRanks.get(item.id) !== candidateRanks.get(item.id)
    if (moved || !sameItem(previous, item)) {
      changes.push({ layerId: item.id, name: item.name, kind: 'modified' })
      changedPixels += itemPixels(item)
    }
  }

  for (const item of baseItems.values()) {
    if (candidateItemIds.has(item.id)) continue
    changes.push({ layerId: item.id, name: item.name, kind: 'removed' })
    changedPixels += itemPixels(item)
  }

  return { changes, changedPixels }
}

export type LayerComparisonKind = 'original' | 'added' | 'modified'

export interface LayerComparisonThumb {
  key: string
  assetId: string
  label: string
  kind: LayerComparisonKind
}

export interface LayerCandidateComparison {
  originals: LayerComparisonThumb[]
  products: LayerComparisonThumb[]
  removed: string[]
}

function thumbAssetId(item: Live2DLayerDocumentItem): string {
  return item.pixelAssetId ?? item.previewAssetId
}

/** 候选对比按图层展开：原目标层在前，修改与新增层作为产物；整画布合成另作整体效果。 */
export function layerCandidateComparison(
  candidate: Live2DEditRunDto,
  currentState: Live2DLayerDocumentState
): LayerCandidateComparison | null {
  const candidateState = readLayerDocumentState(candidate.candidateState)
  if (candidateState === null) return null
  const diff = layerCandidateDiff(currentState, candidateState)
  if (diff.changes.length === 0) return null
  const targets = new Set(candidateTargetLayerIds(candidate))
  const changed = new Map(diff.changes.map((change) => [change.layerId, change.kind]))
  const originals = currentState.items
    .filter((item) => (targets.size === 0 ? changed.has(item.id) : targets.has(item.id)))
    .map((item) => ({
      key: `original:${item.id}`,
      assetId: thumbAssetId(item),
      label: `原图层 · ${item.name}`,
      kind: 'original' as const
    }))
  const products = candidateState.items.flatMap((item): LayerComparisonThumb[] => {
    const change = changed.get(item.id)
    if (change !== 'added' && change !== 'modified') return []
    return [
      {
        key: `product:${item.id}`,
        assetId: thumbAssetId(item),
        label: `${change === 'added' ? '新增图层' : '修改图层'} · ${item.name}`,
        kind: change
      }
    ]
  })
  const removed = diff.changes.filter((change) => change.kind === 'removed').map((change) => change.name)
  if (originals.length === 0 && products.length === 0) return null
  return { originals, products, removed }
}

/** 画布上正在编辑的用户切分线；frontPoint 为空表示等待用户点选前片一侧。 */
export interface PsdCutPathDraft {
  targetLayerId: string
  points: LayerCutPathPoint[]
  frontPoint: LayerCutPathPoint | null
}

export const CUT_PATH_MAX_POINTS = 256

/** 把切分线几何校验结果转成用户能据以重画的短提示。 */
export function cutPathFailureMessage(detail: string): string {
  if (detail === 'front point must not lie on the cut path') return '请点击切分线一侧'
  if (detail === 'front point must be strictly inside the target layer bounds') {
    return '请点击目标图层范围内的一侧'
  }
  if (detail.includes('closed loop')) return '切分线不能首尾闭合'
  if (detail.includes('folds back') || detail.includes('intersects itself')) {
    return '切分线不能折返或自交'
  }
  if (detail.includes('touches the layer boundary')) return '切分线中间不能碰到图层边缘'
  if (detail.includes('meet at the same boundary point')) return '切分线两端重合，请重新绘制'
  return '切分线无效，请重新绘制'
}

/** 只有前片一侧已点选后才形成可提交的冻结切分线。 */
export function cutPathRequestOf(draft: PsdCutPathDraft): Live2DLayerCutPath | null {
  if (draft.frontPoint === null) return null
  return {
    targetLayerId: draft.targetLayerId,
    points: draft.points.map((point) => ({ x: point.x, y: point.y })),
    frontPoint: { x: draft.frontPoint.x, y: draft.frontPoint.y }
  }
}

export function clampCutPathPoint(
  point: LayerCutPathPoint,
  bbox: readonly [number, number, number, number]
): LayerCutPathPoint {
  return {
    x: Math.min(bbox[2], Math.max(bbox[0], point.x)),
    y: Math.min(bbox[3], Math.max(bbox[1], point.y))
  }
}

/** 自由描线按最小间距抽稀，超限时均匀采样并保留首尾端点。 */
export function simplifyCutPathPoints(
  points: readonly LayerCutPathPoint[],
  limit = CUT_PATH_MAX_POINTS
): LayerCutPathPoint[] {
  const compact: LayerCutPathPoint[] = []
  for (const point of points) {
    const previous = compact.at(-1)
    if (previous !== undefined && Math.hypot(point.x - previous.x, point.y - previous.y) < 0.5) {
      continue
    }
    compact.push({ x: point.x, y: point.y })
  }
  if (compact.length <= limit) return compact
  const sampled: LayerCutPathPoint[] = []
  for (let index = 0; index < limit; index += 1) {
    const sourceIndex = Math.round((index * (compact.length - 1)) / (limit - 1))
    const point = compact[sourceIndex]!
    const previous = sampled.at(-1)
    if (previous === undefined || previous.x !== point.x || previous.y !== point.y) {
      sampled.push({ x: point.x, y: point.y })
    }
  }
  return sampled
}
