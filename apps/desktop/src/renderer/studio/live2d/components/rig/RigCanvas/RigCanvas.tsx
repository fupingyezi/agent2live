import React from 'react'
import {
  destroyStage,
  loadLive2DModel,
  type Live2DExperienceId,
  type LoadedLive2D
} from '@agent2live/live2d-runtime'
import { Button, InlineNotice, Spinner } from '@agent2live/ui-kit'
import type { ModelBuildDto } from '../../../api/types'
import type { RigProbeRecord } from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface RigCanvasProps {
  build: ModelBuildDto | null
  modelUrl: string | null
  loading: boolean
  error: string | null
  experience: Live2DExperienceId
  /** 同一体验再次选择时递增，触发动作重播。 */
  experienceNonce?: number
  title?: string
  /** 空画布里的下一步动作，让开始构建留在预览卡内。 */
  emptyAction?: React.ReactNode
  onProbeRecord(record: RigProbeRecord | null): void
}

type CanvasStatus = 'empty' | 'loading' | 'ready' | 'missing_core' | 'error'

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 画布负责加载、释放模型和播放体验动作：构建身份或预览地址变化时先释放旧模型，
 * 探针结果连同构建与输入快照一起交给页面，避免证据脱离加载时的产物。
 */
export const RigCanvas: React.FC<RigCanvasProps> = ({
  build,
  modelUrl,
  loading,
  error,
  experience,
  experienceNonce = 0,
  title = '实时预览',
  emptyAction,
  onProbeRecord
}) => {
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const loadedRef = React.useRef<LoadedLive2D | null>(null)
  const [status, setStatus] = React.useState<CanvasStatus>('empty')
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [importingCore, setImportingCore] = React.useState(false)

  const buildId = build?.id ?? null
  const inputHash = build?.inputHash ?? null

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || buildId === null || inputHash === null || modelUrl === null) {
      setStatus('empty')
      setLoadError(null)
      return
    }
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
        const probe = await loaded.probe()
        if (cancelled) return
        onProbeRecord({ buildId, inputHash, modelUrl, probe })
      } catch (reason) {
        if (cancelled) return
        const message = errorMessageOf(reason)
        setStatus(message.includes('LIVE2D_CORE_MISSING') ? 'missing_core' : 'error')
        setLoadError(message.slice(0, 200))
        onProbeRecord(null)
      }
    }

    void load()
    return () => {
      cancelled = true
      try {
        loadedRef.current?.model.destroy()
      } catch (reason) {
        // Cubism 释放顺序在路由切换时可能已失效；清理失败不能把页面推进错误边界。
        console.warn('Live2D model could not be released', reason)
      }
      loadedRef.current = null
    }
  }, [buildId, inputHash, modelUrl, onProbeRecord])

  // 共享 stage 持有唯一的 WebGL 上下文；切换模型时保留它，离开页面才释放，
  // 否则同一画布在上下文丢失后无法再加载模型。
  React.useEffect(() => {
    return () => {
      try {
        destroyStage()
      } catch (reason) {
        console.warn('Live2D stage could not be released', reason)
      }
    }
  }, [])

  // 模型就绪后播放当前体验；再次选择同一体验由递增的 nonce 触发重播。
  React.useEffect(() => {
    if (status !== 'ready') return
    const loaded = loadedRef.current
    if (loaded === null) return
    void loaded.playExperience(experience).catch((reason: unknown) => {
      console.warn('Live2D experience could not play', reason)
    })
  }, [experience, experienceNonce, status])

  const missingCore = status === 'missing_core'
  const visibleError = error ?? (status === 'error' ? loadError : null)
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
    <section
      className={styles.canvasStage}
      aria-label="绑定画布"
      data-testid="rig-canvas"
      data-state={status}
    >
      <header className={styles.canvasHeader}>
        <span className={styles.canvasHeading}>
          <span className={styles.subTitle}>{title}</span>
        </span>
      </header>
      <div className={styles.canvasFrame}>
        <canvas ref={canvasRef} className={styles.canvas} aria-label="Live2D 模型预览" />
        {buildId === null ? (
          <div className={styles.overlay}>
            <div className={styles.emptyState}>
              <p className={styles.muted}>构建完成后在这里加载待验收的模型。</p>
              {emptyAction ?? null}
            </div>
          </div>
        ) : null}
        {loading || status === 'loading' ? (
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
        {visibleError !== null ? (
          <div className={styles.overlay}>
            <InlineNotice tone="danger">模型预览加载失败：{visibleError}</InlineNotice>
          </div>
        ) : null}
      </div>
    </section>
  )
}
