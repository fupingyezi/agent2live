import React from 'react'
import {
  Button,
  InlineNotice,
  ProgressBar,
  Spinner,
  Thumbnail,
  Toggle,
  useNotification
} from '@agent2live/ui-kit'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DEditRunDto } from '../../../api/types'
import {
  candidateLayerState,
  layerCandidatePreviews,
  layerRoleLabel,
  type LayerCandidatePreviewLayer,
  type LayerViewPhase
} from '../../../views/LayerView/layer-view'
import styles from './LayerReviewCanvas.module.scss'

export type LayerPreviewMode = 'composite' | 'single'

export interface LayerReviewCanvasProps {
  candidate: Live2DEditRunDto | null
  running: boolean
  phase: LayerViewPhase
  mode: LayerPreviewMode
  /** 单层预览跟随图层清单的选中项；未选中时回落到第一层。 */
  selectedLayerId?: string | null
  sourceAssetId?: string | null
  failureCode?: string | null
  onModeChange(mode: LayerPreviewMode): void
  onOpenPreparation(): void
  onImportPsd(): void
}

interface PreviewImageProps {
  assetId: string | null
  alt: string
  emptyLabel: string
}

interface LayerStackProps {
  layers: readonly LayerCandidatePreviewLayer[]
  alt: string
}

interface LayerStackImageProps {
  layer: LayerCandidatePreviewLayer
}

const PHASE_TITLES: Record<'empty' | 'blocked', string> = {
  empty: '还没有分层用立绘',
  blocked: '方案不可用'
}

const PREVIEW_MODES: ReadonlyArray<{ id: LayerPreviewMode; label: string }> = [
  { id: 'composite', label: '合成' },
  { id: 'single', label: '单层' }
]

const DECOMPOSE_STEPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'split', label: '切分图层' },
  { id: 'alpha', label: '估计 alpha' },
  { id: 'composite', label: '合成校验' },
  { id: 'review', label: '等待审查' }
]

const FAILURE_MESSAGES: Record<string, string> = {
  LIVE2D_DECOMPOSE_UNAVAILABLE: '分解服务不可用：连接超时，未返回图层。可重试或导入 PSD。'
}

const DEFAULT_FAILURE_MESSAGE = '分解失败，未返回图层。可重试或导入 PSD。'

const PreviewImage: React.FC<PreviewImageProps> = ({ assetId, alt, emptyLabel }) => {
  const { url, isLoading } = useAssetUrl(assetId)
  if (isLoading) return <span className={styles.placeholder}>正在加载预览…</span>
  if (url === null) {
    return (
      <span className={styles.placeholder} data-testid="layer-review-placeholder">
        {emptyLabel}
      </span>
    )
  }
  return <Thumbnail className={styles.image} src={url} alt={alt} />
}

const LayerStackImage: React.FC<LayerStackImageProps> = ({ layer }) => {
  const { url } = useAssetUrl(layer.previewAssetId)
  if (url === null) return null
  return (
    <img
      className={styles.stackImage}
      src={url}
      alt=""
      aria-hidden="true"
      style={{
        opacity: layer.opacity,
        left: `${String(layer.frame.left * 100)}%`,
        top: `${String(layer.frame.top * 100)}%`,
        width: `${String(layer.frame.width * 100)}%`,
        height: `${String(layer.frame.height * 100)}%`
      }}
    />
  )
}

/** 合成视图按图层文档顺序叠加预览，避免依赖 PSD 扁平化结果里不可靠的背景像素。 */
const LayerStack: React.FC<LayerStackProps> = ({ layers, alt }) => {
  return (
    <div className={styles.stack} role="img" aria-label={alt}>
      {layers
        .filter((layer) => layer.visible)
        .map((layer) => (
          <LayerStackImage key={layer.id} layer={layer} />
        ))}
    </div>
  )
}

/** 不可读的候选只通过全局通知说明一次，画布保持固定布局。 */
function useUnreadableCandidateNotice(candidateId: string | null): void {
  const { notify } = useNotification()
  const reportedRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (candidateId === null) {
      reportedRef.current = null
      return
    }
    if (reportedRef.current === candidateId) return
    reportedRef.current = candidateId
    notify({ tone: 'warning', title: '方案内容无法读取', message: '不能生成合成预览。' })
  }, [candidateId, notify])
}

/** 中心画布只投影当前候选；阶段文案、进度和缺省操作都在同一视口内，避免布局跳动。 */
export const LayerReviewCanvas: React.FC<LayerReviewCanvasProps> = ({
  candidate,
  running,
  phase,
  mode,
  selectedLayerId = null,
  sourceAssetId = null,
  failureCode = null,
  onModeChange,
  onOpenPreparation,
  onImportPsd
}) => {
  const state = candidate === null ? null : candidateLayerState(candidate)
  const previews = candidate === null ? null : layerCandidatePreviews(candidate)
  useUnreadableCandidateNotice(candidate !== null && previews === null ? candidate.id : null)
  const layers = previews?.layers ?? []
  const singleLayer = layers.find((layer) => layer.id === selectedLayerId) ?? layers[0] ?? null
  const active = running || phase === 'uploading' || phase === 'decomposing'
  const aspectRatio = state === null ? '4 / 3' : `${String(state.width)} / ${String(state.height)}`
  const compositeAssetId = previews?.compositeAssetId ?? null
  const failed = phase === 'failed'
  // 合成按逐层叠加验证层序与位置，避免依赖扁平化结果里不可靠的背景像素。
  const compositeMode = mode === 'composite' && !failed && layers.length > 0
  const sourceFallbackId = !failed && sourceAssetId !== null ? sourceAssetId : null
  const usingSourceArt = mode === 'composite' && compositeAssetId === null && sourceFallbackId !== null
  const assetId =
    mode === 'single' ? (singleLayer?.previewAssetId ?? null) : (compositeAssetId ?? sourceFallbackId)
  const imageAlt =
    mode === 'single'
      ? `单层预览：${singleLayer === null ? '不可用' : `${layerRoleLabel(singleLayer.role)} · ${singleLayer.name}`}`
      : usingSourceArt
        ? '来源立绘预览'
        : '图层方案合成预览'
  const statusTitle = phase === 'empty' || phase === 'blocked' ? PHASE_TITLES[phase] : null
  const failureMessage =
    failureCode === null
      ? DEFAULT_FAILURE_MESSAGE
      : (FAILURE_MESSAGES[failureCode] ?? DEFAULT_FAILURE_MESSAGE)

  return (
    <section
      className={styles.canvas}
      aria-label="图层审查画布"
      data-testid="layer-review-canvas"
      data-phase={phase}
    >
      <header className={styles.cardHeader} data-testid="layer-review-header" data-state={phase}>
        <div className={styles.headerMain}>
          <div className={styles.headerTitle}>
            <h2 className={styles.headerHeading}>分层结果</h2>
          </div>
          <div className={styles.modes} role="group" aria-label="预览方式">
            {PREVIEW_MODES.map((entry) => (
              <Toggle
                key={entry.id}
                pressed={mode === entry.id}
                className={styles.modeItem!}
                data-testid={`layer-mode-${entry.id}`}
                onPressedChange={() => onModeChange(entry.id)}
              >
                {entry.label}
              </Toggle>
            ))}
          </div>
        </div>
      </header>

      {statusTitle !== null ? (
        <div className={styles.status}>
          <h3 className={styles.statusTitle}>{statusTitle}</h3>
          {phase === 'empty' || (phase === 'blocked' && candidate === null) ? (
            <div className={styles.statusActions}>
              {phase === 'empty' ? (
                <Button size="sm" onClick={onOpenPreparation}>
                  去完成立绘准备
                </Button>
              ) : null}
              <Button size="sm" variant="secondary" onClick={onImportPsd}>
                导入 PSD
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={styles.frame} data-testid="layer-review-frame" data-mode={mode}>
        {failed ? (
          <div className={styles.failureOverlay}>
            <InlineNotice tone="danger">{failureMessage}</InlineNotice>
            <p className={styles.failureNote}>错误信息已保留，可在任务详情查看。</p>
          </div>
        ) : (
          <div className={styles.artboard} style={{ aspectRatio }} data-testid="layer-review-artboard">
            {compositeMode ? (
              <LayerStack layers={layers} alt={imageAlt} />
            ) : (
              <PreviewImage
                assetId={assetId}
                alt={imageAlt}
                emptyLabel={mode === 'single' ? '没有单层预览' : '暂无可预览的图层'}
              />
            )}
          </div>
        )}
      </div>

      {active ? (
        <div className={styles.progressPanel} data-testid="layer-review-progress" role="status">
          <div className={styles.progressHeader}>
            <Spinner label="图层分解中" size="sm" />
            <p className={styles.progressText}>正在自动分解</p>
          </div>
          <ProgressBar label="正在自动分解" />
          <ol className={styles.steps} aria-label="分解步骤">
            {DECOMPOSE_STEPS.map((step) => (
              <li key={step.id} className={styles.step} data-testid={`layer-decompose-step-${step.id}`}>
                {step.label}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  )
}
