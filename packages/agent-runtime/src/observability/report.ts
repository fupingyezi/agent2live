import type {
  AgentActionLogEntry,
  AgentAuditAnomaly,
  AgentAuditReport,
  AgentApprovalCounts,
  AgentBudgetSnapshot,
  AgentGuardrailLayer,
  AgentGuardrailSummary,
  AgentRunReplayBundle,
  AgentToolSummary,
  AgentToolUsage
} from '@agent2live/contracts'
import type { PendingApproval } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'
import { eventRecord, stringField } from '../harness/event-payload'
import type { RunProjection } from './project'

/** 工具阻断率阈值：超过后提示疑似注入或越权尝试。 */
export const TOOL_BLOCK_RATE_ALERT = 0.2
/** 连续工具失败阈值：达到后提示工具实现或外部服务异常。 */
export const CONSECUTIVE_FAILURE_ALERT = 5
/** 相同工具与参数重复次数阈值：达到后提示模型陷入工具调用循环。 */
export const REPEATED_TOOL_CALL_ALERT = 3
/** 预算使用率提醒阈值，与运行时 budget.warning 的判定比例一致。 */
export const AUDIT_BUDGET_WARNING_RATIO = 0.8

export function countApprovals(approvals: readonly PendingApproval[]): AgentApprovalCounts {
  const counts: AgentApprovalCounts = { pending: 0, approved: 0, denied: 0, expired: 0 }
  for (const approval of approvals) counts[approval.status] += 1
  return counts
}

function percentText(rate: number): string {
  return `${Math.round(rate * 100)}%`
}

function roundRate(rate: number): number {
  return Math.round(rate * 1000) / 1000
}

function longestFailureStreak(actionLog: readonly AgentActionLogEntry[]): number {
  let current = 0
  let longest = 0
  for (const entry of actionLog) {
    if (entry.eventType !== 'tool_result') continue
    current = entry.toolResult?.ok === false ? current + 1 : 0
    if (current > longest) longest = current
  }
  return longest
}

interface RepeatedCallGroup {
  tool: string
  count: number
}

function repeatedCalls(actionLog: readonly AgentActionLogEntry[]): RepeatedCallGroup[] {
  const groups = new Map<string, RepeatedCallGroup>()
  for (const entry of actionLog) {
    const toolCall = entry.toolCall
    if (entry.eventType !== 'tool_call' || !toolCall || toolCall.argsHash === null) continue
    const key = `${toolCall.tool}\u0000${toolCall.argsHash}`
    const existing = groups.get(key)
    if (existing) existing.count += 1
    else groups.set(key, { tool: toolCall.tool, count: 1 })
  }
  return [...groups.values()].filter((group) => group.count >= REPEATED_TOOL_CALL_ALERT)
}

function toolAnomalies(actionLog: readonly AgentActionLogEntry[], runId: string): AgentAuditAnomaly[] {
  const anomalies: AgentAuditAnomaly[] = []
  const calls = actionLog.filter((entry) => entry.eventType === 'tool_call')
  const blocked = calls.filter((entry) => entry.toolCall?.decision === 'blocked').length
  if (calls.length > 0 && blocked / calls.length > TOOL_BLOCK_RATE_ALERT) {
    const rate = blocked / calls.length
    anomalies.push({
      kind: 'tool_block_rate',
      severity: 'warning',
      runId,
      message: `工具阻断率 ${percentText(rate)}（${blocked}/${calls.length}）`,
      details: { blocked, total: calls.length, rate: roundRate(rate) }
    })
  }
  const streak = longestFailureStreak(actionLog)
  if (streak >= CONSECUTIVE_FAILURE_ALERT) {
    anomalies.push({
      kind: 'consecutive_tool_failures',
      severity: 'warning',
      runId,
      message: `连续 ${streak} 次工具失败`,
      details: { streak }
    })
  }
  for (const repeated of repeatedCalls(actionLog)) {
    anomalies.push({
      kind: 'repeated_tool_call',
      severity: 'warning',
      runId,
      message: `工具 ${repeated.tool} 使用相同参数调用 ${repeated.count} 次`,
      details: { tool: repeated.tool, count: repeated.count }
    })
  }
  return anomalies
}

function reasonOf(event: PersistedAgentEvent): string {
  return stringField(eventRecord(event), 'reason') ?? 'unknown'
}

function lastEventOfKind(
  events: readonly PersistedAgentEvent[],
  kind: PersistedAgentEvent['kind']
): PersistedAgentEvent | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.kind === kind) return event
  }
  return null
}

function billableUsedOf(budget: AgentBudgetSnapshot): number {
  const cached = Math.min(Math.max(0, budget.cachedInputTokens), Math.max(0, budget.inputTokens))
  return budget.inputTokens - cached + budget.outputTokens
}

function highestUsageRatio(budget: AgentBudgetSnapshot): [string, number] | null {
  const ratios: Array<[string, number]> = []
  if (budget.tokenBudget !== null && budget.tokenBudget > 0) {
    ratios.push(['tokens', billableUsedOf(budget) / budget.tokenBudget])
  }
  const over = ratios
    .filter(([, ratio]) => ratio >= AUDIT_BUDGET_WARNING_RATIO)
    .sort((left, right) => right[1] - left[1])
  return over[0] ?? null
}

function budgetAnomalies(projection: RunProjection, runId: string): AgentAuditAnomaly[] {
  const events = projection.input.events
  const exhausted = lastEventOfKind(events, 'budget.exhausted')
  if (exhausted) {
    const reason = reasonOf(exhausted)
    return [
      {
        kind: 'budget_exhausted',
        severity: 'critical',
        runId,
        message: `预算耗尽（${reason}）`,
        details: { reason }
      }
    ]
  }
  const warning = lastEventOfKind(events, 'budget.warning')
  const over = highestUsageRatio(projection.finalBudget)
  if (!warning && !over) return []
  const reason = warning ? reasonOf(warning) : over![0]
  const rate = over ? roundRate(over[1]) : null
  return [
    {
      kind: 'budget_high_usage',
      severity: 'warning',
      runId,
      message: rate === null ? `预算接近上限（${reason}）` : `预算使用 ${percentText(rate)}（${reason}）`,
      details: { reason, ...(rate === null ? {} : { rate }) }
    }
  ]
}

export function detectAnomalies(projection: RunProjection): AgentAuditAnomaly[] {
  const runId = projection.input.run.id
  return [...toolAnomalies(projection.actionLog, runId), ...budgetAnomalies(projection, runId)]
}

export function buildAuditReport(projection: RunProjection): AgentAuditReport {
  const toolCalls = projection.actionLog.filter((entry) => entry.eventType === 'tool_call')
  return {
    sessionId: projection.input.run.sessionId,
    runId: projection.input.run.id,
    totalEvents: projection.input.events.length,
    guardrailBlocks: projection.actionLog.filter((entry) => entry.eventType === 'guardrail_block').length,
    toolCalls: toolCalls.length,
    blockedTools: toolCalls.filter((entry) => entry.toolCall?.decision === 'blocked').length,
    approvals: countApprovals(projection.input.approvals),
    errors: projection.input.events.filter((event) => event.kind === 'error').length,
    finalBudget: projection.finalBudget,
    anomalies: detectAnomalies(projection)
  }
}

export function summarizeGuardrails(
  actionLog: readonly AgentActionLogEntry[],
  approvals: readonly PendingApproval[]
): AgentGuardrailSummary {
  const byLayer: Record<AgentGuardrailLayer, number> = { input: 0, output: 0, tool: 0, policy: 0 }
  let totalBlocks = 0
  for (const entry of actionLog) {
    if (entry.eventType !== 'guardrail_block' || !entry.guardrail) continue
    totalBlocks += 1
    byLayer[entry.guardrail.layer] += 1
  }
  const calls = actionLog.filter((entry) => entry.eventType === 'tool_call')
  const blocked = calls.filter((entry) => entry.toolCall?.decision === 'blocked').length
  return {
    totalBlocks,
    byLayer,
    approvals: countApprovals(approvals),
    toolBlockRate: calls.length === 0 ? null : roundRate(blocked / calls.length)
  }
}

export function summarizeTools(actionLog: readonly AgentActionLogEntry[]): AgentToolSummary {
  const byTool = new Map<string, AgentToolUsage>()
  const ensure = (tool: string): AgentToolUsage => {
    const existing = byTool.get(tool)
    if (existing) return existing
    const created: AgentToolUsage = { tool, total: 0, blocked: 0, failed: 0 }
    byTool.set(tool, created)
    return created
  }
  for (const entry of actionLog) {
    if (entry.eventType === 'tool_call' && entry.toolCall) {
      const row = ensure(entry.toolCall.tool)
      row.total += 1
      if (entry.toolCall.decision === 'blocked') row.blocked += 1
    }
    if (entry.eventType === 'tool_result' && entry.toolResult?.tool && !entry.toolResult.ok) {
      ensure(entry.toolResult.tool).failed += 1
    }
  }
  const rows = [...byTool.values()].sort(
    (left, right) => right.total - left.total || left.tool.localeCompare(right.tool)
  )
  return {
    total: rows.reduce((sum, row) => sum + row.total, 0),
    blocked: rows.reduce((sum, row) => sum + row.blocked, 0),
    failed: rows.reduce((sum, row) => sum + row.failed, 0),
    byTool: rows
  }
}

function mergeBudgets(total: AgentBudgetSnapshot | null, next: AgentBudgetSnapshot): AgentBudgetSnapshot {
  if (total === null) {
    return { ...next, tokenBudget: null }
  }
  return {
    stepsUsed: total.stepsUsed + next.stepsUsed,
    toolCallsUsed: total.toolCallsUsed + next.toolCallsUsed,
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    cachedInputTokens: total.cachedInputTokens + next.cachedInputTokens,
    elapsedMs: total.elapsedMs + next.elapsedMs,
    tokenBudget: null
  }
}

interface ReportAccumulator {
  totalEvents: number
  guardrailBlocks: number
  toolCalls: number
  blockedTools: number
  approvals: AgentApprovalCounts
  errors: number
  finalBudget: AgentBudgetSnapshot | null
  anomalies: AgentAuditAnomaly[]
}

function accumulateReport(acc: ReportAccumulator, report: AgentAuditReport): void {
  acc.totalEvents += report.totalEvents
  acc.guardrailBlocks += report.guardrailBlocks
  acc.toolCalls += report.toolCalls
  acc.blockedTools += report.blockedTools
  acc.errors += report.errors
  acc.approvals.pending += report.approvals.pending
  acc.approvals.approved += report.approvals.approved
  acc.approvals.denied += report.approvals.denied
  acc.approvals.expired += report.approvals.expired
  acc.anomalies.push(...report.anomalies)
  if (report.finalBudget !== null) {
    acc.finalBudget = mergeBudgets(acc.finalBudget, report.finalBudget)
  }
}

/** 会话级报告把各 run 的计数与用量相加；预算上限是 run 级配置，汇总值只保留消耗类字段。 */
export function aggregateSessionReport(
  sessionId: string,
  bundles: readonly AgentRunReplayBundle[]
): AgentAuditReport {
  const acc: ReportAccumulator = {
    totalEvents: 0,
    guardrailBlocks: 0,
    toolCalls: 0,
    blockedTools: 0,
    approvals: { pending: 0, approved: 0, denied: 0, expired: 0 },
    errors: 0,
    finalBudget: null,
    anomalies: []
  }
  for (const bundle of bundles) accumulateReport(acc, bundle.report)
  return { sessionId, runId: null, ...acc }
}
