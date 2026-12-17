import {
  SESSION_MEMORY_LIMITS,
  agentSessionSummaryOutputSchema,
  type AgentSessionMemory
} from '@agent2live/contracts'
import type { z } from 'zod'
import {
  AgentRuntimeError,
  type AgentChunkBody,
  type AgentDefinition,
  type AgentMessage,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentUsage,
  type Clock,
  type ProviderChatResult
} from '../contracts'
import { DEFAULT_CONTEXT_BUDGET_TOKENS, SESSION_COMPACT_RATIO, estimateTokens } from '../context/tokens'
import { compileOutputContract } from '../output/contract'
import {
  apiRetryDelay,
  apiRetryInfo,
  DEFAULT_API_RETRY_BASE_MS,
  DEFAULT_MAX_API_RETRIES
} from '../loop/provider-retry'
import { pause } from './timing'
import { isReplayableModelRun } from './session'
import { projectSessionMemory, type SessionMemoryProjection } from './session-memory'

/** 摘要在同一会话内连续失败达到该次数后停止尝试，避免每轮都为不可压缩的会话重复请求。 */
export const SESSION_COMPACT_FAILURE_LIMIT = 3

export const AGENT_SESSION_COMPACT_DEFINITION_ID = 'agent.session.compact'

export const AGENT_SESSION_COMPACT_DEFINITION_VERSION = '1.0.0'

/** 摘要请求的输出上限：一次结构化 JSON，不需要模型输出长文本。 */
const SESSION_COMPACT_MAX_TOKENS = 2048

/** 压缩需要读取会话、构造一次 Provider 请求并写父 run 事件链。 */
export interface SessionCompactionDeps {
  runStore: AgentRunStore
  clock: Clock
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  providerGateways: AgentProviderGateway
  emit(run: AgentRunRecord, chunk: AgentChunkBody): Promise<void>
}

type AgentSessionSummary = z.infer<typeof agentSessionSummaryOutputSchema>

/** 图片索引按时间倒序收进字符预算：越新的图片越完整，被截断的都是更早的条目。 */
export function sessionImageIndex(images: SessionMemoryProjection['images']): string[] {
  const lines: string[] = []
  let chars = 0
  for (const image of [...images].reverse()) {
    const line = `${image.assetId} | ${image.kind} | layers=${image.layerIds.join(',') || 'none'} | run=${image.runId} | ${image.description}`
    if (chars + line.length > SESSION_MEMORY_LIMITS.summaryChars) break
    lines.unshift(line)
    chars += line.length
  }
  return lines
}

/**
 * 检查点渲染为一条 system 消息：摘要与开放问题在前，确定性事实按时间倒序追加。
 * 事实循环预留固定字符余量，命中预算时改写为单行省略提示，保证最终文本不超上限。
 */
export function sessionCheckpointMessage(memory: AgentSessionMemory): AgentMessage {
  const parts = [
    '## Session memory checkpoint',
    memory.summary,
    memory.openQuestions.length > 0
      ? `Open questions:\n${memory.openQuestions.map((question) => `- ${question}`).join('\n')}`
      : null,
    memory.nextStep === null ? null : `Next step: ${memory.nextStep}`
  ].filter((part): part is string => part !== null && part.length > 0)
  let text = parts.join('\n\n')
  const omittedReserve = 80
  let omitted = false
  if (memory.facts.length > 0 && text.length + omittedReserve < SESSION_MEMORY_LIMITS.summaryChars) {
    text += '\n\nDeterministic facts:'
    for (const fact of [...memory.facts].reverse()) {
      const layers = fact.layerIds.length > 0 ? ` layers=${fact.layerIds.join(',')}` : ''
      const line = `\n- [${fact.runId}] ${fact.kind}${layers}: ${fact.text}`
      if (text.length + line.length + omittedReserve > SESSION_MEMORY_LIMITS.summaryChars) {
        omitted = true
        break
      }
      text += line
    }
  }
  if (omitted) text += '\n- Older deterministic facts remain in the Session memory record.'
  return { role: 'system', text: text.slice(0, SESSION_MEMORY_LIMITS.summaryChars) }
}

/** 模型可能用代码围栏包 JSON；只剥外层围栏，内容仍交给 schema 严格校验。 */
function summaryTextOf(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
}

/** 摘要 JSON 解析失败时不猜内容：交给一次 repair 或按失败计数收敛。 */
function parseSummary(text: string): AgentSessionSummary | null {
  try {
    const parsed = JSON.parse(summaryTextOf(text)) as unknown
    const validated = agentSessionSummaryOutputSchema.safeParse(parsed)
    return validated.success ? validated.data : null
  } catch {
    return null
  }
}

/** 摘要请求复用 Provider 重试判定，但不推进父 run 的预算与事件链。 */
async function summaryChat(
  gateway: AgentProviderGateway,
  input: Parameters<AgentProviderGateway['chat']>[0],
  signal: AbortSignal,
  maxRetries: number,
  baseMs: number
): Promise<Awaited<ReturnType<AgentProviderGateway['chat']>>> {
  let attempt = 0
  for (;;) {
    try {
      return await gateway.chat(input)
    } catch (error) {
      if (signal.aborted) throw error
      const info = apiRetryInfo(error)
      if (!info.retryable || attempt >= maxRetries) throw error
      attempt += 1
      await pause(apiRetryDelay(baseMs, attempt, info.retryAfterMs), signal)
      if (signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
    }
  }
}

/** 一次摘要 + 一次 repair：非法 JSON 不猜内容，第二次仍失败按 schema 错误收敛。 */
async function requestSummaryText(
  chat: (messages: AgentMessage[], stepIndex: number) => Promise<ProviderChatResult>,
  messages: AgentMessage[]
): Promise<{ summary: AgentSessionSummary; usage: AgentUsage | null }> {
  const first = await chat(messages, 0)
  const parsed = parseSummary(first.text)
  if (parsed !== null) return { summary: parsed, usage: first.usage }
  const repair = await chat(
    [
      ...messages,
      { role: 'assistant', text: first.text },
      {
        role: 'user',
        text: 'The previous JSON did not satisfy the session summary schema. Return exactly one valid JSON object and no other text.'
      }
    ],
    1
  )
  const repaired = parseSummary(repair.text)
  if (repaired === null) throw new AgentRuntimeError('AGENT_OUTPUT_SCHEMA_INVALID')
  return { summary: repaired, usage: repair.usage }
}

/**
 * 一次直连 Provider 的摘要请求：不创建 run、不编译工具注册表、不走 runLoop。
 * 结构化输出不可用时退回 json 模式并附加输出契约；解析失败只给一次 repair。
 */
async function requestSessionSummary(
  deps: SessionCompactionDeps,
  run: AgentRunRecord,
  projection: SessionMemoryProjection,
  previous: AgentSessionMemory | null,
  signal: AbortSignal
): Promise<{ summary: AgentSessionSummary; usage: AgentUsage | null }> {
  if (run.provider === null) throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED')
  const definition = deps.definitionOf(
    AGENT_SESSION_COMPACT_DEFINITION_ID,
    AGENT_SESSION_COMPACT_DEFINITION_VERSION
  )
  if (!definition || definition.kind === 'pipeline') {
    throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
      definitionId: AGENT_SESSION_COMPACT_DEFINITION_ID,
      definitionVersion: AGENT_SESSION_COMPACT_DEFINITION_VERSION
    })
  }
  const capabilities = await deps.providerGateways.capabilities?.(run.provider).catch(() => null)
  const structured = capabilities?.structuredOutputs === true
  const contract = compileOutputContract(definition.outputSchema, definition.proposalSchema)
  const systemText = structured
    ? definition.systemPolicy
    : `${definition.systemPolicy}\n\n${contract.promptText}`
  const userText = JSON.stringify({
    previousCheckpoint:
      previous === null
        ? null
        : {
            summary: previous.summary,
            openQuestions: previous.openQuestions,
            nextStep: previous.nextStep
          },
    facts: projection.facts,
    images: sessionImageIndex(projection.images),
    transcript: projection.checkedMessages
  })
  const retry = {
    maxRetries: definition.limits.maxApiRetries ?? DEFAULT_MAX_API_RETRIES,
    baseMs: definition.limits.apiRetryBaseMs ?? DEFAULT_API_RETRY_BASE_MS
  }
  const chat = async (messages: AgentMessage[], stepIndex: number) => {
    const result = await summaryChat(
      deps.providerGateways,
      {
        runId: run.id,
        stepIndex,
        definitionId: definition.id,
        connectionId: run.provider!.connectionId,
        modelId: run.provider!.modelId,
        messages,
        tools: [],
        maxTokens: SESSION_COMPACT_MAX_TOKENS,
        responseFormat: structured
          ? { type: 'json_schema', name: 'session_summary', strict: true, schema: contract.jsonSchema }
          : 'json',
        signal
      },
      signal,
      retry.maxRetries,
      retry.baseMs
    )
    return result
  }
  return requestSummaryText(chat, [
    { role: 'system', text: systemText },
    { role: 'user', text: userText }
  ])
}

/**
 * 在会话历史超过预算比例时生成一次确定性摘要：只处理根 run 的模型会话，
 * 摘要请求不创建新 run。提交前重新投影并与当前来源 hash 比对，防止并发写把
 * 新完成 run 漏出检查点；失败按会话计数，达到上限后不再重试。
 */
/** 只有根 run 有会话前缀且在途 Provider 可用的模型 run 才生成摘要。 */
function sessionCompactionEligible(run: AgentRunRecord, projection: SessionMemoryProjection): boolean {
  return (
    run.depth === 0 &&
    projection.throughRunId !== null &&
    run.provider !== null &&
    run.definitionId !== AGENT_SESSION_COMPACT_DEFINITION_ID
  )
}

export async function compactSessionIfNeeded(
  deps: SessionCompactionDeps,
  run: AgentRunRecord,
  projection: SessionMemoryProjection,
  signal: AbortSignal = new AbortController().signal,
  messageBudgetTokens?: number
): Promise<AgentSessionMemory | null> {
  if (!sessionCompactionEligible(run, projection)) return null
  const definition = deps.definitionOf(run.definitionId, run.definitionVersion)
  const budget =
    messageBudgetTokens ?? definition?.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  if (projection.estimatedTokens < budget * SESSION_COMPACT_RATIO) return null
  const previous = await deps.runStore.getSessionMemory(run.sessionId)
  if (previous?.sourceHash === projection.sourceHash && previous.throughRunId === projection.throughRunId) {
    return previous
  }
  const failureCount = await deps.runStore.getSessionMemoryFailureCount(run.sessionId)
  if (failureCount >= SESSION_COMPACT_FAILURE_LIMIT) return null

  try {
    const { summary, usage } = await requestSessionSummary(deps, run, projection, previous, signal)
    const facts = [...(previous?.facts ?? []), ...projection.facts].slice(-SESSION_MEMORY_LIMITS.facts)
    const tokenCount = estimateTokens(JSON.stringify(summary)) + estimateTokens(JSON.stringify(facts))
    if (tokenCount >= projection.estimatedTokens || tokenCount > budget * 0.6) {
      return null
    }

    const freshRuns = await deps.runStore.listSessionRuns(run.sessionId)
    const freshPrior = freshRuns.filter(
      (candidate) =>
        candidate.depth === 0 &&
        candidate.status === 'completed' &&
        isReplayableModelRun(candidate, deps.definitionOf)
    )
    const previousIndex =
      previous === null ? -1 : freshPrior.findIndex((candidate) => candidate.id === previous.throughRunId)
    const fresh = projectSessionMemory({
      runs: freshPrior.slice(previousIndex + 1),
      events: await deps.runStore.listSessionEvents(run.sessionId),
      tailTokens: 0
    })
    if (fresh.sourceHash !== projection.sourceHash) {
      return null
    }

    const now = deps.clock.now()
    const committed = await deps.runStore.commitSessionMemory(
      {
        sessionId: run.sessionId,
        throughRunId: projection.throughRunId!,
        sourceHash: projection.sourceHash,
        summary: summary.summary,
        openQuestions: summary.openQuestions,
        nextStep: summary.nextStep,
        facts,
        summaryRunId: null,
        tokenCount,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      },
      previous?.sourceHash ?? projection.sourceHash
    )
    try {
      await deps.emit(run, {
        kind: 'session.compacted',
        sessionId: run.sessionId,
        sourceHash: projection.sourceHash,
        throughRunId: projection.throughRunId!,
        summaryRunId: null,
        tokenCount,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null
      })
    } catch {
      // 审计写入失败不能把已经提交的检查点回滚；成本已由 provider_invocations 归集。
    }
    return committed
  } catch (error) {
    if (signal.aborted) return null
    if (error instanceof AgentRuntimeError && error.code === 'SESSION_MEMORY_SOURCE_CHANGED') {
      return null
    }
    await deps.runStore.recordSessionMemoryFailure(run.sessionId, failureCount + 1)
    return null
  }
}

/** 同一会话同一来源 hash 共享一次压缩请求；提交 CAS 仍是最终一致性的保证。 */
export function runSharedSessionCompaction(
  deps: SessionCompactionDeps,
  tasks: Map<string, Promise<AgentSessionMemory | null>>,
  run: AgentRunRecord,
  projection: SessionMemoryProjection,
  signal: AbortSignal,
  messageBudgetTokens?: number
): Promise<AgentSessionMemory | null> {
  const key = `${run.sessionId}:${projection.sourceHash}`
  const active = tasks.get(key)
  if (active) return active
  const task = compactSessionIfNeeded(deps, run, projection, signal, messageBudgetTokens).finally(() => {
    if (tasks.get(key) === task) tasks.delete(key)
  })
  tasks.set(key, task)
  return task
}
