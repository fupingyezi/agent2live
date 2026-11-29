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
import { acceptEditRun, rejectEditRun, startLayerAgentRun } from '../../../api/mutations'
import { listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import { LAYER_CANDIDATE_STATUS_LABELS } from '../../../views/LayerView/layer-view'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  layerCandidateAcceptBlockReason,
  layerCandidateDiff,
  maskPngBlob,
  readLayerDocumentState,
  type LayerCandidateChangeKind
} from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerAssistantProps {
  document: Live2DDocumentDto
  state: Live2DLayerDocumentState
  activeLayerId: string | null
  selection: PsdSelection | null
  dirty: boolean
  busy: boolean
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
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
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
  onAccept,
  onReject
}) => {
  const candidateState = React.useMemo(
    () => layerCandidateDiff(currentState, readLayerDocumentState(candidate.candidateState)),
    [candidate, currentState]
  )
  const blockReason = layerCandidateAcceptBlockReason(candidate, document)
  const summary = evidenceSummary(candidate)
  const affected =
    candidateState.changes.length === 0
      ? '无'
      : candidateState.changes.map((change) => `${change.name}（${CHANGE_LABELS[change.kind]}）`).join('、')

  return (
    <article
      className={styles.candidateCard}
      data-testid={`layer-candidate-${candidate.id}`}
      data-status={candidate.status}
    >
      <header className={styles.cardHeader} data-testid="edit-run-card">
        <h3 className={styles.subTitle}>图层优化候选</h3>
        <StatusPill
          label={LAYER_CANDIDATE_STATUS_LABELS[candidate.status]}
          tone={STATUS_TONES[candidate.status]}
        />
      </header>
      <p className={styles.intent}>{candidate.intent}</p>
      {summary ? <p className={styles.muted}>{summary}</p> : null}
      <p className={styles.muted}>影响图层：{affected}</p>
      <p className={styles.muted}>变化像素（包围盒估算）：{candidateState.changedPixels}</p>
      <div className={styles.comparison}>
        <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
        <CandidatePreview assetId={candidate.afterAssetIds[0] ?? null} label="修改后" />
      </div>
      {blockReason !== null && candidate.status === 'preview_ready' ? (
        <InlineNotice tone="warning">{blockReason}</InlineNotice>
      ) : null}
      <div className={styles.toolRow}>
        <Button
          size="sm"
          variant="primary"
          disabled={busy || dirty || blockReason !== null}
          onClick={() => onAccept(candidate.id)}
        >
          接受候选
        </Button>
        <Button size="sm" variant="quiet" disabled={busy} onClick={() => onReject(candidate.id)}>
          拒绝候选
        </Button>
      </div>
    </article>
  )
}

export const LayerAssistant: React.FC<LayerAssistantProps> = ({
  document,
  state,
  activeLayerId,
  selection,
  dirty,
  busy
}) => {
  const queryClient = useQueryClient()
  const [intent, setIntent] = React.useState('')
  const [targetLayerIds, setTargetLayerIds] = React.useState<string[]>([])
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)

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
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const accept = (candidateId: string): void => {
    void runAction(`accept:${candidateId}`, async () => {
      await acceptEditRun(document.id, candidateId, document.rowVersion)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.document(document.id) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.operations(document.id) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
      ])
    })
  }

  const reject = (candidateId: string): void => {
    void runAction(`reject:${candidateId}`, async () => {
      await rejectEditRun(document.id, candidateId)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const selectionLayer =
    selection === null ? undefined : state.items.find((item) => item.id === selection.layerId)
  const startDisabled =
    busy ||
    busyAction !== null ||
    dirty ||
    selection === null ||
    intent.trim().length === 0 ||
    targetLayerIds.length === 0
  const candidates = candidatesQuery.data ?? []
  const activeLayer = state.items.find((item) => item.id === activeLayerId) ?? null

  return (
    <section className={styles.card} aria-label="图层 AI 助手">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>图层 AI 助手</h2>
        {activeLayer ? <span className={styles.badge}>{activeLayer.name}</span> : null}
      </header>

      <Field label="优化意图">
        <Textarea
          value={intent}
          rows={3}
          maxLength={4000}
          placeholder="例如：柔化选区边缘并保持锁定图层不变"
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
          选区：{selectionLayer.name} · {selection.width}×{selection.height}
        </p>
      )}
      {dirty ? <InlineNotice tone="warning">先提交本地修改，AI 才能在稳定基底上运行。</InlineNotice> : null}

      <Button size="sm" variant="primary" disabled={startDisabled} onClick={start}>
        开始 AI 优化
      </Button>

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
              onAccept={accept}
              onReject={reject}
            />
          ))
        )}
      </section>
    </section>
  )
}
