import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, HelpCircle, ListChecks, ShieldAlert, TriangleAlert } from 'lucide-react'
import {
  Button,
  ChatAssistantMark,
  ChatInteractionDock,
  ChatNoticeCard,
  ChatResultCard,
  ChatRunTrace,
  Field,
  ProgressBar,
  TextField,
  Toggle,
  useNotification,
  type ChatRunTraceStatus,
  type ChatRunTraceStep,
  type ChatRunTraceBody,
  type StatusTone
} from '@agent2live/ui-kit'
import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { useAgentRun } from '@renderer/shared'
import {
  buildAgentRunView,
  formatElapsed,
  runProgressOf,
  runStreamHint,
  type RunDensity,
  type RunPhase,
  type RunViewBody,
  type RunViewRow
} from '@studio/agent-run'
import { useAssetUrl } from '@studio/hooks'
import { failureText } from '@studio/components'
import { EDIT_RUN_STATUS_TONES } from '../../../edit-run-presentation'
import {
  answerAgentRun,
  decideAgentApproval,
  getPendingAgentApproval,
  queryKeys,
  resumeAgentRun,
  type AgentApprovalDto,
  type AgentRunStreamItem
} from '@studio/api'
import type { Live2DEditRunDto } from '../../../api/types'
import styles from './AgentRunPanel.module.scss'

export interface AgentRunPanelApproval {
  id: string
  toolId: string
  surface?: AgentApprovalDto['surface']
}

export interface AgentRunPanelEditRun {
  id: string
  status: Live2DEditRunDto['status']
}

export interface AgentRunPanelProps {
  runId: string
  /** 无障碍名称；同时也作为助手名，除非另外传 name。 */
  title?: string
  name?: string
  /** 运行的最终回答，接着轨迹下方渲染成同一助手回合的收尾正文。 */
  answer?: string | null
  /** 收尾正文与操作栏之间的结果内容（如候选卡片）。 */
  answerContent?: React.ReactNode
  answerActions?: React.ReactNode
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

const STATUS_LABELS: Record<AgentRunStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '等待审批',
  waiting_user: '等待回答',
  waiting_child: '等待子任务',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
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

const ACTIVE_STATUS_PROGRESS: Partial<Record<AgentRunStatus, string>> = {
  queued: '尚未开始',
  running: '运行中',
  waiting_approval: '等待批准工具调用',
  waiting_user: '等待回答',
  waiting_child: '等待子任务'
}

const EDIT_RUN_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

type StopStatus = 'cancelled' | 'failed' | 'unknown_outcome'

const STOP_CARD_TITLES: Record<StopStatus, string> = {
  cancelled: '已停止',
  failed: '运行失败',
  unknown_outcome: '结果未知'
}

/** 停止后的结果卡只说现场：运行时不允许恢复终态 run，也没有撤销接口。 */
function stopReasonText(status: StopStatus, errorCode: string | null): string | null {
  if (status === 'cancelled') return null
  if (status === 'unknown_outcome') return '连接中断，请确认保存状态。'
  return errorCode === null ? '可重新发起。' : `失败（${errorCode}），可重新发起。`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function statusLabel(status: AgentRunStatus): string {
  return STATUS_LABELS[status] ?? status
}

function statusTone(status: AgentRunStatus): StatusTone {
  return STATUS_TONES[status] ?? 'neutral'
}

/** 状态映射到轨迹图标：只有完成、失败、停止是终态，其余都按进行中展示。 */
function traceStatus(status: AgentRunStatus): ChatRunTraceStatus {
  if (status === 'completed') return 'completed'
  if (status === 'failed' || status === 'unknown_outcome') return 'error'
  if (status === 'cancelled') return 'stopped'
  return 'running'
}

function phaseStatus(status: RunPhase): ChatRunTraceStatus {
  if (status === 'settled') return 'completed'
  if (status === 'failed') return 'error'
  if (status === 'cancelled') return 'stopped'
  return 'running'
}

interface TraceAssetProps {
  body: Extract<RunViewBody, { kind: 'asset' }>
}

const TraceAsset: React.FC<TraceAssetProps> = ({ body }) => {
  const { url, mediaType, isLoading, error } = useAssetUrl(body.assetId)
  if (error) return <span>{body.filename}（无法读取）</span>
  if (!url || isLoading) return <span>{body.filename}（加载中）</span>
  if (body.image && mediaType && ['image/png', 'image/jpeg', 'image/webp'].includes(mediaType)) {
    return (
      <img src={url} alt={body.filename} style={{ maxWidth: '100%', maxHeight: 320, objectFit: 'contain' }} />
    )
  }
  return (
    <a href={url} download={body.filename}>
      {body.filename}
    </a>
  )
}

function traceBody(body: RunViewBody): ChatRunTraceBody {
  return body.kind === 'asset' ? { kind: 'asset', node: <TraceAsset body={body} /> } : body
}

function traceRows(rows: readonly RunViewRow[]): ChatRunTraceStep[] {
  return rows.map((row) => {
    const elapsed = row.elapsedMs === undefined ? null : formatElapsed(row.elapsedMs)
    return {
      id: row.key,
      label: row.label,
      status: phaseStatus(row.status),
      ...(row.icon === undefined ? {} : { icon: row.icon }),
      ...(row.detail === undefined ? {} : { detail: row.detail }),
      ...(row.body === undefined ? {} : { body: traceBody(row.body) }),
      ...(row.bodies === undefined ? {} : { bodies: row.bodies.map(traceBody) }),
      ...(elapsed === null ? {} : { elapsed }),
      ...(row.defaultOpen === undefined ? {} : { defaultOpen: row.defaultOpen }),
      ...(row.children === undefined ? {} : { children: traceRows(row.children) })
    }
  })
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
    ...(approval.surface ? { surface: approval.surface } : {})
  }
}

function editRunBlockReason(status: Live2DEditRunDto['status']): string {
  switch (status) {
    case 'stale':
      return '改动基于旧内容，请重新生成。'
    case 'failed':
      return '改动生成失败，请重新运行。'
    case 'accepted':
      return '改动已接受。'
    case 'rejected':
      return '改动已被拒绝。'
    case 'preview_ready':
      return '当前页面没有接受改动的操作。'
  }
}

export const AgentRunPanel: React.FC<AgentRunPanelProps> = ({
  runId,
  title = 'Agent 运行',
  name,
  answer = null,
  answerContent,
  answerActions,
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
  const [answers, setAnswers] = React.useState<Record<string, string>>({})
  const [traceOpen, setTraceOpen] = React.useState(false)

  const runStatus = run?.status ?? 'queued'
  const terminal = isTerminalRunStatus(runStatus)
  const trace = traceStatus(runStatus)

  React.useEffect(() => {
    onRunStatusChange?.(runStatus)
  }, [onRunStatusChange, runStatus])

  // 运行中只为了让耗时每秒走一格；终态后不再计时。
  const [clock, setClock] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (terminal) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [terminal])

  const startedAt = run === undefined ? NaN : Date.parse(run.createdAt)
  const finishedAt = run?.finishedAt ?? null
  const endedAt = terminal ? (finishedAt === null ? NaN : Date.parse(finishedAt)) : clock
  const totalElapsed =
    Number.isFinite(startedAt) && Number.isFinite(endedAt) ? formatElapsed(endedAt - startedAt) : null

  const questions = agentRunQuestions(events)
  const openQuestions = agentRunOpenQuestions(events)
  const hint = runStreamHint(streamStatus)
  const progressValue = runProgressOf(events) ?? undefined

  // 轨迹未展开时按紧凑档，展开后使用标准档；细节只由每一行自己的箭头控制。
  const density: RunDensity = !traceOpen ? 'compact' : 'standard'
  const runView = React.useMemo(
    () => buildAgentRunView({ events, density, terminal, now: clock }),
    [events, density, terminal, clock]
  )
  const rows = React.useMemo(() => traceRows(runView.rows), [runView.rows])

  React.useEffect(() => {
    onProgressChange?.(progressValue ?? null)
  }, [onProgressChange, progressValue])

  const canAccept = editRun?.status === 'preview_ready' && typeof onAcceptEditRun === 'function'
  const stopStatus: StopStatus | null =
    runStatus === 'cancelled' || runStatus === 'failed' || runStatus === 'unknown_outcome' ? runStatus : null
  const stopReason = stopStatus === null ? null : stopReasonText(stopStatus, run?.errorCode ?? null)
  const paused = runStatus === 'waiting_user' || runStatus === 'waiting_approval'
  const progressLine = runView.headline ?? ACTIVE_STATUS_PROGRESS[runStatus] ?? null

  // 审批可能来自当前 run 或正在等待的子 run；父级等待子任务时也要展示并轮询。
  const approvalWaiting = runStatus === 'waiting_approval' || runStatus === 'waiting_child'
  const pendingApprovalQuery = useQuery({
    queryKey: queryKeys.pendingApproval(runId),
    queryFn: ({ signal }) => getPendingAgentApproval(runId, signal),
    enabled: approvalWaiting,
    refetchInterval: runStatus === 'waiting_child' ? 2_000 : false
  })
  const pendingApprovals = inlineApprovals(approvalWaiting, approvals, pendingApprovalQuery.data ?? null)

  const runAction = async (action: string, operation: () => Promise<unknown>): Promise<void> => {
    setBusyAction(action)
    try {
      await operation()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.pendingApproval(runId) })
      ])
    } catch (error) {
      notify({
        tone: 'danger',
        title: '运行操作失败',
        message: failureText(error)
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

  return (
    <div className={styles.panel} aria-label={title} data-testid={`agent-run-panel-${runId}`}>
      <span className={styles.live} role="status" aria-live="polite">
        {statusLabel(runStatus)}
        {hint === null ? '' : `，${hint}`}
      </span>

      <div className={styles.group}>
        <div className={styles.nameRow}>
          <ChatAssistantMark />
          <span className={styles.name}>{name ?? title}</span>
          <span className={styles.spacer} />
        </div>

        <ChatRunTrace
          label={progressLine ?? '还没有运行事件'}
          {...(totalElapsed === null ? {} : { elapsed: totalElapsed })}
          status={trace}
          steps={rows}
          expanded={traceOpen}
          onExpandedChange={setTraceOpen}
        >
          {hint === null ? null : <p className={styles.traceHint}>{hint}</p>}
          {progressValue === undefined ? null : (
            <div className={styles.traceProgress}>
              <ProgressBar label="运行进度" value={progressValue} />
            </div>
          )}
          {paused ? (
            <div className={styles.traceActions}>
              <Button
                variant="quiet"
                className={styles.link!}
                disabled={busyAction !== null}
                onClick={() => void runAction('resume', () => resumeAgentRun(runId))}
              >
                继续这一任务
                <ArrowRight size={12} aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </ChatRunTrace>
      </div>

      {answer === null || answer.length === 0 ? (
        answerContent === undefined ? null : (
          <div className={styles.answer} data-testid="agent-run-answer">
            {answerContent}
          </div>
        )
      ) : (
        <div className={styles.answer} data-testid="agent-run-answer">
          <p className={styles.answerText}>{answer}</p>
          {answerContent}
          {answerActions === undefined ? null : <div className={styles.answerActions}>{answerActions}</div>}
        </div>
      )}

      <ChatInteractionDock>
        {pendingApprovals.length > 0 ? (
          <div className={styles.cards}>
            {pendingApprovals.map((approval) => (
              <ChatNoticeCard
                key={approval.id}
                tone="warning"
                icon={<ShieldAlert size={16} />}
                title="需要许可"
                meta="仅本次调用有效"
                actions={
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busyAction !== null}
                      onClick={() => decide(approval.id, 'approved')}
                    >
                      允许
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={busyAction !== null}
                      onClick={() => decide(approval.id, 'denied')}
                    >
                      拒绝
                    </Button>
                  </>
                }
              >
                允许「{approval.toolId}」在本任务内执行。
              </ChatNoticeCard>
            ))}
          </div>
        ) : null}

        {runStatus === 'waiting_user' && questions.length > 0 ? (
          <div className={styles.cards}>
            <ChatNoticeCard
              tone="accent"
              icon={<HelpCircle size={16} />}
              title="需要确认"
              meta="等待回答"
              note="选择一项，或直接输入"
              actions={
                <Button size="sm" variant="primary" disabled={busyAction !== null} onClick={submitAnswers}>
                  提交回答
                </Button>
              }
            >
              {questions.map((question) => {
                const value = answers[question.id] ?? defaultAnswer(question)
                if (question.options !== undefined && question.options.length > 0) {
                  return (
                    <div key={question.id} className={styles.question}>
                      <p className={styles.questionText}>{question.prompt}</p>
                      <div className={styles.options}>
                        {question.options.map((option) => (
                          <Toggle
                            key={option}
                            pressed={value === option}
                            className={styles.option!}
                            onPressedChange={() =>
                              setAnswers((current) => ({ ...current, [question.id]: option }))
                            }
                          >
                            {option}
                          </Toggle>
                        ))}
                      </div>
                    </div>
                  )
                }
                return (
                  <Field key={question.id} label={question.prompt}>
                    <TextField
                      value={value}
                      onValueChange={(next) => setAnswers((current) => ({ ...current, [question.id]: next }))}
                    />
                  </Field>
                )
              })}
            </ChatNoticeCard>
          </div>
        ) : null}
      </ChatInteractionDock>

      {stopStatus === null ? null : (
        <div className={styles.cards}>
          <ChatResultCard
            icon={<TriangleAlert size={16} className={styles.stopIcon} />}
            title={STOP_CARD_TITLES[stopStatus as StopStatus]}
            {...(totalElapsed === null ? {} : { meta: totalElapsed })}
          >
            {stopReason === null ? null : <p className={styles.cardText}>{stopReason}</p>}
          </ChatResultCard>
        </div>
      )}

      {openQuestions.length > 0 ? (
        <div className={styles.cards}>
          <ChatNoticeCard tone="accent" icon={<ListChecks size={16} />} title="待确认问题">
            <ul className={styles.questionList}>
              {openQuestions.map((question) => (
                <li key={question}>{question}</li>
              ))}
            </ul>
          </ChatNoticeCard>
        </div>
      ) : null}

      {editRun === null ? null : (
        <div className={styles.cards}>
          <ChatResultCard
            icon={<span className={styles.editStatusDot} data-tone={EDIT_RUN_STATUS_TONES[editRun.status]} />}
            title={`改动 · ${EDIT_RUN_STATUS_LABELS[editRun.status]}`}
            meta={statusLabel(runStatus)}
            actions={
              <>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canAccept}
                  onClick={() => onAcceptEditRun?.(editRun.id)}
                >
                  接受改动
                </Button>
                {canAccept && onRejectEditRun !== undefined ? (
                  <Button size="sm" variant="quiet" onClick={() => onRejectEditRun(editRun.id)}>
                    拒绝改动
                  </Button>
                ) : null}
              </>
            }
          >
            <p className={styles.cardText}>{editRunBlockReason(editRun.status)}</p>
          </ChatResultCard>
        </div>
      )}
    </div>
  )
}

function inlineApprovals(
  waiting: boolean,
  approvals: AgentRunPanelApproval[],
  pending: AgentApprovalDto | null
): AgentRunPanelApproval[] {
  if (!waiting) return []
  const items = approvals.length > 0 ? approvals : pending === null ? [] : [approvalPanelEntry(pending)]
  return items.filter((item) => item.surface !== 'review')
}
