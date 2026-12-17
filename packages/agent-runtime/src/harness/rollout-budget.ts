import { createRolloutBudget, type RolloutBudget } from '../budget/rollout-budget'
import type { AgentDefinition, AgentRunRecord, AgentRunStore } from '../contracts'
import type { HarnessState } from './harness-state'
import { eventRecord } from './event-payload'

export interface RolloutBudgetDeps {
  state: HarnessState
  runStore: AgentRunStore
  host: {
    findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  }
}

function chargePersistedUsage(
  payload: Record<string, unknown>,
  totals: { usd: number; tokens: number }
): void {
  const usage = payload.usage
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return
  const source = usage as Record<string, unknown>
  if (typeof source.costUsd === 'number' && Number.isFinite(source.costUsd)) totals.usd += source.costUsd
  if (typeof source.inputTokens === 'number' && Number.isFinite(source.inputTokens)) {
    totals.tokens += source.inputTokens
  }
  if (typeof source.outputTokens === 'number' && Number.isFinite(source.outputTokens)) {
    totals.tokens += source.outputTokens
  }
}

async function subtreeUsageOf(
  deps: RolloutBudgetDeps,
  rootRunId: string
): Promise<{ usd: number; tokens: number }> {
  const totals = { usd: 0, tokens: 0 }
  const pending = [rootRunId]
  const seen = new Set<string>()
  while (pending.length > 0) {
    const runId = pending.pop()!
    if (seen.has(runId)) continue
    seen.add(runId)
    for (const event of await deps.runStore.readEvents(runId, 0)) {
      const payload = eventRecord(event)
      if (event.kind === 'usage' && payload !== null) chargePersistedUsage(payload, totals)
    }
    pending.push(...(await deps.runStore.listChildRuns(runId)).map((child) => child.id))
  }
  return totals
}

/** 提取 pipeline 声明的共享预算限额；没有 token 或 USD 上限时返回 null。 */
function rolloutBudgetLimitsOf(definition: AgentDefinition): { tokens?: number; usd?: number } | null {
  const { tokenBudget, maxBudgetUsd } = definition.limits
  if (tokenBudget === undefined && maxBudgetUsd === undefined) return null
  return {
    ...(tokenBudget === undefined ? {} : { tokens: tokenBudget }),
    ...(maxBudgetUsd === undefined ? {} : { usd: maxBudgetUsd })
  }
}

/**
 * 共享 rollout 预算：pipeline 按自身 tokenBudget / maxBudgetUsd 建立账本，子 run 沿父链继承。
 * 启动/恢复时从父 run 和全部子 run 的持久 usage 回填，避免重启重置工作流上限。
 */
export async function rolloutBudgetFor(
  deps: RolloutBudgetDeps,
  run: AgentRunRecord,
  definition: AgentDefinition
): Promise<RolloutBudget | undefined> {
  const rolloutBudgetLimits = rolloutBudgetLimitsOf(definition)
  if (definition.kind === 'pipeline' && rolloutBudgetLimits !== null) {
    const existing = deps.state.rolloutBudgets.get(run.id)
    if (existing) return existing
    const used = await subtreeUsageOf(deps, run.id)
    const rolloutBudget = createRolloutBudget(rolloutBudgetLimits, used)
    deps.state.rolloutBudgets.set(run.id, rolloutBudget)
    return rolloutBudget
  }
  let root = run
  while (root.parentRunId !== null) {
    const rolloutBudget = deps.state.rolloutBudgets.get(root.parentRunId)
    if (rolloutBudget) return rolloutBudget
    const parent = await deps.runStore.getRun(root.parentRunId)
    if (!parent) return undefined
    root = parent
  }
  const rootDefinition = deps.host.findDefinition(root.definitionId, root.definitionVersion)
  if (rootDefinition?.kind !== 'pipeline' || rolloutBudgetLimitsOf(rootDefinition) === null) return undefined
  return rolloutBudgetFor(deps, root, rootDefinition)
}
