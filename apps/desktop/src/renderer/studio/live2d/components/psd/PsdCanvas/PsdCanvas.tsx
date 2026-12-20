import React from 'react'
import { useQueries } from '@tanstack/react-query'
import { Button } from '@agent2live/ui-kit'
import { getAssetContent, queryKeys } from '@studio/api'
import type {
  LayerCutPathPoint,
  Live2DLayerDocumentItem,
  Live2DLayerDocumentState
} from '@agent2live/contracts'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  clampCutPathPoint,
  cssTokenColor,
  simplifyCutPathPoints,
  documentPointFromClient,
  documentPointToLayer,
  formatPixelCount,
  layerImageSourceRect,
  layerSelectionOrigin,
  layerSizeOf,
  maskRgba,
  paintDocumentLayers,
  selectionSummary,
  type CanvasPoint,
  type PsdCutPathDraft
} from '../../../views/PsdView/psd-view'
import { lassoPathMask, type MaskPoint } from '../../../views/PsdView/selection/lasso'
import { magicWandMask, type MagicWandImage } from '../../../views/PsdView/selection/magic-wand'
import { rectangleMask } from '../../../views/PsdView/selection/rectangle'
import styles from '../../../views/PsdView/PsdView.module.scss'

export type SelectionTool = 'wand' | 'lasso' | 'polygon' | 'rect' | 'line'

/** 离屏合成缓存的像素上限：超过 4096² 时直接逐层绘制，避免同时持有两份大画布。 */
const COMPOSITE_CACHE_MAX_PIXELS = 16_777_216

export interface PsdCanvasProps {
  state: Live2DLayerDocumentState
  activeLayerId: string | null
  /** 预览时激活的图层状态；只影响画布合成，不写入文档。 */
  activeLayerStateId?: string | null
  /** 页面内预览显隐覆盖；只影响画布合成，不写入文档。 */
  visibilityOverrides?: ReadonlyMap<string, boolean>
  selectedLayerIds?: readonly string[]
  selection: PsdSelection | null
  selectionPreview: PsdSelection | null
  tool: SelectionTool
  tolerance: number
  contiguous: boolean
  /** 对比视图只读展示候选合成，禁用指针手势与键盘选区操作。 */
  readOnly?: boolean
  ariaLabel?: string
  testId?: string
  /** 当前用户切分线草稿；绘制在画布上作为持久参考线。 */
  cutPath?: PsdCutPathDraft | null
  /** 前片侧区域的像素 mask；由视图按冻结切分线几何计算。 */
  cutPathFrontMask?: { layerId: string; width: number; height: number; mask: Uint8Array } | null
  /** 切分线绘制时的夹紧范围：目标图层 bbox（文档坐标）。 */
  cutPathBounds?: readonly [number, number, number, number] | null
  /** 等待用户点击画布选择前片一侧时，点击只用于选侧，不产生选区。 */
  awaitingCutPathFront?: boolean
  onCutPathPoints?(points: LayerCutPathPoint[]): void
  onCutPathFrontPick?(point: LayerCutPathPoint): void
  onMaskResult(selection: PsdSelection): void
  onNudgeSelection(deltaX: number, deltaY: number): void
  onCommitSelectionMove(): void
  onCancel(): void
}

/** 资产内容按图层去重后并行读取，缩略图与像素替换共用同一份缓存。 */
function useLayerImages(state: Live2DLayerDocumentState): Map<string, HTMLImageElement> {
  const assetIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const item of state.items) ids.add(item.pixelAssetId ?? item.previewAssetId)
    return [...ids]
  }, [state.items])

  const queries = useQueries({
    queries: assetIds.map((assetId) => ({
      queryKey: queryKeys.assetContent(assetId),
      queryFn: ({ signal }: { signal: AbortSignal }) => getAssetContent(assetId, signal),
      staleTime: Infinity
    }))
  })

  const readyKey = assetIds
    .map((assetId, index) => {
      const blob = queries[index]?.data
      return blob === undefined ? '-' : `${assetId}:${String(blob.size)}`
    })
    .join('|')

  const [urls, setUrls] = React.useState<Map<string, string>>(new Map())

  React.useEffect(() => {
    const next = new Map<string, string>()
    assetIds.forEach((assetId, index) => {
      const blob = queries[index]?.data
      if (blob !== undefined) next.set(assetId, URL.createObjectURL(blob))
    })
    setUrls(next)
    return () => {
      for (const url of next.values()) URL.revokeObjectURL(url)
    }
    // 查询结果的内容签名才是依赖；assetIds 的顺序由同一份图层列表决定。
  }, [readyKey])

  const [images, setImages] = React.useState<Map<string, HTMLImageElement>>(new Map())

  React.useEffect(() => {
    if (urls.size === 0) {
      setImages(new Map())
      return
    }
    let cancelled = false
    const loaded = new Map<string, HTMLImageElement>()
    const elements: HTMLImageElement[] = []
    let pending = urls.size
    const settle = (): void => {
      pending -= 1
      if (pending === 0 && !cancelled) setImages(new Map(loaded))
    }
    for (const [assetId, url] of urls) {
      const image = new Image()
      image.onload = () => {
        loaded.set(assetId, image)
        settle()
      }
      image.onerror = () => {
        settle()
      }
      image.src = url
      elements.push(image)
    }
    return () => {
      cancelled = true
      for (const image of elements) {
        image.onload = null
        image.onerror = null
      }
    }
  }, [urls])

  return images
}

/** 魔棒读取图层局部像素：整篇文档缩略图先按包围盒裁切，像素资产已是对齐的图层图。 */
function activeLayerImageData(
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentItem,
  image: HTMLImageElement
): MagicWandImage | null {
  const size = layerSizeOf(item)
  if (size.width <= 0 || size.height <= 0) return null
  const source = layerImageSourceRect(state, item, image.naturalWidth, image.naturalHeight)
  if (source.width <= 0 || source.height <= 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (context === null) return null
  context.drawImage(
    image,
    source.left,
    source.top,
    source.width,
    source.height,
    0,
    0,
    size.width,
    size.height
  )
  const pixels = context.getImageData(0, 0, size.width, size.height)
  return { data: pixels.data, width: size.width, height: size.height }
}

/** 选区叠加先绘制白色 mask，再以 source-in 着色，避免逐像素构造颜色缓冲。 */
function drawSelectionOverlay(
  context: CanvasRenderingContext2D,
  state: Live2DLayerDocumentState,
  selection: PsdSelection,
  element: HTMLElement
): void {
  const origin =
    selection.layerId === null
      ? { left: 0, top: 0 }
      : (() => {
          const item = state.items.find((candidate) => candidate.id === selection.layerId)
          return item === undefined ? null : layerSelectionOrigin(item)
        })()
  if (origin === null) return
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = selection.width
  maskCanvas.height = selection.height
  const maskContext = maskCanvas.getContext('2d')
  if (maskContext === null) return
  const image = maskContext.createImageData(selection.width, selection.height)
  image.data.set(maskRgba(selection))
  maskContext.putImageData(image, 0, 0)
  maskContext.globalCompositeOperation = 'source-in'
  maskContext.fillStyle = cssTokenColor(element, '--a2l-color-accent')
  maskContext.fillRect(0, 0, selection.width, selection.height)
  context.globalAlpha = 0.45
  context.drawImage(maskCanvas, origin.left, origin.top, selection.width, selection.height)
  context.globalAlpha = 1
}

function mergeLayerMaskIntoDocument(
  documentMask: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  origin: { left: number; top: number },
  documentWidth: number,
  documentHeight: number
): boolean {
  let selected = false
  for (let row = 0; row < height; row += 1) {
    const targetRow = origin.top + row
    if (targetRow < 0 || targetRow >= documentHeight) continue
    for (let column = 0; column < width; column += 1) {
      if ((mask[row * width + column] ?? 0) === 0) continue
      const targetColumn = origin.left + column
      if (targetColumn < 0 || targetColumn >= documentWidth) continue
      documentMask[targetRow * documentWidth + targetColumn] = 1
      selected = true
    }
  }
  return selected
}

function drawCutPathOverlay(
  context: CanvasRenderingContext2D,
  cutPath: PsdCutPathDraft,
  element: HTMLElement
): void {
  if (cutPath.points.length === 0) return
  context.save()
  context.strokeStyle = cssTokenColor(element, '--a2l-color-focus')
  context.lineWidth = 2
  context.beginPath()
  for (const [index, point] of cutPath.points.entries()) {
    if (index === 0) context.moveTo(point.x, point.y)
    else context.lineTo(point.x, point.y)
  }
  context.stroke()
  context.restore()
}

function drawCutPathFrontOverlay(
  context: CanvasRenderingContext2D,
  state: Live2DLayerDocumentState,
  overlay: { layerId: string; width: number; height: number; mask: Uint8Array },
  element: HTMLElement
): void {
  const item = state.items.find((candidate) => candidate.id === overlay.layerId)
  if (item === undefined) return
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = overlay.width
  maskCanvas.height = overlay.height
  const maskContext = maskCanvas.getContext('2d')
  if (maskContext === null) return
  const image = maskContext.createImageData(overlay.width, overlay.height)
  for (let index = 0; index < overlay.mask.length; index += 1) {
    if ((overlay.mask[index] ?? 0) === 0) continue
    const offset = index * 4
    image.data[offset] = 255
    image.data[offset + 1] = 255
    image.data[offset + 2] = 255
    image.data[offset + 3] = 255
  }
  maskContext.putImageData(image, 0, 0)
  maskContext.globalCompositeOperation = 'source-in'
  maskContext.fillStyle = cssTokenColor(element, '--a2l-color-accent')
  maskContext.fillRect(0, 0, overlay.width, overlay.height)
  context.save()
  context.globalAlpha = 0.28
  context.drawImage(maskCanvas, item.bbox[0], item.bbox[1], overlay.width, overlay.height)
  context.restore()
}

function drawSelectedLayerBounds(
  context: CanvasRenderingContext2D,
  state: Live2DLayerDocumentState,
  selectedLayerIds: readonly string[],
  element: HTMLElement
): void {
  if (selectedLayerIds.length === 0) return
  const selected = new Set(selectedLayerIds)
  context.save()
  context.strokeStyle = cssTokenColor(element, '--a2l-color-accent')
  context.lineWidth = 2
  for (const item of state.items) {
    if (!selected.has(item.id)) continue
    const width = item.bbox[2] - item.bbox[0]
    const height = item.bbox[3] - item.bbox[1]
    if (width <= 0 || height <= 0) continue
    context.strokeRect(item.bbox[0] + 1, item.bbox[1] + 1, width - 2, height - 2)
  }
  context.restore()
}

function drawPendingPath(
  context: CanvasRenderingContext2D,
  points: readonly MaskPoint[],
  element: HTMLElement
): void {
  if (points.length === 0) return
  context.strokeStyle = cssTokenColor(element, '--a2l-color-focus')
  context.lineWidth = 1
  context.beginPath()
  for (const [index, point] of points.entries()) {
    if (index === 0) context.moveTo(point.x, point.y)
    else context.lineTo(point.x, point.y)
  }
  context.stroke()
}

function drawPendingRect(
  context: CanvasRenderingContext2D,
  rect: { start: CanvasPoint; end: CanvasPoint } | null,
  element: HTMLElement
): void {
  if (rect === null) return
  context.strokeStyle = cssTokenColor(element, '--a2l-color-focus')
  context.lineWidth = 1
  context.beginPath()
  context.moveTo(rect.start.x, rect.start.y)
  context.lineTo(rect.end.x, rect.start.y)
  context.lineTo(rect.end.x, rect.end.y)
  context.lineTo(rect.start.x, rect.end.y)
  context.closePath()
  context.stroke()
}

interface CutPathGestureOptions {
  cutPathBounds: readonly [number, number, number, number] | null
  awaitingCutPathFront: boolean
  onCutPathPoints?: ((points: LayerCutPathPoint[]) => void) | undefined
  onCutPathFrontPick?: ((point: LayerCutPathPoint) => void) | undefined
}

function useCutPathGesture(options: CutPathGestureOptions): {
  points: LayerCutPathPoint[]
  clear(): void
  pickFront(point: CanvasPoint): boolean
  start(point: CanvasPoint): boolean
  extend(point: CanvasPoint): void
  finish(): void
} {
  const [points, setPoints] = React.useState<LayerCutPathPoint[]>([])
  const pointsRef = React.useRef<LayerCutPathPoint[]>([])

  const clear = (): void => {
    pointsRef.current = []
    setPoints([])
  }

  const pickFront = (point: CanvasPoint): boolean => {
    if (!options.awaitingCutPathFront || options.onCutPathFrontPick === undefined) return false
    options.onCutPathFrontPick(point)
    return true
  }

  const start = (point: CanvasPoint): boolean => {
    if (options.cutPathBounds === null) return false
    const clamped = clampCutPathPoint(point, options.cutPathBounds)
    pointsRef.current = [clamped]
    setPoints([clamped])
    return true
  }

  const extend = (point: CanvasPoint): void => {
    if (options.cutPathBounds === null) return
    const clamped = clampCutPathPoint(point, options.cutPathBounds)
    const previous = pointsRef.current[pointsRef.current.length - 1]
    if (previous !== undefined && previous.x === clamped.x && previous.y === clamped.y) return
    const next = [...pointsRef.current, clamped]
    pointsRef.current = next
    setPoints(next)
  }

  const finish = (): void => {
    const drawn = pointsRef.current
    pointsRef.current = []
    setPoints([])
    if (drawn.length >= 2) options.onCutPathPoints?.(simplifyCutPathPoints(drawn))
  }

  return { points, clear, pickFront, start, extend, finish }
}

interface WandMaskInput {
  state: Live2DLayerDocumentState
  images: Map<string, HTMLImageElement>
  activeItem: Live2DLayerDocumentItem | null
  selectedLayerIds: readonly string[]
  tolerance: number
  contiguous: boolean
  point: CanvasPoint
}

function wandMaskForPoint(input: WandMaskInput): Uint8Array | null {
  if (input.activeItem === null) return null
  const selected = new Set(input.selectedLayerIds)
  const targets =
    selected.size === 0 ? [input.activeItem] : input.state.items.filter((item) => selected.has(item.id))
  const documentMask = new Uint8Array(input.state.width * input.state.height)
  let selectedPixels = false
  for (const item of targets) {
    if (
      input.point.x < item.bbox[0] ||
      input.point.x >= item.bbox[2] ||
      input.point.y < item.bbox[1] ||
      input.point.y >= item.bbox[3]
    ) {
      continue
    }
    const assetId = item.pixelAssetId ?? item.previewAssetId
    const image = input.images.get(assetId)
    if (image === undefined) continue
    const pixels = activeLayerImageData(input.state, item, image)
    if (pixels === null) continue
    const origin = layerSelectionOrigin(item)
    const local = documentPointToLayer(input.point, item)
    const mask = magicWandMask(pixels, local, {
      tolerance: input.tolerance,
      contiguous: input.contiguous
    })
    if (
      mergeLayerMaskIntoDocument(
        documentMask,
        mask,
        origin.width,
        origin.height,
        { left: origin.left, top: origin.top },
        input.state.width,
        input.state.height
      )
    ) {
      selectedPixels = true
    }
  }
  return selectedPixels ? documentMask : null
}

interface CanvasFrameInput {
  state: Live2DLayerDocumentState
  activeLayerStateId: string | null
  visibilityOverrides: ReadonlyMap<string, boolean> | undefined
  images: Map<string, HTMLImageElement>
  overlaySelection: PsdSelection | null
  selectedLayerIds: readonly string[]
  tool: SelectionTool
  polygonPoints: readonly MaskPoint[]
  lassoPoints: readonly MaskPoint[]
  cutLinePoints: readonly LayerCutPathPoint[]
  cutPath: PsdCutPathDraft | null
  cutPathFrontMask: { layerId: string; width: number; height: number; mask: Uint8Array } | null
  rectPoints: { start: CanvasPoint; end: CanvasPoint } | null
}

function paintCanvasFrame(
  canvas: HTMLCanvasElement,
  composite: HTMLCanvasElement | null,
  input: CanvasFrameInput
): void {
  const context = canvas.getContext('2d')
  if (context === null) return
  context.clearRect(0, 0, input.state.width, input.state.height)
  if (composite === null) {
    paintDocumentLayers(
      context,
      input.state,
      (assetId) => input.images.get(assetId),
      input.activeLayerStateId,
      input.visibilityOverrides
    )
  } else {
    context.imageSmoothingQuality = 'high'
    context.drawImage(composite, 0, 0)
  }
  if (input.overlaySelection !== null) {
    drawSelectionOverlay(context, input.state, input.overlaySelection, canvas)
  }
  if (input.cutPathFrontMask !== null) {
    drawCutPathFrontOverlay(context, input.state, input.cutPathFrontMask, canvas)
  }
  if (input.cutPath !== null) drawCutPathOverlay(context, input.cutPath, canvas)
  drawSelectedLayerBounds(context, input.state, input.selectedLayerIds, canvas)
  drawPendingPath(context, input.tool === 'polygon' ? input.polygonPoints : input.lassoPoints, canvas)
  drawPendingPath(context, input.cutLinePoints, canvas)
  drawPendingRect(context, input.rectPoints, canvas)
}

interface CanvasKeyInput {
  readOnly: boolean
  tool: SelectionTool
  polygonPoints: readonly MaskPoint[]
  onNudgeSelection(deltaX: number, deltaY: number): void
  onCommitSelectionMove(): void
  onCancel(): void
  closePolygon(): void
  clearGesture(): void
}

function handleCanvasKeyDown(event: React.KeyboardEvent<HTMLCanvasElement>, input: CanvasKeyInput): void {
  if (input.readOnly) return
  const step = event.shiftKey ? 10 : 1
  switch (event.key) {
    case 'ArrowLeft':
      event.preventDefault()
      input.onNudgeSelection(-step, 0)
      return
    case 'ArrowRight':
      event.preventDefault()
      input.onNudgeSelection(step, 0)
      return
    case 'ArrowUp':
      event.preventDefault()
      input.onNudgeSelection(0, -step)
      return
    case 'ArrowDown':
      event.preventDefault()
      input.onNudgeSelection(0, step)
      return
    case 'Enter':
      event.preventDefault()
      if (input.tool === 'polygon' && input.polygonPoints.length >= 3) input.closePolygon()
      else input.onCommitSelectionMove()
      return
    case 'Escape':
      event.preventDefault()
      input.clearGesture()
      input.onCancel()
      return
    default:
      return
  }
}

interface CompositeCanvasInput {
  state: Live2DLayerDocumentState
  images: Map<string, HTMLImageElement>
  activeLayerStateId: string | null
  visibilityOverrides?: ReadonlyMap<string, boolean> | undefined
  cacheComposite: boolean
}

/** 图层合成只在文档、素材或预览显隐变化时重画；指针拖动只重绘选区叠加，避免逐层放大图。 */
function useLayerCompositeCanvas(
  compositeRef: React.MutableRefObject<HTMLCanvasElement | null>,
  input: CompositeCanvasInput
): void {
  const { state, images, activeLayerStateId, visibilityOverrides, cacheComposite } = input
  React.useEffect(() => {
    if (!cacheComposite) {
      compositeRef.current = null
      return
    }
    let canvas = compositeRef.current
    if (canvas === null) canvas = document.createElement('canvas')
    if (canvas.width !== state.width) canvas.width = state.width
    if (canvas.height !== state.height) canvas.height = state.height
    const context = canvas.getContext('2d')
    if (context === null) {
      compositeRef.current = null
      return
    }
    compositeRef.current = canvas
    context.clearRect(0, 0, state.width, state.height)
    paintDocumentLayers(
      context,
      state,
      (assetId) => images.get(assetId),
      activeLayerStateId,
      visibilityOverrides
    )
  }, [activeLayerStateId, cacheComposite, compositeRef, images, state, visibilityOverrides])
}

export const PsdCanvas: React.FC<PsdCanvasProps> = ({
  state,
  activeLayerId,
  activeLayerStateId = null,
  visibilityOverrides,
  selectedLayerIds = [],
  selection,
  selectionPreview,
  tool,
  tolerance,
  contiguous,
  readOnly = false,
  ariaLabel,
  testId,
  cutPath = null,
  cutPathFrontMask = null,
  cutPathBounds = null,
  awaitingCutPathFront = false,
  onCutPathPoints,
  onCutPathFrontPick,
  onMaskResult,
  onNudgeSelection,
  onCommitSelectionMove,
  onCancel
}) => {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const compositeRef = React.useRef<HTMLCanvasElement | null>(null)
  const lassoRef = React.useRef<MaskPoint[]>([])
  const rectRef = React.useRef<{ start: CanvasPoint; end: CanvasPoint } | null>(null)
  const drawingRef = React.useRef(false)
  const [lassoPoints, setLassoPoints] = React.useState<MaskPoint[]>([])
  const [polygonPoints, setPolygonPoints] = React.useState<MaskPoint[]>([])
  const [rectPoints, setRectPoints] = React.useState<{ start: CanvasPoint; end: CanvasPoint } | null>(null)
  const images = useLayerImages(state)
  const activeItem = state.items.find((item) => item.id === activeLayerId) ?? null
  const cutGesture = useCutPathGesture({
    cutPathBounds,
    awaitingCutPathFront,
    onCutPathPoints,
    onCutPathFrontPick
  })
  const cutLinePoints = cutGesture.points

  const clearGesture = (): void => {
    drawingRef.current = false
    lassoRef.current = []
    cutGesture.clear()
    rectRef.current = null
    setLassoPoints([])
    setPolygonPoints([])
    setRectPoints(null)
  }

  React.useEffect(() => {
    clearGesture()
  }, [tool, activeLayerId])

  const emitMask = (points: readonly MaskPoint[]): void => {
    onMaskResult({
      layerId: null,
      width: state.width,
      height: state.height,
      mask: lassoPathMask(points, state.width, state.height)
    })
  }

  const emitRectangle = (start: CanvasPoint, end: CanvasPoint): void => {
    if (start.x === end.x && start.y === end.y) return
    const mask = rectangleMask(start, end, state.width, state.height)
    onMaskResult({
      layerId: null,
      width: state.width,
      height: state.height,
      mask
    })
  }

  const applyWand = (point: CanvasPoint): void => {
    const mask = wandMaskForPoint({
      state,
      images,
      activeItem,
      selectedLayerIds,
      tolerance,
      contiguous,
      point
    })
    if (mask === null) return
    onMaskResult({ layerId: null, width: state.width, height: state.height, mask })
  }

  const closePolygon = (): void => {
    const points = polygonPoints
    setPolygonPoints([])
    if (points.length < 3) return
    emitMask(points)
  }

  const pointFromEvent = (event: React.PointerEvent<HTMLCanvasElement>): CanvasPoint | null => {
    const canvas = canvasRef.current
    if (canvas === null) return null
    return documentPointFromClient(
      canvas.getBoundingClientRect(),
      state.width,
      state.height,
      event.clientX,
      event.clientY
    )
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (readOnly) return
    event.currentTarget.focus()
    if (event.button !== 0) return
    const point = pointFromEvent(event)
    if (point === null) return
    if (cutGesture.pickFront(point)) return
    if (tool === 'polygon') return
    if (tool === 'line') {
      if (!cutGesture.start(point)) return
      drawingRef.current = true
      if (typeof event.currentTarget.setPointerCapture === 'function') {
        event.currentTarget.setPointerCapture(event.pointerId)
      }
      return
    }
    if (tool === 'wand' && activeItem === null) return
    if (tool === 'wand') {
      applyWand(point)
      return
    }
    drawingRef.current = true
    if (tool === 'rect') {
      const rect = { start: point, end: point }
      rectRef.current = rect
      setRectPoints(rect)
    } else {
      lassoRef.current = [point]
      setLassoPoints([point])
    }
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (readOnly || !drawingRef.current) return
    const point = pointFromEvent(event)
    if (point === null) return
    if (tool === 'line') {
      cutGesture.extend(point)
      return
    }
    if (tool === 'rect') {
      const current = rectRef.current
      if (current === null) return
      const rect = { start: current.start, end: point }
      rectRef.current = rect
      setRectPoints(rect)
      return
    }
    const previous = lassoRef.current[lassoRef.current.length - 1]
    if (previous !== undefined && previous.x === point.x && previous.y === point.y) return
    const next = [...lassoRef.current, point]
    lassoRef.current = next
    setLassoPoints(next)
  }

  const handlePointerUp = (): void => {
    if (readOnly || !drawingRef.current) return
    drawingRef.current = false
    if (tool === 'line') {
      cutGesture.finish()
      return
    }
    if (tool === 'rect') {
      const rect = rectRef.current
      rectRef.current = null
      setRectPoints(null)
      if (rect !== null) emitRectangle(rect.start, rect.end)
      return
    }
    const points = lassoRef.current
    lassoRef.current = []
    setLassoPoints([])
    if (points.length >= 3) emitMask(points)
  }

  const handleClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    if (readOnly) return
    if (tool !== 'polygon' || event.detail > 1) return
    const canvas = canvasRef.current
    if (canvas === null) return
    const point = documentPointFromClient(
      canvas.getBoundingClientRect(),
      state.width,
      state.height,
      event.clientX,
      event.clientY
    )
    if (point === null) return
    setPolygonPoints((current) => [...current, point])
  }

  const handleDoubleClick = (): void => {
    if (readOnly || tool !== 'polygon') return
    closePolygon()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>): void => {
    handleCanvasKeyDown(event, {
      readOnly,
      tool,
      polygonPoints,
      onNudgeSelection,
      onCommitSelectionMove,
      onCancel,
      closePolygon,
      clearGesture
    })
  }

  const overlaySelection = readOnly ? null : (selectionPreview ?? selection)
  const selectionPixels = selectionSummary(overlaySelection).pixels
  const cacheComposite = state.width * state.height <= COMPOSITE_CACHE_MAX_PIXELS

  useLayerCompositeCanvas(compositeRef, {
    state,
    images,
    activeLayerStateId,
    visibilityOverrides,
    cacheComposite
  })

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    paintCanvasFrame(canvas, cacheComposite ? compositeRef.current : null, {
      state,
      activeLayerStateId,
      visibilityOverrides,
      images,
      overlaySelection,
      selectedLayerIds,
      tool,
      polygonPoints,
      lassoPoints,
      cutLinePoints,
      cutPath,
      cutPathFrontMask,
      rectPoints
    })
  }, [
    state,
    activeLayerStateId,
    visibilityOverrides,
    images,
    overlaySelection,
    selectedLayerIds,
    tool,
    polygonPoints,
    lassoPoints,
    cutLinePoints,
    cutPath,
    cutPathFrontMask,
    rectPoints,
    cacheComposite
  ])

  return (
    <div className={styles.canvasStage} data-read-only={readOnly ? 'true' : 'false'}>
      <canvas
        ref={canvasRef}
        className={styles.canvasSurface}
        width={state.width}
        height={state.height}
        tabIndex={readOnly ? -1 : 0}
        role={readOnly ? 'img' : 'application'}
        aria-label={ariaLabel ?? (readOnly ? 'AI 改动预览' : 'PSD 图层画布')}
        data-testid={testId ?? (readOnly ? 'psd-candidate-canvas' : 'psd-canvas')}
        onPointerDown={readOnly ? undefined : handlePointerDown}
        onPointerMove={readOnly ? undefined : handlePointerMove}
        onPointerUp={readOnly ? undefined : handlePointerUp}
        onClick={readOnly ? undefined : handleClick}
        onDoubleClick={readOnly ? undefined : handleDoubleClick}
        onKeyDown={readOnly ? undefined : handleKeyDown}
      />
      {!readOnly && awaitingCutPathFront ? (
        <div className={styles.selectionChip} data-testid="psd-cut-path-hint">
          点击前片一侧
        </div>
      ) : null}
      {!readOnly && overlaySelection !== null && selectionPixels > 0 ? (
        <div className={styles.selectionChip} data-testid="psd-selection-chip">
          选区 {formatPixelCount(selectionPixels)} px
        </div>
      ) : null}
      {!readOnly && tool === 'polygon' && polygonPoints.length > 0 ? (
        <div className={styles.canvasTools}>
          <span className={styles.muted}>多边形 {polygonPoints.length} 个顶点</span>
          <Button size="sm" variant="secondary" disabled={polygonPoints.length < 3} onClick={closePolygon}>
            闭合多边形
          </Button>
        </div>
      ) : null}
    </div>
  )
}
