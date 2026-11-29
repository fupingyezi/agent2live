import React from 'react'
import { useQueries } from '@tanstack/react-query'
import { Button } from '@agent2live/design-system'
import { getAssetContent, queryKeys } from '@studio/api'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import type { PsdSelection } from '../PsdPage/psd-store'
import {
  documentPointFromClient,
  documentPointToLayer,
  layerDrawOrigin,
  layerSelectionOrigin,
  layerSizeOf,
  maskRgba,
  type CanvasPoint
} from '../PsdPage/psd-view'
import { lassoPathMask, type MaskPoint } from '../PsdPage/selection/lasso'
import { magicWandMask, type MagicWandImage } from '../PsdPage/selection/magic-wand'
import styles from '../PsdPage/PsdPage.module.scss'

export type SelectionTool = 'wand' | 'lasso' | 'polygon'

export interface PsdCanvasProps {
  state: Live2DLayerDocumentState
  activeLayerId: string | null
  selection: PsdSelection | null
  selectionPreview: PsdSelection | null
  tool: SelectionTool
  tolerance: number
  contiguous: boolean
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

function tokenColor(element: HTMLElement, name: string): string {
  const value = window.getComputedStyle(element).getPropertyValue(name).trim()
  return value.length > 0 ? value : 'transparent'
}

function activeLayerImageData(item: Live2DLayerDocumentItem, image: HTMLImageElement): MagicWandImage | null {
  const size = layerSizeOf(item)
  if (size.width <= 0 || size.height <= 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (context === null) return null
  if (item.pixelAssetId === undefined) {
    context.drawImage(
      image,
      item.bbox[0],
      item.bbox[1],
      size.width,
      size.height,
      0,
      0,
      size.width,
      size.height
    )
  } else {
    context.drawImage(image, 0, 0, size.width, size.height)
  }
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
  const item = state.items.find((candidate) => candidate.id === selection.layerId)
  if (item === undefined) return
  const origin = layerSelectionOrigin(item)
  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = selection.width
  maskCanvas.height = selection.height
  const maskContext = maskCanvas.getContext('2d')
  if (maskContext === null) return
  const image = maskContext.createImageData(selection.width, selection.height)
  image.data.set(maskRgba(selection))
  maskContext.putImageData(image, 0, 0)
  maskContext.globalCompositeOperation = 'source-in'
  maskContext.fillStyle = tokenColor(element, '--a2l-color-accent')
  maskContext.fillRect(0, 0, selection.width, selection.height)
  context.globalAlpha = 0.45
  context.drawImage(maskCanvas, origin.left, origin.top, selection.width, selection.height)
  context.globalAlpha = 1
}

function drawPendingPath(
  context: CanvasRenderingContext2D,
  points: readonly MaskPoint[],
  element: HTMLElement
): void {
  if (points.length === 0) return
  context.strokeStyle = tokenColor(element, '--a2l-color-focus')
  context.lineWidth = 1
  context.beginPath()
  for (const [index, point] of points.entries()) {
    if (index === 0) context.moveTo(point.x, point.y)
    else context.lineTo(point.x, point.y)
  }
  context.stroke()
}

export const PsdCanvas: React.FC<PsdCanvasProps> = ({
  state,
  activeLayerId,
  selection,
  selectionPreview,
  tool,
  tolerance,
  contiguous,
  onMaskResult,
  onNudgeSelection,
  onCommitSelectionMove,
  onCancel
}) => {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const lassoRef = React.useRef<MaskPoint[]>([])
  const drawingRef = React.useRef(false)
  const [lassoPoints, setLassoPoints] = React.useState<MaskPoint[]>([])
  const [polygonPoints, setPolygonPoints] = React.useState<MaskPoint[]>([])
  const images = useLayerImages(state)
  const activeItem = state.items.find((item) => item.id === activeLayerId) ?? null

  const clearGesture = (): void => {
    drawingRef.current = false
    lassoRef.current = []
    setLassoPoints([])
    setPolygonPoints([])
  }

  React.useEffect(() => {
    clearGesture()
  }, [tool, activeLayerId])

  const emitMask = (points: readonly MaskPoint[]): void => {
    if (activeItem === null) return
    const origin = layerSelectionOrigin(activeItem)
    const local = points.map((point) => documentPointToLayer(point, activeItem))
    onMaskResult({
      layerId: activeItem.id,
      width: origin.width,
      height: origin.height,
      mask: lassoPathMask(local, origin.width, origin.height)
    })
  }

  const applyWand = (point: CanvasPoint): void => {
    if (activeItem === null) return
    const assetId = activeItem.pixelAssetId ?? activeItem.previewAssetId
    const image = images.get(assetId)
    if (image === undefined) return
    const pixels = activeLayerImageData(activeItem, image)
    if (pixels === null) return
    const origin = layerSelectionOrigin(activeItem)
    const local = documentPointToLayer(point, activeItem)
    onMaskResult({
      layerId: activeItem.id,
      width: origin.width,
      height: origin.height,
      mask: magicWandMask(pixels, local, { tolerance, contiguous })
    })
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
    event.currentTarget.focus()
    if (event.button !== 0 || activeItem === null || tool === 'polygon') return
    const point = pointFromEvent(event)
    if (point === null) return
    if (tool === 'wand') {
      applyWand(point)
      return
    }
    drawingRef.current = true
    lassoRef.current = [point]
    setLassoPoints([point])
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!drawingRef.current) return
    const point = pointFromEvent(event)
    if (point === null) return
    const previous = lassoRef.current[lassoRef.current.length - 1]
    if (previous !== undefined && previous.x === point.x && previous.y === point.y) return
    const next = [...lassoRef.current, point]
    lassoRef.current = next
    setLassoPoints(next)
  }

  const handlePointerUp = (): void => {
    if (!drawingRef.current) return
    drawingRef.current = false
    const points = lassoRef.current
    lassoRef.current = []
    setLassoPoints([])
    if (points.length >= 3) emitMask(points)
  }

  const handleClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    if (tool !== 'polygon' || event.detail > 1 || activeItem === null) return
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
    if (tool !== 'polygon') return
    closePolygon()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>): void => {
    const step = event.shiftKey ? 10 : 1
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault()
        onNudgeSelection(-step, 0)
        return
      case 'ArrowRight':
        event.preventDefault()
        onNudgeSelection(step, 0)
        return
      case 'ArrowUp':
        event.preventDefault()
        onNudgeSelection(0, -step)
        return
      case 'ArrowDown':
        event.preventDefault()
        onNudgeSelection(0, step)
        return
      case 'Enter':
        event.preventDefault()
        if (tool === 'polygon' && polygonPoints.length >= 3) closePolygon()
        else onCommitSelectionMove()
        return
      case 'Escape':
        event.preventDefault()
        clearGesture()
        onCancel()
        return
      default:
        return
    }
  }

  const overlaySelection = selectionPreview ?? selection

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const context = canvas.getContext('2d')
    if (context === null) return
    context.clearRect(0, 0, state.width, state.height)
    for (const item of state.items) {
      if (!item.visible || item.opacity <= 0) continue
      const image = images.get(item.pixelAssetId ?? item.previewAssetId)
      if (image === undefined) continue
      const origin = layerDrawOrigin(state, item)
      context.globalAlpha = item.opacity
      context.drawImage(image, origin.left, origin.top, origin.width, origin.height)
    }
    context.globalAlpha = 1
    if (overlaySelection !== null) {
      drawSelectionOverlay(context, state, overlaySelection, canvas)
    }
    drawPendingPath(context, tool === 'polygon' ? polygonPoints : lassoPoints, canvas)
  }, [state, images, overlaySelection, tool, polygonPoints, lassoPoints])

  return (
    <div className={styles.canvasStage}>
      <canvas
        ref={canvasRef}
        className={styles.canvasSurface}
        width={state.width}
        height={state.height}
        tabIndex={0}
        role="application"
        aria-label="PSD 图层画布"
        data-testid="psd-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      />
      {tool === 'polygon' && polygonPoints.length > 0 ? (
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
