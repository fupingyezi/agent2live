import React from 'react'
import { Button, InlineNotice, Tag, type TagTone } from '@agent2live/ui-kit'
import type { FacialExpressionResultStatus, Live2DLayerDocumentState } from '@agent2live/contracts'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DFacialExpressionResultDto } from '../../../api/types'
import {
  layerCandidateReview,
  layerStateCandidateInfo,
  type LayerCandidateReview
} from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

const STATUS_LABELS: Record<FacialExpressionResultStatus, string> = {
  pending: '待处理',
  running: '处理中',
  present: '已具备',
  reused: '已复用',
  needs_confirmation: '待确认',
  needs_repair: '需修复',
  unauthorized: '未授权',
  failed: '失败',
  skipped: '已跳过'
}

const STATUS_TONES: Record<FacialExpressionResultStatus, TagTone> = {
  pending: 'neutral',
  running: 'accent',
  present: 'success',
  reused: 'success',
  needs_confirmation: 'warning',
  needs_repair: 'warning',
  unauthorized: 'danger',
  failed: 'danger',
  skipped: 'neutral'
}

const MATERIAL_LABELS: Record<Live2DFacialExpressionResultDto['materialSource'], string> = {
  none: '无',
  reference: '已有资产',
  generated: '本次生成',
  reused: '透明部件复用',
  base: '基础图层'
}

interface FacialFrameAssets {
  defaultAssetId: string | null
  hiddenBaseAssetId: string | null
  finalAssetId: string | null
}

interface FacialOperationFacts {
  hiddenIds: string[]
  shownIds: string[]
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function frameAssetsOf(candidate: Live2DEditRunDto | null): FacialFrameAssets | null {
  if (candidate === null) return null
  const frames = readRecord(candidate.evidence['facialFrames'])
  return {
    defaultAssetId: readString(frames?.['defaultAssetId']) ?? candidate.beforeAssetIds[0] ?? null,
    hiddenBaseAssetId: readString(frames?.['hiddenAssetId']),
    finalAssetId: readString(frames?.['finalAssetId']) ?? candidate.afterAssetIds[0] ?? null
  }
}

function operationFactsOf(candidate: Live2DEditRunDto | null): FacialOperationFacts {
  if (candidate === null) return { hiddenIds: [], shownIds: [] }
  const stateOperation = candidate.candidateOperations?.find(
    (operation) => operation.type === 'add_layer_state'
  )
  if (stateOperation?.type !== 'add_layer_state') return { hiddenIds: [], shownIds: [] }
  return {
    hiddenIds: stateOperation.state.hideLayerIds,
    shownIds: stateOperation.state.showLayerIds
  }
}

function faceBboxOf(
  state: Live2DLayerDocumentState,
  facts: FacialOperationFacts
): [number, number, number, number] | null {
  const ids = new Set([...facts.hiddenIds, ...facts.shownIds])
  let x0 = Number.POSITIVE_INFINITY
  let y0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let y1 = Number.NEGATIVE_INFINITY
  let found = false
  for (const item of state.items) {
    if (!ids.has(item.id)) continue
    found = true
    x0 = Math.min(x0, item.bbox[0])
    y0 = Math.min(y0, item.bbox[1])
    x1 = Math.max(x1, item.bbox[2])
    y1 = Math.max(y1, item.bbox[3])
  }
  if (!found) return null
  const clamped: [number, number, number, number] = [
    Math.max(0, x0),
    Math.max(0, y0),
    Math.min(state.width, x1),
    Math.min(state.height, y1)
  ]
  return clamped[2] > clamped[0] && clamped[3] > clamped[1] ? clamped : null
}

function statusOf(
  item: Live2DFacialExpressionResultDto,
  candidate: Live2DEditRunDto | null
): { label: string; tone: TagTone } {
  if (candidate?.status === 'accepted') return { label: '已接受', tone: 'success' }
  if (candidate?.status === 'rejected') return { label: '已拒绝', tone: 'neutral' }
  if (candidate?.status === 'stale') return { label: '已过期', tone: 'warning' }
  return { label: STATUS_LABELS[item.status], tone: STATUS_TONES[item.status] }
}

function nextStepOf(
  item: Live2DFacialExpressionResultDto,
  candidate: Live2DEditRunDto | null,
  review: LayerCandidateReview | null
): string | null {
  if (candidate?.status === 'accepted') return '已接受。'
  if (candidate?.status === 'rejected') return '已拒绝。'
  if (candidate?.status === 'stale' || review?.stale === true) return null
  if (candidate?.status === 'preview_ready') return '预览后接受或拒绝。'
  if (item.status === 'skipped' || item.status === 'present') return null
  return null
}

interface FacialZoomPreviewProps {
  assetId: string | null
  state: Live2DLayerDocumentState
  bbox: readonly [number, number, number, number]
  label: string
}

const FacialZoomPreview: React.FC<FacialZoomPreviewProps> = ({ assetId, state, bbox, label }) => {
  const { url } = useAssetUrl(assetId)
  const cropWidth = bbox[2] - bbox[0]
  const cropHeight = bbox[3] - bbox[1]
  return (
    <figure className={styles.preview}>
      <span
        className={styles.facialZoomFrame}
        data-testid="facial-zoom-frame"
        style={{ position: 'relative', overflow: 'hidden', width: '96px', height: '96px', flex: '0 0 auto' }}
      >
        {url !== null ? (
          <img
            src={url}
            alt={label}
            style={{
              position: 'absolute',
              maxWidth: 'none',
              width: `${String((state.width / cropWidth) * 100)}%`,
              height: `${String((state.height / cropHeight) * 100)}%`,
              left: `${String((-bbox[0] / cropWidth) * 100)}%`,
              top: `${String((-bbox[1] / cropHeight) * 100)}%`
            }}
          />
        ) : (
          <span className={styles.muted}>无预览</span>
        )}
      </span>
      <figcaption className={styles.caption}>{label}</figcaption>
    </figure>
  )
}

export interface FacialExpressionPanelProps {
  document: Live2DDocumentDto
  state: Live2DLayerDocumentState
  results: readonly Live2DFacialExpressionResultDto[]
  candidates: readonly Live2DEditRunDto[]
  busy: boolean
  dirty: boolean
  onPreviewCandidate(candidate: Live2DEditRunDto): void
  onAcceptCandidate(candidateId: string): void
  onRejectCandidate(candidateId: string): void
  onRetryAction(actionKey: string, label: string): void
}

/** 脸部动作逐项结果：状态、原因、前后脸部放大、显隐清单、素材来源与下一步操作。 */
export const FacialExpressionPanel: React.FC<FacialExpressionPanelProps> = ({
  document,
  state,
  results,
  candidates,
  busy,
  dirty,
  onPreviewCandidate,
  onAcceptCandidate,
  onRejectCandidate,
  onRetryAction
}) => {
  if (results.length === 0) return null
  const candidateFor = (item: Live2DFacialExpressionResultDto): Live2DEditRunDto | null => {
    if (item.candidateId !== null) {
      const exact = candidates.find((candidate) => candidate.id === item.candidateId)
      if (exact !== undefined) return exact
    }
    return (
      candidates.find((candidate) => {
        const info = layerStateCandidateInfo(candidate)
        return (
          info?.resultId === item.actionKey &&
          (candidate.status === 'preview_ready' || candidate.status === 'stale')
        )
      }) ?? null
    )
  }
  const candidateLayerNames = new Map<string, string>()
  for (const candidate of candidates) {
    for (const operation of candidate.candidateOperations ?? []) {
      if (operation.type === 'add_layer') candidateLayerNames.set(operation.layer.id, operation.layer.name)
    }
  }
  const layerName = (layerId: string): string =>
    state.items.find((item) => item.id === layerId)?.name ?? candidateLayerNames.get(layerId) ?? layerId
  return (
    <section className={styles.facialPanel} data-testid="facial-expression-panel" aria-label="脸部表情结果">
      <header className={styles.candidateHeader}>
        <h3 className={styles.subTitle}>脸部表情</h3>
      </header>
      {results.map((item) => {
        const candidate = candidateFor(item)
        const status = statusOf(item, candidate)
        const facts = operationFactsOf(candidate)
        const frames = frameAssetsOf(candidate)
        const bbox = faceBboxOf(state, facts)
        const review = candidate === null ? null : layerCandidateReview(candidate, document)
        const stale = candidate?.status === 'stale' || review?.stale === true
        const blockedReason = review?.blocked === true ? review.blockReason : null
        const canAccept =
          candidate !== null &&
          candidate.status === 'preview_ready' &&
          review !== null &&
          !review.blocked &&
          !review.stale
        const showRetry =
          item.retryable &&
          (candidate === null ||
            candidate.status === 'failed' ||
            candidate.status === 'stale' ||
            item.status === 'failed' ||
            item.status === 'unauthorized' ||
            item.status === 'needs_repair')
        const nextStep = nextStepOf(item, candidate, review)
        return (
          <article
            key={item.id}
            className={styles.candidateCard}
            data-testid={`facial-result-${item.actionKey}`}
            data-status={item.status}
          >
            <header className={styles.candidateHeader}>
              <h3 className={styles.subTitle}>{item.label}</h3>
              <Tag tone={status.tone} data-testid={`facial-status-${item.actionKey}`}>
                {status.label}
              </Tag>
              <span className={styles.facialMaterial} data-testid={`facial-material-${item.actionKey}`}>
                素材：{MATERIAL_LABELS[item.materialSource]}
              </span>
            </header>
            {item.reason !== null ? <p className={styles.candidateSummary}>{item.reason}</p> : null}
            {nextStep !== null && nextStep !== item.reason ? (
              <p className={styles.candidateSummary}>{nextStep}</p>
            ) : null}
            {stale ? <InlineNotice tone="warning">改动已过期，请重新生成。</InlineNotice> : null}
            {blockedReason !== null ? (
              <InlineNotice tone="danger">{`${blockedReason}改动未保存。`}</InlineNotice>
            ) : null}
            {facts.hiddenIds.length > 0 || facts.shownIds.length > 0 ? (
              <div className={styles.facialLayerLists} data-testid={`facial-layers-${item.actionKey}`}>
                {facts.hiddenIds.length > 0 ? (
                  <p className={styles.candidateSummary}>
                    隐藏：{facts.hiddenIds.map((layerId) => layerName(layerId)).join('、')}
                  </p>
                ) : null}
                {facts.shownIds.length > 0 ? (
                  <p className={styles.candidateSummary}>
                    显示：{facts.shownIds.map((layerId) => layerName(layerId)).join('、')}
                  </p>
                ) : null}
              </div>
            ) : null}
            {frames !== null && bbox !== null ? (
              <div className={styles.facialZoomGrid} data-testid={`facial-zoom-${item.actionKey}`}>
                <FacialZoomPreview assetId={frames.defaultAssetId} state={state} bbox={bbox} label="默认" />
                <FacialZoomPreview assetId={frames.finalAssetId} state={state} bbox={bbox} label="动作后" />
              </div>
            ) : null}
            <div className={styles.candidateActions}>
              {candidate !== null && candidate.status === 'preview_ready' ? (
                <>
                  <Button
                    size="sm"
                    variant="quiet"
                    disabled={busy}
                    data-testid={`facial-preview-${item.actionKey}`}
                    onClick={() => onPreviewCandidate(candidate)}
                  >
                    预览
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || dirty || !canAccept}
                    data-testid={`facial-accept-${item.actionKey}`}
                    onClick={() => onAcceptCandidate(candidate.id)}
                  >
                    接受
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    disabled={busy}
                    data-testid={`facial-reject-${item.actionKey}`}
                    onClick={() => onRejectCandidate(candidate.id)}
                  >
                    拒绝
                  </Button>
                </>
              ) : null}
              {showRetry ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || dirty}
                  data-testid={`facial-retry-${item.actionKey}`}
                  onClick={() => onRetryAction(item.actionKey, item.label)}
                >
                  重试
                </Button>
              ) : null}
            </div>
          </article>
        )
      })}
    </section>
  )
}
