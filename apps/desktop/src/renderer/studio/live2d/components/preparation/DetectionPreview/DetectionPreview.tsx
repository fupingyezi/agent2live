import React from 'react'
import { Thumbnail } from '@agent2live/design-system'
import { useAssetUrl } from '@studio/hooks'
import type {
  PreparationOverlayBounds,
  PreparationOverlayBox,
  PreparationPreviewMode
} from '../../../views/PreparationView/preparation-view'
import styles from './DetectionPreview.module.scss'

export interface DetectionPreviewProps {
  assetId: string | null
  overlays: readonly PreparationOverlayBox[]
  mode: PreparationPreviewMode
  loading?: boolean
  error?: string | null
}

function validPercent(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100
}

/** 检测框必须先满足百分比几何约束才允许渲染；组件不替证据补默认位置。 */
function renderableBounds(bounds: PreparationOverlayBounds | null): bounds is PreparationOverlayBounds {
  if (!bounds) return false
  if (!validPercent(bounds.x) || !validPercent(bounds.y)) return false
  if (!validPercent(bounds.width) || !validPercent(bounds.height)) return false
  if (bounds.width <= 0 || bounds.height <= 0) return false
  return bounds.x + bounds.width <= 100 && bounds.y + bounds.height <= 100
}

/** 检测视图保证加载、空态、错误与就绪共用同一块固定画布，切换状态不改变页面高度。 */
export const DetectionPreview: React.FC<DetectionPreviewProps> = ({
  assetId,
  overlays,
  mode,
  loading = false,
  error = null
}) => {
  const { url, isLoading: urlLoading, error: urlError } = useAssetUrl(assetId)
  const busy = loading || urlLoading
  const failure = error ?? (urlError ? '主体图读取失败。' : null)
  const ready = assetId !== null && !busy && failure === null && url !== null
  const visibleOverlays =
    ready && mode === 'detection' ? overlays.filter((box) => renderableBounds(box.bounds)) : []
  const state = ready ? 'ready' : busy ? 'loading' : failure ? 'error' : 'empty'

  return (
    <section
      className={styles.preview}
      aria-label="检测视图"
      data-testid="detection-preview"
      data-mode={mode}
      data-state={state}
    >
      <div className={styles.viewport} data-testid="detection-preview-viewport" data-state={state}>
        {ready ? (
          <>
            <Thumbnail className={styles.image} src={url} alt="待检测主体图" />
            {visibleOverlays.map((box) => {
              const bounds = box.bounds
              if (!bounds) return null
              return (
                <div
                  key={box.id}
                  className={styles.overlay}
                  data-status={box.status}
                  data-testid={`detection-overlay-${box.id}`}
                  style={{
                    left: `${bounds.x}%`,
                    top: `${bounds.y}%`,
                    width: `${bounds.width}%`,
                    height: `${bounds.height}%`
                  }}
                >
                  <span className={styles.overlayLabel} title={box.id}>
                    {box.label}
                  </span>
                </div>
              )
            })}
          </>
        ) : failure ? (
          <p className={styles.placeholder} role="alert" data-testid="detection-preview-placeholder">
            {failure}
          </p>
        ) : (
          <p className={styles.placeholder} data-testid="detection-preview-placeholder">
            {busy ? '正在加载主体图' : '还没有可检测的主体图'}
          </p>
        )}
      </div>
    </section>
  )
}
