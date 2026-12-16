import { hashCanonical, isTerminalRunStatus } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  validateAgentDefinition,
  type AgentDefinition,
  type AgentRunRecord,
  type AgentRunStore,
  type ArtifactStore,
  type Clock,
  type IdGenerator,
  type SnapshotProvider
} from '../contracts'
import { createRolloutBudget, type RolloutBudget } from '../budget/rollout-budget'
import type { CompletionGuardResult } from '../loop/engine'
import type { ChildRunRequest, ChildRunResult, ChildRunStatus } from '../orchestration/tool'
import type { HarnessState } from './harness-state'
import { eventRecord } from './event-payload'
import { assertSameRequest } from './run-idempotency'
import { resolveRunSnapshot } from './snapshot'

/** 编排生命周期经门面提供的能力：run 读取、状态收敛、Skill 绑定与循环调度都不属于本模块。 */
export interface OrchestrationHost {
  requireRun(runId: string): Promise<AgentRunRecord>
  findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  settleCancelled(runId: string): Promise<void>
  reconcileParentStatus(parentRunId: string): Promise<void>
  bindLoadedSkills(run: AgentRunRecord, definition: AgentDefinition): Promise<void>
  scheduleLoop(run: AgentRunRecord, controller?: AbortController): void
  awaitTerminal(runId: string, signal: AbortSignal): Promise<AgentRunRecord>
}

/** 编排共享实例状态：活跃子集合、父级串行链与预算账本都按 run 分组登记。 */
export interface OrchestrationDeps {
  state: HarnessState
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  snapshots?: SnapshotProvider
  artifacts?: ArtifactStore
  host: OrchestrationHost
}

/** 子结果随工具回执落库：恢复时按同一 hash 与新颖度重建证据链。 */
export async function appendChildResult(
  deps: OrchestrationDeps,
  workflowRunId: string,
  result: ChildRunResult
): Promise<void> {
  await deps.runStore.appendChildResult({
    id: deps.ids.next('agentChildResult'),
    workflowRunId,
    childRunId: result.childRunId,
    definitionId: result.definitionId,
    resultSchema: result.resultSchema,
    resultHash: result.resultHash,
    payload: result.output,
    novelty: result.novelty,
    createdAt: deps.clock.now()
  })
}

/** 汇总一个 run 子树的已持久化用量；重复恢复不能重置工作流总预算。 */
async function workflowUsageOf(
  deps: OrchestrationDeps,
  rootRunId: string
): Promise<{ usd: number; tokens: number }> {
  const pending = [rootRunId]
  const seen = new Set<string>()
  let usd = 0
  let tokens = 0
  while (pending.length > 0) {
    const runId = pending.pop()!
    if (seen.has(runId)) continue
    seen.add(runId)
    for (const event of await deps.runStore.readEvents(runId, 0)) {
      const payload = eventRecord(event)
      if (!payload) continue
      if (event.kind === 'usage') {
        const usage = payload.usage
        if (typeof usage === 'object' && usage !== null && !Array.isArray(usage)) {
          const source = usage as Record<string, unknown>
          if (typeof source.costUsd === 'number' && Number.isFinite(source.costUsd)) usd += source.costUsd
          if (typeof source.inputTokens === 'number' && Number.isFinite(source.inputTokens)) {
            tokens += source.inputTokens
          }
          if (typeof source.outputTokens === 'number' && Number.isFinite(source.outputTokens)) {
            tokens += source.outputTokens
          }
        }
      }
      if (event.kind === 'external_agent.summary') {
        const summary = payload.summary
        if (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) {
          const cost = (summary as Record<string, unknown>).costUsd
          if (typeof cost === 'number' && Number.isFinite(cost)) usd += cost
        }
      }
    }
    pending.push(...(await deps.runStore.listChildRuns(runId)).map((child) => child.id))
  }
  return { usd, tokens }
}

/** 提取协调者声明的账本限额；没有 token 或 USD 上限时返回 null。 */
function rolloutBudgetLimitsOf(definition: AgentDefinition): { tokens?: number; usd?: number } | null {
  const { tokenBudget, maxBudgetUsd } = definition.limits
  if (tokenBudget === undefined && maxBudgetUsd === undefined) return null
  return {
    ...(tokenBudget === undefined ? {} : { tokens: tokenBudget }),
    ...(maxBudgetUsd === undefined ? {} : { usd: maxBudgetUsd })
  }
}

/**
 * 共享 rollout 预算：Coordinator 按自身 tokenBudget / maxBudgetUsd 建立一个实例，子 run 沿父链继承同一实例。
 * 启动/恢复时从父 run 和全部子 run 的持久 usage 回填，避免重启重置工作流上限。
 */
export async function rolloutBudgetFor(
  deps: OrchestrationDeps,
  run: AgentRunRecord,
  definition: AgentDefinition
): Promise<RolloutBudget | undefined> {
  const rolloutBudgetLimits = rolloutBudgetLimitsOf(definition)
  if (definition.orchestration && rolloutBudgetLimits !== null) {
    const existing = deps.state.rolloutBudgets.get(run.id)
    if (existing) return existing
    const used = await workflowUsageOf(deps, run.id)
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
  if (!rootDefinition?.orchestration || rolloutBudgetLimitsOf(rootDefinition) === null) return undefined
  return rolloutBudgetFor(deps, root, rootDefinition)
}

/** 完成守卫按子 run 终态判定：fail_workflow 拒绝产出，continue_degraded 返回失败清单。 */
export function childCompletionGuard(
  deps: OrchestrationDeps,
  parentRunId: string,
  policy: 'fail_workflow' | 'continue_degraded'
): () => Promise<CompletionGuardResult> {
  return async () => {
    const children = await deps.runStore.listChildRuns(parentRunId)
    const degraded = children.filter(
      (child) =>
        child.status === 'failed' || child.status === 'cancelled' || child.status === 'unknown_outcome'
    )
    if (policy === 'continue_degraded') {
      return degraded.length > 0 ? { ok: true, degradedBy: degraded.map((child) => child.id) } : { ok: true }
    }
    if (degraded.length === 0) return { ok: true }
    return {
      ok: false,
      code: 'AGENT_CHILD_FAILED',
      details: {
        children: degraded.map((child) => ({
          runId: child.id,
          status: child.status,
          errorCode: child.errorCode
        }))
      }
    }
  }
}

function registerActiveChild(deps: OrchestrationDeps, parentRunId: string, childRunId: string): void {
  const set = deps.state.activeChildren.get(parentRunId)
  if (set) {
    set.add(childRunId)
    return
  }
  deps.state.activeChildren.set(parentRunId, new Set([childRunId]))
}

function unregisterActiveChild(deps: OrchestrationDeps, parentRunId: string, childRunId: string): void {
  const set = deps.state.activeChildren.get(parentRunId)
  if (!set) return
  set.delete(childRunId)
  if (set.size === 0) deps.state.activeChildren.delete(parentRunId)
}

/**
 * 子 run 已落库但尚未调度时的失败收敛：撤销控制器与活跃登记，重读状态后
 * 仅在仍未终态时按取消落库，最后由活跃集合把父 run 从等待态推回 running。
 */
async function cancelUnstartedChild(
  deps: OrchestrationDeps,
  parentRunId: string,
  childRunId: string,
  controller: AbortController
): Promise<void> {
  if (deps.state.controllers.get(childRunId) === controller) deps.state.controllers.delete(childRunId)
  controller.abort()
  unregisterActiveChild(deps, parentRunId, childRunId)
  try {
    const current = await deps.runStore.getRun(childRunId)
    if (current && !isTerminalRunStatus(current.status)) {
      try {
        await deps.host.settleCancelled(childRunId)
      } catch (error) {
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
    }
  } finally {
    await deps.host.reconcileParentStatus(parentRunId)
  }
}

/**
 * 创建子 run：只接受存在且非终态的编排父 run，子 definition 不得再声明编排。
 * scope/Provider 继承父 run，子 run 使用独立 Session；创建幂等键按父 run 与工具调用 id 固定。
 */
/** 等待一个编排 run 的在途子 run 全部收敛；中止信号会让等待以取消结束。 */
export async function waitForChildRunsSettled(
  deps: OrchestrationDeps,
  parentRunId: string,
  signal: AbortSignal
): Promise<void> {
  for (;;) {
    if (signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
    const children = await deps.runStore.listChildRuns(parentRunId)
    const active = children.filter((child) => !isTerminalRunStatus(child.status))
    if (active.length === 0) return
    await Promise.all(active.map((child) => deps.host.awaitTerminal(child.id, signal)))
  }
}

export async function createChildRun(
  deps: OrchestrationDeps,
  input: ChildRunRequest
): Promise<{ runId: string; created: boolean }> {
  const parent = await deps.host.requireRun(input.parentRunId)
  if (isTerminalRunStatus(parent.status)) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
      runId: parent.id,
      status: parent.status
    })
  }
  const parentDefinition = deps.host.findDefinition(parent.definitionId, parent.definitionVersion)
  if (!parentDefinition) {
    throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
      definitionId: parent.definitionId,
      definitionVersion: parent.definitionVersion
    })
  }
  const orchestration = parentDefinition.orchestration
  if (!orchestration) {
    throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
      reason: 'PARENT_NOT_ORCHESTRATING',
      runId: parent.id
    })
  }
  if (!orchestration.allowedChildDefinitionIds?.includes(input.definitionId)) {
    throw new AgentRuntimeError('AGENT_CHILD_DEFINITION_NOT_ALLOWED', {
      parentDefinitionId: parent.definitionId,
      definitionId: input.definitionId
    })
  }
  const childDefinition = deps.host.findDefinition(input.definitionId, input.definitionVersion)
  if (!childDefinition) {
    throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion
    })
  }
  const errors = validateAgentDefinition(childDefinition)
  if (errors.length > 0) {
    throw new AgentRuntimeError('AGENT_MODE_MISMATCH', { errors })
  }
  if (childDefinition.orchestration) {
    throw new AgentRuntimeError('AGENT_CHILD_MUST_NOT_ORCHESTRATE', {
      definitionId: childDefinition.id
    })
  }
  const depth = parent.depth + 1
  if (depth > orchestration.maxDepth) {
    throw new AgentRuntimeError('AGENT_DISPATCH_DEPTH_EXCEEDED', {
      depth,
      maxDepth: orchestration.maxDepth
    })
  }
  // workflow 子定义不使用 Provider；模型子定义继承父 run 的 Provider 配置。
  const provider = childDefinition.kind === 'workflow' ? null : parent.provider
  if (childDefinition.kind !== 'workflow' && provider === null) {
    throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: childDefinition.id })
  }
  // 任务文本进入子 run 的输入快照；子 run 只读自己的快照，不写入父 run 的上下文。
  const parentContext =
    parent.context !== null && typeof parent.context === 'object' && !Array.isArray(parent.context)
      ? (parent.context as Record<string, unknown>)
      : {}
  const rawChildContext = { ...input.context, task: input.task, label: input.label }
  const context = deps.snapshots?.freezeChildContext
    ? deps.snapshots.freezeChildContext({ scope: parent.scope, parentContext, childContext: rawChildContext })
    : rawChildContext
  const inputHash = hashCanonical({
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion,
    scope: parent.scope,
    context
  })
  const idempotencyKey = `child:${parent.id}:${input.callId}`
  const existing = await deps.runStore.findByIdempotencyKey(idempotencyKey)
  if (existing) {
    assertSameRequest(existing, inputHash, provider)
    return { runId: existing.id, created: false }
  }
  const childId = deps.ids.next('agentRun')
  const snapshot = await resolveRunSnapshot(
    {
      ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
      ...(deps.artifacts ? { artifacts: deps.artifacts } : {})
    },
    childId,
    {
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      context,
      provider,
      idempotencyKey
    }
  )
  let child: AgentRunRecord
  try {
    child = await deps.runStore.createRun({
      id: childId,
      sessionId: deps.ids.next('agentSession'),
      parentRunId: parent.id,
      parentSessionId: parent.sessionId,
      depth,
      workflowName: orchestration.name,
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      inputHash,
      context,
      baseHashes: snapshot.baseHashes,
      snapshotRef: snapshot.snapshotRef,
      provider,
      idempotencyKey,
      createdAt: deps.clock.now()
    })
  } catch (error) {
    const winner = await deps.runStore.findByIdempotencyKey(idempotencyKey)
    if (!winner) throw error
    assertSameRequest(winner, inputHash, provider)
    return { runId: winner.id, created: false }
  }
  // 登记与父取消检查在同一同步段：已返回的子 run 一定能被中断命中。
  const childController = new AbortController()
  deps.state.controllers.set(child.id, childController)
  registerActiveChild(deps, parent.id, child.id)
  try {
    if (deps.state.cancelledParents.has(parent.id)) {
      // 父 run 已取消：子 run 不再执行，直接以取消收敛，避免孤儿运行。
      await cancelUnstartedChild(deps, parent.id, child.id, childController)
      return { runId: child.id, created: true }
    }
    try {
      await deps.host.reconcileParentStatus(parent.id)
    } catch (error) {
      if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
        throw error
      }
    }
    const latestParent = await deps.runStore.getRun(parent.id)
    if (
      deps.state.cancelledParents.has(parent.id) ||
      childController.signal.aborted ||
      !latestParent ||
      isTerminalRunStatus(latestParent.status)
    ) {
      // 中断在登记与调度之间到达：循环不再启动，子 run 直接以取消收敛。
      await cancelUnstartedChild(deps, parent.id, child.id, childController)
      return { runId: child.id, created: true }
    }
    // 子 run 与根 run 使用同一绑定与审批门禁：未绑定的 Skill 不得随子定义静默加载。
    await deps.host.bindLoadedSkills(child, childDefinition)
    deps.host.scheduleLoop(child, childController)
    return { runId: child.id, created: true }
  } catch (error) {
    // 派发失败时清理半初始化的子 run；清理异常不能掩盖原始失败。
    try {
      await cancelUnstartedChild(deps, parent.id, child.id, childController)
    } catch {
      // 清理失败保留原始错误，未终态的子 run 行仍可被恢复扫描收敛。
    }
    throw error
  }
}

/** 等待子 run 的终态并映射为派发工具的回执；只有 child result 输出才是结果载荷。 */
export async function awaitChildTerminal(
  deps: OrchestrationDeps,
  runId: string,
  signal: AbortSignal
): Promise<{
  status: ChildRunStatus
  output: unknown | null
  resultSchema: string
  errorCode: string | null
  durationMs: number
}> {
  const settled = await deps.host.awaitTerminal(runId, signal)
  const definition = deps.host.findDefinition(settled.definitionId, settled.definitionVersion)
  const output = settled.output
  const childResult = output && output.kind === 'child_result' ? output : null
  return {
    status: settled.status as ChildRunStatus,
    output: childResult ? childResult.payload : null,
    resultSchema: childResult?.resultSchema ?? definition?.proposalSchema ?? 'unknown',
    errorCode: settled.errorCode,
    durationMs: Math.max(0, (settled.finishedAt ?? deps.clock.now()) - settled.createdAt)
  }
}
