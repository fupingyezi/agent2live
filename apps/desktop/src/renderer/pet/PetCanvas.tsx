import React, { useRef } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { Live2DMetrics } from '@agent2live/live2d-runtime'
import { usePetCanvasModel } from './usePetCanvasModel'
import styles from './pet.module.scss'

export interface PetCanvasProps {
  runtime: PetRuntimeDto
  onMetrics(metrics: Live2DMetrics): Promise<void>
  onReady(): Promise<void>
  onError(error: unknown): void
}

export const PetCanvas: React.FC<PetCanvasProps> = ({ runtime, onMetrics, onReady, onError }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const ready = usePetCanvasModel(canvasRef, runtime, { onMetrics, onReady, onError })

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
