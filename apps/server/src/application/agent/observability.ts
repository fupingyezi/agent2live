import type {
  AgentAuditRunList,
  AgentDefinitionDebugDto,
  AgentRunAuditSummary,
  AgentRunMonitorSnapshot,
  AgentRunReplayBundle,
  AgentRunStatus,
  AgentSessionReplayBundle
} from '@agent2live/contracts'
import {
  aggregateSessionReport,
  buildRunMonitor,
  buildRunReplayBundle,
  projectRun,
  runAuditSummaryOf,
  type AgentRunRecord,
  type ObservabilityLimits,
  type RunProjection,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import type { AgentStore } from './store'

export interface AgentObservabilityDeps {
  store: AgentStore
  listAgentDefinitions: () => AgentDefinitionDebugDto[]
  sideEffectOf: (toolId: string) => ToolSideEffect | null
}

export interface AgentAuditRunFilter {
  limit: number
  status?: AgentRunStatus
  sessionId?: string
  rootsOnly?: boolean
}

export interface AgentObservability {
  listRuns(filter: AgentAuditRunFilter): Promise<AgentAuditRunList['items']>
  runMonitor(runId: string): Promise<AgentRunMonitorSnapshot | null>
  runReplay(runId: string): Promise<AgentRunReplayBundle | null>
  sessionReplay(sessionId: string): Promise<AgentSessionReplayBundle | null>
}

/** 定义缺失或版本不匹配时不推断上限：预算快照按无上限展示而不是借用其它版本。 */
function limitsFor(
  definitions: readonly AgentDefinitionDebugDto[],
  run: AgentRunRecord
): ObservabilityLimits | null {
  const definition = definitions.find(
    (item) => item.id === run.definitionId && item.version === run.definitionVersion
  )
  if (!definition) return null
  const limits: ObservabilityLimits = { maxWallTimeMs: definition.limits.maxWallTimeMs }
  if (definition.limits.tokenBudget !== undefined) limits.tokenBudget = definition.limits.tokenBudget
  if (definition.limits.maxBudgetUsd !== undefined) limits.maxBudgetUsd = definition.limits.maxBudgetUsd
  return limits
}

async function projectWithDeps(deps: AgentObservabilityDeps, run: AgentRunRecord): Promise<RunProjection> {
  const [events, invocations, approvals] = await Promise.all([
    deps.store.readEvents(run.id, 0),
    deps.store.listToolCalls(run.id),
    deps.store.listApprovals(run.id)
  ])
  return projectRun({
    run,
    events,
    invocations,
    approvals,
    limits: limitsFor(deps.listAgentDefinitions(), run),
    sideEffectOf: deps.sideEffectOf
  })
}

async function listAuditRuns(
  deps: AgentObservabilityDeps,
  filter: AgentAuditRunFilter
): Promise<AgentRunAuditSummary[]> {
  const runs = await deps.store.listRecentRuns(filter)
  return runs.map(runAuditSummaryOf)
}

async function monitorAuditRun(
  deps: AgentObservabilityDeps,
  runId: string
): Promise<AgentRunMonitorSnapshot | null> {
  const run = await deps.store.getRun(runId)
  if (!run) return null
  return buildRunMonitor(await projectWithDeps(deps, run))
}

async function replayAuditRun(
  deps: AgentObservabilityDeps,
  runId: string
): Promise<AgentRunReplayBundle | null> {
  const run = await deps.store.getRun(runId)
  if (!run) return null
  return buildRunReplayBundle(await projectWithDeps(deps, run))
}

/** 深度优先收集子 run；以 id 去重，损坏的父子环不会造成无限遍历。 */
async function descendantRuns(deps: AgentObservabilityDeps, rootRunId: string): Promise<AgentRunRecord[]> {
  const collected = new Map<string, AgentRunRecord>()
  const queue = [rootRunId]
  while (queue.length > 0) {
    const parentId = queue.shift()
    if (parentId === undefined) continue
    const children = await deps.store.listChildRuns(parentId)
    for (const child of children) {
      if (collected.has(child.id)) continue
      collected.set(child.id, child)
      queue.push(child.id)
    }
  }
  return [...collected.values()]
}

async function collectSessionRuns(
  deps: AgentObservabilityDeps,
  sessionId: string
): Promise<AgentRunRecord[]> {
  const roots = await deps.store.listSessionRuns(sessionId)
  const runs = new Map<string, AgentRunRecord>()
  for (const root of roots) runs.set(root.id, root)
  for (const root of roots) {
    for (const child of await descendantRuns(deps, root.id)) runs.set(child.id, child)
  }
  return [...runs.values()].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)
  )
}

async function replayAuditSession(
  deps: AgentObservabilityDeps,
  sessionId: string
): Promise<AgentSessionReplayBundle | null> {
  const session = await deps.store.getSession(sessionId)
  if (!session) return null
  const bundles: AgentRunReplayBundle[] = []
  for (const run of await collectSessionRuns(deps, sessionId)) {
    bundles.push(buildRunReplayBundle(await projectWithDeps(deps, run)))
  }
  return {
    sessionId,
    runs: bundles,
    report: aggregateSessionReport(sessionId, bundles)
  }
}

/** 审计读模型：只读 store，按 run 汇总事件、调用与审批行后交给运行时投影。 */
export function createAgentObservability(deps: AgentObservabilityDeps): AgentObservability {
  return {
    listRuns: (filter) => listAuditRuns(deps, filter),
    runMonitor: (runId) => monitorAuditRun(deps, runId),
    runReplay: (runId) => replayAuditRun(deps, runId),
    sessionReplay: (sessionId) => replayAuditSession(deps, sessionId)
  }
}
