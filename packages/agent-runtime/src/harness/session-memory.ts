import { hashCanonical, SESSION_MEMORY_LIMITS, type SessionMemoryFact } from '@agent2live/contracts'
import { estimateHistoryTokens } from '../context/tokens'
import type { AgentMessage } from '../loop/messages'
import type { AgentRunRecord } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'
import { materializeSessionHistory, rebuildHistory } from '../replay/rebuild'
import { collectSessionImages, stripHistoricalImages } from './session-images'

const KEEP_RECENT_TOOL_RESULTS = 4

export interface SessionRunBoundary {
  runId: string
  start: number
  end: number
}

export interface SessionMemoryProjection {
  checkedMessages: AgentMessage[]
  facts: SessionMemoryFact[]
  images: ReturnType<typeof collectSessionImages>
  throughRunId: string | null
  estimatedTokens: number
  sourceHash: string
  runBoundaries: SessionRunBoundary[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

function capped(text: string): string {
  return text.length <= SESSION_MEMORY_LIMITS.factChars
    ? text
    : `${text.slice(0, SESSION_MEMORY_LIMITS.factChars - 1)}…`
}

/** 从根 Run 的输入、最终输出和错误中生成不依赖模型的精确事实。 */
export function deterministicSessionFacts(runs: readonly AgentRunRecord[]): SessionMemoryFact[] {
  const facts: SessionMemoryFact[] = []
  for (const run of runs.filter((candidate) => candidate.depth === 0)) {
    const context = isRecord(run.context) ? run.context : null
    const intent = context ? stringOf(context.intent) : null
    const targetLayerIds = context ? stringsOf(context.targetLayerIds) : []
    const imageIds = context ? stringsOf(context.images) : []
    if (intent !== null) {
      facts.push({ runId: run.id, kind: 'intent', text: capped(intent), layerIds: targetLayerIds })
    }
    if (imageIds.length > 0) {
      facts.push({
        runId: run.id,
        kind: 'result',
        text: capped(imageIds.map((assetId) => `imageRef=${assetId}`).join(' ')),
        layerIds: targetLayerIds
      })
    }
    if (run.output?.kind === 'proposal' && isRecord(run.output.payload)) {
      const operations = Array.isArray(run.output.payload.operations) ? run.output.payload.operations : []
      for (const operation of operations) {
        if (!isRecord(operation) || typeof operation.type !== 'string') continue
        const layerIds =
          operation.type === 'add_layer' && isRecord(operation.layer)
            ? [stringOf(operation.layer.id)].filter((id): id is string => id !== null)
            : [stringOf(operation.layerId)].filter((id): id is string => id !== null)
        const details = Object.entries(operation)
          .filter(([key]) => key !== 'type' && key !== 'layerId' && key !== 'layer')
          .map(([key, value]) =>
            typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
              ? `${key}=${String(value)}`
              : null
          )
          .filter((entry): entry is string => entry !== null)
        facts.push({
          runId: run.id,
          kind: 'operation',
          text: capped(
            `${operation.type} ${layerIds.map((id) => `layer=${id}`).join(' ')} ${details.join(' ')}`
          ),
          layerIds
        })
      }
      const evidence = isRecord(run.output.payload.evidence) ? run.output.payload.evidence : null
      const summary = evidence ? stringOf(evidence.summary) : null
      if (summary !== null) {
        facts.push({ runId: run.id, kind: 'result', text: capped(summary), layerIds: targetLayerIds })
      }
    }
    if (run.errorCode !== null) {
      facts.push({
        runId: run.id,
        kind: 'error',
        text: capped(run.errorCode),
        layerIds: targetLayerIds
      })
    }
  }
  return facts.slice(-SESSION_MEMORY_LIMITS.facts)
}

function compactToolMessages(messages: AgentMessage[]): AgentMessage[] {
  const indexes = messages.flatMap((message, index) => (message.role === 'tool' ? [index] : []))
  const replace = new Set(indexes.slice(0, Math.max(0, indexes.length - KEEP_RECENT_TOOL_RESULTS)))
  return messages.map((message, index) =>
    replace.has(index) && message.toolCallId
      ? {
          ...message,
          text: JSON.stringify({
            truncated: true,
            callId: message.toolCallId,
            note: 'session-memory'
          })
        }
      : message
  )
}

/** 按 Run 重建 session entrypoint，但在此阶段只解析事件引用，不加载图片字节。 */
export function projectSessionMemory(input: {
  runs: readonly AgentRunRecord[]
  events: readonly PersistedAgentEvent[]
  tailTokens: number
}): SessionMemoryProjection {
  const runs = input.runs
    .filter((run) => run.depth === 0 && run.status === 'completed')
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
  const eventsByRun = new Map<string, PersistedAgentEvent[]>()
  for (const event of input.events) {
    const list = eventsByRun.get(event.runId)
    if (list) list.push(event)
    else eventsByRun.set(event.runId, [event])
  }
  const messages: AgentMessage[] = []
  const runBoundaries: SessionRunBoundary[] = []
  for (const run of runs) {
    const start = messages.length
    messages.push(
      ...materializeSessionHistory(
        rebuildHistory([...(eventsByRun.get(run.id) ?? [])].sort((left, right) => left.seq - right.seq))
      )
    )
    runBoundaries.push({ runId: run.id, start, end: messages.length - 1 })
  }
  const images = collectSessionImages(runs, input.events)
  const withoutImages = stripHistoricalImages(messages, images)
  const checkedMessages = compactToolMessages(withoutImages)
  const facts = deterministicSessionFacts(runs)
  const sourceHash = hashCanonical({
    throughRunId: runs.at(-1)?.id ?? null,
    facts,
    images,
    messages: checkedMessages.map((message) => ({
      role: message.role,
      text: message.text,
      toolCallId: message.toolCallId ?? null,
      toolCalls: message.toolCalls ?? null
    }))
  })
  return {
    checkedMessages,
    facts,
    images,
    throughRunId: runs.at(-1)?.id ?? null,
    estimatedTokens: estimateHistoryTokens(checkedMessages),
    sourceHash,
    runBoundaries
  }
}

function pairSafeStart(
  messages: readonly AgentMessage[],
  runBoundaries: readonly SessionRunBoundary[],
  start: number
): number {
  let adjusted = start
  const requiredCalls = new Set<string>()
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'tool' && message.toolCallId) requiredCalls.add(message.toolCallId)
  }
  if (requiredCalls.size === 0) return adjusted
  for (let index = start - 1; index >= 0 && requiredCalls.size > 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant' || !message.toolCalls) continue
    for (const call of message.toolCalls) {
      if (requiredCalls.delete(call.id)) adjusted = index
    }
  }
  const containingRun = runBoundaries.find(
    (boundary) => adjusted >= boundary.start && adjusted <= boundary.end
  )
  return containingRun?.start ?? adjusted
}

/** 最近窗口至少覆盖最后两个根 Run，并保证工具调用/结果不被切分。 */
export function buildSessionWindow(input: {
  messages: readonly AgentMessage[]
  runBoundaries: readonly SessionRunBoundary[]
  tailTokens: number
}): AgentMessage[] {
  if (input.messages.length === 0) return []
  const lastTwoStart = input.runBoundaries.slice(-2)[0]?.start ?? 0
  let start = lastTwoStart
  let tokens = estimateHistoryTokens(input.messages.slice(lastTwoStart))
  for (let index = lastTwoStart - 1; index >= 0; index -= 1) {
    if (tokens >= input.tailTokens) break
    tokens += estimateHistoryTokens([input.messages[index]!])
    start = index
  }
  return [...input.messages.slice(Math.min(start, pairSafeStart(input.messages, input.runBoundaries, start)))]
}
