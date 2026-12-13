import { SESSION_MEMORY_LIMITS, type AgentSessionImage, type AgentSessionMemory } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentMessage,
  type AgentRunRecord,
  type AgentRunStore,
  type MediaResolver,
  type PersistedAgentEvent
} from '../contracts'
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MEDIA_TOKEN_ESTIMATE,
  SESSION_COMPACT_RATIO,
  SESSION_TAIL_RATIO,
  estimateHistoryTokens
} from '../context/tokens'
import { verifyEventChain } from '../replay/rebuild'
import { isReplayableModelRun, isSessionPrefixRun } from './session'
import { selectSessionImages } from './session-images'
import { sessionCheckpointMessage } from './session-compact'
import { buildSessionWindow, projectSessionMemory, type SessionMemoryProjection } from './session-memory'

/** 会话历史装配需要的宿主能力：压缩由会话模块提供，图片解析走媒体解析器。 */
export interface SessionHistoryDeps {
  runStore: AgentRunStore
  media: MediaResolver
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  compactSession: (
    run: AgentRunRecord,
    projection: SessionMemoryProjection,
    signal: AbortSignal
  ) => Promise<AgentSessionMemory | null>
}

/** 当前媒体按投影计数：投影失败按无媒体处理，不能因为元数据问题阻断历史装配。 */
function projectedCurrentMedia(definition: AgentDefinition | null, run: AgentRunRecord): number {
  if (!definition?.projection) return 0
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

/**
 * 会话历史只取当前 run 创建前就已完成的根 run：完成时间固定，恢复时前缀不会因其它
 * run 稍后完成而改变。事件按 run 分别验链后投影为文字历史；旧图片只保留索引，只有当前
 * 意图提供明确证据时才解析预算内的图片字节。检查点覆盖的部分不再重复进入最近窗口。
 */
export async function prepareSessionHistory(
  deps: SessionHistoryDeps,
  run: AgentRunRecord,
  signal: AbortSignal = new AbortController().signal
): Promise<{ messages: AgentMessage[]; memory: AgentSessionMemory | null }> {
  const runs = await deps.runStore.listSessionRuns(run.sessionId)
  const prior = runs.filter(
    (candidate) => isSessionPrefixRun(candidate, run) && isReplayableModelRun(candidate, deps.definitionOf)
  )
  if (prior.length === 0) return { messages: [], memory: null }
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

  const priorEvents = prior.flatMap((candidate) =>
    [...(grouped.get(candidate.id) ?? [])].sort((left, right) => left.seq - right.seq)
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
  const budget = definition?.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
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
    const compacted = await deps.compactSession(run, projection, signal)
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

  const messages = checkpoint === null ? [...window] : [checkpoint, ...window]
  const context =
    run.context !== null && typeof run.context === 'object' && !Array.isArray(run.context)
      ? (run.context as Record<string, unknown>)
      : {}
  const intent = typeof context.intent === 'string' ? context.intent : ''
  const targetLayerIds = Array.isArray(context.targetLayerIds)
    ? context.targetLayerIds.filter((layerId): layerId is string => typeof layerId === 'string')
    : []
  const remainingBudget = Math.max(0, budget - estimateHistoryTokens(messages))
  const currentImageTokens = projectedCurrentMedia(definition, run) * MEDIA_TOKEN_ESTIMATE
  const historicalImageBudget = Math.max(
    0,
    Math.min(Math.floor(budget * SESSION_MEMORY_LIMITS.historicalImageBudgetRatio), remainingBudget) -
      currentImageTokens
  )
  const selected =
    intent.length === 0
      ? []
      : selectSessionImages({
          images: fullProjection.images,
          intent,
          targetLayerIds,
          imageBudgetTokens: historicalImageBudget
        })
  const recalled = await recalledImagesMessage(deps.media, selected)
  if (recalled !== null) messages.push(recalled)

  const required = estimateHistoryTokens(messages)
  if (required > budget) {
    throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED', { required, budget })
  }
  return { messages, memory: activeMemory }
}
