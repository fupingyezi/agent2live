import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  ChatMessage,
  InlineNotice,
  StatusPill,
  useNotification,
  type StatusTone
} from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import { Box, Boxes, Play } from 'lucide-react'
import { interruptAgentRun, queryKeys, steerAgentRun } from '@studio/api'
import { failureText } from '@studio/components'
import {
  AgentChat,
  AgentModelSelect,
  agentMessageAuthorProps,
  MessageActions,
  placeRunCandidates,
  projectAgentMessages,
  useAgentSessions
} from '@renderer/shared'
import type { AgentMessageDisplay } from '@renderer/shared'
import { AGENT_ENTRYPOINTS } from '../../../agent-entrypoints'
import { AgentRunPanel, AssistantChip } from '../../assistant'
import { AssetCanvas } from '../../preparation'
import { EDIT_RUN_STATUS_LABELS, EDIT_RUN_STATUS_TONES } from '../../../edit-run-presentation'
import { live2dKeys } from '../../../api/keys'
import { acceptEditRun, rejectEditRun, startRigAgentRun } from '../../../api/mutations'
import { listRigAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import {
  rigCandidateAcceptBlockReason,
  rigCandidateSummary,
  rigLayerRootCause,
  type RigLayerRootCause
} from '../../../views/RigView/rig-view'
import styles from '../rig-components.module.scss'

export interface RigAssistantProps {
  versionId: string
  versionNumber: number | null
  document: Live2DDocumentDto
  state: Live2DRigDocumentState
  layerState: Live2DLayerDocumentState | null
  busy: boolean
  /** 新模型构建期间禁用所有绑定修改，避免候选基于即将过期的输入。 */
  modelUpdating?: boolean
  delivered?: boolean
  activeExperienceLabel?: string
  /** 当前阶段由页面推导的助手开场白，避免助手重复拼接版本与文档事实。 */
  bindingAssistantText?: string | null
  layersHref: string
  onLayerRootCauseChange?(rootCause: RigLayerRootCause | null): void
}

function rootCauseText(cause: RigLayerRootCause, layerItems: readonly Live2DLayerDocumentItem[]): string {
  const names = cause.layerIds.map(
    (layerId) => layerItems.find((item) => item.id === layerId)?.name ?? layerId
  )
  const location: string[] = []
  if (names.length > 0) location.push(`图层 ${names.join('、')}`)
  if (cause.region !== null) location.push(`区域 ${cause.region}`)
  const summary = cause.summary ?? '图层内容缺失或归属错误，绑定层无法补齐像素。'
  return location.length === 0 ? summary : `${summary}（${location.join(' · ')}）`
}

function candidateRunId(candidate: Live2DEditRunDto): string {
  return candidate.agentRunId
}

interface RigCandidateCardProps {
  candidate: Live2DEditRunDto
  document: Live2DDocumentDto
  layerItems: readonly Live2DLayerDocumentItem[]
  disabled: boolean
  layersHref: string
  onAccept(candidate: Live2DEditRunDto): void
  onReject(candidate: Live2DEditRunDto): void
}

const RigCandidateCard: React.FC<RigCandidateCardProps> = ({
  candidate,
  document,
  layerItems,
  disabled,
  layersHref,
  onAccept,
  onReject
}) => {
  const summary = rigCandidateSummary(candidate)
  const blockReason = rigCandidateAcceptBlockReason(candidate, document)
  const rootCause = rigLayerRootCause(candidate.evidence)
  return (
    <article
      className={styles.candidateCard}
      data-testid={`rig-candidate-${candidate.id}`}
      data-status={candidate.status}
    >
      <header className={styles.cardHeader} data-testid="edit-run-card">
        <h4 className={styles.subTitle}>绑定改动</h4>
        <StatusPill
          label={EDIT_RUN_STATUS_LABELS[candidate.status]}
          tone={EDIT_RUN_STATUS_TONES[candidate.status]}
        />
      </header>
      <p className={styles.candidateSummary}>{summary?.summary ?? candidate.intent}</p>
      {candidate.beforeAssetIds.length > 0 || candidate.afterAssetIds.length > 0 ? (
        <div className={styles.previewCompare} data-testid={`rig-candidate-preview-${candidate.id}`}>
          <AssetCanvas assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" empty="无修改前预览" />
          <AssetCanvas assetId={candidate.afterAssetIds[0] ?? null} label="修改后" empty="无修改后预览" />
        </div>
      ) : null}
      {summary !== null ? (
        <p className={styles.muted}>
          {`${String(summary.parameterCount)} 参数 · ${String(summary.partCount)} 部件`}
        </p>
      ) : null}
      {rootCause !== null ? (
        <div className={styles.rootCauseCard} data-testid={`rig-root-cause-${candidate.id}`}>
          <p className={styles.rootCauseTitle}>根因不在绑定</p>
          <p className={styles.muted}>{rootCauseText(rootCause, layerItems)}</p>
          <Button asChild size="sm" variant="secondary">
            <Link to={layersHref}>带着定位回图层工作台</Link>
          </Button>
        </div>
      ) : null}
      {blockReason !== null && candidate.status === 'preview_ready' ? (
        <InlineNotice tone="warning">{blockReason}</InlineNotice>
      ) : null}
      <div className={styles.row}>
        <Button
          size="sm"
          variant="primary"
          disabled={disabled || blockReason !== null}
          onClick={() => onAccept(candidate)}
        >
          接受改动
        </Button>
        <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onReject(candidate)}>
          拒绝改动
        </Button>
      </div>
    </article>
  )
}

/**
 * 绑定助手承接绑定意图、对话和候选审查；
 * AI 候选只有经用户接受才会写入绑定文档。
 */
/** 子任务结算提示只读展示，不提供复制、重发与重试操作。 */
function rigMessageActions(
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

export const RigAssistant: React.FC<RigAssistantProps> = ({
  versionId,
  versionNumber,
  document,
  state,
  layerState,
  busy,
  modelUpdating = false,
  delivered = false,
  activeExperienceLabel = '待机',
  bindingAssistantText = null,
  layersHref,
  onLayerRootCauseChange
}) => {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { notify } = useNotification()
  const [submittedIntent, setSubmittedIntent] = React.useState<string | null>(null)
  const [targetPartIds, setTargetPartIds] = React.useState<string[]>([])
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)
  const chat = useAgentSessions({
    entrypoint: AGENT_ENTRYPOINTS.rig,
    scopeKind: 'live2dDocument',
    scopeId: document.id
  })

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.rigAgentRuns(document.id),
    queryFn: ({ signal }) => listRigAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })

  React.useEffect(() => {
    setTargetPartIds((current) => current.filter((id) => state.parts.some((part) => part.id === id)))
  }, [state.parts])

  const allCandidates = candidatesQuery.data ?? []
  const sessionRunIds = React.useMemo(
    () => new Set((chat.currentSession?.runs ?? []).map((run) => run.id)),
    [chat.currentSession]
  )
  // 结果卡只属于产生它的会话；已接受或已拒绝的候选不再占用对话流。
  const candidates = React.useMemo(
    () =>
      allCandidates.filter(
        (candidate) =>
          sessionRunIds.has(candidate.agentRunId) &&
          candidate.status !== 'accepted' &&
          candidate.status !== 'rejected'
      ),
    [allCandidates, sessionRunIds]
  )
  const layerItems = layerState?.items ?? []
  const rootCauseKey = candidates
    .map((candidate) => JSON.stringify(candidate.evidence['rootCause'] ?? null))
    .join('|')

  React.useEffect(() => {
    if (onLayerRootCauseChange === undefined) return
    const next =
      candidates.flatMap((candidate) => {
        const cause = rigLayerRootCause(candidate.evidence)
        return cause === null ? [] : [cause]
      })[0] ?? null
    onLayerRootCauseChange(next)
  }, [rootCauseKey, candidates, onLayerRootCauseChange])

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<boolean> => {
    setBusyAction(action)
    try {
      await operation()
      return true
    } catch (reason) {
      notify({ tone: 'danger', title: '绑定操作失败', message: failureText(reason) })
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const refreshDocumentData = React.useCallback(async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(document.id) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.documents(versionId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
    ])
  }, [document.id, queryClient, versionId])

  const refreshChat = chat.refresh
  const handleRunStatusChange = React.useCallback(
    (status: AgentRunStatus): void => {
      setRunStatus(status)
      if (isTerminalRunStatus(status)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
        void refreshChat()
      }
    },
    [document.id, queryClient, refreshChat]
  )

  const startAssistant = (intentText = chat.draft): void => {
    const intent = intentText.trim()
    if (intent.length === 0) return
    void runAction('start', async () => {
      const started = await startRigAgentRun(document.id, {
        intent,
        targetPartIds,
        expectedDocumentRowVersion: document.rowVersion,
        ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
        ...(chat.model === null ? {} : { model: chat.model })
      })
      chat.commitSend(started.sessionId)
      setRunId(started.agentRunId)
      setRunStatus('queued')
      setSubmittedIntent(intent)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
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

  React.useEffect(() => {
    if (runId !== null || chat.currentSessionId === null || chat.latestRunId === null) return
    setRunId(chat.latestRunId)
  }, [chat.currentSessionId, chat.latestRunId, runId])

  const acceptCandidate = (candidate: Live2DEditRunDto): void => {
    const blockReason = rigCandidateAcceptBlockReason(candidate, document)
    if (blockReason !== null) {
      notify({ tone: 'warning', title: '还不能采用绑定改动', message: blockReason })
      return
    }
    void runAction(`accept:${candidate.id}`, async () => {
      await acceptEditRun(document.id, candidate.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const rejectCandidate = (candidate: Live2DEditRunDto): void => {
    void runAction(`reject:${candidate.id}`, async () => {
      await rejectEditRun(document.id, candidate.id)
      await queryClient.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns(document.id) })
    })
  }

  const controlsDisabled = busy || busyAction !== null || modelUpdating
  const renderCandidateCards = (items: readonly Live2DEditRunDto[] | undefined): React.ReactNode => {
    if (items === undefined || items.length === 0) return undefined
    return (
      <>
        {items.map((candidate) => (
          <RigCandidateCard
            key={candidate.id}
            candidate={candidate}
            document={document}
            layerItems={layerItems}
            disabled={controlsDisabled}
            layersHref={layersHref}
            onAccept={acceptCandidate}
            onReject={rejectCandidate}
          />
        ))}
      </>
    )
  }
  const startDisabled = controlsDisabled || chat.draft.trim().length === 0
  const synced = !state.needsRebind && state.sourceLayerContentHash !== null
  const latestCandidate = candidates[0] ?? null
  const latestRootCause = latestCandidate === null ? null : rigLayerRootCause(latestCandidate.evidence)
  const chatIntent = latestCandidate?.intent ?? submittedIntent
  const assistantLine = modelUpdating
    ? '模型更新中，完成后可继续调整。'
    : bindingAssistantText !== null
      ? bindingAssistantText
      : latestRootCause !== null
        ? '图层像素需要补齐，绑定页暂无法处理，请返回图层页调整。'
        : latestCandidate !== null
          ? '绑定改动已就绪，确认后可应用。'
          : '描述希望调整的动作。'
  const statusBadge = modelUpdating
    ? { label: '更新中', tone: 'accent' as StatusTone }
    : !synced
      ? { label: '绑定已失效', tone: 'danger' as StatusTone }
      : latestRootCause !== null
        ? { label: '根因在图层', tone: 'warning' as StatusTone }
        : delivered
          ? { label: '已完成', tone: 'success' as StatusTone }
          : { label: '已绑定图层', tone: 'success' as StatusTone }
  const runActive = runId !== null && (runStatus === null || !isTerminalRunStatus(runStatus))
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
        {...(answerRetryTarget === undefined
          ? {}
          : { onRetry: () => startAssistant(answerRetryTarget.text) })}
      />
    )
  const placement = React.useMemo(
    () => placeRunCandidates(chat.messages, displays, candidates, runId, candidateRunId),
    [chat.messages, displays, candidates, runId]
  )
  const chips = (
    <>
      <AssistantChip icon={<Box size={12} aria-hidden="true" />}>
        Live2D 第 {String(versionNumber ?? '—')} 版
      </AssistantChip>
      <AssistantChip icon={<Play size={12} aria-hidden="true" />}>体验 {activeExperienceLabel}</AssistantChip>
      <AssistantChip icon={<Boxes size={12} aria-hidden="true" />}>
        {targetPartIds.length === 0 ? '部件 全部' : `部件 ${String(targetPartIds.length)} 项`}
      </AssistantChip>
    </>
  )
  return (
    <div className={styles.column}>
      <AgentChat
        title="AI 绑定助手"
        className={styles.assistantPanel ?? ''}
        sessions={chat.sessions}
        currentSessionId={chat.currentSessionId}
        draft={chat.draft}
        submitDisabled={startDisabled}
        inputLabel="绑定意图"
        placeholder="描述问题，或先播放动作"
        submitLabel={runActive ? '发送引导' : '开始 AI 绑定建议'}
        onDraftChange={chat.setDraft}
        onNew={startNewSession}
        onSelect={selectSession}
        onSubmit={() => {
          if (runActive) void submitSteer()
          else startAssistant()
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
        dock={
          candidatesQuery.isError ? (
            <InlineNotice tone="danger">改动读取失败，请稍后重试。</InlineNotice>
          ) : null
        }
        headerStatus={<StatusPill label={statusBadge.label} tone={statusBadge.tone} />}
        composerReferences={chips}
        modelSelect={() => (
          <AgentModelSelect
            providers={chat.providers}
            value={chat.model}
            disabled={controlsDisabled}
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
              key={message.id}
              align={message.role === 'user' ? 'end' : 'start'}
              {...agentMessageAuthorProps(message.role, '绑定助手')}
              after={renderCandidateCards(placement.byMessageId.get(message.id))}
              actions={rigMessageActions(message, retryTarget, startAssistant)}
            >
              {message.text}
            </ChatMessage>
          )
        })}
        {displays.length === 0 ||
        modelUpdating ||
        bindingAssistantText !== null ||
        latestRootCause !== null ? (
          <ChatMessage align="start" author="绑定助手">
            <span data-testid="rig-assistant-line">{assistantLine}</span>
          </ChatMessage>
        ) : null}
        {runId !== null ? (
          <AgentRunPanel
            runId={runId}
            title="绑定助手运行"
            name="绑定助手"
            answer={runAnswer}
            answerContent={renderCandidateCards(placement.currentRun)}
            {...(answerActions === undefined ? {} : { answerActions })}
            onRunStatusChange={handleRunStatusChange}
          />
        ) : null}
        {renderCandidateCards(placement.unplaced)}
      </AgentChat>
    </div>
  )
}
