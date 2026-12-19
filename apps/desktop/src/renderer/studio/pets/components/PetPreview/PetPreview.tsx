import React, { useEffect, useRef, useState } from 'react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { destroyStage, loadLive2DModel, resizeStage, type LoadedLive2D } from '@agent2live/live2d-runtime'
import { InlineNotice, Spinner } from '@agent2live/ui-kit'
import styles from './PetPreview.module.scss'

export interface PetPreviewProps {
  runtime: PetRuntimeDto
  onStatusChange(status: PetPreviewStatus): void
}

export type PetPreviewStatus = 'loading' | 'ready' | 'error'

function renderModel(canvas: HTMLCanvasElement, loaded: LoadedLive2D): void {
  const host = canvas.parentElement
  if (host === null) return
  const metrics = loaded.metrics()
  const width = Math.max(1, host.clientWidth - 32)
  const height = Math.max(1, host.clientHeight - 32)
  const fit = Math.min(width / metrics.width, height / metrics.height)
  loaded.model.scale.set(fit)
  loaded.model.anchor.set(0.5, 0.5)
  loaded.model.position.set(width / 2, height / 2)
  resizeStage(canvas, width, height)
  loaded.app.renderer.render(loaded.app.stage)
}

export const PetPreview: React.FC<PetPreviewProps> = ({ runtime, onStatusChange }) => {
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
        renderModel(canvas, loaded)
        setStatus('ready')
      })
      .catch(() => {
        if (!cancelled) setStatus('error')
      })
    return () => {
      cancelled = true
      try {
        loadedRef.current?.model.destroy()
      } catch (reason) {
        console.warn('Live2D model could not be released', reason)
      }
      loadedRef.current = null
    }
  }, [runtime.modelUrl])

  // 共享 stage 持有唯一的 WebGL 上下文；切换模型时保留它，离开页面才释放，
  // 否则同一画布在上下文丢失后无法再加载模型。
  useEffect(() => {
    return () => {
      try {
        destroyStage()
      } catch (reason) {
        console.warn('Live2D stage could not be released', reason)
      }
    }
  }, [])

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
