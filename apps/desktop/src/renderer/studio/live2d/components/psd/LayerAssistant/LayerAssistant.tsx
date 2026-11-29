import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Field,
  ImageFrame,
  InlineNotice,
  StatusPill,
  Textarea,
  Thumbnail,
  type StatusTone
} from '@agent2live/design-system'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { uploadAsset } from '@studio/api'
import { useAssetUrl } from '@studio/hooks'
import { AgentRunPanel } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import { startLayerAgentRun } from '../../../api/mutations'
import { listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import { LAYER_CANDIDATE_STATUS_LABELS } from '../../../views/LayerView/layer-view'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  formatPixelCount,
  layerCandidateDiff,
  layerCandidateReview,
  layerSelectionIntersectionCount,
  maskPngBlob,
  readLayerDocumentState,
  selectionSummary,
  type LayerCandidateChangeKind,
  type LayerCandidateReview
} from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerAssistantProps {
  document: Live2DDocumentDto
  state: Live2DLayerDocumentState
  activeLayerId: string | null
  selection: PsdSelection | null
  dirty: boolean
  busy: boolean
  onPreviewCandidate(candidate: Live2DEditRunDto): void
  onAcceptCandidate(candidateId: string): void
  onRejectCandidate(candidateId: string): void
  onActiveCandidateChange(candidate: Live2DEditRunDto | null): void
  onClearSelection?(): void
}

interface CandidatePreviewProps {
  assetId: string | null
  label: string
}

interface LayerCandidateCardProps {
  candidate: Live2DEditRunDto
  document: Live2DDocumentDto
  currentState: Live2DLayerDocumentState
  busy: boolean
  dirty: boolean
  selected: boolean
  onPreview(candidate: Live2DEditRunDto): void
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
  onRefine(intent: string): void
}

const STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

const CHANGE_LABELS: Record<LayerCandidateChangeKind, string> = {
  added: '新增',
  removed: '删除',
  modified: '修改'
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

function evidenceSummary(candidate: Live2DEditRunDto): string | null {
  const summary = candidate.evidence.summary
  return typeof summary === 'string' && summary.length > 0 ? summary : null
}

function changePixelArea(
  candidate: Live2DEditRunDto,
  currentState: Live2DLayerDocumentState,
  layerId: string
): number {
  const candidateState = readLayerDocumentState(candidate.candidateState)
  const item =
    candidateState?.items.find((entry) => entry.id === layerId) ??
    currentState.items.find((entry) => entry.id === layerId)
  if (item === undefined) return 0
  return (item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1])
}

/** 阻断说明优先指出越界图层；没有越界时回落到文档级阻塞原因。 */
function reviewNotice(
  candidate: Live2DEditRunDto,
  currentState: Live2DLayerDocumentState,
  review: LayerCandidateReview
): string | null {
  if (review.stale) return '候选已过期，请重新生成候选。'
  if (!review.blocked) return null
  if (review.outOfTargetChanges.length > 0) {
    const detail = review.outOfTargetChanges
      .slice(0, 3)
      .map(
        (change) =>
          `${change.name} 被改了 ${String(changePixelArea(candidate, currentState, change.layerId))} px`
      )
      .join('、')
    return `${String(review.outOfTargetChanges.length)} 个图层越界改动：${detail}。候选已阻断，图层文档没有变化。`
  }
  if (review.blockReason !== null) return `${review.blockReason}候选已阻断，图层文档没有变化。`
  return '候选未通过校验，图层文档没有变化。'
}

const CandidatePreview: React.FC<CandidatePreviewProps> = ({ assetId, label }) => {
  const { url } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <ImageFrame className={styles.previewFrame}>
        {url ? <Thumbnail src={url} alt={label} /> : <span className={styles.muted}>无预览</span>}
      </ImageFrame>
      <figcaption className={styles.caption}>{label}</figcaption>
    </figure>
  )
}

const LayerCandidateCard: React.FC<LayerCandidateCardProps> = ({
  candidate,
  document,
  currentState,
  busy,
  dirty,
  selected,
  onPreview,
  onAccept,
  onReject,
  onRefine
}) => {
  const diff = React.useMemo(
    () => layerCandidateDiff(currentState, readLayerDocumentState(candidate.candidateState)),
    [candidate, currentState]
  )
  const review = React.useMemo(
    () => layerCandidateReview(candidate, document, currentState),
    [candidate, document, currentState]
  )
  const summary = evidenceSummary(candidate)
  const notice = reviewNotice(candidate, currentState, review)
  const affected =
    diff.changes.length === 0
      ? '无'
      : diff.changes.map((change) => `${change.name}（${CHANGE_LABELS[change.kind]}）`).join('、')
  const checksPassed = review.checks.every((check) => check.passed)
  const acceptsDirectly = !review.stale && !review.blocked && candidate.status === 'preview_ready'
  const acceptDisabled = busy || dirty || !acceptsDirectly

  return (
    <article
      className={styles.candidateCard}
      data-testid={`layer-candidate-${candidate.id}`}
      data-status={candidate.status}
      data-selected={selected ? 'true' : 'false'}
    >
      <header className={styles.cardHeader} data-testid="edit-run-card">
        <h3 className={styles.subTitle}>修改候选</h3>
        <StatusPill
          label={checksPassed ? '校验通过' : '校验未通过'}
          tone={checksPassed ? 'success' : 'danger'}
        />
      </header>
      <p className={styles.intent}>{candidate.intent}</p>
      {summary ? <p className={styles.muted}>{summary}</p> : null}
      <p className={styles.muted}>影响图层：{affected}</p>
      <p className={styles.muted}>变化像素（包围盒估算）：{diff.changedPixels}</p>
      <div className={styles.comparison}>
        <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
        <CandidatePreview assetId={candidate.afterAssetIds[0] ?? null} label="修改后" />
      </div>
      <ul className={styles.checkList} aria-label="候选校验">
        {review.checks.map((check) => (
          <li
            key={check.id}
            className={styles.checkItem}
            data-testid={`layer-candidate-check-${check.id}`}
            data-passed={check.passed ? 'true' : 'false'}
          >
            <span className={styles.checkMark} aria-hidden="true">
              {check.passed ? '✓' : '✗'}
            </span>
            <span>{check.label}</span>
            <span className={styles.checkResult}>{check.passed ? '通过' : '未通过'}</span>
          </li>
        ))}
      </ul>
      {notice !== null ? (
        <InlineNotice tone={review.stale ? 'warning' : 'danger'}>{notice}</InlineNotice>
      ) : null}
      <div className={styles.candidateActions}>
        {acceptsDirectly ? (
          <Button size="sm" variant="quiet" disabled={busy} onClick={() => onPreview(candidate)}>
            预览
          </Button>
        ) : null}
        {acceptsDirectly ? (
          <Button
            size="sm"
            variant="primary"
            aria-label="接受候选"
            disabled={acceptDisabled}
            onClick={() => onAccept(candidate.id)}
          >
            接受
          </Button>
        ) : null}
        <Button size="sm" variant="quiet" disabled={busy} onClick={() => onRefine(candidate.intent)}>
          {acceptsDirectly ? '微调' : '继续微调'}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-label="拒绝候选"
          disabled={busy}
          onClick={() => onReject(candidate.id)}
        >
          拒绝
        </Button>
      </div>
      <p className={styles.candidateStatusLine}>
        {LAYER_CANDIDATE_STATUS_LABELS[candidate.status]}
        {selected ? ' · 当前候选' : ''}
      </p>
    </article>
  )
}

export const LayerAssistant: React.FC<LayerAssistantProps> = ({
  document,
  state,
  activeLayerId,
  selection,
  dirty,
  busy,
  onPreviewCandidate,
  onAcceptCandidate,
  onRejectCandidate,
  onActiveCandidateChange,
  onClearSelection
}) => {
  const queryClient = useQueryClient()
  const [intent, setIntent] = React.useState('')
  const [submittedIntent, setSubmittedIntent] = React.useState<string | null>(null)
  const [targetLayerIds, setTargetLayerIds] = React.useState<string[]>([])
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = React.useState<string | null>(null)
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.layerAgentRuns(document.id),
    queryFn: ({ signal }) => listLayerAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })

  React.useEffect(() => {
    setTargetLayerIds((current) =>
      current.filter((layerId) => state.items.some((item) => item.id === layerId && !item.locked))
    )
  }, [state.items])

  React.useEffect(() => {
    if (selection === null) return
    const target = state.items.find((item) => item.id === selection.layerId)
    setTargetLayerIds(target !== undefined && !target.locked ? [selection.layerId] : [])
    // 只在选区图层变化时重置目标；后续锁定状态由上面的过滤接住。
  }, [selection?.layerId])

  const candidates = candidatesQuery.data ?? []
  const selectedCandidate =
    candidates.find((candidate) => candidate.id === selectedCandidateId) ?? candidates[0] ?? null

  React.useEffect(() => {
    onActiveCandidateChange(selectedCandidate)
  }, [onActiveCandidateChange, selectedCandidate])

  React.useEffect(() => {
    setSelectedCandidateId((current) =>
      current !== null && candidates.some((candidate) => candidate.id === current)
        ? current
        : (candidates[0]?.id ?? null)
    )
  }, [candidates])

  const runAction = async (action: string, operation: () => Promise<void>): Promise<void> => {
    setBusyAction(action)
    setActionError(null)
    try {
      await operation()
    } catch (error) {
      setActionError(failureText(error))
    } finally {
      setBusyAction(null)
    }
  }

  const handleRunStatusChange = React.useCallback(
    (status: AgentRunStatus): void => {
      setRunStatus(status)
      if (isTerminalRunStatus(status)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
      }
    },
    [document.id, queryClient]
  )

  const refine = (candidateIntent: string): void => {
    setIntent(candidateIntent)
    intentRef.current?.focus()
  }

  const start = (): void => {
    if (selection === null) return
    void runAction('start', async () => {
      const blob = await maskPngBlob(selection)
      const asset = await uploadAsset(new File([blob], 'selection-mask.png', { type: 'image/png' }))
      const started = await startLayerAgentRun(document.id, {
        intent: intent.trim(),
        selectionMaskAssetId: asset.id,
        targetLayerIds,
        expectedDocumentRowVersion: document.rowVersion
      })
      setRunId(started.agentRunId)
      setRunStatus('queued')
      setSubmittedIntent(intent.trim())
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const preview = (candidate: Live2DEditRunDto): void => {
    setSelectedCandidateId(candidate.id)
    onPreviewCandidate(candidate)
  }

  const selectionSummaryValue = selectionSummary(selection)
  const selectionLayer =
    selection === null ? undefined : state.items.find((item) => item.id === selection.layerId)
  const activeLayer = state.items.find((item) => item.id === activeLayerId) ?? null
  const targetLayers = targetLayerIds
    .map((layerId) => state.items.find((item) => item.id === layerId))
    .filter((item): item is Live2DLayerDocumentState['items'][number] => item !== undefined)
  const intersectionCount = layerSelectionIntersectionCount(state, selection)
  const contextCount =
    (targetLayers.length > 0 || activeLayer !== null ? 1 : 0) + (selection === null ? 0 : 2)
  const startDisabled =
    busy ||
    busyAction !== null ||
    dirty ||
    selection === null ||
    intent.trim().length === 0 ||
    targetLayerIds.length === 0
  const assistantLine =
    selectedCandidate !== null
      ? selection === null
        ? '生成了一版候选。'
        : '生成了一版候选，只动了选区内的像素。'
      : selection !== null
        ? `选区带进来了：${targetLayers.map((item) => item.name).join(' / ') || selectionLayer?.name || '—'} 共 ${formatPixelCount(selectionSummaryValue.pixels)} px，其他 ${String(
            Math.max(0, state.items.length - targetLayers.length)
          )} 层未选中。`
        : null

  return (
    <section className={styles.card} aria-label="AI 图层助手">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>AI 图层助手</h2>
        <span className={styles.badge}>上下文 {contextCount} 项</span>
      </header>

      {submittedIntent !== null ? <p className={styles.chatBubble}>{submittedIntent}</p> : null}
      {assistantLine !== null ? (
        <p className={styles.assistantLine} data-testid="layer-assistant-line">
          {assistantLine}
        </p>
      ) : null}

      <Field label="优化意图">
        <Textarea
          ref={intentRef}
          value={intent}
          rows={3}
          maxLength={4000}
          placeholder="说明要改哪里，或者直接圈一块"
          onValueChange={setIntent}
        />
      </Field>

      <fieldset className={styles.targets}>
        <legend className={styles.targetsLegend}>目标图层</legend>
        {state.items.map((item) => (
          <label key={item.id} className={styles.checkboxRow}>
            <input
              type="checkbox"
              aria-label={`目标图层 ${item.name}`}
              checked={targetLayerIds.includes(item.id)}
              disabled={busy || busyAction !== null || item.locked}
              onChange={(event) =>
                setTargetLayerIds((current) =>
                  event.target.checked
                    ? [...new Set([...current, item.id])]
                    : current.filter((layerId) => layerId !== item.id)
                )
              }
            />
            {item.name}
            {item.locked ? '（锁定）' : ''}
          </label>
        ))}
      </fieldset>

      {selection === null || selectionLayer === undefined ? (
        <InlineNotice tone="warning">先在画布上建立选区，再启动图层助手。</InlineNotice>
      ) : (
        <p className={styles.muted}>
          选区：{selectionLayer.name} · {selection.width}×{selection.height} ·{' '}
          {formatPixelCount(selectionSummaryValue.pixels)} px
        </p>
      )}
      {dirty ? <InlineNotice tone="warning">先提交本地修改，AI 才能在稳定基底上运行。</InlineNotice> : null}

      <div className={styles.sendRow}>
        <span className={styles.muted}>发送后进入同一运行队列。</span>
        <Button
          size="icon"
          variant="primary"
          aria-label="开始 AI 优化"
          disabled={startDisabled}
          onClick={start}
        >
          ↑
        </Button>
      </div>

      {actionError ? (
        <p className={styles.error} role="alert">
          {actionError}
        </p>
      ) : null}

      {runId !== null ? (
        <AgentRunPanel runId={runId} title="图层 AI 运行" onRunStatusChange={handleRunStatusChange} />
      ) : null}

      <section aria-label="图层优化候选">
        <header className={styles.cardHeader}>
          <h3 className={styles.subTitle}>候选审查</h3>
          <span className={styles.muted}>{candidates.length} 项</span>
        </header>
        {candidatesQuery.isError ? (
          <InlineNotice tone="danger">候选读取失败，请稍后重试。</InlineNotice>
        ) : null}
        {candidates.length === 0 ? (
          <p className={styles.muted}>还没有候选；启动一次图层助手后在这里审查。</p>
        ) : (
          candidates.map((candidate) => (
            <LayerCandidateCard
              key={candidate.id}
              candidate={candidate}
              document={document}
              currentState={state}
              busy={busy || busyAction !== null}
              dirty={dirty}
              selected={selectedCandidate?.id === candidate.id}
              onPreview={preview}
              onAccept={onAcceptCandidate}
              onReject={onRejectCandidate}
              onRefine={refine}
            />
          ))
        )}
      </section>

      <div className={styles.contextChips} aria-label="助手上下文">
        {targetLayers.length > 0 ? (
          <span className={styles.contextChip}>
            图层 {targetLayers.map((item) => item.name).join(' / ')}
            <button
              type="button"
              className={styles.contextChipRemove}
              aria-label="移除图层上下文"
              onClick={() => setTargetLayerIds([])}
            >
              ×
            </button>
          </span>
        ) : activeLayer !== null ? (
          <span className={styles.contextChip}>图层 {activeLayer.name}</span>
        ) : null}
        {selection !== null ? (
          <span className={styles.contextChip}>
            选区 {formatPixelCount(selectionSummaryValue.pixels)} px
            {onClearSelection !== undefined ? (
              <button
                type="button"
                className={styles.contextChipRemove}
                aria-label="清空选区上下文"
                onClick={onClearSelection}
              >
                ×
              </button>
            ) : null}
          </span>
        ) : null}
        {selection !== null ? <span className={styles.contextChip}>相交 {intersectionCount} 层</span> : null}
      </div>
    </section>
  )
}
