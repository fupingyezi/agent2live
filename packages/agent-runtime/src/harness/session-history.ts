import { SESSION_MEMORY_LIMITS, type AgentSessionImage, type AgentSessionMemory } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentDefinition } from '../agent/definitions'
import { type AgentMessage } from '../loop/messages'
import { type AgentRunRecord, type AgentRunStore } from '../ports/store'
import { type ContextTruncation } from '../context/types'
import { type MediaResolver } from '../ports/runtime'
import { type PersistedAgentEvent } from '../events/types'
import {
  MEDIA_TOKEN_ESTIMATE,
  SESSION_COMPACT_RATIO,
  SESSION_TAIL_RATIO,
  estimateHistoryTokens
} from '../context/tokens'
import { verifyEventChain } from '../replay/rebuild'
import { isReplayableModelRun, isSessionPrefixRun } from './session'
import { selectSessionImages } from './session-images'
import { sessionCheckpointMessage } from './session-compact'
import { modelHistoryEvents } from './surface'
import {
  buildSessionWindow,
  projectSessionMemory,
  type SessionMemoryProjection,
  type SessionRunBoundary
} from './session-memory'

/** 会话历史装配需要的宿主能力：压缩由会话模块提供，图片解析走媒体解析器。 */
export interface SessionHistoryDeps {
  runStore: AgentRunStore
  media: MediaResolver
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  compactSession: (
    run: AgentRunRecord,
    projection: SessionMemoryProjection,
    messageBudgetTokens: number,
    signal: AbortSignal
  ) => Promise<AgentSessionMemory | null>
}

/** 当前媒体按投影计数：投影失败按无媒体处理，不能因为元数据问题阻断历史装配。 */
function projectedCurrentMedia(definition: AgentDefinition | null, run: AgentRunRecord): number {
  if (definition === null || definition.kind === 'pipeline' || !definition.projection) return 0
  try {
    return definition.projection
      .project({ snapshot: run.context, steers: [], injected: [] })
      .reduce((count, section) => count + (section.media?.length ?? 0), 0)
  } catch {
    return 0
  }
}

/** 召回失败的单张图片降级为文字占位，其余图片仍进入本轮消息。 */
async function recalledImagesMessage(
  media: MediaResolver,
  images: readonly AgentSessionImage[]
): Promise<AgentMessage | null> {
  if (images.length === 0) return null
  const resolved = []
  const unavailable: string[] = []
  for (const image of images) {
    try {
      resolved.push(await media.resolve(image.assetId))
    } catch {
      unavailable.push(`[image unavailable: imageRef=${image.assetId} | ${image.description}]`)
    }
  }
  const text = [
    'Historical images recalled for the current intent:',
    ...images.map(
      (image) => `- imageRef=${image.assetId} | run=${image.runId} | ${image.kind} | ${image.description}`
    ),
    ...unavailable
  ].join('\n')
  return resolved.length > 0 ? { role: 'user', text, images: resolved } : { role: 'user', text }
}

const historyEncoder = new TextEncoder()

function historyBytes(messages: readonly AgentMessage[]): number {
  return historyEncoder.encode(JSON.stringify(messages)).byteLength
}

function recordHistoryTrim(
  truncations: ContextTruncation[],
  before: readonly AgentMessage[],
  after: readonly AgentMessage[]
): void {
  const dropped = before.length - after.length
  const beforeBytes = historyBytes(before)
  const afterBytes = historyBytes(after)
  if (dropped <= 0 && beforeBytes === afterBytes) return
  truncations.push({
    sectionId: 'session-history',
    reason: 'history_trimmed',
    dropped,
    beforeBytes,
    afterBytes
  })
}

/** 第一步：预算超限时先丢弃回召的历史图片消息。 */
function trimRecalledImage(
  messages: AgentMessage[],
  recalled: AgentMessage | null,
  budget: number,
  truncations: ContextTruncation[]
): number {
  let required = estimateHistoryTokens(messages)
  if (required <= budget || recalled === null) return required
  const before = [...messages]
  messages.pop()
  recordHistoryTrim(truncations, before, messages)
  required = estimateHistoryTokens(messages)
  return required
}

/** 第二步：仍超限时把摘要检查点文本逐级减半到最低长度。 */
function trimCheckpointText(
  messages: AgentMessage[],
  checkpoint: AgentMessage | null,
  budget: number,
  truncations: ContextTruncation[]
): number {
  let required = estimateHistoryTokens(messages)
  const original = messages[0]
  if (required <= budget || checkpoint === null || original?.role !== 'system') return required
  const before = [...messages]
  let text = original.text
  while (required > budget && text.length > 128) {
    text = text.slice(0, Math.max(128, Math.floor(text.length / 2)))
    messages[0] = { ...original, text }
    required = estimateHistoryTokens(messages)
  }
  recordHistoryTrim(truncations, before, messages)
  return required
}

/** 第三步：从旧到新丢弃最近窗口的整段 run，直到预算内或只剩最后一个 run。 */
function trimOldestWindowRuns(input: {
  messages: AgentMessage[]
  checkpoint: AgentMessage | null
  window: readonly AgentMessage[]
  checkedMessages: readonly AgentMessage[]
  runBoundaries: readonly SessionRunBoundary[]
  budget: number
  truncations: ContextTruncation[]
}): number {
  let required = estimateHistoryTokens(input.messages)
  if (required <= input.budget) return required
  let windowStart = input.checkedMessages.length - input.window.length
  while (required > input.budget) {
    const nextBoundary = input.runBoundaries.find((boundary) => boundary.start > windowStart)
    if (!nextBoundary) break
    const before = [...input.messages]
    windowStart = nextBoundary.start
    input.messages.length = 0
    if (input.checkpoint !== null) input.messages.push(input.checkpoint)
    input.messages.push(...input.checkedMessages.slice(windowStart))
    recordHistoryTrim(input.truncations, before, input.messages)
    required = estimateHistoryTokens(input.messages)
  }
  return required
}

type PreparedSessionHistory = {
  messages: AgentMessage[]
  memory: AgentSessionMemory | null
  truncations: ContextTruncation[]
}

/** 按当前意图与剩余预算选择历史图片，生成一条用户消息；无匹配或失败时返回 null。 */
async function recalledHistoryMessageFor(input: {
  deps: SessionHistoryDeps
  run: AgentRunRecord
  definition: AgentDefinition | null
  fullProjection: SessionMemoryProjection
  baseMessages: readonly AgentMessage[]
  budget: number
}): Promise<AgentMessage | null> {
  const context =
    input.run.context !== null && typeof input.run.context === 'object' && !Array.isArray(input.run.context)
      ? (input.run.context as Record<string, unknown>)
      : {}
  const intent = typeof context.intent === 'string' ? context.intent : ''
  const targetLayerIds = Array.isArray(context.targetLayerIds)
    ? context.targetLayerIds.filter((layerId): layerId is string => typeof layerId === 'string')
    : []
  const remainingBudget = Math.max(0, input.budget - estimateHistoryTokens(input.baseMessages))
  const currentImageTokens = projectedCurrentMedia(input.definition, input.run) * MEDIA_TOKEN_ESTIMATE
  const historicalImageBudget = Math.max(
    0,
    Math.min(Math.floor(input.budget * SESSION_MEMORY_LIMITS.historicalImageBudgetRatio), remainingBudget) -
      currentImageTokens
  )
  const selected =
    intent.length === 0
      ? []
      : selectSessionImages({
          images: input.fullProjection.images,
          intent,
          targetLayerIds,
          imageBudgetTokens: historicalImageBudget
        })
  return recalledImagesMessage(input.deps.media, selected)
}

/**
 * 会话历史只取当前 run 创建前就已完成的根 run：完成时间固定，恢复时前缀不会因其它
 * run 稍后完成而改变。事件按 run 分别验链后投影为文字历史；旧图片只保留索引，只有当前
 * 意图提供明确证据时才解析预算内的图片字节。检查点覆盖的部分不再重复进入最近窗口。
 */
export async function prepareSessionHistory(
  deps: SessionHistoryDeps,
  run: AgentRunRecord,
  messageBudgetTokens: number,
  signal: AbortSignal = new AbortController().signal
): Promise<PreparedSessionHistory> {
  const runs = await deps.runStore.listSessionRuns(run.sessionId)
  const prior = runs.filter(
    (candidate) => isSessionPrefixRun(candidate, run) && isReplayableModelRun(candidate, deps.definitionOf)
  )
  if (prior.length === 0) return { messages: [], memory: null, truncations: [] }
  const eligible = new Set(prior.map((candidate) => candidate.id))
  const grouped = new Map<string, PersistedAgentEvent[]>()
  for (const event of await deps.runStore.listSessionEvents(run.sessionId)) {
    if (!eligible.has(event.runId)) continue
    const list = grouped.get(event.runId)
    if (list) list.push(event)
    else grouped.set(event.runId, [event])
  }
  for (const candidate of prior) {
    const events = grouped.get(candidate.id) ?? []
    const chain = verifyEventChain(events)
    if (!chain.ok) {
      throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
        reason: 'SESSION_EVENT_CHAIN_INVALID',
        priorRunId: candidate.id,
        seq: chain.seq
      })
    }
  }

  const priorEvents = modelHistoryEvents(
    prior.flatMap((candidate) =>
      [...(grouped.get(candidate.id) ?? [])].sort((left, right) => left.seq - right.seq)
    )
  )
  const fullProjection = projectSessionMemory({
    runs: prior,
    events: priorEvents,
    tailTokens: 0
  })
  if ((await deps.runStore.getSession(run.sessionId)) !== null) {
    await deps.runStore.recordSessionImages(fullProjection.images)
  }

  const previous = await deps.runStore.getSessionMemory(run.sessionId)
  const coveredIndex =
    previous === null ? -1 : prior.findIndex((candidate) => candidate.id === previous.throughRunId)
  const memory = coveredIndex >= 0 ? previous : null
  const tailRuns = memory === null ? prior : prior.slice(coveredIndex + 1)
  const tailIds = new Set(tailRuns.map((candidate) => candidate.id))
  const tailEvents = priorEvents.filter((event) => tailIds.has(event.runId))
  const tailProjection = projectSessionMemory({
    runs: tailRuns,
    events: tailEvents,
    tailTokens: 0
  })
  const definition = deps.definitionOf(run.definitionId, run.definitionVersion)
  const budget = messageBudgetTokens
  const tailTokens = budget * SESSION_TAIL_RATIO

  let activeMemory = memory
  let checkpoint = activeMemory === null ? null : sessionCheckpointMessage(activeMemory)
  let window =
    activeMemory === null
      ? tailProjection.checkedMessages
      : buildSessionWindow({
          messages: tailProjection.checkedMessages,
          runBoundaries: tailProjection.runBoundaries,
          tailTokens
        })
  const beforeCompaction = checkpoint === null ? window : [checkpoint, ...window]
  const estimatedBefore = estimateHistoryTokens(beforeCompaction)
  if (tailProjection.throughRunId !== null && estimatedBefore >= budget * SESSION_COMPACT_RATIO) {
    const projection = { ...tailProjection, estimatedTokens: estimatedBefore }
    const compacted = await deps.compactSession(run, projection, budget, signal)
    if (compacted !== null) {
      activeMemory = compacted
      checkpoint = sessionCheckpointMessage(compacted)
      window = buildSessionWindow({
        messages: tailProjection.checkedMessages,
        runBoundaries: tailProjection.runBoundaries,
        tailTokens
      })
    }
  }

  const baseMessages = checkpoint === null ? [...window] : [checkpoint, ...window]
  const recalled = await recalledHistoryMessageFor({
    deps,
    run,
    definition,
    fullProjection,
    baseMessages,
    budget
  })
  const messages: AgentMessage[] = [...baseMessages]
  if (recalled !== null) messages.push(recalled)

  // 先丢弃回召的历史图片消息，再缩小摘要检查点，最后按旧到新裁掉最近窗口的整段 run。
  const truncations: ContextTruncation[] = []
  let required = trimRecalledImage(messages, recalled, budget, truncations)
  required = trimCheckpointText(messages, checkpoint, budget, truncations)
  const retainedCheckpoint = messages[0]?.role === 'system' ? messages[0] : checkpoint
  required = trimOldestWindowRuns({
    messages,
    checkpoint: retainedCheckpoint,
    window,
    checkedMessages: tailProjection.checkedMessages,
    runBoundaries: tailProjection.runBoundaries,
    budget,
    truncations
  })
  if (required > budget) {
    throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED', { required, budget })
  }
  return { messages, memory: activeMemory, truncations }
}
