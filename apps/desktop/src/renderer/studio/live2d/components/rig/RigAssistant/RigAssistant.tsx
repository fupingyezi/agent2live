import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  ChatMessage,
  Checkbox,
  Field,
  InlineNotice,
  Select,
  StatusPill,
  TechnicalDetailsDisclosure,
  TextField,
  useNotification,
  type StatusTone
} from '@agent2live/ui-kit'
import {
  isTerminalRunStatus,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DRigDocumentState,
  type Live2DRigPart,
  type Live2DRigParameter,
  type RigOperation
} from '@agent2live/contracts'
import { Box, Boxes, Play } from 'lucide-react'
import { interruptAgentRun, queryKeys, steerAgentRun } from '@studio/api'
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
import {
  acceptEditRun,
  redoLive2DDocument,
  rejectEditRun,
  startRigAgentRun,
  undoLive2DDocument
} from '../../../api/mutations'
import { listRigAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import {
  rigCandidateAcceptBlockReason,
  rigCandidateSummary,
  rigLayerRootCause,
  rigPartRows,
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
  deliveredAt?: string | null
  activeExperienceLabel?: string
  /** 当前阶段由页面推导的助手开场白，避免助手重复拼接版本与文档事实。 */
  bindingAssistantText?: string | null
  layersHref: string
  /** 体验探针与提交动作嵌在助手卡内，保持右栏只有一张主卡。 */
  acceptanceSlot?: React.ReactNode
  onApplyOperations(operations: RigOperation[]): void
  onLayerRootCauseChange?(rootCause: RigLayerRootCause | null): void
}

interface ParameterRowProps {
  parameter: Live2DRigParameter
  disabled: boolean
  onSave(parameter: Live2DRigParameter): void
  onRemove(): void
}

interface PartRowProps {
  part: Live2DRigPart
  layerItems: readonly Live2DLayerDocumentItem[]
  partOptions: readonly Live2DRigPart[]
  disabled: boolean
  onSave(part: Live2DRigPart): void
  onRemove(): void
}

const CANDIDATE_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

const CANDIDATE_STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : '操作失败'
}

function deliveryTimeText(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${String(month)} 月 ${String(day)} 日 ${hours}:${minutes}`
}

function numberValue(value: string): number | null {
  if (value.trim().length === 0) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parameterRangeValid(min: number | null, max: number | null, defaultValue: number | null): boolean {
  return min !== null && max !== null && defaultValue !== null && min <= defaultValue && defaultValue <= max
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

const ParameterRow: React.FC<ParameterRowProps> = ({ parameter, disabled, onSave, onRemove }) => {
  const [min, setMin] = React.useState(String(parameter.min))
  const [max, setMax] = React.useState(String(parameter.max))
  const [defaultValue, setDefaultValue] = React.useState(String(parameter.defaultValue))

  React.useEffect(() => {
    setMin(String(parameter.min))
    setMax(String(parameter.max))
    setDefaultValue(String(parameter.defaultValue))
  }, [parameter.id, parameter.min, parameter.max, parameter.defaultValue])

  const minValue = numberValue(min)
  const maxValue = numberValue(max)
  const defaultValueNumber = numberValue(defaultValue)
  const valid = parameterRangeValid(minValue, maxValue, defaultValueNumber)

  return (
    <article className={styles.parameterRow} data-testid={`rig-parameter-${parameter.id}`}>
      <header className={styles.rowTitle}>
        <span className={styles.rowId}>{parameter.id}</span>
        <span className={styles.row}>
          <Button size="sm" variant="quiet" disabled={disabled} onClick={onRemove}>
            {`删除参数 ${parameter.id}`}
          </Button>
        </span>
      </header>
      <div className={styles.formGrid}>
        <Field label={`${parameter.id} 最小值`}>
          <TextField inputMode="decimal" value={min} disabled={disabled} onValueChange={setMin} />
        </Field>
        <Field label={`${parameter.id} 最大值`}>
          <TextField inputMode="decimal" value={max} disabled={disabled} onValueChange={setMax} />
        </Field>
        <Field label={`${parameter.id} 默认值`}>
          <TextField
            inputMode="decimal"
            value={defaultValue}
            disabled={disabled}
            onValueChange={setDefaultValue}
          />
        </Field>
      </div>
      {!valid ? <InlineNotice tone="danger">参数范围必须满足 min ≤ 默认值 ≤ max。</InlineNotice> : null}
      <div className={styles.row}>
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || !valid}
          onClick={() => {
            if (!valid || minValue === null || maxValue === null || defaultValueNumber === null) return
            onSave({ id: parameter.id, min: minValue, max: maxValue, defaultValue: defaultValueNumber })
          }}
        >
          {`保存参数 ${parameter.id}`}
        </Button>
      </div>
    </article>
  )
}

const PartRow: React.FC<PartRowProps> = ({ part, layerItems, partOptions, disabled, onSave, onRemove }) => {
  const [layerIds, setLayerIds] = React.useState<string[]>(part.layerIds)
  const [parentId, setParentId] = React.useState(part.parentId ?? '')

  React.useEffect(() => {
    setLayerIds(part.layerIds)
    setParentId(part.parentId ?? '')
  }, [part.id, part.layerIds.join(','), part.parentId])

  const parentOptions = partOptions.filter((candidate) => candidate.id !== part.id)

  return (
    <article className={styles.partRow} data-testid={`rig-part-${part.id}`}>
      <header className={styles.rowTitle}>
        <span className={styles.rowId}>{part.id}</span>
        <Button size="sm" variant="quiet" disabled={disabled} onClick={onRemove}>
          {`删除部件 ${part.id}`}
        </Button>
      </header>
      <fieldset className={styles.targets}>
        <legend className={styles.targetsLegend}>部件图层</legend>
        {layerItems.map((item) => (
          <Checkbox
            key={item.id}
            className={styles.checkboxRow}
            aria-label={`部件图层 ${item.name}`}
            checked={layerIds.includes(item.id)}
            disabled={disabled}
            onCheckedChange={(checked) =>
              setLayerIds((current) =>
                checked
                  ? [...new Set([...current, item.id])]
                  : current.filter((layerId) => layerId !== item.id)
              )
            }
          >
            {item.name}
          </Checkbox>
        ))}
      </fieldset>
      <Field label={`${part.id} 父部件`}>
        <Select value={parentId} disabled={disabled} onValueChange={setParentId}>
          <option value="">无（根部件）</option>
          {parentOptions.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.id}
            </option>
          ))}
        </Select>
      </Field>
      <div className={styles.row}>
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            onSave({ id: part.id, layerIds, parentId: parentId.length > 0 ? parentId : null })
          }}
        >
          {`保存部件 ${part.id}`}
        </Button>
      </div>
    </article>
  )
}

/**
 * 绑定助手优先承接意图和候选审查；参数、部件和文档证据收在绑定结构里，
 * AI 候选与手工编辑走同一文档编辑链，任何候选在用户接受前都不会写入文档。
 */
export const RigAssistant: React.FC<RigAssistantProps> = ({
  versionId,
  versionNumber,
  document,
  state,
  layerState,
  busy,
  modelUpdating = false,
  delivered = false,
  deliveredAt = null,
  activeExperienceLabel = '待机',
  bindingAssistantText = null,
  layersHref,
  acceptanceSlot,
  onApplyOperations,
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
  const [parameterId, setParameterId] = React.useState('')
  const [parameterMin, setParameterMin] = React.useState('0')
  const [parameterMax, setParameterMax] = React.useState('1')
  const [parameterDefault, setParameterDefault] = React.useState('0')
  const [partId, setPartId] = React.useState('')
  const [partLayerIds, setPartLayerIds] = React.useState<string[]>([])
  const [partParentId, setPartParentId] = React.useState('')
  const intentRef = React.useRef<HTMLTextAreaElement | null>(null)
  const chat = useAgentSessions({
    surface: AGENT_SURFACES.rig,
    scopeKind: 'live2dDocument',
    scopeId: document.id
  })

  const candidatesQuery = useQuery({
    queryKey: live2dKeys.rigAgentRuns(document.id),
    queryFn: ({ signal }) => listRigAgentRuns(document.id, signal),
    refetchInterval: runStatus !== null && !isTerminalRunStatus(runStatus) ? 2000 : false
  })

  React.useEffect(() => {
    setTargetPartIds((current) => {
      const valid = current.filter((id) => state.parts.some((part) => part.id === id))
      return valid.length > 0 ? valid : state.parts.map((part) => part.id)
    })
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
    if (intent.length === 0 || targetPartIds.length === 0) return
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
    const blockReason = rigCandidateAcceptBlockReason(candidate, document, layerState)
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

  const undoEdit = (): void => {
    void runAction('undo', async () => {
      await undoLive2DDocument(document.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const redoEdit = (): void => {
    void runAction('redo', async () => {
      await redoLive2DDocument(document.id, document.rowVersion)
      await refreshDocumentData()
    })
  }

  const addParameter = (): void => {
    const min = numberValue(parameterMin)
    const max = numberValue(parameterMax)
    const defaultValue = numberValue(parameterDefault)
    if (parameterId.trim().length === 0 || !parameterRangeValid(min, max, defaultValue)) return
    if (min === null || max === null || defaultValue === null) return
    onApplyOperations([
      { type: 'add_parameter', parameter: { id: parameterId.trim(), min, max, defaultValue } }
    ])
    setParameterId('')
  }

  const addPart = (): void => {
    if (partId.trim().length === 0) return
    onApplyOperations([
      {
        type: 'add_part',
        part: {
          id: partId.trim(),
          layerIds: partLayerIds,
          parentId: partParentId.length > 0 ? partParentId : null
        }
      }
    ])
    setPartId('')
    setPartLayerIds([])
    setPartParentId('')
  }

  const controlsDisabled = busy || busyAction !== null || modelUpdating
  const startDisabled = controlsDisabled || chat.draft.trim().length === 0 || targetPartIds.length === 0
  const partRows = rigPartRows(state, layerItems)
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
          : '选定目标部件后描述希望调整的动作。'
  const statusBadge = modelUpdating
    ? { label: '更新中', tone: 'accent' as StatusTone }
    : !synced
      ? { label: '绑定已失效', tone: 'danger' as StatusTone }
      : latestRootCause !== null
        ? { label: '根因在图层', tone: 'warning' as StatusTone }
        : delivered
          ? { label: '交付就绪', tone: 'success' as StatusTone }
          : { label: '已绑定图层', tone: 'success' as StatusTone }
  const deliveredTime = deliveredAt === null ? null : deliveryTimeText(deliveredAt)
  const runActive = runId !== null && (runStatus === null || !isTerminalRunStatus(runStatus))
  const displays = agentMessageDisplays(chat.messages, {
    intentKey: 'intent',
    fallbackIntent: chatIntent
  })
  const chips = (
    <>
      <AssistantChip icon={<Box size={12} aria-hidden="true" />}>
        模型 第 {String(versionNumber ?? '—')} 版
      </AssistantChip>
      <AssistantChip icon={<Play size={12} aria-hidden="true" />}>体验 {activeExperienceLabel}</AssistantChip>
      <AssistantChip icon={<Boxes size={12} aria-hidden="true" />}>
        部件 {String(targetPartIds.length)} 项
      </AssistantChip>
    </>
  )
  const targetContext = (
    <TechnicalDetailsDisclosure
      className={styles.targetDisclosure ?? ''}
      summary={`目标部件 ${String(targetPartIds.length)} 项`}
    >
      <fieldset className={styles.targets} disabled={controlsDisabled}>
        <legend className={styles.targetsLegend}>目标部件</legend>
        {state.parts.length === 0 ? (
          <span className={styles.muted}>先添加绑定部件。</span>
        ) : (
          state.parts.map((part) => (
            <Checkbox
              key={part.id}
              className={styles.checkboxRow}
              aria-label={`目标部件 ${part.id}`}
              checked={targetPartIds.includes(part.id)}
              disabled={controlsDisabled}
              onCheckedChange={(checked) =>
                setTargetPartIds((current) =>
                  checked ? [...new Set([...current, part.id])] : current.filter((id) => id !== part.id)
                )
              }
            >
              {part.id}
            </Checkbox>
          ))
        )}
      </fieldset>
    </TechnicalDetailsDisclosure>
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
        onManageModels={() => navigate('/settings/providers')}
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
        context={targetContext}
        composerReferences={chips}
        composerHint={targetPartIds.length === 0 ? '先选择目标部件' : '改动先进入审查'}
        composerDisabled={controlsDisabled}
        modelSelect={() => (
          <AgentModelSelect
            providers={chat.providers}
            value={chat.model}
            disabled={controlsDisabled}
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
              {...(message.role === 'assistant' ? { author: '绑定助手' } : {})}
              actions={
                message.role === 'user' ? (
                  <MessageActions role="user" text={message.text} onResend={(text) => startAssistant(text)} />
                ) : (
                  <MessageActions
                    role="assistant"
                    text={message.text}
                    {...(retryTarget === undefined
                      ? {}
                      : { onRetry: () => startAssistant(retryTarget.text) })}
                  />
                )
              }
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
        {delivered ? (
          <article className={styles.deliveryCard} data-testid="rig-delivered-summary">
            <header className={styles.deliveryHeader}>
              <span className={styles.deliveryTitle}>已标记交付就绪</span>
              <StatusPill label="交付就绪" tone="success" />
            </header>
            <p className={styles.muted}>
              {`模型 第 ${String(versionNumber ?? '—')} 版保留。再次构建会生成新构建，可重新标记交付就绪。`}
            </p>
            {deliveredTime !== null ? <p className={styles.muted}>构建完成于 {deliveredTime}</p> : null}
          </article>
        ) : null}
        {runId !== null ? (
          <AgentRunPanel
            runId={runId}
            title="绑定助手运行"
            name="绑定助手"
            onRunStatusChange={handleRunStatusChange}
          />
        ) : null}
        {candidates.map((candidate) => {
          const summary = rigCandidateSummary(candidate, layerState)
          const blockReason = rigCandidateAcceptBlockReason(candidate, document, layerState)
          const rootCause = rigLayerRootCause(candidate.evidence)
          return (
            <article
              key={candidate.id}
              className={styles.candidateCard}
              data-testid={`rig-candidate-${candidate.id}`}
              data-status={candidate.status}
            >
              <header className={styles.cardHeader} data-testid="edit-run-card">
                <h4 className={styles.subTitle}>绑定改动</h4>
                <StatusPill
                  label={CANDIDATE_STATUS_LABELS[candidate.status]}
                  tone={CANDIDATE_STATUS_TONES[candidate.status]}
                />
              </header>
              <p className={styles.candidateSummary}>{summary?.summary ?? candidate.intent}</p>
              {summary !== null ? (
                <p className={styles.muted}>
                  {`${String(summary.parameterCount)} 参数 · ${String(summary.partCount)} 部件`}
                </p>
              ) : null}
              {summary !== null && summary.blockers.length > 0 ? (
                <ul className={styles.validationList} aria-label="改动校验">
                  {summary.blockers.map((blocker) => (
                    <li key={blocker}>{blocker}</li>
                  ))}
                </ul>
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
                  disabled={controlsDisabled || blockReason !== null}
                  onClick={() => acceptCandidate(candidate)}
                >
                  接受改动
                </Button>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={controlsDisabled}
                  onClick={() => rejectCandidate(candidate)}
                >
                  拒绝改动
                </Button>
              </div>
            </article>
          )
        })}
        {acceptanceSlot ?? null}
      </AgentChat>

      <TechnicalDetailsDisclosure summary="绑定结构">
        <div className={styles.stack}>
          <p className={styles.muted}>
            {synced ? '绑定与当前图层内容一致。' : '当前绑定需要重做：参数与动作保留。'}
          </p>
          <header className={styles.cardHeader}>
            <span className={styles.subTitle}>
              {`${String(state.parameters.length)} 参数 · ${String(state.parts.length)} 部件`}
            </span>
            <span className={styles.row}>
              <Button
                size="sm"
                variant="quiet"
                data-testid="document-undo"
                disabled={controlsDisabled}
                onClick={undoEdit}
              >
                撤销上次编辑
              </Button>
              <Button
                size="sm"
                variant="quiet"
                data-testid="document-redo"
                disabled={controlsDisabled}
                onClick={redoEdit}
              >
                重做编辑
              </Button>
            </span>
          </header>

          <section className={styles.stack} aria-label="绑定部件列表">
            <h3 className={styles.subTitle}>绑定部件</h3>
            {partRows.length === 0 ? (
              <p className={styles.muted}>没有绑定部件；可在下方添加，或让 AI 生成改动。</p>
            ) : (
              <ul className={styles.list}>
                {partRows.map((part) => (
                  <li key={part.id} className={styles.listItem} data-testid={`rig-part-row-${part.id}`}>
                    <div className={styles.itemTitle}>
                      <span className={styles.rowId}>{part.id}</span>
                      <span className={styles.muted}>
                        {part.parentId === null ? '根部件' : `父级 ${part.parentId}`}
                      </span>
                    </div>
                    <span className={styles.muted}>
                      {part.layerNames.length === 0 ? '未引用图层' : part.layerNames.join('、')}
                    </span>
                    {part.missingLayerIds.length > 0 ? (
                      <span className={styles.error}>缺少图层：{part.missingLayerIds.join('、')}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.stack} aria-label="绑定参数">
            <h3 className={styles.subTitle}>参数</h3>
            {state.parameters.length === 0 ? (
              <p className={styles.muted}>还没有参数；参数范围决定模型可驱动的取值。</p>
            ) : (
              state.parameters.map((parameter) => (
                <ParameterRow
                  key={parameter.id}
                  parameter={parameter}
                  disabled={controlsDisabled}
                  onSave={(next) =>
                    onApplyOperations([
                      {
                        type: 'set_parameter',
                        parameterId: next.id,
                        min: next.min,
                        max: next.max,
                        defaultValue: next.defaultValue
                      }
                    ])
                  }
                  onRemove={() =>
                    onApplyOperations([{ type: 'remove_parameter', parameterId: parameter.id }])
                  }
                />
              ))
            )}
            <div className={styles.formGrid}>
              <Field label="新参数 id">
                <TextField value={parameterId} disabled={controlsDisabled} onValueChange={setParameterId} />
              </Field>
              <Field label="新参数最小值">
                <TextField
                  inputMode="decimal"
                  value={parameterMin}
                  disabled={controlsDisabled}
                  onValueChange={setParameterMin}
                />
              </Field>
              <Field label="新参数最大值">
                <TextField
                  inputMode="decimal"
                  value={parameterMax}
                  disabled={controlsDisabled}
                  onValueChange={setParameterMax}
                />
              </Field>
              <Field label="新参数默认值">
                <TextField
                  inputMode="decimal"
                  value={parameterDefault}
                  disabled={controlsDisabled}
                  onValueChange={setParameterDefault}
                />
              </Field>
            </div>
            <div className={styles.row}>
              <Button size="sm" variant="secondary" disabled={controlsDisabled} onClick={addParameter}>
                添加参数
              </Button>
            </div>
          </section>

          <section className={styles.stack} aria-label="绑定部件编辑">
            <h3 className={styles.subTitle}>部件</h3>
            {state.parts.length === 0 ? (
              <p className={styles.muted}>还没有绑定部件；部件把图层归入可驱动的结构。</p>
            ) : (
              state.parts.map((part) => (
                <PartRow
                  key={part.id}
                  part={part}
                  layerItems={layerItems}
                  partOptions={state.parts}
                  disabled={controlsDisabled}
                  onSave={(next) =>
                    onApplyOperations([
                      {
                        type: 'set_part',
                        partId: next.id,
                        layerIds: next.layerIds,
                        parentId: next.parentId
                      }
                    ])
                  }
                  onRemove={() => onApplyOperations([{ type: 'remove_part', partId: part.id }])}
                />
              ))
            )}
            <Field label="新部件 id">
              <TextField value={partId} disabled={controlsDisabled} onValueChange={setPartId} />
            </Field>
            <fieldset className={styles.targets}>
              <legend className={styles.targetsLegend}>新部件图层</legend>
              {layerItems.map((item) => (
                <Checkbox
                  key={item.id}
                  className={styles.checkboxRow}
                  aria-label={`新部件图层 ${item.name}`}
                  checked={partLayerIds.includes(item.id)}
                  disabled={controlsDisabled}
                  onCheckedChange={(checked) =>
                    setPartLayerIds((current) =>
                      checked
                        ? [...new Set([...current, item.id])]
                        : current.filter((layerId) => layerId !== item.id)
                    )
                  }
                >
                  {item.name}
                </Checkbox>
              ))}
            </fieldset>
            <Field label="新部件父部件">
              <Select value={partParentId} disabled={controlsDisabled} onValueChange={setPartParentId}>
                <option value="">无（根部件）</option>
                {state.parts.map((part) => (
                  <option key={part.id} value={part.id}>
                    {part.id}
                  </option>
                ))}
              </Select>
            </Field>
            <div className={styles.row}>
              <Button size="sm" variant="secondary" disabled={controlsDisabled} onClick={addPart}>
                添加部件
              </Button>
            </div>
          </section>

          <section className={styles.stack} aria-label="绑定技术证据">
            <h3 className={styles.subTitle}>绑定信息</h3>
            <dl className={styles.metaList}>
              <div>
                <dt>源图层 hash</dt>
                <dd>{state.sourceLayerContentHash ?? '未记录'}</dd>
              </div>
              <div>
                <dt>需要重新绑定</dt>
                <dd>{state.needsRebind ? '是' : '否'}</dd>
              </div>
              <div>
                <dt>结构验证</dt>
                <dd>{state.validation.passed ? '通过' : '阻塞'}</dd>
              </div>
            </dl>
            {state.validation.blockers.length > 0 ? (
              <ul className={styles.validationList} aria-label="绑定验证阻塞">
                {state.validation.blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            ) : null}
            {state.validation.warnings.length > 0 ? (
              <ul className={`${styles.validationList} ${styles.warningList}`} aria-label="绑定验证警告">
                {state.validation.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      </TechnicalDetailsDisclosure>
    </div>
  )
}
