import { billableTokensOf, createRolloutBudget, type RolloutBudget } from '../budget/rollout-budget'
import type { AgentDefinition } from '../agent/definitions'
import type { AgentRunRecord, AgentRunStore } from '../ports/store'
import type { AgentUsage } from '../loop/messages'
import type { HarnessState } from './harness-state'
import { eventRecord } from './event-payload'

export interface RolloutBudgetDeps {
  state: HarnessState
  runStore: AgentRunStore
  host: {
    findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  }
}

/** 从持久 usage 事件按计费口径（未命中缓存的输入 + 输出）累加。 */
function chargePersistedUsage(payload: Record<string, unknown>, totals: { tokens: number }): void {
  const usage = payload.usage
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return
  const source = usage as Record<string, unknown>
  totals.tokens += billableTokensOf({
    inputTokens: typeof source.inputTokens === 'number' ? source.inputTokens : null,
    outputTokens: typeof source.outputTokens === 'number' ? source.outputTokens : null,
    cachedInputTokens: typeof source.cachedInputTokens === 'number' ? source.cachedInputTokens : null
  } satisfies AgentUsage)
}

async function subtreeUsageOf(deps: RolloutBudgetDeps, rootRunId: string): Promise<{ tokens: number }> {
  const totals = { tokens: 0 }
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

/** 提取 pipeline 声明的共享 token 限额；未设置 tokenBudget 时返回 null。 */
function rolloutBudgetLimitsOf(definition: AgentDefinition): { tokens?: number } | null {
  const { tokenBudget } = definition.limits
  if (tokenBudget === undefined) return null
  return { tokens: tokenBudget }
}

/**
 * 共享 rollout 预算：pipeline 按自身 tokenBudget 建立账本，子 run 沿父链继承。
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
