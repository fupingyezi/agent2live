import React from 'react'
import { destroyStage, loadLive2DModel, type LoadedLive2D } from '@agent2live/live2d-runtime'
import { InlineNotice, Spinner, StatusPill, type StatusTone } from '@agent2live/design-system'
import type { ModelBuildDto } from '../../../api/types'
import type { RigProbeRecord } from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface RigCanvasProps {
  build: ModelBuildDto | null
  modelUrl: string | null
  loading: boolean
  error: string | null
  /** 递增触发重新加载与探针；构建或文档变化时父级直接切换身份。 */
  probeNonce: number
  title?: string
  subtitle?: string
  tools?: React.ReactNode
  /** 空画布里的下一步动作，让开始构建留在预览卡内。 */
  emptyAction?: React.ReactNode
  onProbeRecord(record: RigProbeRecord | null): void
}

type CanvasStatus = 'empty' | 'loading' | 'ready' | 'missing_core' | 'error'

const STATUS_LABELS: Record<CanvasStatus, string> = {
  empty: '等待构建',
  loading: '加载中',
  ready: '已加载',
  missing_core: 'Core 缺失',
  error: '加载失败'
}

const STATUS_TONES: Record<CanvasStatus, StatusTone> = {
  empty: 'neutral',
  loading: 'accent',
  ready: 'success',
  missing_core: 'warning',
  error: 'danger'
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 画布只负责加载与销毁模型：构建身份或预览地址变化时先释放旧模型，
 * 探针结果连同构建与输入快照一起交给页面，避免证据脱离加载时的产物。
 */
export const RigCanvas: React.FC<RigCanvasProps> = ({
  build,
  modelUrl,
  loading,
  error,
  probeNonce,
  title = '实时预览',
  subtitle,
  tools,
  emptyAction,
  onProbeRecord
}) => {
  const canvasRef = React.useRef<HTMLCanvasElement>(null)
  const loadedRef = React.useRef<LoadedLive2D | null>(null)
  const [status, setStatus] = React.useState<CanvasStatus>('empty')
  const [loadError, setLoadError] = React.useState<string | null>(null)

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
        const loaded = await loadLive2DModel(canvas, modelUrl)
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
      try {
        destroyStage()
      } catch (reason) {
        console.warn('Live2D stage could not be released', reason)
      }
    }
  }, [buildId, inputHash, modelUrl, onProbeRecord, probeNonce])

  const missingCore = status === 'missing_core'
  const visibleError = error ?? (status === 'error' ? loadError : null)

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
          {subtitle ? <span className={styles.canvasSubtitle}>{subtitle}</span> : null}
        </span>
        <span className={styles.row}>
          {tools}
          <StatusPill label={STATUS_LABELS[status]} tone={STATUS_TONES[status]} />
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
              缺少 Cubism Core，模型预览不可用。把 live2dcubismcore.min.js 放到运行目录后重新加载。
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
