import React, { useRef } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'
import { usePetCanvasModel } from '../../hooks'
import styles from './pet.module.scss'

export interface PetCanvasProps {
  runtime: PetRuntimeDto
  reloadKey?: number
  onMetrics(metrics: Live2DMetrics): Promise<void>
  onReady(idleReady: boolean): Promise<void>
  onError(error: unknown): void
  onModelChange?(model: LoadedLive2D | null): void
  onFocus?(): void
  onBlur?(): void
  onActivate?(): void
  focusRef?: React.MutableRefObject<HTMLCanvasElement | null>
}

export const PetCanvas: React.FC<PetCanvasProps> = ({
  runtime,
  reloadKey = 0,
  onMetrics,
  onReady,
  onError,
  onModelChange,
  onFocus,
  onBlur,
  onActivate,
  focusRef
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const ready = usePetCanvasModel(canvasRef, runtime, reloadKey, {
    onMetrics,
    onReady,
    onError,
    onModelChange
  })

  return (
    <canvas
      ref={(element) => {
        canvasRef.current = element
        if (focusRef !== undefined) focusRef.current = element
      }}
      className={styles.canvas!}
      data-testid="pet-canvas"
      data-model-ready={ready ? 'true' : 'false'}
      aria-label="Live2D 桌宠"
      tabIndex={0}
      role="button"
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onActivate?.()
      }}
    />
  )
}
