import {
  SESSION_MEMORY_LIMITS,
  agentSessionSummaryOutputSchema,
  type AgentSessionMemory
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentMessage,
  type AgentRunRecord,
  type AgentRunStore,
  type Clock,
  type CreateRunInput
} from '../contracts'
import { DEFAULT_CONTEXT_BUDGET_TOKENS, SESSION_COMPACT_RATIO, estimateTokens } from '../context/tokens'
import { isReplayableModelRun } from './session'
import { projectSessionMemory, type SessionMemoryProjection } from './session-memory'

/** 摘要在同一会话内连续失败达到该次数后停止尝试，避免每轮都为一个不可压缩的会话重建 run。 */
export const SESSION_COMPACT_FAILURE_LIMIT = 3

export const AGENT_SESSION_COMPACT_DEFINITION_ID = 'agent.session.compact'

export const AGENT_SESSION_COMPACT_DEFINITION_VERSION = '1.0.0'

/** 压缩需要读取会话、创建摘要 run 并等待其终态；这些能力由宿主注入，模块不依赖门面。 */
export interface SessionCompactionDeps {
  runStore: AgentRunStore
  clock: Clock
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  createRun: (request: CreateRunInput) => Promise<AgentRunRecord>
  awaitTerminal: (runId: string) => Promise<AgentRunRecord>
}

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

/**
 * 在会话历史超过预算比例时生成一次确定性摘要：只处理根 run 的模型会话，
 * 摘要 run 自身不参与压缩。提交前重新投影并与当前来源 hash 比对，防止并发写把
 * 新完成 run 漏出检查点；失败按会话计数，达到上限后不再重试。
 */
export async function compactSessionIfNeeded(
  deps: SessionCompactionDeps,
  run: AgentRunRecord,
  projection: SessionMemoryProjection
): Promise<AgentSessionMemory | null> {
  if (
    run.depth !== 0 ||
    projection.throughRunId === null ||
    run.provider === null ||
    run.definitionId === AGENT_SESSION_COMPACT_DEFINITION_ID
  ) {
    return null
  }
  const definition = deps.definitionOf(run.definitionId, run.definitionVersion)
  const budget = definition?.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  if (projection.estimatedTokens < budget * SESSION_COMPACT_RATIO) return null

  const previous = await deps.runStore.getSessionMemory(run.sessionId)
  if (previous?.sourceHash === projection.sourceHash && previous.throughRunId === projection.throughRunId) {
    return previous
  }
  const failureCount = await deps.runStore.getSessionMemoryFailureCount(run.sessionId)
  if (failureCount >= SESSION_COMPACT_FAILURE_LIMIT) return null

  try {
    const summaryRun = await deps.createRun({
      definitionId: AGENT_SESSION_COMPACT_DEFINITION_ID,
      definitionVersion: AGENT_SESSION_COMPACT_DEFINITION_VERSION,
      scope: { kind: 'agentSession', id: run.sessionId },
      context: {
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
      },
      provider: run.provider,
      idempotencyKey: `agent.session.compact:${run.sessionId}:${projection.sourceHash}`
    })
    const settled = await deps.awaitTerminal(summaryRun.id)
    if (settled.status !== 'completed' || settled.output?.kind !== 'proposal') {
      throw new AgentRuntimeError(settled.errorCode ?? 'AGENT_OUTPUT_SCHEMA_INVALID')
    }
    const summary = agentSessionSummaryOutputSchema.parse(settled.output.payload)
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
    return await deps.runStore.commitSessionMemory(
      {
        sessionId: run.sessionId,
        throughRunId: projection.throughRunId,
        sourceHash: projection.sourceHash,
        summary: summary.summary,
        openQuestions: summary.openQuestions,
        nextStep: summary.nextStep,
        facts,
        summaryRunId: summaryRun.id,
        tokenCount,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now
      },
      previous?.sourceHash ?? projection.sourceHash
    )
  } catch (error) {
    if (error instanceof AgentRuntimeError && error.code === 'SESSION_MEMORY_SOURCE_CHANGED') {
      return null
    }
    await deps.runStore.recordSessionMemoryFailure(run.sessionId, failureCount + 1)
    return null
  }
}
