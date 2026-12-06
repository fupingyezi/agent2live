import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Field,
  ProgressBar,
  Select,
  StatusPill,
  TechnicalDetailsDisclosure,
  TextField,
  useNotification,
  type StatusTone
} from '@agent2live/ui-kit'
import type { AgentRunStatus } from '@agent2live/contracts'
import { live2dKeys } from '../../../api/keys'
import {
  answerAgentRun,
  decideAgentApproval,
  interruptAgentRun,
  resumeAgentRun,
  steerAgentRun
} from '../../../api/mutations'
import { getPendingAgentApproval } from '../../../api/queries'
import type { AgentApprovalDto, Live2DEditRunDto } from '../../../api/types'
import type { AgentRunStreamItem } from '@studio/api'
import { useAgentRun, type AgentRunStreamStatus } from '../../../agents/useAgentRun'
import styles from './AgentRunPanel.module.scss'

export interface AgentRunPanelApproval {
  id: string
  toolId: string
  requiresProof?: boolean
}

export interface AgentRunPanelEditRun {
  id: string
  status: Live2DEditRunDto['status']
}

export interface AgentRunPanelProps {
  runId: string
  title?: string
  approvals?: AgentRunPanelApproval[]
  editRun?: AgentRunPanelEditRun | null
  onAcceptEditRun?: (editRunId: string) => void
  onRejectEditRun?: (editRunId: string) => void
  /** 父级需要按运行状态切换页面阶段时从这里取状态，避免再开一条事件流。 */
  onRunStatusChange?: (status: AgentRunStatus) => void
  /** 父级页面复用同一事件流展示流程进度，不重复订阅运行。 */
  onProgressChange?: (progress: number | null) => void
}

interface AgentRunQuestion {
  id: string
  prompt: string
  type: 'choice' | 'confirm' | 'text'
  options?: string[]
  defaultValue?: string | null
}

interface AgentRunEventView {
  key: string
  seq: number | null
  label: string
  detail: string | null
}

const STATUS_LABELS: Record<AgentRunStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '等待审批',
  waiting_user: '等待回答',
  waiting_child: '等待子任务',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unknown_outcome: '结果未知'
}

const STATUS_TONES: Record<AgentRunStatus, StatusTone> = {
  queued: 'neutral',
  running: 'accent',
  waiting_approval: 'warning',
  waiting_user: 'warning',
  waiting_child: 'accent',
  completed: 'success',
  failed: 'danger',
  cancelled: 'neutral',
  unknown_outcome: 'danger'
}

const EVENT_LABELS: Record<string, string> = {
  'message.delta': '文本增量',
  status: '状态',
  'tool.call.requested': '工具调用',
  'tool.call.prepared': '工具准备',
  'tool.call.decided': '工具决策',
  'tool.call.started': '工具开始',
  'tool.call.completed': '工具完成',
  'tool.result': '工具结果',
  'user.message': '用户输入',
  'assistant.message': '模型消息',
  proposal: '提案',
  'child.result': '子任务结果',
  checkpoint: '检查点',
  usage: '用量',
  error: '错误'
}

const RUN_PROGRESS_LABELS: Record<string, string> = {
  'tool.call.requested': '正在准备工具调用',
  'tool.call.prepared': '正在校验工具参数',
  'tool.call.decided': '已决定工具调用',
  'tool.call.started': '正在执行工具',
  'tool.call.completed': '工具执行完成',
  'tool.result': '已收到工具结果',
  'user.message': '已收到你的输入',
  'assistant.message': '已生成模型回复',
  'message.delta': '模型正在输出',
  proposal: '已生成候选结果',
  'child.result': '子任务已返回',
  checkpoint: '已保存运行检查点',
  error: '运行出错'
}

const STATUS_PHASE_LABELS: Record<string, string> = {
  thinking: '模型正在思考'
}

const ACTIVE_STATUS_PROGRESS: Partial<Record<AgentRunStatus, string>> = {
  queued: '运行已排队，等待开始',
  running: '运行进行中，等待下一步事件',
  waiting_approval: '等待你批准工具调用',
  waiting_user: '等待你回答运行提问',
  waiting_child: '等待子任务完成'
}

const EDIT_RUN_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

const EDIT_RUN_STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

const TERMINAL_STATUSES = new Set<AgentRunStatus>(['completed', 'failed', 'cancelled', 'unknown_outcome'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function statusLabel(status: AgentRunStatus): string {
  return STATUS_LABELS[status] ?? status
}

function statusTone(status: AgentRunStatus): StatusTone {
  return STATUS_TONES[status] ?? 'neutral'
}

function lastDurableSeq(events: readonly AgentRunStreamItem[]): number {
  let seq = 0
  for (const item of events) {
    if (item.kind === 'durable' && item.event.seq > seq) seq = item.event.seq
  }
  return seq
}

function eventDetail(kind: string, payload: unknown): string | null {
  if (!isRecord(payload)) return null
  if (kind === 'tool.call.requested') {
    const call = payload.call
    return isRecord(call) && typeof call.name === 'string' ? call.name : null
  }
  if (kind === 'tool.call.decided' && typeof payload.outcome === 'string') return payload.outcome
  if (kind === 'proposal' && typeof payload.proposalSchema === 'string') return payload.proposalSchema
  if (kind === 'error' && typeof payload.code === 'string') return payload.code
  if (kind === 'status' && typeof payload.phase === 'string') return payload.phase
  return null
}

function agentRunEventViews(events: readonly AgentRunStreamItem[]): AgentRunEventView[] {
  const views: AgentRunEventView[] = []
  for (const [index, item] of events.entries()) {
    if (item.kind === 'durable') {
      const kind = item.event.kind
      views.push({
        key: `${item.event.eventId}:${index}`,
        seq: item.event.seq,
        label: EVENT_LABELS[kind] ?? kind,
        detail: eventDetail(kind, item.event.payload)
      })
      continue
    }
    if (item.kind === 'live') {
      const kind = item.event.kind
      views.push({
        key: `live:${index}`,
        seq: null,
        label: EVENT_LABELS[kind] ?? kind,
        detail: eventDetail(kind, item.event.payload)
      })
    }
  }
  return views
}

function questionList(value: unknown): AgentRunQuestion[] {
  if (!Array.isArray(value)) return []
  const questions: AgentRunQuestion[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const { id, prompt, type } = item
    if (typeof id !== 'string' || typeof prompt !== 'string') continue
    if (type !== 'choice' && type !== 'confirm' && type !== 'text') continue
    const options = Array.isArray(item.options)
      ? item.options.filter((option): option is string => typeof option === 'string')
      : undefined
    const defaultValue = typeof item.defaultValue === 'string' ? item.defaultValue : null
    questions.push({
      id,
      prompt,
      type,
      ...(options === undefined ? {} : { options }),
      ...(defaultValue === null ? {} : { defaultValue })
    })
  }
  return questions
}

/** 问答由运行时以工具调用事件下发，最后一条请求代表当前挂起的问题集合。 */
function agentRunQuestions(events: readonly AgentRunStreamItem[]): AgentRunQuestion[] {
  let latest: AgentRunQuestion[] = []
  for (const item of events) {
    if (item.kind !== 'durable' || item.event.kind !== 'tool.call.requested') continue
    const payload = item.event.payload
    if (!isRecord(payload)) continue
    const call = payload.call
    if (!isRecord(call) || call.name !== 'agent.ask_user') continue
    if (typeof call.argumentsJson !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(call.argumentsJson)
      if (!isRecord(parsed)) continue
      latest = questionList(parsed.questions)
    } catch {
      // 无法解析的提问参数不能渲染成可提交表单；保留上一条有效问题。
    }
  }
  return latest
}

function defaultAnswer(question: AgentRunQuestion): string {
  if (question.defaultValue) return question.defaultValue
  if (question.type === 'choice') return question.options?.[0] ?? ''
  if (question.type === 'confirm') return '是'
  return ''
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
}

/** 待确认问题来自结构化 proposal 或 error details；没有新问题时不沿用已被回答的旧列表。 */
function agentRunOpenQuestions(events: readonly AgentRunStreamItem[]): string[] {
  let latest: string[] = []
  for (const item of events) {
    if (item.kind !== 'durable') continue
    const payload = item.event.payload
    if (!isRecord(payload)) continue
    const body = isRecord(payload.payload)
      ? payload.payload
      : isRecord(payload.details)
        ? payload.details
        : payload
    const questions = stringList(body.openQuestions)
    if (questions.length > 0) latest = questions
    if (item.event.kind === 'proposal' && questions.length === 0) latest = []
  }
  return latest
}

function approvalPanelEntry(approval: AgentApprovalDto): AgentRunPanelApproval {
  return {
    id: approval.id,
    toolId: approval.toolId,
    requiresProof: approval.requiresProof
  }
}

function streamHint(status: AgentRunStreamStatus, events: readonly AgentRunStreamItem[]): string | null {
  if (status === 'reconnecting') {
    return `正在从第 ${lastDurableSeq(events)} 条事件继续重连`
  }
  if (status === 'error') return '事件流已中断，运行状态仍以查询结果为准'
  return null
}

function streamPayload(item: AgentRunStreamItem): Record<string, unknown> | null {
  if (item.kind === 'finished') return null
  return isRecord(item.event.payload) ? item.event.payload : null
}

/** 默认视图只取最近一条可读进度；原始 kind、工具名和载荷细节留给运行记录。 */
function latestRunProgress(events: readonly AgentRunStreamItem[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]
    if (item === undefined || item.kind === 'finished') continue
    const kind = item.event.kind
    if (kind === 'status') {
      const phase = streamPayload(item)?.['phase']
      return typeof phase === 'string' ? (STATUS_PHASE_LABELS[phase] ?? '运行中') : '运行中'
    }
    const label = RUN_PROGRESS_LABELS[kind]
    if (label !== undefined) return label
  }
  return null
}

/** 运行时没有统一的百分比字段；只有事件载荷显式给出数值时才渲染确定进度条。 */
function runtimeProgressValue(events: readonly AgentRunStreamItem[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]
    if (item === undefined || item.kind === 'finished') continue
    const value = streamPayload(item)?.['progress']
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.min(100, Math.max(0, value))
    }
  }
  return undefined
}

function editRunBlockReason(status: Live2DEditRunDto['status']): string {
  switch (status) {
    case 'stale':
      return '候选基于旧内容，需要重新生成后才能接受。'
    case 'failed':
      return '候选生成失败，需要重新运行。'
    case 'accepted':
      return '候选已采用。'
    case 'rejected':
      return '候选已被拒绝。'
    case 'preview_ready':
      return '当前页面没有接收候选的操作。'
  }
}

export const AgentRunPanel: React.FC<AgentRunPanelProps> = ({
  runId,
  title = 'Agent 运行',
  approvals = [],
  editRun = null,
  onAcceptEditRun,
  onRejectEditRun,
  onRunStatusChange,
  onProgressChange
}) => {
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const { run, events, status: streamStatus } = useAgentRun(runId)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [steerText, setSteerText] = React.useState('')
  const [answers, setAnswers] = React.useState<Record<string, string>>({})

  const runStatus = run?.status ?? 'queued'

  React.useEffect(() => {
    onRunStatusChange?.(runStatus)
  }, [onRunStatusChange, runStatus])
  const terminal = TERMINAL_STATUSES.has(runStatus)
  const questions = agentRunQuestions(events)
  const openQuestions = agentRunOpenQuestions(events)
  const hint = streamHint(streamStatus, events)
  const eventViews = agentRunEventViews(events).slice(-12)
  const progressLine = latestRunProgress(events) ?? ACTIVE_STATUS_PROGRESS[runStatus] ?? null
  const progressValue = runtimeProgressValue(events)
  React.useEffect(() => {
    onProgressChange?.(progressValue ?? null)
  }, [onProgressChange, progressValue])
  const canAccept = editRun?.status === 'preview_ready' && typeof onAcceptEditRun === 'function'

  // 运行只暴露审批 id 之外的进度字段；挂起审批按 run 查询，按钮出现前无需理解工具绑定。
  const pendingApprovalQuery = useQuery({
    queryKey: live2dKeys.pendingApproval(runId),
    queryFn: ({ signal }) => getPendingAgentApproval(runId, signal),
    enabled: runStatus === 'waiting_approval'
  })
  const pendingApproval = pendingApprovalQuery.data ?? null
  const pendingApprovals: AgentRunPanelApproval[] =
    runStatus !== 'waiting_approval'
      ? []
      : approvals.length > 0
        ? approvals
        : pendingApproval
          ? [approvalPanelEntry(pendingApproval)]
          : []

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusyAction(action)
    try {
      await operation()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.agentRun(runId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.pendingApproval(runId) })
      ])
    } catch (error) {
      notify({
        tone: 'danger',
        title: 'Agent 运行操作失败',
        message: error instanceof Error ? error.message.slice(0, 200) : '操作失败'
      })
    } finally {
      setBusyAction(null)
    }
  }

  const decide = (approvalId: string, decision: 'approved' | 'denied'): void => {
    void runAction(`approval:${approvalId}:${decision}`, () => decideAgentApproval(approvalId, { decision }))
  }

  const submitAnswers = (): void => {
    const payload = questions.map((question) => ({
      questionId: question.id,
      value: answers[question.id] ?? defaultAnswer(question)
    }))
    void runAction('answers', () => answerAgentRun(runId, { answers: payload }))
  }

  const submitSteer = (): void => {
    const text = steerText.trim()
    if (text.length === 0) return
    void runAction('steer', async () => {
      await steerAgentRun(runId, { text })
      setSteerText('')
    })
  }

  return (
    <section className={styles.panel} aria-label={title} data-testid={`agent-run-panel-${runId}`}>
      <header className={styles.header}>
        <h3 className={styles.title}>{title}</h3>
        <div className={styles.statusLine} role="status">
          <StatusPill label={statusLabel(runStatus)} tone={statusTone(runStatus)} />
          {hint ? <span className={styles.hint}>{hint}</span> : null}
        </div>
      </header>

      {progressLine !== null ? (
        <p className={styles.progressLine}>{progressLine}</p>
      ) : (
        <p className={styles.empty}>还没有运行事件。</p>
      )}

      {progressValue !== undefined ? <ProgressBar label="运行进度" value={progressValue} /> : null}

      {openQuestions.length > 0 ? (
        <div className={styles.block}>
          <h4 className={styles.blockTitle}>待确认问题</h4>
          <ul className={styles.events}>
            {openQuestions.map((question) => (
              <li key={question}>{question}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {eventViews.length > 0 ? (
        <TechnicalDetailsDisclosure summary="运行记录">
          <ol className={styles.events} aria-label="运行事件">
            {eventViews.map((view) => (
              <li key={view.key} className={styles.event}>
                <span className={styles.eventLabel}>
                  {view.seq !== null ? `#${view.seq} ` : ''}
                  {view.label}
                </span>
                {view.detail ? <span className={styles.eventDetail}>{view.detail}</span> : null}
              </li>
            ))}
          </ol>
        </TechnicalDetailsDisclosure>
      ) : null}

      {pendingApprovals.length > 0 ? (
        <div className={styles.block}>
          <h4 className={styles.blockTitle}>需要审批</h4>
          {pendingApprovals.map((approval) => (
            <div key={approval.id} className={styles.approval}>
              <div>
                <span className={styles.approvalTool}>{approval.toolId}</span>
                {approval.requiresProof ? <span className={styles.hint}>需要一次性证明</span> : null}
              </div>
              <div className={styles.row}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busyAction !== null}
                  onClick={() => decide(approval.id, 'approved')}
                >
                  批准
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busyAction !== null}
                  onClick={() => decide(approval.id, 'denied')}
                >
                  拒绝
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {runStatus === 'waiting_user' && questions.length > 0 ? (
        <div className={styles.block}>
          <h4 className={styles.blockTitle}>运行提问</h4>
          {questions.map((question) => {
            const value = answers[question.id] ?? defaultAnswer(question)
            return (
              <Field key={question.id} label={question.prompt}>
                {question.type === 'choice' ? (
                  <Select
                    value={value}
                    onValueChange={(next) => setAnswers((current) => ({ ...current, [question.id]: next }))}
                  >
                    {(question.options ?? []).map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </Select>
                ) : (
                  <TextField
                    value={value}
                    onValueChange={(next) => setAnswers((current) => ({ ...current, [question.id]: next }))}
                  />
                )}
              </Field>
            )
          })}
          <Button size="sm" disabled={busyAction !== null} onClick={submitAnswers}>
            提交回答
          </Button>
        </div>
      ) : null}

      <div className={styles.block}>
        <h4 className={styles.blockTitle}>运行控制</h4>
        <div className={styles.row}>
          <Button
            size="sm"
            variant="danger"
            disabled={terminal || busyAction !== null}
            onClick={() => void runAction('interrupt', () => interruptAgentRun(runId))}
          >
            中断
          </Button>
          <Button
            size="sm"
            variant="quiet"
            disabled={
              busyAction !== null || (runStatus !== 'waiting_user' && runStatus !== 'waiting_approval')
            }
            onClick={() => void runAction('resume', () => resumeAgentRun(runId))}
          >
            恢复
          </Button>
        </div>
        <Field label="引导指令">
          <TextField value={steerText} placeholder="补充约束或修正方向" onValueChange={setSteerText} />
        </Field>
        <Button
          size="sm"
          variant="secondary"
          disabled={busyAction !== null || steerText.trim().length === 0}
          onClick={submitSteer}
        >
          发送引导
        </Button>
      </div>

      {editRun ? (
        <div className={styles.block}>
          <h4 className={styles.blockTitle}>候选</h4>
          <div className={styles.row}>
            <StatusPill
              label={EDIT_RUN_STATUS_LABELS[editRun.status]}
              tone={EDIT_RUN_STATUS_TONES[editRun.status]}
            />
          </div>
          <div className={styles.row}>
            <Button
              size="sm"
              variant="primary"
              disabled={!canAccept}
              onClick={() => onAcceptEditRun?.(editRun.id)}
            >
              接受候选
            </Button>
            {canAccept && onRejectEditRun ? (
              <Button size="sm" variant="quiet" onClick={() => onRejectEditRun(editRun.id)}>
                拒绝候选
              </Button>
            ) : null}
          </div>
          {canAccept ? null : <p className={styles.empty}>{editRunBlockReason(editRun.status)}</p>}
        </div>
      ) : null}
    </section>
  )
}
