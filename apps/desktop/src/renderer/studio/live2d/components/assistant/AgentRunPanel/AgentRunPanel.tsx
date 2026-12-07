import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  ChevronRight,
  HelpCircle,
  ListChecks,
  ShieldAlert,
  Square,
  TriangleAlert
} from 'lucide-react'
import {
  Button,
  ChatAssistantMark,
  ChatNoticeCard,
  ChatResultCard,
  ChatRunTrace,
  Field,
  Icon,
  ProgressBar,
  TextField,
  useNotification,
  type ChatRunTraceStatus,
  type ChatRunTraceStep,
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
  /** 无障碍名称；同时也作为助手名，除非另外传 name。 */
  title?: string
  name?: string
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
  at: number | null
}

/** 轨迹展开时最多列三步，其余折成一行，与设计稿的折叠规则一致。 */
const TRACE_STEP_LIMIT = 3

/** 原始事件只保留最近 12 条，避免长跑占满右栏。 */
const EVENT_LIMIT = 12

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

const EVENT_LABELS: Record<string, string> = {
  'message.delta': '输出文本',
  status: '状态',
  'tool.call.requested': '工具调用',
  'tool.call.prepared': '工具准备',
  'tool.call.decided': '调用决策',
  'tool.call.started': '工具执行',
  'tool.call.completed': '工具完成',
  'tool.result': '工具结果',
  'user.message': '用户输入',
  'assistant.message': '模型回复',
  proposal: '改动',
  'child.result': '子任务结果',
  checkpoint: '检查点',
  usage: '用量',
  'budget.warning': '预算提示',
  'budget.soft_stop': '进入预算收尾',
  error: '错误'
}

const RUN_PROGRESS_LABELS: Record<string, string> = {
  'tool.call.requested': '准备工具调用',
  'tool.call.prepared': '校验工具参数',
  'tool.call.decided': '确定工具调用',
  'tool.call.started': '执行工具',
  'tool.call.completed': '完成工具执行',
  'tool.result': '收到工具结果',
  'user.message': '收到输入',
  'assistant.message': '生成回复',
  'message.delta': '输出回复',
  proposal: '生成改动',
  'child.result': '子任务返回',
  checkpoint: '保存检查点',
  'budget.warning': '预算接近上限',
  'budget.soft_stop': '预算收尾',
  error: '运行失败'
}

const STATUS_PHASE_LABELS: Record<string, string> = {
  thinking: '思考中'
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

const EDIT_RUN_STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

const TERMINAL_STATUSES = new Set<AgentRunStatus>(['completed', 'failed', 'cancelled', 'unknown_outcome'])

type StopStatus = 'cancelled' | 'failed' | 'unknown_outcome'

const STOP_CARD_TITLES: Record<StopStatus, string> = {
  cancelled: '已停止',
  failed: '运行失败',
  unknown_outcome: '结果未知'
}

/** 停止后的结果卡只说现场：运行时不允许恢复终态 run，也没有撤销接口。 */
function stopReasonText(status: StopStatus, errorCode: string | null): string {
  if (status === 'cancelled') return '已保存的部分会保留。'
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

/** 设计稿只出现秒级耗时；超过一分钟按分显示，避免长跑时数字过长。 */
function formatElapsed(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null
  const seconds = ms / 1000
  if (seconds < 10) return `${seconds.toFixed(1)}s`
  if (seconds < 60) return `${String(Math.round(seconds))}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${String(minutes)}m`
  return `${String(Math.floor(minutes / 60))}h`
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
        detail: eventDetail(kind, item.event.payload),
        at: Number.isFinite(item.event.emittedAt) ? item.event.emittedAt : null
      })
      continue
    }
    if (item.kind === 'live') {
      const kind = item.event.kind
      views.push({
        key: `live:${index}`,
        seq: null,
        label: EVENT_LABELS[kind] ?? kind,
        detail: eventDetail(kind, item.event.payload),
        at: Number.isFinite(item.event.emittedAt) ? item.event.emittedAt : null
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

function streamHint(status: AgentRunStreamStatus): string | null {
  if (status === 'reconnecting') {
    return '连接中断，正在重连'
  }
  if (status === 'error') return '连接中断，正在重新获取状态'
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
  const [logOpen, setLogOpen] = React.useState(false)

  const runStatus = run?.status ?? 'queued'
  const terminal = TERMINAL_STATUSES.has(runStatus)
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
  const hint = streamHint(streamStatus)
  const eventViews = agentRunEventViews(events)
  const recentViews = eventViews.slice(-EVENT_LIMIT)
  const progressLine = latestRunProgress(events) ?? ACTIVE_STATUS_PROGRESS[runStatus] ?? null
  const progressValue = runtimeProgressValue(events)
  React.useEffect(() => {
    onProgressChange?.(progressValue ?? null)
  }, [onProgressChange, progressValue])

  const canAccept = editRun?.status === 'preview_ready' && typeof onAcceptEditRun === 'function'
  const stopStatus: StopStatus | null =
    runStatus === 'cancelled' || runStatus === 'failed' || runStatus === 'unknown_outcome' ? runStatus : null
  const stopReason = stopStatus === null ? null : stopReasonText(stopStatus, run?.errorCode ?? null)
  const paused = runStatus === 'waiting_user' || runStatus === 'waiting_approval'

  // 轨迹里最多三步：最后一步是当前状态，往前的都算已完成。
  const traceSteps: ChatRunTraceStep[] = (() => {
    const visible = eventViews.slice(-TRACE_STEP_LIMIT)
    return visible.map((view, index) => {
      const isLast = index === visible.length - 1
      const next = visible[index + 1]
      const stopAt = next?.at ?? (isLast && !terminal ? clock : null)
      const elapsed = view.at === null || stopAt === null ? null : formatElapsed(stopAt - view.at)
      return {
        id: view.key,
        label: view.label,
        status: isLast ? trace : 'completed',
        ...(elapsed === null ? {} : { elapsed })
      }
    })
  })()
  const hiddenSteps = eventViews.length - traceSteps.length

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
        title: '运行操作失败',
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
          {terminal ? null : (
            <Icon
              interactive
              label="停止"
              size={22}
              glyphSize={12}
              tone={busyAction === null ? 'secondary' : 'current'}
              disabled={busyAction !== null}
              onClick={() => void runAction('interrupt', () => interruptAgentRun(runId))}
            >
              <Square />
            </Icon>
          )}
        </div>

        <ChatRunTrace
          label={progressLine ?? '还没有运行事件'}
          {...(totalElapsed === null ? {} : { elapsed: totalElapsed })}
          status={trace}
          steps={traceSteps}
          {...(hiddenSteps <= 0 ? {} : { moreLabel: `其余 ${String(hiddenSteps)} 步` })}
          {...(eventViews.length === 0
            ? {}
            : {
                action: (
                  <button type="button" className={styles.link} onClick={() => setLogOpen((value) => !value)}>
                    {logOpen ? '收起记录' : '运行记录'}
                    <ChevronRight size={12} aria-hidden="true" />
                  </button>
                )
              })}
        >
          {hint === null ? null : <p className={styles.traceHint}>{hint}</p>}
          {progressValue === undefined ? null : (
            <div className={styles.traceProgress}>
              <ProgressBar label="运行进度" value={progressValue} />
            </div>
          )}
          {logOpen ? (
            <ol className={styles.log} aria-label="运行事件">
              {recentViews.map((view) => (
                <li key={view.key} className={styles.logItem}>
                  <span className={styles.logLabel}>
                    {view.seq === null ? '' : `#${String(view.seq)} `}
                    {view.label}
                  </span>
                  {view.detail === null ? null : <span className={styles.logDetail}>{view.detail}</span>}
                </li>
              ))}
            </ol>
          ) : null}
          {paused ? (
            <div className={styles.traceActions}>
              <button
                type="button"
                className={styles.link}
                disabled={busyAction !== null}
                onClick={() => void runAction('resume', () => resumeAgentRun(runId))}
              >
                继续这一任务
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {terminal ? null : (
            <div className={styles.steer}>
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
          )}
        </ChatRunTrace>
      </div>

      {pendingApprovals.length > 0 ? (
        <div className={styles.cards}>
          {pendingApprovals.map((approval) => (
            <ChatNoticeCard
              key={approval.id}
              tone="warning"
              icon={<ShieldAlert size={16} />}
              title="需要许可"
              meta="本次任务内有效"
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
              {approval.requiresProof ? '需要一次性证明。' : ''}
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
                        <button
                          key={option}
                          type="button"
                          className={styles.option}
                          aria-pressed={value === option}
                          onClick={() => setAnswers((current) => ({ ...current, [question.id]: option }))}
                        >
                          {option}
                        </button>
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

      {stopReason === null ? null : (
        <div className={styles.cards}>
          <ChatResultCard
            icon={<TriangleAlert size={16} className={styles.stopIcon} />}
            title={STOP_CARD_TITLES[stopStatus as StopStatus]}
            {...(totalElapsed === null ? {} : { meta: totalElapsed })}
          >
            <p className={styles.cardText}>{stopReason}</p>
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
