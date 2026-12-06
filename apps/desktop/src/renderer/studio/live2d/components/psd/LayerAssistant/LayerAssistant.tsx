import React from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  ChatMessage,
  InlineNotice,
  StatusPill,
  Thumbnail,
  useNotification,
  type StatusTone
} from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { uploadAsset } from '@studio/api'
import { useAssetUrl } from '@studio/hooks'
import { Image as ImageIcon, Layers } from 'lucide-react'
import {
  AgentChat,
  AgentModelSelect,
  agentMessageDisplays,
  AGENT_SURFACES,
  MessageActions,
  useAgentSessions
} from '@studio/agent-chat'
import { AgentRunPanel, AssistantChip } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import { startLayerAgentRun } from '../../../api/mutations'
import { listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  formatPixelCount,
  layerCandidateReview,
  maskPngBlob,
  readLayerDocumentState,
  selectionSummary,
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
  if (review.stale) return '改动已过期，请重新生成。'
  if (!review.blocked) return null
  if (review.outOfTargetChanges.length > 0) {
    const detail = review.outOfTargetChanges
      .slice(0, 3)
      .map(
        (change) =>
          `${change.name} 被改了 ${String(changePixelArea(candidate, currentState, change.layerId))} px`
      )
      .join('、')
    return `${String(review.outOfTargetChanges.length)} 个图层越界改动：${detail}。改动未保存。`
  }
  if (review.blockReason !== null) return `${review.blockReason}改动未保存。`
  return '改动未通过校验。'
}

const CandidatePreview: React.FC<CandidatePreviewProps> = ({ assetId, label }) => {
  const { url } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <span className={styles.previewFrame}>
        {url ? <Thumbnail src={url} alt={label} /> : <span className={styles.muted}>无预览</span>}
      </span>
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
  const review = React.useMemo(
    () => layerCandidateReview(candidate, document, currentState),
    [candidate, document, currentState]
  )
  const summary = evidenceSummary(candidate)
  const notice = reviewNotice(candidate, currentState, review)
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
        <h3 className={styles.subTitle}>改动预览</h3>
        <StatusPill
          label={checksPassed ? '校验通过' : '校验未通过'}
          tone={checksPassed ? 'success' : 'danger'}
        />
      </header>
      <p className={styles.candidateSummary}>{summary ?? candidate.intent}</p>
      <div className={styles.comparison}>
        <CandidatePreview assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
        <CandidatePreview assetId={candidate.afterAssetIds[0] ?? null} label="修改后" />
      </div>
      <ul className={styles.checkList} aria-label="改动校验">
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
            aria-label="接受改动"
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
          aria-label="拒绝改动"
          disabled={busy}
          onClick={() => onReject(candidate.id)}
        >
          拒绝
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
  busy,
  onPreviewCandidate,
  onAcceptCandidate,
  onRejectCandidate,
  onActiveCandidateChange,
  onClearSelection
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { notify } = useNotification()
  const [submittedIntent, setSubmittedIntent] = React.useState<string | null>(null)
  const [targetLayerIds, setTargetLayerIds] = React.useState<string[]>([])
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = React.useState<string | null>(null)
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)
  const chat = useAgentSessions({
    surface: AGENT_SURFACES.psd,
    scopeKind: 'live2dDocument',
    scopeId: document.id
  })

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
    try {
      await operation()
    } catch (error) {
      notify({ tone: 'danger', title: 'AI 图层助手启动失败', message: failureText(error) })
    } finally {
      setBusyAction(null)
    }
  }

  const refreshChat = chat.refresh
  const handleRunStatusChange = React.useCallback(
    (status: AgentRunStatus): void => {
      setRunStatus(status)
      if (isTerminalRunStatus(status)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
        void refreshChat()
      }
    },
    [document.id, queryClient, refreshChat]
  )

  const refine = (candidateIntent: string): void => {
    chat.setDraft(candidateIntent)
    intentRef.current?.focus()
  }

  const start = (intentText = chat.draft): void => {
    if (selection === null) return
    const intent = intentText.trim()
    if (intent.length === 0) return
    void runAction('start', async () => {
      const blob = await maskPngBlob(selection)
      const asset = await uploadAsset(new File([blob], 'selection-mask.png', { type: 'image/png' }))
      const started = await startLayerAgentRun(document.id, {
        intent,
        selectionMaskAssetId: asset.id,
        targetLayerIds,
        expectedDocumentRowVersion: document.rowVersion,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      chat.commitSend(started.sessionId)
      setRunId(started.agentRunId)
      setRunStatus('queued')
      setSubmittedIntent(intent)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const startNewSession = (): void => {
    chat.startNewSession()
    setRunId(null)
    setRunStatus(null)
    setSubmittedIntent(null)
  }

  const selectSession = (id: string): void => {
    chat.selectSession(id)
    const activeRunId = chat.sessions.find((session) => session.id === id)?.activeRunId ?? null
    setRunId(activeRunId)
    setRunStatus(null)
    setSubmittedIntent(null)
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
  const startDisabled =
    busy ||
    busyAction !== null ||
    dirty ||
    selection === null ||
    chat.draft.trim().length === 0 ||
    targetLayerIds.length === 0
  const assistantLine =
    selectedCandidate !== null
      ? selection === null
        ? '已生成改动。'
        : '已生成改动，只改了选区内的像素。'
      : selection !== null
        ? `选区带进来了：${targetLayers.map((item) => item.name).join(' / ') || selectionLayer?.name || '—'} 共 ${formatPixelCount(selectionSummaryValue.pixels)} px，其他 ${String(
            Math.max(0, state.items.length - targetLayers.length)
          )} 层未选中。`
        : '在画布上框选区域，或描述修改内容；改动先进入审查，不会直接生效。'

  const chatIntent = selectedCandidate?.intent ?? submittedIntent

  const chips = (
    <>
      {targetLayers.length > 0 ? (
        <AssistantChip
          icon={<Layers size={12} aria-hidden="true" />}
          removeLabel="移除图层上下文"
          onRemove={() => setTargetLayerIds([])}
        >
          图层 {targetLayers.map((item) => item.name).join(' / ')}
        </AssistantChip>
      ) : activeLayer !== null ? (
        <AssistantChip icon={<Layers size={12} aria-hidden="true" />}>图层 {activeLayer.name}</AssistantChip>
      ) : null}
      {selection !== null ? (
        <AssistantChip
          icon={<ImageIcon size={12} aria-hidden="true" />}
          {...(onClearSelection === undefined
            ? {}
            : { onRemove: onClearSelection, removeLabel: '清空选区上下文' })}
        >
          选区 {formatPixelCount(selectionSummaryValue.pixels)} px
        </AssistantChip>
      ) : null}
    </>
  )

  const displays = agentMessageDisplays(chat.messages, { intentKey: 'intent' })
  const composerHint =
    selection === null || selectionLayer === undefined
      ? '先在画布框选区域'
      : dirty
        ? '有未保存修改，提交后可运行'
        : `选区：${selectionLayer.name} · ${formatPixelCount(selectionSummaryValue.pixels)} px`

  return (
    <AgentChat
      title="AI 图层助手"
      sessions={chat.sessions}
      currentSessionId={chat.currentSessionId}
      draft={chat.draft}
      submitDisabled={startDisabled}
      inputLabel="优化意图"
      placeholder="描述修改内容，或框选区域"
      submitLabel="开始 AI 优化"
      onDraftChange={chat.setDraft}
      onNew={startNewSession}
      onSelect={selectSession}
      onSubmit={start}
      onRenameSession={chat.renameSession}
      onDeleteSession={chat.archiveSession}
      onManageModels={() => navigate('/settings/providers')}
      dock={
        candidatesQuery.isError ? (
          <InlineNotice tone="danger">改动读取失败，请稍后重试。</InlineNotice>
        ) : null
      }
      composerReferences={chips}
      composerHint={composerHint}
      modelSelect={() => (
        <AgentModelSelect
          providers={chat.providers}
          value={chat.model}
          disabled={busy || busyAction !== null}
          onValueChange={chat.setModel}
          onManage={() => navigate('/settings/providers')}
        />
      )}
      inputRef={intentRef}
    >
      {displays.map((message, index) => {
        const retryTarget = displays
          .slice(0, index)
          .reverse()
          .find((candidate) => candidate.role === 'user')
        return (
          <ChatMessage
            key={message.id}
            align={message.role === 'user' ? 'end' : 'start'}
            {...(message.role === 'assistant' ? { author: '图层助手' } : {})}
            actions={
              message.role === 'user' ? (
                <MessageActions role="user" text={message.text} onResend={(text) => start(text)} />
              ) : (
                <MessageActions
                  role="assistant"
                  text={message.text}
                  {...(retryTarget === undefined ? {} : { onRetry: () => start(retryTarget.text) })}
                />
              )
            }
          >
            {message.text}
          </ChatMessage>
        )
      })}
      {displays.length === 0 && chatIntent !== null && chatIntent.length > 0 ? (
        <ChatMessage align="end">
          <span data-testid="psd-chat-intent">{chatIntent}</span>
        </ChatMessage>
      ) : null}
      {displays.length === 0 && assistantLine !== null ? (
        <ChatMessage align="start" author="图层助手">
          <span data-testid="layer-assistant-line">{assistantLine}</span>
        </ChatMessage>
      ) : null}
      {candidates.map((candidate) => (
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
      ))}
      {runId !== null ? (
        <AgentRunPanel
          runId={runId}
          title="图层助手运行"
          name="图层助手"
          onRunStatusChange={handleRunStatusChange}
        />
      ) : null}
    </AgentChat>
  )
}
