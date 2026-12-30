import React from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ChatMessage, Banner, useNotification } from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { interruptAgentRun, queryKeys, steerAgentRun, uploadAsset } from '@studio/api'
import { failureText } from '@studio/components'
import { Image as ImageIcon, Layers, Scissors } from 'lucide-react'
import {
  AgentChat,
  AgentModelSelect,
  agentMessageAuthorProps,
  projectAgentMessages,
  showAgentGreeting,
  MessageActions,
  placeRunCandidates,
  useAgentSessions
} from '@renderer/shared'
import type { AgentMessageDisplay } from '@renderer/shared'
import { AGENT_ENTRYPOINTS } from '../../../agent-entrypoints'
import { AgentRunPanel, AssistantChip, useAssistantRun } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import { startLayerAgentRun, startLayerStateRun } from '../../../api/mutations'
import { listFacialExpressionResults, listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DFacialExpressionResultDto } from '../../../api/types'
import type { PsdSelection } from '../../../views/PsdView/psd-store'
import {
  cutPathRequestOf,
  formatPixelCount,
  isLayerStateCandidate,
  layerCandidateReview,
  layerStateCandidateInfo,
  maskPngBlob,
  selectionSummary,
  type LayerCandidateReview,
  type PsdCutPathDraft
} from '../../../views/PsdView/psd-view'
import { FacialExpressionPanel, FacialPartsEditor } from '../FacialExpressionsPanel'
import {
  candidateEvidenceSummary,
  candidatePreviewTitle,
  LayerCandidatePreviewModal
} from './LayerCandidatePreviewModal'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerAssistantProps {
  document: Live2DDocumentDto
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  selection: PsdSelection | null
  cutPath: PsdCutPathDraft | null
  dirty: boolean
  busy: boolean
  onAcceptCandidate(candidateId: string): void
  onRejectCandidate(candidateId: string): void
  onActiveCandidateChange(candidate: Live2DEditRunDto | null): void
  onClearSelection?(): void
  onRemoveLayerSelection?(layerId: string): void
  onClearCutPath?(): void
  onPreviewLayers?(layerIds: readonly string[] | null): void
}

interface LayerCandidateCardProps {
  candidate: Live2DEditRunDto
  document: Live2DDocumentDto
  busy: boolean
  dirty: boolean
  selected: boolean
  onPreview(candidate: Live2DEditRunDto): void
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
}

/** 已处理或失败的候选不再占用对话流。 */
function isSettledCandidate(candidate: Live2DEditRunDto): boolean {
  return candidate.status === 'accepted' || candidate.status === 'rejected' || candidate.status === 'failed'
}

/** 仅保留影响接受的状态提示；内部质量校验与越界细节不进入候选卡。 */
function reviewNotice(review: LayerCandidateReview): string | null {
  if (review.stale) return '改动已过期，请重新生成。'
  if (!review.blocked || review.blockReason === null) return null
  return `${review.blockReason}改动未保存。`
}

interface CandidateActionsProps {
  candidate: Live2DEditRunDto
  busy: boolean
  acceptsDirectly: boolean
  acceptDisabled: boolean
  onPreview(candidate: Live2DEditRunDto): void
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
}

const CandidateActions: React.FC<CandidateActionsProps> = ({
  candidate,
  busy,
  acceptsDirectly,
  acceptDisabled,
  onPreview,
  onAccept,
  onReject
}) => {
  if (candidate.status === 'failed') return null
  return (
    <div className={styles.candidateActions}>
      <Button size="sm" variant="quiet" disabled={busy} onClick={() => onPreview(candidate)}>
        预览
      </Button>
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
  )
}

interface LayerCandidateCardsInput {
  items: readonly Live2DEditRunDto[] | undefined
  document: Live2DDocumentDto
  busy: boolean
  dirty: boolean
  selectedCandidateId: string | null
  onPreview(candidate: Live2DEditRunDto): void
  onAccept(candidateId: string): void
  onReject(candidateId: string): void
}

function layerCandidateCards(input: LayerCandidateCardsInput): React.ReactNode {
  if (input.items === undefined || input.items.length === 0) return undefined
  return (
    <>
      {input.items.map((candidate) => (
        <LayerCandidateCard
          key={candidate.id}
          candidate={candidate}
          document={input.document}
          busy={input.busy}
          dirty={input.dirty}
          selected={input.selectedCandidateId === candidate.id}
          onPreview={input.onPreview}
          onAccept={input.onAccept}
          onReject={input.onReject}
        />
      ))}
    </>
  )
}

function candidateRunId(candidate: Live2DEditRunDto): string {
  return candidate.agentRunId
}

const LayerCandidateCard: React.FC<LayerCandidateCardProps> = ({
  candidate,
  document,
  busy,
  dirty,
  selected,
  onPreview,
  onAccept,
  onReject
}) => {
  const review = React.useMemo(() => layerCandidateReview(candidate, document), [candidate, document])
  const stateCandidate = React.useMemo(() => layerStateCandidateInfo(candidate), [candidate])
  const failureReason =
    candidate.status === 'failed'
      ? (stateCandidate?.failureReason ??
        (typeof candidate.evidence['failureReason'] === 'string'
          ? candidate.evidence['failureReason']
          : null))
      : null
  const summary = failureReason ?? candidateEvidenceSummary(candidate)
  const notice = failureReason !== null ? '该状态生成失败，可重新发起。' : reviewNotice(review)
  const acceptsDirectly = !review.stale && !review.blocked && candidate.status === 'preview_ready'
  const acceptDisabled = busy || dirty || !acceptsDirectly

  return (
    <article
      className={styles.candidateCard}
      data-testid={`layer-candidate-${candidate.id}`}
      data-status={candidate.status}
      data-selected={selected ? 'true' : 'false'}
      data-proposal={
        isLayerStateCandidate(candidate) || candidate.candidateOperations !== null
          ? 'layer-state'
          : 'layer-agent'
      }
    >
      <header className={styles.candidateHeader} data-testid="edit-run-card">
        <h3 className={styles.subTitle}>{candidatePreviewTitle(candidate)}</h3>
      </header>
      <p className={styles.candidateSummary}>{summary ?? candidate.intent}</p>
      {notice !== null ? (
        <Banner tone={review.stale || failureReason !== null ? 'warning' : 'danger'}>{notice}</Banner>
      ) : null}
      <CandidateActions
        candidate={candidate}
        busy={busy}
        acceptsDirectly={acceptsDirectly}
        acceptDisabled={acceptDisabled}
        onPreview={onPreview}
        onAccept={onAccept}
        onReject={onReject}
      />
    </article>
  )
}

interface LayerAssistantChipsProps {
  state: Live2DLayerDocumentState
  targetLayers: readonly Live2DLayerDocumentState['items'][number][]
  cutPath: PsdCutPathDraft | null
  selection: PsdSelection | null
  selectionPixels: number
  onRemoveLayerSelection?(layerId: string): void
  onClearCutPath?(): void
  onClearSelection?(): void
}

const LayerAssistantChips: React.FC<LayerAssistantChipsProps> = ({
  state,
  targetLayers,
  cutPath,
  selection,
  selectionPixels,
  onRemoveLayerSelection,
  onClearCutPath,
  onClearSelection
}) => (
  <>
    {targetLayers.map((item) => (
      <AssistantChip
        key={item.id}
        icon={<Layers size={12} aria-hidden="true" />}
        {...(onRemoveLayerSelection === undefined
          ? {}
          : {
              removeLabel: `取消选择图层 ${item.name}`,
              onRemove: () => onRemoveLayerSelection(item.id)
            })}
      >
        图层 {item.name}
      </AssistantChip>
    ))}
    {cutPath !== null ? (
      <AssistantChip
        icon={<Scissors size={12} aria-hidden="true" />}
        {...(onClearCutPath === undefined ? {} : { onRemove: onClearCutPath, removeLabel: '清除切分线' })}
      >
        切分线 ·{' '}
        {state.items.find((item) => item.id === cutPath.targetLayerId)?.name ?? cutPath.targetLayerId}
        {cutPath.frontPoint === null ? ' · 待选前片' : ' · 前片已选'}
      </AssistantChip>
    ) : null}
    {selection !== null ? (
      <AssistantChip
        icon={<ImageIcon size={12} aria-hidden="true" />}
        {...(onClearSelection === undefined
          ? {}
          : { onRemove: onClearSelection, removeLabel: '清空选区上下文' })}
      >
        选区 {formatPixelCount(selectionPixels)} px
      </AssistantChip>
    ) : null}
  </>
)

interface AssistantLineInput {
  selected: boolean
  cutPathPending: boolean
  cutPathTargetMissing: boolean
  selectionPixels: number | null
  targetLayerCount: number
}

function assistantLineOf(input: AssistantLineInput): string {
  if (input.selected) return '改动已就绪，可进入审查。'
  if (input.cutPathPending) return '在画布上点击前片一侧。'
  if (input.cutPathTargetMissing) return '切分线目标图层未选中。'
  if (input.selectionPixels !== null) {
    return `当前选区共 ${formatPixelCount(input.selectionPixels)} px，描述调整需求。`
  }
  if (input.targetLayerCount > 0) return '已选择图层，描述调整需求。'
  return '描述需要修改的内容。'
}

function cutPathFlagsOf(
  cutPath: PsdCutPathDraft | null,
  targetLayerIds: readonly string[]
): { pending: boolean; targetMissing: boolean } {
  if (cutPath === null) return { pending: false, targetMissing: false }
  return {
    pending: cutPath.frontPoint === null,
    targetMissing: !targetLayerIds.includes(cutPath.targetLayerId)
  }
}

/** 子任务结算提示只读展示，不提供复制、重发与重试操作。 */
function layerMessageActions(
  message: AgentMessageDisplay,
  retryTarget: AgentMessageDisplay | undefined,
  start: (intent: string) => void
): React.ReactNode {
  if (message.role === 'system') return null
  if (message.role === 'user') {
    return <MessageActions role="user" text={message.text} onResend={start} />
  }
  return (
    <MessageActions
      role="assistant"
      text={message.text}
      {...(retryTarget === undefined ? {} : { onRetry: () => start(retryTarget.text) })}
    />
  )
}

function useFacialResults(document: Live2DDocumentDto, runStatus: AgentRunStatus | null) {
  return useQuery({
    queryKey: live2dKeys.facialExpressionResults(document.id),
    queryFn: ({ signal }) => listFacialExpressionResults(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })
}

/** 候选读取失败只通过全局通知提示一次，不在对话底栏插入会改变高度的提示条。 */
function useCandidatesErrorNotice(isError: boolean): void {
  const { notify } = useNotification()
  const reportedRef = React.useRef(false)

  React.useEffect(() => {
    if (!isError) {
      reportedRef.current = false
      return
    }
    if (reportedRef.current) return
    reportedRef.current = true
    notify({ tone: 'danger', title: '改动读取失败', message: '请稍后重试。' })
  }, [isError, notify])
}

export const LayerAssistant: React.FC<LayerAssistantProps> = ({
  document,
  state,
  selectedLayerIds,
  selection,
  cutPath,
  dirty,
  busy,
  onAcceptCandidate,
  onRejectCandidate,
  onActiveCandidateChange,
  onClearSelection,
  onRemoveLayerSelection,
  onClearCutPath,
  onPreviewLayers
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { notify } = useNotification()
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [selectedCandidateId, setSelectedCandidateId] = React.useState<string | null>(null)
  const [previewCandidate, setPreviewCandidate] = React.useState<Live2DEditRunDto | null>(null)
  const [previewOpen, setPreviewOpen] = React.useState(false)
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)
  const chat = useAgentSessions({
    entrypoint: AGENT_ENTRYPOINTS.psd,
    scopeKind: 'live2dDocument',
    scopeId: document.id
  })
  const { submittedIntent, runId, runStatus, setRunStatus, startNewSession, selectSession, commitRun } =
    useAssistantRun(chat, onClearCutPath)

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.layerAgentRuns(document.id),
    queryFn: ({ signal }) => listLayerAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })
  useCandidatesErrorNotice(candidatesQuery.isError)

  const allCandidates = candidatesQuery.data ?? []
  const facialResultsQuery = useFacialResults(document, runStatus)
  const sessionRunIds = React.useMemo(
    () => new Set((chat.currentSession?.runs ?? []).map((run) => run.id)),
    [chat.currentSession]
  )
  // 结果卡只属于产生它的当前会话；切换会话或已处理的候选不再占用对话流。
  const candidates = React.useMemo(
    () =>
      allCandidates.filter(
        (candidate) => sessionRunIds.has(candidate.agentRunId) && !isSettledCandidate(candidate)
      ),
    [allCandidates, sessionRunIds]
  )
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

  const runAction = async (action: string, operation: () => Promise<void>): Promise<boolean> => {
    setBusyAction(action)
    try {
      await operation()
      return true
    } catch (error) {
      notify({ tone: 'danger', title: 'AI 图层助手启动失败', message: failureText(error) })
      return false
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
        void queryClient.invalidateQueries({
          queryKey: live2dKeys.facialExpressionResults(document.id)
        })
        void refreshChat()
      }
    },
    [document.id, queryClient, refreshChat]
  )

  const start = (intentText = chat.draft): void => {
    const intent = intentText.trim()
    if (intent.length === 0) return
    if (cutPathPending || cutPathTargetMissing) return
    const readyCutPath = cutPath === null ? null : cutPathRequestOf(cutPath)
    void runAction('start', async () => {
      const maskAssetId =
        selection === null
          ? null
          : (
              await uploadAsset(
                new File([await maskPngBlob(selection)], 'selection-mask.png', { type: 'image/png' })
              )
            ).id
      const started = await startLayerAgentRun(document.id, {
        intent,
        selectionMaskAssetId: maskAssetId,
        ...(readyCutPath === null ? {} : { cutPath: readyCutPath }),
        targetLayerIds,
        expectedDocumentRowVersion: document.rowVersion,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      commitRun(started, intent)
      onClearCutPath?.()
      await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) })
    })
  }

  const startState = (options: { intent?: string; actions?: string[]; onlyActions?: boolean } = {}): void => {
    const intent = options.intent ?? '生成脸部表情'
    void runAction('start-state', async () => {
      const started = await startLayerStateRun(document.id, {
        intent,
        mode: 'facial_expressions',
        ...(options.actions === undefined ? {} : { actions: options.actions }),
        ...(options.onlyActions === true ? { onlyActions: true } : {}),
        expectedDocumentRowVersion: document.rowVersion,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      commitRun(started, intent)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(document.id) }),
        queryClient.invalidateQueries({
          queryKey: live2dKeys.facialExpressionResults(document.id)
        })
      ])
    })
  }

  const submitSteer = async (text = chat.draft): Promise<boolean> => {
    const trimmed = text.trim()
    if (runId === null || trimmed.length === 0) return false
    return runAction('steer', async () => {
      await steerAgentRun(runId, { text: trimmed })
      chat.setDraft('')
    })
  }

  const stopRun = (): void => {
    if (runId === null) return
    void runAction('interrupt', async () => {
      await interruptAgentRun(runId)
      await queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
    })
  }

  const preview = (candidate: Live2DEditRunDto): void => {
    setSelectedCandidateId(candidate.id)
    setPreviewCandidate(candidate)
    setPreviewOpen(true)
  }

  const retryFacialAction = (actionKey: string, label: string): void => {
    startState({ intent: `重试${label}`, actions: [actionKey], onlyActions: true })
  }

  const selectionSummaryValue = selectionSummary(selection)
  const targetLayerIds = selectedLayerIds.filter((layerId) =>
    state.items.some((item) => item.id === layerId && !item.locked)
  )
  const targetLayers = targetLayerIds
    .map((layerId) => state.items.find((item) => item.id === layerId))
    .filter((item): item is Live2DLayerDocumentState['items'][number] => item !== undefined)
  const { pending: cutPathPending, targetMissing: cutPathTargetMissing } = cutPathFlagsOf(
    cutPath,
    targetLayerIds
  )
  const startDisabled =
    busy ||
    busyAction !== null ||
    dirty ||
    chat.draft.trim().length === 0 ||
    cutPathPending ||
    cutPathTargetMissing
  const assistantLine = assistantLineOf({
    selected: selectedCandidate !== null,
    cutPathPending,
    cutPathTargetMissing,
    selectionPixels: selection === null ? null : selectionSummaryValue.pixels,
    targetLayerCount: targetLayers.length
  })

  const chatIntent = selectedCandidate?.intent ?? submittedIntent

  const runActive = runId !== null && (runStatus === null || !isTerminalRunStatus(runStatus))
  const stateActionDisabled = busy || busyAction !== null || dirty || runActive
  const projection = projectAgentMessages(chat.messages, {
    intentKey: 'intent',
    fallbackIntent: chatIntent,
    answerRunId: runId
  })
  const displays = projection.displays
  const runAnswer = projection.answer
  const answerRetryTarget = displays.filter((display) => display.role === 'user').at(-1)
  const answerActions =
    runAnswer === null ? undefined : (
      <MessageActions
        role="assistant"
        text={runAnswer}
        {...(answerRetryTarget === undefined ? {} : { onRetry: () => start(answerRetryTarget.text) })}
      />
    )
  const placement = React.useMemo(
    () => placeRunCandidates(chat.messages, displays, candidates, runId, candidateRunId),
    [chat.messages, displays, candidates, runId]
  )
  const facialResults = (facialResultsQuery.data ?? []).filter(
    (item) =>
      chat.currentSessionId !== null && (sessionRunIds.has(item.agentRunId) || item.agentRunId === runId)
  )
  const facialPlacement = placeRunCandidates(
    chat.messages,
    displays,
    facialResults,
    runId,
    (item) => item.agentRunId
  )
  const editorRunId = facialPlacement.currentRun[0]?.agentRunId ?? facialResults[0]?.agentRunId
  const facialPanel = (items: readonly Live2DFacialExpressionResultDto[] | undefined): React.ReactNode => {
    if (!items?.length) return undefined
    const results = [...items].sort((left, right) => left.order - right.order)
    return (
      <div className={styles.facialPanels}>
        <FacialExpressionPanel
          document={document}
          state={state}
          results={results}
          candidates={allCandidates.filter((candidate) => candidate.agentRunId === results[0]?.agentRunId)}
          busy={busy || busyAction !== null}
          dirty={dirty}
          onPreviewCandidate={preview}
          onAcceptCandidate={onAcceptCandidate}
          onRejectCandidate={onRejectCandidate}
          onRetryAction={retryFacialAction}
        />
        {results[0]?.agentRunId === editorRunId && (
          <FacialPartsEditor
            documentId={document.id}
            state={state}
            busy={busy || busyAction !== null}
            {...(onPreviewLayers === undefined ? {} : { onPreviewLayers })}
          />
        )}
      </div>
    )
  }
  const cards = (items: readonly Live2DEditRunDto[] | undefined): React.ReactNode =>
    layerCandidateCards({
      items,
      document,
      busy: busy || busyAction !== null,
      dirty,
      selectedCandidateId: selectedCandidate?.id ?? null,
      onPreview: preview,
      onAccept: onAcceptCandidate,
      onReject: onRejectCandidate
    })
  const replyContent = (
    edits: readonly Live2DEditRunDto[] | undefined,
    results: readonly Live2DFacialExpressionResultDto[] | undefined
  ): React.ReactNode =>
    results?.length ? (
      <>
        {facialPanel(results)}
        {cards(edits)}
      </>
    ) : (
      cards(edits)
    )
  return (
    <>
      <AgentChat
        title="AI 图层助手"
        className={styles.assistantPanel ?? ''}
        sessions={chat.sessions}
        currentSessionId={chat.currentSessionId}
        draft={chat.draft}
        submitDisabled={startDisabled}
        inputLabel="优化意图"
        placeholder="描述修改内容"
        submitLabel={runActive ? '发送引导' : '开始 AI 优化'}
        onDraftChange={chat.setDraft}
        onNew={startNewSession}
        onSelect={selectSession}
        onSubmit={() => {
          if (runActive) void submitSteer()
          else start()
        }}
        onRenameSession={chat.renameSession}
        onDeleteSession={chat.archiveSession}
        onManageModels={() => navigate('/agents?tab=models')}
        steer={{
          enabled: runActive,
          busy: busyAction !== null,
          onSend: submitSteer,
          onStop: stopRun
        }}
        composerReferences={
          <>
            <Button
              size="sm"
              variant="secondary"
              data-testid="layer-state-action"
              disabled={stateActionDisabled}
              onClick={() => startState()}
            >
              一键生成脸部表情
            </Button>
            <LayerAssistantChips
              state={state}
              targetLayers={targetLayers}
              cutPath={cutPath}
              selection={selection}
              selectionPixels={selectionSummaryValue.pixels}
              {...(onRemoveLayerSelection === undefined ? {} : { onRemoveLayerSelection })}
              {...(onClearCutPath === undefined ? {} : { onClearCutPath })}
              {...(onClearSelection === undefined ? {} : { onClearSelection })}
            />
          </>
        }
        {...(cutPathPending ? { composerHint: '点击画布选择前片一侧' } : {})}
        modelSelect={() => (
          <AgentModelSelect
            providers={chat.providers}
            value={chat.model}
            disabled={busy || busyAction !== null}
            onValueChange={chat.setModel}
            onManage={() => navigate('/agents?tab=models')}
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
              key={message.renderKey ?? message.id}
              align={message.role === 'user' ? 'end' : 'start'}
              {...agentMessageAuthorProps(message.role, '图层助手')}
              after={replyContent(
                placement.byMessageId.get(message.id),
                facialPlacement.byMessageId.get(message.id)
              )}
              actions={layerMessageActions(message, retryTarget, start)}
            >
              {message.text}
            </ChatMessage>
          )
        })}
        {showAgentGreeting(chat, displays, runId !== null) && assistantLine !== null ? (
          <ChatMessage align="start" author="图层助手">
            <span data-testid="layer-assistant-line">{assistantLine}</span>
          </ChatMessage>
        ) : null}
        {Array.from(new Set(facialPlacement.unplaced.map((item) => item.agentRunId)), (id) => (
          <React.Fragment key={id}>
            {facialPanel(facialPlacement.unplaced.filter((item) => item.agentRunId === id))}
          </React.Fragment>
        ))}
        {runId !== null && (chat.currentSession !== undefined || submittedIntent !== null) ? (
          <AgentRunPanel
            runId={runId}
            title="图层助手运行"
            name="图层助手"
            answer={runAnswer}
            answerContent={replyContent(placement.currentRun, facialPlacement.currentRun)}
            {...(answerActions === undefined ? {} : { answerActions })}
            onRunStatusChange={handleRunStatusChange}
          />
        ) : null}
        {cards(placement.unplaced)}
      </AgentChat>
      <LayerCandidatePreviewModal
        open={previewOpen}
        candidate={previewCandidate}
        currentState={state}
        onClose={() => setPreviewOpen(false)}
      />
    </>
  )
}
