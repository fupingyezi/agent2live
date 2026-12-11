import React from 'react'
import { destroyStage, loadLive2DModel, type LoadedLive2D } from '@agent2live/live2d-runtime'
import { Button, InlineNotice, Spinner } from '@agent2live/ui-kit'
import styles from './ModelPreviewCanvas.module.scss'

export interface ModelPreviewCanvasProps {
  modelUrl: string
}

type CanvasStatus = 'loading' | 'ready' | 'missing_core' | 'error'

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 只读模型画布：加载构建产物并保持空闲动作，不采集探针也不播放体验；
 * 预览地址变化或卸载时先释放模型，离开页面再释放共享 stage。
 */
export const ModelPreviewCanvas: React.FC<ModelPreviewCanvasProps> = ({ modelUrl }) => {
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const loadedRef = React.useRef<LoadedLive2D | null>(null)
  const [status, setStatus] = React.useState<CanvasStatus>('loading')
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [importingCore, setImportingCore] = React.useState(false)

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    let cancelled = false
    setStatus('loading')
    setLoadError(null)

    const load = async (): Promise<void> => {
      try {
        const loaded = await loadLive2DModel(
          canvas,
          modelUrl,
          window.agent2live?.cubismCoreUrl === undefined
            ? {}
            : { cubismCoreUrl: window.agent2live.cubismCoreUrl }
        )
        if (cancelled) {
          try {
            loaded.model.destroy()
          } catch (reason) {
            console.warn('discarded Live2D model could not be released', reason)
          }
          return
        }
        loadedRef.current = loaded
        setStatus('ready')
      } catch (reason) {
        if (cancelled) return
        const message = errorMessageOf(reason)
        setStatus(message.includes('LIVE2D_CORE_MISSING') ? 'missing_core' : 'error')
        setLoadError(message.slice(0, 200))
      }
    }

    void load()
    return () => {
      cancelled = true
      try {
        loadedRef.current?.model.destroy()
      } catch (reason) {
        console.warn('Live2D model could not be released', reason)
      }
      loadedRef.current = null
    }
  }, [modelUrl])

  React.useEffect(() => {
    return () => {
      try {
        destroyStage()
      } catch (reason) {
        console.warn('Live2D stage could not be released', reason)
      }
    }
  }, [])

  const missingCore = status === 'missing_core'
  const selectCore = (): void => {
    if (window.agent2live?.selectCubismCore === undefined) return
    setImportingCore(true)
    void window.agent2live
      .selectCubismCore()
      .then((result) => {
        if (result.imported) window.location.reload()
      })
      .catch(() => {
        setStatus('error')
        setLoadError('CUBISM_CORE_INVALID')
      })
      .finally(() => setImportingCore(false))
  }

  return (
    <section className={styles.stage} data-testid="model-preview" data-state={status}>
      <canvas ref={canvasRef} className={styles.canvas} aria-label="Live2D 模型预览" />
      {status === 'loading' ? (
        <div className={styles.overlay}>
          <span className={styles.row}>
            <Spinner label="正在加载模型预览" />
            <span className={styles.muted}>正在加载模型预览…</span>
          </span>
        </div>
      ) : null}
      {missingCore ? (
        <div className={styles.overlay}>
          <InlineNotice tone="warning">
            <div>
              <p>缺少 Cubism Core，模型预览暂不可用。</p>
              <Button size="sm" busy={importingCore} onClick={selectCore}>
                选择 Cubism Core 文件
              </Button>
            </div>
          </InlineNotice>
        </div>
      ) : null}
      {status === 'error' && loadError !== null ? (
        <div className={styles.overlay}>
          <InlineNotice tone="danger">模型预览加载失败：{loadError}</InlineNotice>
        </div>
      ) : null}
    </section>
  )
}
