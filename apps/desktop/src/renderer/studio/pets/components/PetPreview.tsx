import React, { useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { destroyStage, loadLive2DModel, resizeStage, type LoadedLive2D } from '@agent2live/live2d-runtime'
import { InlineNotice, Spinner } from '@agent2live/ui-kit'
import styles from './PetPreview.module.scss'

export interface PetPreviewProps {
  runtime: PetRuntimeDto
  scale: number
  onStatusChange(status: PetPreviewStatus): void
}

export type PetPreviewStatus = 'loading' | 'ready' | 'error'

function renderModel(canvas: HTMLCanvasElement, loaded: LoadedLive2D, scale: number): void {
  const host = canvas.parentElement
  if (host === null) return
  const metrics = loaded.metrics()
  const width = Math.max(1, host.clientWidth - 32)
  const height = Math.max(1, host.clientHeight - 32)
  const fit = Math.min(width / metrics.width, height / metrics.height) * scale
  loaded.model.scale.set(fit)
  loaded.model.anchor.set(0.5, 0.5)
  loaded.model.position.set(width / 2, height / 2)
  resizeStage(canvas, width, height)
  loaded.app.renderer.render(loaded.app.stage)
}

export const PetPreview: React.FC<PetPreviewProps> = ({ runtime, scale, onStatusChange }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const loadedRef = useRef<LoadedLive2D | null>(null)
  const [status, setStatus] = useState<PetPreviewStatus>('loading')

  useEffect(() => {
    onStatusChange(status)
  }, [onStatusChange, status])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let cancelled = false
    setStatus('loading')
    void loadLive2DModel(canvas, runtime.modelUrl, {
      cubismCoreUrl: window.agent2live.cubismCoreUrl,
      fit: false
    })
      .then((loaded) => {
        if (cancelled) {
          loaded.model.destroy()
          return
        }
        loadedRef.current = loaded
        renderModel(canvas, loaded, scale)
        setStatus('ready')
      })
      .catch(() => {
        if (!cancelled) setStatus('error')
      })
    return () => {
      cancelled = true
      loadedRef.current?.model.destroy()
      loadedRef.current = null
      destroyStage()
    }
  }, [runtime.modelUrl])

  useEffect(() => {
    const canvas = canvasRef.current
    const loaded = loadedRef.current
    if (canvas === null || loaded === null) return
    renderModel(canvas, loaded, scale)
  }, [scale])

  return (
    <section className={styles.preview} data-state={status}>
      <canvas ref={canvasRef} className={styles.canvas} aria-label="桌宠模型预览" />
      {status === 'loading' ? (
        <div className={styles.overlay}>
          <Spinner label="正在加载桌宠预览" />
        </div>
      ) : null}
      {status === 'error' ? (
        <div className={styles.overlay}>
          <InlineNotice tone="danger">模型预览加载失败。</InlineNotice>
        </div>
      ) : null}
    </section>
  )
}
