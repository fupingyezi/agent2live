import React from 'react'
import {
  Button,
  ImageFrame,
  InlineNotice,
  ProgressBar,
  Select,
  Spinner,
  Thumbnail
} from '@agent2live/design-system'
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

export type LayerPreviewMode = 'composite' | 'single' | 'transparent'

export interface LayerReviewCanvasProps {
  candidate: Live2DEditRunDto | null
  running: boolean
  phase: LayerViewPhase
  mode: LayerPreviewMode
  sourceAssetId?: string | null
  failureCode?: string | null
  candidateControl?: React.ReactNode
  onModeChange(mode: LayerPreviewMode): void
  onOpenPreparation(): void
  onImportPsd(): void
}

interface PhaseCopy {
  title: string
  description: string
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

const PHASE_COPY: Record<'empty' | 'blocked', PhaseCopy> = {
  empty: {
    title: '还没有分层用立绘',
    description: 'See-through 分解需要先接受一张分层用立绘；也可以直接导入已有 PSD 生成图层候选。'
  },
  blocked: {
    title: '还没有可采用的图层候选',
    description: '候选可能缺少必需角色、已过期或验证未通过；请查看右侧原因并重新生成。'
  }
}

const PREVIEW_MODES: ReadonlyArray<{ id: LayerPreviewMode; label: string }> = [
  { id: 'composite', label: '合成' },
  { id: 'single', label: '单层' },
  { id: 'transparent', label: '透明底' }
]

const DECOMPOSE_STEPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'split', label: '切分图层' },
  { id: 'alpha', label: '估计 alpha' },
  { id: 'composite', label: '合成校验' },
  { id: 'review', label: '等待审查' }
]

const FAILURE_MESSAGES: Record<string, string> = {
  LIVE2D_DECOMPOSE_UNAVAILABLE: '分解服务不可用：连接超时，没有返回任何图层。可以重试，或直接导入自己的 PSD。'
}

const DEFAULT_FAILURE_MESSAGE = '分解失败，没有返回任何图层。可以重试，或直接导入自己的 PSD。'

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

function headerCount(phase: LayerViewPhase, layerCount: number): string {
  if (phase === 'empty') return '等待来源'
  if (phase === 'failed') return '没有产出'
  if (phase === 'uploading' || phase === 'decomposing') return '处理中'
  if (phase === 'blocked' && layerCount === 0) return '待生成'
  return `${String(layerCount)} 层`
}

/** 中心画布只投影当前候选；阶段文案、进度和缺省操作都在同一视口内，避免布局跳动。 */
export const LayerReviewCanvas: React.FC<LayerReviewCanvasProps> = ({
  candidate,
  running,
  phase,
  mode,
  sourceAssetId = null,
  failureCode = null,
  candidateControl = null,
  onModeChange,
  onOpenPreparation,
  onImportPsd
}) => {
  const [singleLayerId, setSingleLayerId] = React.useState<string | null>(null)
  const state = candidate === null ? null : candidateLayerState(candidate)
  const previews = candidate === null ? null : layerCandidatePreviews(candidate)
  const layers = previews?.layers ?? []
  const singleLayer = layers.find((layer) => layer.id === singleLayerId) ?? layers[0] ?? null
  const active = running || phase === 'uploading' || phase === 'decomposing'
  const aspectRatio = state === null ? '4 / 3' : `${String(state.width)} / ${String(state.height)}`
  const compositeAssetId = previews?.compositeAssetId ?? null
  const failed = phase === 'failed'
  const fallbackAssetId = compositeAssetId ?? (!failed && sourceAssetId !== null ? sourceAssetId : null)
  const usingSourceArt = mode !== 'single' && compositeAssetId === null && fallbackAssetId !== null
  const assetId = mode === 'single' ? (singleLayer?.previewAssetId ?? null) : fallbackAssetId
  const imageAlt =
    mode === 'single'
      ? `单层预览：${singleLayer === null ? '不可用' : `${layerRoleLabel(singleLayer.role)} · ${singleLayer.name}`}`
      : usingSourceArt
        ? '来源立绘预览'
        : mode === 'transparent'
          ? '图层候选透明底预览'
          : '图层候选合成预览'
  const copy = phase === 'empty' || phase === 'blocked' ? PHASE_COPY[phase] : null
  const failureMessage =
    failureCode === null
      ? DEFAULT_FAILURE_MESSAGE
      : (FAILURE_MESSAGES[failureCode] ?? DEFAULT_FAILURE_MESSAGE)
  const compositeMode = mode !== 'single' && !failed && layers.length > 0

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
            <span className={styles.headerCount} data-testid="layer-review-count">
              {headerCount(phase, layers.length)}
            </span>
          </div>
          <div className={styles.modes} role="group" aria-label="预览方式">
            {PREVIEW_MODES.map((entry) => (
              <Button
                key={entry.id}
                size="sm"
                variant={mode === entry.id ? 'primary' : 'secondary'}
                aria-pressed={mode === entry.id}
                data-testid={`layer-mode-${entry.id}`}
                onClick={() => onModeChange(entry.id)}
              >
                {entry.label}
              </Button>
            ))}
          </div>
        </div>
        {candidateControl !== null ? <div className={styles.headerCandidates}>{candidateControl}</div> : null}
      </header>

      {copy !== null ? (
        <div className={styles.status}>
          <h3 className={styles.statusTitle}>{copy.title}</h3>
          <p className={styles.statusDescription}>{copy.description}</p>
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

      {mode === 'single' && layers.length > 0 ? (
        <div className={styles.singleSelect}>
          <span className={styles.singleSelectLabel}>单层</span>
          <Select
            aria-label="选择单层预览"
            value={singleLayer?.id ?? ''}
            onValueChange={(value) => setSingleLayerId(value)}
          >
            {layers.map((layer) => (
              <option key={layer.id} value={layer.id}>
                {layerRoleLabel(layer.role)} · {layer.name}
              </option>
            ))}
          </Select>
        </div>
      ) : null}

      {candidate !== null && previews === null ? (
        <InlineNotice tone="warning">候选内容无法读取，无法生成合成预览。</InlineNotice>
      ) : null}

      <ImageFrame
        className={styles.frame}
        data-testid="layer-review-frame"
        data-mode={mode}
        style={{ aspectRatio }}
      >
        {failed ? (
          <div className={styles.failureOverlay}>
            <InlineNotice tone="danger">{failureMessage}</InlineNotice>
            <p className={styles.failureNote}>错误证据已随任务记录保留，可在任务详情里查看最后一次请求。</p>
          </div>
        ) : compositeMode ? (
          <LayerStack layers={layers} alt={imageAlt} />
        ) : (
          <PreviewImage
            assetId={assetId}
            alt={imageAlt}
            emptyLabel={mode === 'single' ? '没有单层预览' : '暂无可预览的图层'}
          />
        )}
      </ImageFrame>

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
