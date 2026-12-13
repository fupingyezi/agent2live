import React, { useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import {
  describeProbeError,
  disposeModel,
  prepareModel,
  restoreFrame,
  type FittedModel
} from '../pet-canvas-model'

interface Callbacks {
  onMetrics(metrics: Live2DMetrics): Promise<void>
  onReady(idleReady: boolean): Promise<void>
  onError(error: unknown): void
  onModelChange?: ((model: LoadedLive2D | null) => void) | undefined
}

export function usePetCanvasModel(
  canvasRef: React.RefObject<HTMLCanvasElement>,
  runtime: PetRuntimeDto,
  reloadKey: number,
  callbacks: Callbacks
): boolean {
  const loadedRef = useRef<LoadedLive2D | null>(null)
  const fittedRef = useRef<FittedModel | null>(null)
  const callbacksRef = useRef(callbacks)
  callbacksRef.current = callbacks
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let alive = true

    void prepareModel(canvas, runtime, callbacksRef.current)
      .then(({ loaded, frame }) => {
        if (!alive) {
          disposeModel(loaded)
          return
        }
        const previous = loadedRef.current
        loaded.model.alpha = 1
        loadedRef.current = loaded
        fittedRef.current = frame
        setReady(true)
        callbacksRef.current.onModelChange?.(loaded)
        if (previous !== null && previous !== loaded) disposeModel(previous)
        void Promise.resolve(loaded.probe()).then((probe) => {
          window.__agent2liveProbe = probe
        }, describeProbeError)
      })
      .catch(async (error: unknown) => {
        const previous = loadedRef.current
        const previousFrame = fittedRef.current
        if (previous !== null && previousFrame !== null) {
          restoreFrame(canvas, previous, previousFrame)
          try {
            await callbacksRef.current.onMetrics(previousFrame.metrics)
          } catch (restoreError) {
            describeProbeError(restoreError)
          }
        }
        if (alive) callbacksRef.current.onError(error)
      })

    return () => {
      alive = false
    }
  }, [canvasRef, reloadKey, runtime.artifactHash, runtime.modelUrl, runtime.window.scale])

  useEffect(
    () => () => {
      if (loadedRef.current !== null) disposeModel(loadedRef.current)
      loadedRef.current = null
      fittedRef.current = null
      callbacksRef.current.onModelChange?.(null)
    },
    []
  )

  return ready
}
