import { hashCanonical } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentChunkBody,
  type AgentMessage,
  type AgentProviderCapabilities,
  type AgentProviderGateway
} from '../contracts'
import type { ChunkEmitter } from '../events/emitter'
import { compileOutputContract } from '../output/contract'
import { compactAssistantHistory, compactHistory } from '../persistence/compaction'
import { budgetErrorCode, type RunBudget } from '../loop/step-budget'
import { autoCompactThresholdTokens, estimateHistoryTokens } from './tokens'
import {
  RUN_CONTEXT_SUMMARY_SYSTEM_POLICY,
  SUMMARY_MAX_TOKENS,
  contextSummaryMessageText,
  requestStructuredSummary,
  runContextSummaryOutputSchema,
  summaryMessageHash
} from './summary'

export type CompactionStrategyName = 'clear' | 'summary' | 'provider-native'

export type CompactionStage = 'tool' | 'assistant' | 'summary' | 'provider'

export type CompactionReason = 'threshold' | 'overflow'

export interface SummaryCompactionContext {
  gateway: AgentProviderGateway
  provider: { connectionId: string; modelId: string }
  runId: string
  definitionId: string
  capabilities: AgentProviderCapabilities | null
  stepIndex: number
  maxRetries?: number
  baseMs?: number
}

export interface CompactionRunInput {
  history: AgentMessage[]
  /** 本 run tool.result 事件的 seq；没有记录 seq 的消息不参与摘要。 */
  toolResultSeqs: ReadonlyMap<string, number>
  assistantSeqs: Map<number, AgentMessage>
  messageBudgetTokens: number
  /** 会话前缀长度：前缀来自先前 run，不参与本 run 的压缩。 */
  fromIndex: number
  reason: CompactionReason
  emitter: ChunkEmitter
  budget: RunBudget
  signal: AbortSignal
  /** 消息对象到来源事件 seq 的映射；实时执行与重放按同一来源核对摘要。 */
  historyOrigins: WeakMap<AgentMessage, number>
  summary: SummaryCompactionContext | null
}

export interface CompactionStrategy {
  readonly name: CompactionStrategyName
  readonly stages: readonly CompactionStage[]
  compact(input: CompactionRunInput, stage: CompactionStage): Promise<boolean>
}

/** 保留原文的最近消息条数：摘要替换最老段，最近两条仍以原文进入模型上下文。 */
export const SUMMARY_KEEP_RECENT = 2

const runSummaryContract = compileOutputContract(runContextSummaryOutputSchema, 'agent.run-summary/1')

type SummaryRole = 'user' | 'assistant' | 'tool'

interface SummarySegmentEntry {
  index: number
  message: AgentMessage
  seq: number
  role: SummaryRole
}

/** 消息来源 seq 优先取显式记录，其次按 assistant/tool 映射回退。 */
function resolveMessageSeq(input: CompactionRunInput, message: AgentMessage): number | null {
  const origin = input.historyOrigins.get(message)
  if (origin !== undefined) return origin
  if (message.role === 'assistant') {
    for (const [seq, candidate] of input.assistantSeqs) {
      if (candidate === message) return seq
    }
  }
  if (message.role === 'tool' && message.toolCallId) {
    return input.toolResultSeqs.get(message.toolCallId) ?? null
  }
  return null
}

/** 摘要只覆盖当前 run 的可见消息；上下文专用消息不属于模型可见历史。 */
function summaryEntriesOf(input: CompactionRunInput): SummarySegmentEntry[] | null {
  const entries: SummarySegmentEntry[] = []
  for (let index = input.fromIndex; index < input.history.length; index += 1) {
    const message = input.history[index]
    if (!message || message.contextOnly) continue
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') continue
    const seq = resolveMessageSeq(input, message)
    if (seq === null) return null
    entries.push({ index, message, seq, role: message.role })
  }
  return entries
}

function summaryPayloadOf(segment: readonly SummarySegmentEntry[], messageBudgetTokens: number): unknown {
  const serialized = segment.map((entry) => ({
    seq: entry.seq,
    role: entry.role,
    hash: summaryMessageHash(entry.message),
    message: serializableMessages([entry.message])
  }))
  const chars = Math.max(2000, Math.floor(messageBudgetTokens * 2.4))
  const text = JSON.stringify(serialized)
  if (text.length <= chars) return { messages: serialized }
  return { messages: serialized, truncated: true, preview: text.slice(0, chars) }
}

function summaryBudgetGuard(input: CompactionRunInput): void {
  if (input.signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
  const status = input.budget.status()
  if (status.stage === 'exhausted') {
    throw new AgentRuntimeError(budgetErrorCode(status.reason))
  }
  if (status.remainingWallTimeMs <= 0) {
    throw new AgentRuntimeError('AGENT_BUDGET_WALLTIME')
  }
}

async function summarizeSegment(
  input: CompactionRunInput,
  segment: readonly SummarySegmentEntry[]
): Promise<boolean> {
  const summary = input.summary
  if (!summary) return false
  summaryBudgetGuard(input)
  const result = await requestStructuredSummary({
    gateway: summary.gateway,
    provider: summary.provider,
    runId: summary.runId,
    stepIndex: summary.stepIndex,
    definitionId: summary.definitionId,
    capabilities: summary.capabilities,
    signal: input.signal,
    schema: runContextSummaryOutputSchema,
    responseSchemaName: 'agent_context_summary',
    systemPolicy: RUN_CONTEXT_SUMMARY_SYSTEM_POLICY,
    outputContract: runSummaryContract,
    userPayload: summaryPayloadOf(segment, input.messageBudgetTokens),
    maxTokens: Math.min(SUMMARY_MAX_TOKENS, input.messageBudgetTokens),
    ...(summary.maxRetries === undefined ? {} : { maxRetries: summary.maxRetries }),
    ...(summary.baseMs === undefined ? {} : { baseMs: summary.baseMs })
  })
  input.budget.chargeUsage(result.usage)
  summaryBudgetGuard(input)

  const replaced = segment.map((entry) => ({
    seq: entry.seq,
    role: entry.role,
    hash: summaryMessageHash(entry.message)
  }))
  const seqs = segment.map((entry) => entry.seq)
  const fromSeq = Math.min(...seqs)
  const toSeq = Math.max(...seqs)
  await input.emitter.emit({
    kind: 'context.summarized',
    fromSeq,
    toSeq,
    sourceHash: hashCanonical(replaced),
    summary: result.value.summary,
    messageSummaries: result.value.messages,
    replaced
  })
  const eventSeq = input.emitter.state().lastSeq
  const firstIndex = segment[0]!.index
  const lastIndex = segment[segment.length - 1]!.index
  const removed = new Set(input.history.slice(firstIndex, lastIndex + 1))
  for (const [seq, message] of [...input.assistantSeqs.entries()]) {
    if (removed.has(message)) input.assistantSeqs.delete(seq)
  }
  const summaryMessage: AgentMessage = {
    role: 'user',
    text: contextSummaryMessageText(result.value.summary, result.value.messages)
  }
  input.history.splice(firstIndex, lastIndex - firstIndex + 1, summaryMessage)
  input.historyOrigins.set(summaryMessage, eventSeq)
  return true
}

async function compactSummaryStage(input: CompactionRunInput): Promise<boolean> {
  if (input.reason !== 'overflow') {
    if (estimateHistoryTokens(input.history) <= autoCompactThresholdTokens(input.messageBudgetTokens)) {
      return false
    }
  }
  const entries = summaryEntriesOf(input)
  if (entries === null || entries.length <= SUMMARY_KEEP_RECENT) return false
  const segment = entries.slice(0, entries.length - SUMMARY_KEEP_RECENT)
  if (segment.length === 0) return false
  return summarizeSegment(input, segment)
}

async function compactClearStage(input: CompactionRunInput, stage: 'tool' | 'assistant'): Promise<boolean> {
  const overflow = input.reason === 'overflow'
  if (stage === 'tool') {
    const plan = compactHistory({
      history: input.history,
      toolResultSeqs: input.toolResultSeqs,
      messageBudgetTokens: input.messageBudgetTokens,
      fromIndex: input.fromIndex,
      ...(overflow ? { keepRecent: 0, force: true } : {})
    })
    if (!plan) return false
    await input.emitter.emit({
      kind: 'context.compacted',
      fromSeq: plan.fromSeq,
      toSeq: plan.toSeq,
      replacedToolResults: plan.replacedCallIds.length,
      replacedCallIds: plan.replacedCallIds
    })
    return true
  }
  const plan = compactAssistantHistory({
    history: input.history,
    assistantSeqs: input.assistantSeqs,
    messageBudgetTokens: input.messageBudgetTokens,
    ...(overflow ? { keepRecent: 0, force: true } : {})
  })
  if (plan.replacedSeqs.length === 0) return false
  await input.emitter.emit({
    kind: 'context.assistant_compacted',
    replacedAssistantSeqs: plan.replacedSeqs,
    freedTokens: plan.freedTokens
  })
  return true
}

const clearStrategy: CompactionStrategy = {
  name: 'clear',
  stages: ['tool', 'assistant'],
  async compact(input, stage) {
    if (stage !== 'tool' && stage !== 'assistant') return false
    return compactClearStage(input, stage)
  }
}

const summaryStrategy: CompactionStrategy = {
  name: 'summary',
  stages: ['summary'],
  async compact(input, stage) {
    if (stage !== 'summary') return false
    return compactSummaryStage(input)
  }
}

const providerNativeStrategy: CompactionStrategy = {
  name: 'provider-native',
  stages: ['provider'],
  async compact() {
    return false
  }
}

export function createCompactionStrategy(name: CompactionStrategyName): CompactionStrategy {
  if (name === 'summary') return summaryStrategy
  if (name === 'provider-native') return providerNativeStrategy
  return clearStrategy
}

/** 能力不足时自动退回确定性折叠，保证任何 Provider 都有可用压缩策略。 */
export function resolveCompactionStrategy(
  name: CompactionStrategyName | undefined,
  capabilities: AgentProviderCapabilities | null
): CompactionStrategy {
  if (name === 'summary') return summaryStrategy
  if (name === 'provider-native' && capabilities?.contextManagement?.toolResultClearing === true) {
    return providerNativeStrategy
  }
  return clearStrategy
}
