import React from 'react'
import {
  cutPathFrontMaskGeometry,
  type LayerCutPathPoint,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { clampCutPathPoint, cutPathFailureMessage, type PsdCutPathDraft } from './psd-view'

export interface PsdCutPathOverlayMask {
  layerId: string
  width: number
  height: number
  mask: Uint8Array
}

export interface PsdCutPathController {
  cutPath: PsdCutPathDraft | null
  cutPathBounds: readonly [number, number, number, number] | null
  cutPathOverlayMask: PsdCutPathOverlayMask | null
  clearCutPath(): void
  handleCutPathPoints(points: readonly LayerCutPathPoint[]): void
  handleCutPathFrontPick(point: LayerCutPathPoint): void
}

interface UsePsdCutPathInput {
  documentId: string
  state: Live2DLayerDocumentState | null
  activeLayer: Live2DLayerDocumentState['items'][number] | null
  notifyWarning(title: string): void
}

function insideBbox(point: LayerCutPathPoint, bbox: readonly [number, number, number, number]): boolean {
  return point.x >= bbox[0] && point.x <= bbox[2] && point.y >= bbox[1] && point.y <= bbox[3]
}

function overlayMaskOf(
  cutPath: PsdCutPathDraft | null,
  state: Live2DLayerDocumentState | null
): PsdCutPathOverlayMask | null {
  if (cutPath === null || cutPath.frontPoint === null || state === null) return null
  const target = state.items.find((item) => item.id === cutPath.targetLayerId)
  if (target === undefined) return null
  const result = cutPathFrontMaskGeometry({
    path: {
      targetLayerId: cutPath.targetLayerId,
      points: cutPath.points,
      frontPoint: cutPath.frontPoint
    },
    bbox: target.bbox
  })
  if (!result.ok) return null
  return {
    layerId: target.id,
    width: result.width,
    height: result.height,
    mask: result.frontMask
  }
}

/** 管理图层助手画布上的切分线草稿：绘制点列、前片点选校验与前片叠加 mask。 */
export function usePsdCutPath(input: UsePsdCutPathInput): PsdCutPathController {
  const { documentId, state, activeLayer, notifyWarning } = input
  const [cutPath, setCutPath] = React.useState<PsdCutPathDraft | null>(null)

  React.useEffect(() => {
    setCutPath(null)
  }, [documentId])

  React.useEffect(() => {
    if (cutPath === null) return
    if (activeLayer === null || activeLayer.id !== cutPath.targetLayerId || activeLayer.locked) {
      setCutPath(null)
    }
  }, [activeLayer, cutPath])

  const cutPathBounds =
    activeLayer !== null && !activeLayer.locked
      ? (activeLayer.bbox as readonly [number, number, number, number])
      : null

  const handleCutPathPoints = (points: readonly LayerCutPathPoint[]): void => {
    if (activeLayer === null || cutPathBounds === null) return
    const clamped = points.map((point) => clampCutPathPoint(point, cutPathBounds))
    if (clamped.length < 2) return
    setCutPath({ targetLayerId: activeLayer.id, points: clamped, frontPoint: null })
  }

  const handleCutPathFrontPick = (point: LayerCutPathPoint): void => {
    if (cutPath === null || state === null) return
    const target = state.items.find((item) => item.id === cutPath.targetLayerId)
    if (target === undefined) return
    if (!insideBbox(point, target.bbox)) {
      notifyWarning('请点击目标图层范围内的一侧')
      return
    }
    const result = cutPathFrontMaskGeometry({
      path: {
        targetLayerId: cutPath.targetLayerId,
        points: cutPath.points,
        frontPoint: point
      },
      bbox: target.bbox
    })
    if (!result.ok) {
      notifyWarning(cutPathFailureMessage(result.detail))
      return
    }
    setCutPath({ ...cutPath, frontPoint: point })
  }

  const clearCutPath = (): void => {
    setCutPath(null)
  }

  const cutPathOverlayMask = React.useMemo(() => overlayMaskOf(cutPath, state), [cutPath, state])

  return {
    cutPath,
    cutPathBounds,
    cutPathOverlayMask,
    clearCutPath,
    handleCutPathPoints,
    handleCutPathFrontPick
  }
}
