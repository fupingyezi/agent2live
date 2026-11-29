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
  type LayerViewPhase
} from '../../../views/LayerView/layer-view'
import styles from './LayerReviewCanvas.module.scss'

export type LayerPreviewMode = 'composite' | 'single' | 'transparent'

export interface LayerReviewCanvasProps {
  candidate: Live2DEditRunDto | null
  running: boolean
  phase: LayerViewPhase
  mode: LayerPreviewMode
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

const PHASE_COPY: Record<LayerViewPhase, PhaseCopy> = {
  empty: {
    title: '还没有分层用立绘',
    description: 'See-through 分解需要先接受一张分层用立绘；也可以直接导入已有 PSD 生成图层候选。'
  },
  uploading: {
    title: '正在解析你的 PSD',
    description: 'PSD 已上传，本机 worker 正在解析图层；完成后候选会出现在右侧。'
  },
  decomposing: {
    title: '正在生成图层候选',
    description: 'See-through 分解正在运行；可以继续查看已有候选，完成后自动刷新。'
  },
  preview_ready: {
    title: '图层候选可以审查',
    description: '在右侧选择候选，检查必需角色和验证结果；确认后采用这套图层。'
  },
  blocked: {
    title: '还没有可采用的图层候选',
    description: '候选可能缺少必需角色、已过期或验证未通过；请查看右侧原因并重新生成。'
  },
  failed: {
    title: '最近一次运行失败',
    description: '候选列表与图层文档都没有改变；可以重试 See-through 或直接导入自己的 PSD。'
  }
}

const PREVIEW_MODES: ReadonlyArray<{ id: LayerPreviewMode; label: string }> = [
  { id: 'composite', label: '合成' },
  { id: 'single', label: '单层' },
  { id: 'transparent', label: '透明底' }
]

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

/** 中心画布只投影当前候选；阶段文案、进度和缺省操作都在同一视口内，避免布局跳动。 */
export const LayerReviewCanvas: React.FC<LayerReviewCanvasProps> = ({
  candidate,
  running,
  phase,
  mode,
  onModeChange,
  onOpenPreparation,
  onImportPsd
}) => {
  const [singleLayerId, setSingleLayerId] = React.useState<string | null>(null)
  const state = candidate === null ? null : candidateLayerState(candidate)
  const previews = candidate === null ? null : layerCandidatePreviews(candidate)
  const layers = previews?.layers ?? []
  const singleLayer = layers.find((layer) => layer.id === singleLayerId) ?? layers[0] ?? null
  const copy = PHASE_COPY[phase]
  const active = running || phase === 'uploading' || phase === 'decomposing'
  const aspectRatio = state === null ? '4 / 3' : `${String(state.width)} / ${String(state.height)}`
  const compositeAssetId = previews?.compositeAssetId ?? null
  const assetId = mode === 'single' ? (singleLayer?.previewAssetId ?? null) : compositeAssetId
  const imageAlt =
    mode === 'single'
      ? `单层预览：${singleLayer === null ? '不可用' : `${layerRoleLabel(singleLayer.role)} · ${singleLayer.name}`}`
      : mode === 'transparent'
        ? '图层候选透明底预览'
        : '图层候选合成预览'
  const progressText = phase === 'uploading' ? '正在解析 PSD…' : '正在分解图层…'

  return (
    <section
      className={styles.canvas}
      aria-label="图层审查画布"
      data-testid="layer-review-canvas"
      data-phase={phase}
    >
      <div className={styles.status}>
        <h2 className={styles.statusTitle}>{copy.title}</h2>
        <p className={styles.statusDescription}>{copy.description}</p>
        {phase === 'empty' ? (
          <div className={styles.statusActions}>
            <Button size="sm" onClick={onOpenPreparation}>
              去完成立绘准备
            </Button>
            <Button size="sm" variant="secondary" onClick={onImportPsd}>
              导入 PSD
            </Button>
          </div>
        ) : null}
        {phase === 'failed' || (phase === 'blocked' && candidate === null) ? (
          <div className={styles.statusActions}>
            <Button size="sm" variant="secondary" onClick={onImportPsd}>
              导入 PSD
            </Button>
          </div>
        ) : null}
      </div>

      <div className={styles.toolbar}>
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
      </div>

      {candidate !== null && previews === null ? (
        <InlineNotice tone="warning">候选内容无法读取，无法生成合成预览。</InlineNotice>
      ) : null}
      {candidate !== null && previews !== null && mode !== 'single' && compositeAssetId === null ? (
        <InlineNotice tone="warning">候选没有合成预览，仍可查看逐层预览。</InlineNotice>
      ) : null}

      <ImageFrame
        className={styles.frame}
        data-testid="layer-review-frame"
        data-mode={mode}
        style={{ aspectRatio }}
      >
        <PreviewImage
          assetId={assetId}
          alt={imageAlt}
          emptyLabel={mode === 'single' ? '没有单层预览' : '暂无可预览的图层'}
        />
        {active ? (
          <div className={styles.progressOverlay} data-testid="layer-review-progress" role="status">
            <Spinner label="图层分解中" />
            <p className={styles.progressText}>{progressText}</p>
            <ProgressBar label="图层分解进度" />
          </div>
        ) : null}
      </ImageFrame>
    </section>
  )
}
