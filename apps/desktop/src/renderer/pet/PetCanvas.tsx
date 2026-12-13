import React, { useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import {
  loadLive2DModel,
  resizeStage,
  type LoadedLive2D,
  type Live2DMetrics
} from '@agent2live/live2d-runtime'
import styles from './pet.module.scss'

const INITIAL_VIEWPORT = 640

const SAFE_MARGIN = 4

export interface PetCanvasProps {
  runtime: PetRuntimeDto
  onMetrics(metrics: Live2DMetrics): void
  onReady(): Promise<void>
  onError(error: unknown): void
}

interface FittedModel {
  metrics: Live2DMetrics
  width: number
  height: number
}

function fitModelToWindow(canvas: HTMLCanvasElement, loaded: LoadedLive2D, scale: number): FittedModel {
  const metrics = loaded.metrics()
  const contentWidth = Math.max(1, Math.ceil(metrics.width * scale))
  const contentHeight = Math.max(1, Math.ceil(metrics.height * scale))
  const width = contentWidth + SAFE_MARGIN * 2
  const height = contentHeight + SAFE_MARGIN * 2

  loaded.model.scale.x *= scale
  loaded.model.scale.y *= scale
  resizeStage(canvas, width, height)

  const relativeLeft = (metrics.left - metrics.viewport.width / 2) * scale
  const relativeTop = (metrics.top - metrics.viewport.height) * scale
  loaded.model.x = SAFE_MARGIN - relativeLeft
  loaded.model.y = SAFE_MARGIN - relativeTop

  return {
    metrics: {
      left: SAFE_MARGIN,
      top: SAFE_MARGIN,
      right: SAFE_MARGIN + contentWidth,
      bottom: SAFE_MARGIN + contentHeight,
      width: contentWidth,
      height: contentHeight,
      headAnchor: {
        x: SAFE_MARGIN - relativeLeft + (metrics.headAnchor.x - metrics.left) * scale,
        y: SAFE_MARGIN - relativeTop + (metrics.headAnchor.y - metrics.top) * scale
      },
      viewport: { width, height }
    },
    width,
    height
  }
}

function disposeModel(loaded: LoadedLive2D): void {
  loaded.model.parent?.removeChild(loaded.model)
  loaded.model.destroy()
}

export const PetCanvas: React.FC<PetCanvasProps> = ({ runtime, onMetrics, onReady, onError }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const loadedRef = useRef<LoadedLive2D | null>(null)
  const callbacksRef = useRef({ onMetrics, onReady, onError })
  callbacksRef.current = { onMetrics, onReady, onError }
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    canvas.style.width = `${INITIAL_VIEWPORT}px`
    canvas.style.height = `${INITIAL_VIEWPORT}px`
    let alive = true

    void loadLive2DModel(canvas, runtime.modelUrl, {
      cubismCoreUrl: window.agent2live.cubismCoreUrl
    })
      .then(async (next) => {
        if (!alive) {
          disposeModel(next)
          return
        }
        const fitted = fitModelToWindow(canvas, next, runtime.window.scale)
        canvas.style.width = `${fitted.width}px`
        canvas.style.height = `${fitted.height}px`
        const previous = loadedRef.current
        loadedRef.current = next
        if (previous !== null && previous !== next) disposeModel(previous)
        setReady(true)
        callbacksRef.current.onMetrics(fitted.metrics)
        void Promise.resolve(next.probe()).then((probe) => {
          window.__agent2liveProbe = probe
        }, describeProbeError)
        await callbacksRef.current.onReady()
      })
      .catch((error: unknown) => {
        if (alive) callbacksRef.current.onError(error)
      })

    return () => {
      alive = false
    }
  }, [runtime])

  useEffect(
    () => () => {
      if (loadedRef.current !== null) disposeModel(loadedRef.current)
      loadedRef.current = null
    },
    []
  )

  return (
    <canvas
      ref={canvasRef}
      className={styles.canvas!}
      data-testid="pet-canvas"
      data-model-ready={ready ? 'true' : 'false'}
      aria-label="Live2D 桌宠"
    />
  )
}

function describeProbeError(error: unknown): void {
  console.warn('[agent2live] pet probe unavailable', error)
}
