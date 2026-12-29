import type {
  AgentActionLogEntry,
  AgentActionType,
  AgentBudgetSnapshot,
  AgentGuardrailLayer,
  AgentGuardrailLog,
  AgentIntegrity,
  AgentReplayEntry,
  AgentRiskLevel,
  AgentRunAuditSummary,
  AgentToolCallDecision,
  AgentToolCallLog
} from '@agent2live/contracts'
import type { AgentRunRecord, PendingApproval, ToolCallRecord } from '../ports/store'
import type { CheckpointBudget } from '../events/chunks'
import type { PersistedAgentEvent } from '../events/types'
import { eventRecord, stringField } from '../harness/event-payload'
import { verifyEventChain } from '../replay/rebuild'
import type { ToolSideEffect } from '../tools/definition'
import { digestToolResult, sanitizeToolArguments, truncateText } from './sanitize'
import type { ObservabilityInput } from './types'

type PolicyOutcome = 'allow' | 'require_approval' | 'deny'

export interface DecidedRecord {
  outcome: PolicyOutcome
  rule: string
}

/** 单次模型工具调用的合并视图：参数、决策、审批与结果都按 callId 汇总到同一份记录。 */
export interface CallDetails {
  callId: string
  tool: string
  argumentsJson: string | null
  inputHash: string | null
  decided: DecidedRecord[]
  invocation: ToolCallRecord | null
  approval: PendingApproval | null
  resultOk: boolean | null
  resultCode: string | null
}

/** 单 run 的完整投影结果；报告与监控快照都从这里派生，不重复扫描事件。 */
export interface RunProjection {
  input: ObservabilityInput
  calls: Map<string, CallDetails>
  summary: AgentRunAuditSummary
  integrity: AgentIntegrity
  actionLog: AgentActionLogEntry[]
  timeline: AgentReplayEntry[]
  finalBudget: AgentBudgetSnapshot
  lastSeq: number
}

type ActionBody = Partial<
  Pick<
    AgentActionLogEntry,
    'plan' | 'toolCall' | 'toolResult' | 'guardrail' | 'decision' | 'approval' | 'error'
  >
>

interface EventAction {
  entries: AgentActionLogEntry[]
  summary: string
  actionType: AgentActionType | null
}

interface ActionContext {
  input: ObservabilityInput
  calls: Map<string, CallDetails>
}

interface GuardrailSpec {
  layer: AgentGuardrailLayer
  reason: string
}

const TOOL_RESULT_GUARDRAILS: Record<string, GuardrailSpec> = {
  AGENT_TOOL_NOT_ALLOWED: { layer: 'policy', reason: '工具不在白名单' },
  PERMISSION_DENIED: { layer: 'policy', reason: '权限策略拒绝' },
  TOOL_SCOPE_DENIED: { layer: 'policy', reason: '作用域不匹配' },
  TOOL_BASE_REQUIRED: { layer: 'policy', reason: '缺少基底 hash' },
  TOOL_BASE_MISMATCH: { layer: 'policy', reason: '基底 hash 不匹配' },
  TOOL_APPROVAL_DENIED: { layer: 'policy', reason: '审批被拒绝' },
  TOOL_INPUT_INVALID: { layer: 'input', reason: '工具参数校验失败' },
  TOOL_NOT_FOUND: { layer: 'tool', reason: '工具未注册' }
}

const ERROR_GUARDRAILS: Record<string, GuardrailSpec> = {
  PROVIDER_CONTENT_FILTERED: { layer: 'output', reason: 'Provider 内容过滤' },
  AGENT_COMPLETION_GUARD_FAILED: { layer: 'policy', reason: '完成守卫拒绝交付' }
}

function isoTimeOf(ms: number): string {
  return new Date(ms).toISOString()
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function numberAt(record: Record<string, unknown> | null, key: string): number | null {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonNegative(value: number | null): number {
  return value !== null && value > 0 ? value : 0
}

function isPolicyOutcome(value: string | null): value is PolicyOutcome {
  return value === 'allow' || value === 'require_approval' || value === 'deny'
}

/** 运行摘要对外使用 ISO 时间；运行中的 run 没有时长，不按当前时间推算。 */
export function runAuditSummaryOf(run: AgentRunRecord): AgentRunAuditSummary {
  return {
    id: run.id,
    sessionId: run.sessionId,
    parentRunId: run.parentRunId,
    causedByRunId: run.causedByRunId,
    depth: run.depth,
    definitionId: run.definitionId,
    definitionVersion: run.definitionVersion,
    scope: run.scope,
    status: run.status,
    errorCode: run.errorCode,
    createdAt: isoTimeOf(run.createdAt),
    finishedAt: run.finishedAt === null ? null : isoTimeOf(run.finishedAt),
    durationMs: run.finishedAt === null ? null : Math.max(0, run.finishedAt - run.createdAt),
    provider:
      run.provider === null
        ? null
        : { connectionId: run.provider.connectionId, modelId: run.provider.modelId }
  }
}

function createCallDetails(callId: string): CallDetails {
  return {
    callId,
    tool: callId,
    argumentsJson: null,
    inputHash: null,
    decided: [],
    invocation: null,
    approval: null,
    resultOk: null,
    resultCode: null
  }
}

function ensureCallDetails(calls: Map<string, CallDetails>, callId: string): CallDetails {
  const existing = calls.get(callId)
  if (existing) return existing
  const created = createCallDetails(callId)
  calls.set(callId, created)
  return created
}

function collectRequestedTool(calls: Map<string, CallDetails>, payload: Record<string, unknown>): void {
  const call = recordOf(payload.call)
  const id = stringField(call, 'id')
  if (id === null) return
  const details = ensureCallDetails(calls, id)
  const name = stringField(call, 'name')
  const args = stringField(call, 'argumentsJson')
  if (name !== null) details.tool = name
  if (args !== null) details.argumentsJson = args
}

function collectCallTransition(
  calls: Map<string, CallDetails>,
  callId: string,
  kind: PersistedAgentEvent['kind'],
  payload: Record<string, unknown>
): void {
  if (kind === 'tool.call.prepared') {
    const hash = stringField(payload, 'inputHash')
    if (hash !== null) ensureCallDetails(calls, callId).inputHash = hash
    return
  }
  if (kind === 'tool.call.decided') {
    const outcome = stringField(payload, 'outcome')
    const rule = stringField(payload, 'rule')
    if (rule !== null && isPolicyOutcome(outcome)) {
      ensureCallDetails(calls, callId).decided.push({ outcome, rule })
    }
    return
  }
  if (kind === 'tool.result') {
    const digest = digestToolResult(payload.result)
    const details = ensureCallDetails(calls, callId)
    details.resultOk = digest.ok
    details.resultCode = digest.errorCode
  }
}

function collectCallEvent(calls: Map<string, CallDetails>, event: PersistedAgentEvent): void {
  const payload = eventRecord(event)
  if (!payload) return
  if (event.kind === 'tool.call.requested') {
    collectRequestedTool(calls, payload)
    return
  }
  const callId = stringField(payload, 'callId')
  if (callId === null) return
  collectCallTransition(calls, callId, event.kind, payload)
}

function collectCalls(input: ObservabilityInput): Map<string, CallDetails> {
  const calls = new Map<string, CallDetails>()
  for (const event of input.events) collectCallEvent(calls, event)
  for (const invocation of input.invocations) {
    const details = ensureCallDetails(calls, invocation.callId)
    details.invocation = invocation
    if (details.inputHash === null) details.inputHash = invocation.inputHash
    if (details.tool === invocation.callId) details.tool = invocation.toolId
  }
  for (const approval of input.approvals) {
    ensureCallDetails(calls, approval.toolCallId).approval = approval
  }
  return calls
}

function decisionOf(call: CallDetails): AgentToolCallDecision {
  if (call.decided.some((entry) => entry.outcome === 'deny')) return 'blocked'
  if (call.decided.some((entry) => entry.outcome === 'require_approval')) {
    if (call.approval?.status === 'approved') return 'approved'
    if (call.approval?.status === 'denied' || call.approval?.status === 'expired') return 'blocked'
    return 'pending'
  }
  if (call.decided.some((entry) => entry.outcome === 'allow')) return 'allowed'
  if (call.invocation) {
    if (call.invocation.status === 'denied') return 'blocked'
    if (call.invocation.status === 'pending_approval') return 'pending'
    return 'allowed'
  }
  return call.resultOk === false ? 'blocked' : 'pending'
}

function lastRuleOf(call: CallDetails): string | null {
  const decided = call.decided.at(-1)
  if (decided) return decided.rule
  return call.invocation?.policyRule ?? null
}

function riskLevelOf(sideEffect: ToolSideEffect | null): AgentRiskLevel {
  if (sideEffect === 'none' || sideEffect === 'read') return 'read'
  if (sideEffect === 'proposal') return 'low'
  return 'high'
}

function toolCallLogOf(
  call: CallDetails,
  sideEffectOf: (toolId: string) => ToolSideEffect | null
): AgentToolCallLog {
  return {
    tool: call.tool,
    callId: call.callId,
    argsHash: call.inputHash,
    sanitizedArgs: call.argumentsJson === null ? null : sanitizeToolArguments(call.argumentsJson),
    riskLevel: riskLevelOf(sideEffectOf(call.tool)),
    decision: decisionOf(call),
    rule: lastRuleOf(call),
    errorCode: call.invocation?.errorCode ?? call.resultCode ?? null
  }
}

function entryOf(
  input: ObservabilityInput,
  event: PersistedAgentEvent,
  eventType: AgentActionType,
  budget: AgentBudgetSnapshot,
  body: ActionBody,
  eventId: string = event.eventId
): AgentActionLogEntry {
  return {
    eventId,
    timestamp: isoTimeOf(event.emittedAt),
    sessionId: input.run.sessionId,
    runId: input.run.id,
    chainId: input.run.id,
    sourceSeq: event.seq,
    sourceKind: event.kind,
    eventType,
    ...body,
    budget
  }
}

function emptyBudget(): CheckpointBudget {
  return { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
}

function budgetFromRecord(value: unknown): CheckpointBudget | null {
  const record = recordOf(value)
  if (!record) return null
  const steps = numberAt(record, 'steps')
  const toolCalls = numberAt(record, 'toolCalls')
  const inputTokens = numberAt(record, 'inputTokens')
  const outputTokens = numberAt(record, 'outputTokens')
  const cachedInputTokens = numberAt(record, 'cachedInputTokens')
  if (steps === null || toolCalls === null || inputTokens === null || outputTokens === null) {
    return null
  }
  return {
    steps,
    toolCalls,
    inputTokens,
    outputTokens,
    cachedInputTokens: cachedInputTokens ?? 0
  }
}

function addUsage(usage: CheckpointBudget, record: Record<string, unknown> | null): CheckpointBudget {
  if (!record) return usage
  return {
    ...usage,
    inputTokens: usage.inputTokens + nonNegative(numberAt(record, 'inputTokens')),
    outputTokens: usage.outputTokens + nonNegative(numberAt(record, 'outputTokens')),
    cachedInputTokens: (usage.cachedInputTokens ?? 0) + nonNegative(numberAt(record, 'cachedInputTokens'))
  }
}

/**
 * 预算折叠：checkpoint 与 budget.exhausted 携带权威累计值，直接覆盖本地计数；
 * 两次检查点之间按 usage 与工具请求追加，保证每个事件时刻都有可解释的快照。
 */
function advanceBudget(usage: CheckpointBudget, event: PersistedAgentEvent): CheckpointBudget {
  const payload = eventRecord(event)
  if (event.kind === 'checkpoint') return budgetFromRecord(payload?.budget) ?? usage
  if (event.kind === 'budget.exhausted') return budgetFromRecord(payload?.usage) ?? usage
  if (event.kind === 'usage') return addUsage(usage, recordOf(payload?.usage))
  if (event.kind === 'tool.call.requested') return { ...usage, toolCalls: usage.toolCalls + 1 }
  return usage
}

function budgetSnapshotOf(
  input: ObservabilityInput,
  usage: CheckpointBudget,
  atMs: number
): AgentBudgetSnapshot {
  return {
    stepsUsed: usage.steps,
    toolCallsUsed: usage.toolCalls,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    elapsedMs: Math.max(0, atMs - input.run.createdAt),
    tokenBudget: input.limits?.tokenBudget ?? null
  }
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return truncateText(line.trim(), 120)
}

function toolCallNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const item of value) {
    const name = stringField(recordOf(item), 'name')
    if (name !== null) names.push(name)
  }
  return names
}

function assistantAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const text = stringField(payload, 'text') ?? ''
  const names = toolCallNames(payload?.toolCalls)
  if (names.length === 0) {
    return { entries: [], summary: `助手消息 (${text.length} 字符)`, actionType: null }
  }
  const goal = firstLine(text)
  const entry = entryOf(ctx.input, event, 'plan', budget, { plan: { goal, steps: names } })
  const summary = goal.length > 0 ? `计划: ${goal} (${names.length}步)` : `计划: ${names.length}步`
  return { entries: [entry], summary, actionType: 'plan' }
}

function stagePlanAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const stageId = stringField(eventRecord(event), 'stageId') ?? 'stage'
  const entry = entryOf(ctx.input, event, 'plan', budget, { plan: { goal: stageId, steps: [] } })
  return { entries: [entry], summary: `阶段开始: ${stageId}`, actionType: 'plan' }
}

function toolRequestedAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const callId = stringField(recordOf(payload?.call), 'id')
  if (callId === null) return { entries: [], summary: '调用工具', actionType: null }
  const details = ctx.calls.get(callId) ?? createCallDetails(callId)
  const toolCall = toolCallLogOf(details, ctx.input.sideEffectOf)
  const entry = entryOf(ctx.input, event, 'tool_call', budget, { toolCall })
  return {
    entries: [entry],
    summary: `调用 ${toolCall.tool} [${toolCall.decision}] 风险:${toolCall.riskLevel}`,
    actionType: 'tool_call'
  }
}

function toolDecidedAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const callId = stringField(payload, 'callId')
  const outcome = stringField(payload, 'outcome')
  const rule = stringField(payload, 'rule')
  if (callId === null || rule === null || !isPolicyOutcome(outcome)) {
    return { entries: [], summary: '工具决策', actionType: null }
  }
  const decisionEntry = entryOf(ctx.input, event, 'decision', budget, {
    decision: { callId, outcome, rule }
  })
  const entries = [decisionEntry]
  if (outcome === 'deny') {
    const call = ctx.calls.get(callId)
    const guardrail: AgentGuardrailLog = {
      layer: 'policy',
      ruleId: rule,
      reason: call?.invocation?.errorCode ?? call?.resultCode ?? rule,
      originalContentHash: call?.inputHash ?? null
    }
    entries.push(
      entryOf(ctx.input, event, 'guardrail_block', budget, { guardrail }, `${event.eventId}:guardrail`)
    )
  }
  return { entries, summary: `决策 ${outcome} (${rule})`, actionType: 'decision' }
}

function toolResultAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const callId = stringField(payload, 'callId')
  if (callId === null) return { entries: [], summary: '工具结果', actionType: null }
  const digest = digestToolResult(payload?.result)
  const call = ctx.calls.get(callId)
  const tool = call?.tool ?? null
  const entries = [
    entryOf(ctx.input, event, 'tool_result', budget, {
      toolResult: {
        callId,
        tool,
        ok: digest.ok,
        errorCode: digest.errorCode,
        summary: digest.summary,
        resultHash: digest.resultHash
      }
    })
  ]
  const deniedByPolicy = call?.decided.some((entry) => entry.outcome === 'deny') ?? false
  const guardrailSpec = digest.ok || deniedByPolicy ? null : TOOL_RESULT_GUARDRAILS[digest.errorCode ?? '']
  if (guardrailSpec && digest.errorCode !== null) {
    entries.push(
      entryOf(
        ctx.input,
        event,
        'guardrail_block',
        budget,
        {
          guardrail: {
            layer: guardrailSpec.layer,
            ruleId: digest.errorCode,
            reason: guardrailSpec.reason,
            originalContentHash: call?.inputHash ?? null
          }
        },
        `${event.eventId}:guardrail`
      )
    )
  }
  const outcome = digest.ok ? '成功' : `失败 ${digest.errorCode ?? 'TOOL_FAILED'}`
  return { entries, summary: `结果 ${tool ?? callId}: ${outcome}`, actionType: 'tool_result' }
}

function errorAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const code = stringField(payload, 'code')
  if (code === null) return { entries: [], summary: '错误', actionType: null }
  const guardrailSpec = ERROR_GUARDRAILS[code]
  if (guardrailSpec) {
    const entry = entryOf(ctx.input, event, 'guardrail_block', budget, {
      guardrail: {
        layer: guardrailSpec.layer,
        ruleId: code,
        reason: guardrailSpec.reason,
        originalContentHash: null
      }
    })
    return {
      entries: [entry],
      summary: `护栏拦截 [${guardrailSpec.layer}] ${guardrailSpec.reason}`,
      actionType: 'guardrail_block'
    }
  }
  const retryable = typeof payload?.retryable === 'boolean' ? payload.retryable : null
  const entry = entryOf(ctx.input, event, 'error', budget, { error: { code, retryable } })
  return { entries: [entry], summary: `错误 ${code}`, actionType: 'error' }
}

function outputRejectedAction(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  const payload = eventRecord(event)
  const attempt = numberAt(payload, 'attempt') ?? 1
  const issues = Array.isArray(payload?.issues) ? payload.issues.length : 0
  const entry = entryOf(ctx.input, event, 'guardrail_block', budget, {
    guardrail: {
      layer: 'output',
      ruleId: 'OUTPUT_SCHEMA',
      reason: `第 ${attempt} 次输出未通过结构契约`,
      originalContentHash: null
    }
  })
  return {
    entries: [entry],
    summary: `护栏拦截 [output] 输出未通过结构契约 (#${attempt}, ${issues} 个问题)`,
    actionType: 'guardrail_block'
  }
}

function usageSummary(payload: Record<string, unknown> | null): string {
  const usage = recordOf(payload?.usage)
  const input = numberAt(usage, 'inputTokens')
  const output = numberAt(usage, 'outputTokens')
  const cached = numberAt(usage, 'cachedInputTokens')
  const cachedPart = cached === null || cached === 0 ? '' : `（缓存命中 ${cached}）`
  const estimated = numberAt(payload, 'estimatedInputTokens')
  const estimatedPart = estimated === null ? '' : ` / 估算输入 ${estimated}`
  return `用量: 输入 ${input ?? '-'}${cachedPart} / 输出 ${output ?? '-'} token${estimatedPart}`
}

function budgetEventSummary(event: PersistedAgentEvent, payload: Record<string, unknown> | null): string {
  const action = event.kind === 'budget.warning' ? '预算告警' : '预算耗尽'
  const reason = stringField(payload, 'reason') ?? 'unknown'
  const remaining = numberAt(payload, 'remainingTokens')
  const remainingPart = remaining === null ? '' : `，剩余 token ${remaining}`
  const ledger = recordOf(payload?.ledger)
  const used = numberAt(ledger, 'usedTokens')
  const limit = numberAt(ledger, 'limitTokens')
  if (used === null) return `${action}: ${reason}${remainingPart}`
  return `${action}: ${reason}${remainingPart}，账本 ${used}/${limit ?? '-'}`
}

function childrenSummaryText(payload: Record<string, unknown> | null): string {
  const summary = recordOf(payload?.childrenSummary)
  if (summary) {
    const completed = numberAt(summary, 'completed') ?? 0
    const failed = numberAt(summary, 'failed') ?? 0
    const cancelled = numberAt(summary, 'cancelled') ?? 0
    const unknownOutcome = numberAt(summary, 'unknownOutcome') ?? 0
    return `子任务 ${completed} 完成 / ${failed} 失败 / ${cancelled} 取消 / ${unknownOutcome} 未知`
  }
  const children = Array.isArray(payload?.children) ? payload.children : []
  let completed = 0
  let failed = 0
  let cancelled = 0
  let unknownOutcome = 0
  for (const child of children) {
    const status = stringField(recordOf(child), 'status')
    if (status === 'completed') completed += 1
    else if (status === 'failed') failed += 1
    else if (status === 'cancelled') cancelled += 1
    else unknownOutcome += 1
  }
  return `子任务 ${completed} 完成 / ${failed} 失败 / ${cancelled} 取消 / ${unknownOutcome} 未知`
}

function skillSummary(payload: Record<string, unknown> | null): string {
  const skills = Array.isArray(payload?.skills) ? payload.skills.length : 0
  const rejected = Array.isArray(payload?.rejected) ? payload.rejected.length : 0
  return `加载技能 ${skills} 个，拒绝 ${rejected} 个`
}

function operationSummary(event: PersistedAgentEvent, payload: Record<string, unknown> | null): string {
  const operation = recordOf(payload?.operation)
  const kind = stringField(operation, 'kind') ?? 'other'
  const title = truncateText(stringField(operation, 'title') ?? '', 80)
  const prefix =
    event.kind === 'operation.started' ? '开始' : event.kind === 'operation.finished' ? '结束' : '更新'
  return `${prefix}操作 ${kind}: ${title}`
}

function summaryForOther(event: PersistedAgentEvent): string {
  const payload = eventRecord(event)
  switch (event.kind) {
    case 'user.message':
      return `用户消息 (${(stringField(recordOf(payload?.message), 'text') ?? '').length} 字符)`
    case 'assistant.message':
      return `助手消息 (${(stringField(payload, 'text') ?? '').length} 字符)`
    case 'tool.call.prepared':
      return `工具参数校验通过 ${stringField(payload, 'callId') ?? ''}`
    case 'tool.call.started':
      return `开始执行工具 ${stringField(payload, 'callId') ?? ''}`
    case 'tool.call.completed':
      return `工具执行完成 ${stringField(payload, 'callId') ?? ''}`
    case 'checkpoint':
      return `检查点 #${numberAt(payload, 'stepIndex') ?? 0}`
    case 'usage':
      return usageSummary(payload)
    case 'budget.warning':
    case 'budget.exhausted':
      return budgetEventSummary(event, payload)
    case 'context.truncated':
      return `上下文截断 (${Array.isArray(payload?.sections) ? payload.sections.length : 0} 段)`
    case 'context.compacted':
      return `工具结果折叠 (${numberAt(payload, 'replacedToolResults') ?? 0} 条)`
    case 'context.assistant_compacted':
      return `助手消息折叠 (${Array.isArray(payload?.replacedAssistantSeqs) ? payload.replacedAssistantSeqs.length : 0} 条)`
    case 'context.summarized': {
      const usage = recordOf(payload?.usage)
      const input = numberAt(usage, 'inputTokens')
      return input === null ? '上下文摘要压缩' : `上下文摘要压缩 (输入 ${input} token)`
    }
    case 'session.compacted':
      return '会话压缩'
    case 'skill.loaded':
      return skillSummary(payload)
    case 'api.retry':
      return `Provider 重试: ${stringField(payload, 'code') ?? ''} 第 ${numberAt(payload, 'attempt') ?? 0} 次，等待 ${numberAt(payload, 'delayMs') ?? 0}ms`
    case 'pipeline.stage.completed':
      return `阶段完成: ${stringField(payload, 'stageId') ?? ''} (${stringField(payload, 'status') ?? ''}) ${childrenSummaryText(payload)}`
    case 'proposal':
      return `生成提案 ${stringField(payload, 'proposalSchema') ?? ''}`
    case 'child.result':
      return `子任务结果 ${stringField(payload, 'resultSchema') ?? ''}`
    case 'operation.started':
    case 'operation.updated':
    case 'operation.finished':
      return operationSummary(event, payload)
    default:
      return `事件 ${event.kind}`
  }
}

function eventActionOf(
  ctx: ActionContext,
  event: PersistedAgentEvent,
  budget: AgentBudgetSnapshot
): EventAction {
  if (event.kind === 'assistant.message') return assistantAction(ctx, event, budget)
  if (event.kind === 'pipeline.stage.started') return stagePlanAction(ctx, event, budget)
  if (event.kind === 'tool.call.requested') return toolRequestedAction(ctx, event, budget)
  if (event.kind === 'tool.call.decided') return toolDecidedAction(ctx, event, budget)
  if (event.kind === 'tool.result') return toolResultAction(ctx, event, budget)
  if (event.kind === 'error') return errorAction(ctx, event, budget)
  if (event.kind === 'output.rejected') return outputRejectedAction(ctx, event, budget)
  return { entries: [], summary: summaryForOther(event), actionType: null }
}

function approvalEntriesOf(
  input: ObservabilityInput,
  usage: CheckpointBudget
): { action: AgentActionLogEntry[]; timeline: AgentReplayEntry[] } {
  const action: AgentActionLogEntry[] = []
  const timeline: AgentReplayEntry[] = []
  for (const approval of input.approvals) {
    const at = approval.resolvedAt ?? approval.createdAt
    const time = isoTimeOf(at)
    action.push({
      eventId: `approval:${approval.id}:${approval.status}`,
      timestamp: time,
      sessionId: input.run.sessionId,
      runId: input.run.id,
      chainId: input.run.id,
      sourceSeq: null,
      sourceKind: 'approval',
      eventType: 'approval',
      approval: {
        approvalId: approval.id,
        toolId: approval.toolId,
        callId: approval.toolCallId,
        status: approval.status,
        inputHash: approval.inputHash
      },
      budget: budgetSnapshotOf(input, usage, at)
    })
    timeline.push({
      time,
      runId: input.run.id,
      seq: null,
      sourceKind: 'approval',
      actionType: 'approval',
      summary: `审批 ${approval.status} ${approval.toolId}`
    })
  }
  return { action, timeline }
}

function compareActionEntries(left: AgentActionLogEntry, right: AgentActionLogEntry): number {
  const time = left.timestamp.localeCompare(right.timestamp)
  if (time !== 0) return time
  const leftSeq = left.sourceSeq ?? Number.MAX_SAFE_INTEGER
  const rightSeq = right.sourceSeq ?? Number.MAX_SAFE_INTEGER
  if (leftSeq !== rightSeq) return leftSeq - rightSeq
  return left.eventId.localeCompare(right.eventId)
}

function compareTimelineEntries(left: AgentReplayEntry, right: AgentReplayEntry): number {
  const time = left.time.localeCompare(right.time)
  if (time !== 0) return time
  const leftSeq = left.seq ?? Number.MAX_SAFE_INTEGER
  const rightSeq = right.seq ?? Number.MAX_SAFE_INTEGER
  if (leftSeq !== rightSeq) return leftSeq - rightSeq
  return left.sourceKind.localeCompare(right.sourceKind)
}

function finalTimeOf(input: ObservabilityInput): number {
  if (input.run.finishedAt !== null) return input.run.finishedAt
  const last = input.events.at(-1)
  return last ? last.emittedAt : input.run.createdAt
}

/** 从持久事件、调用行与审批行生成单 run 的只读投影；输入事件按 seq 升序。 */
export function projectRun(input: ObservabilityInput): RunProjection {
  const calls = collectCalls(input)
  const ctx: ActionContext = { input, calls }
  const actionLog: AgentActionLogEntry[] = []
  const timeline: AgentReplayEntry[] = []
  let usage = emptyBudget()
  for (const event of input.events) {
    usage = advanceBudget(usage, event)
    const budget = budgetSnapshotOf(input, usage, event.emittedAt)
    const action = eventActionOf(ctx, event, budget)
    actionLog.push(...action.entries)
    timeline.push({
      time: isoTimeOf(event.emittedAt),
      runId: input.run.id,
      seq: event.seq,
      sourceKind: event.kind,
      actionType: action.actionType,
      summary: action.summary
    })
  }
  const approvals = approvalEntriesOf(input, usage)
  actionLog.push(...approvals.action)
  timeline.push(...approvals.timeline)
  actionLog.sort(compareActionEntries)
  timeline.sort(compareTimelineEntries)
  return {
    input,
    calls,
    summary: runAuditSummaryOf(input.run),
    integrity: verifyEventChain([...input.events]),
    actionLog,
    timeline,
    finalBudget: budgetSnapshotOf(input, usage, finalTimeOf(input)),
    lastSeq: input.events.at(-1)?.seq ?? 0
  }
}
