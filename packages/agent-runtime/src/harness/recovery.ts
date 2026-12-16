import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentRunRecord,
  type AgentRunStore,
  type Clock,
  type PersistedAgentEvent
} from '../contracts'
import type { ChunkEmitter } from '../events/emitter'
import { verifyEventChain } from '../replay/rebuild'
import type { SkillRuntime } from '../skills/runtime'
import type { LoadedSkill } from '../skills/types'
import type { ToolRegistry } from '../tools/registry'
import type { HarnessState } from './harness-state'
import {
  interruptedStartedCalls,
  markRecoveredInvocation,
  type InvocationAuditDeps
} from './invocation-audit'
import { checkpointBaseHashes } from './replay-support'

/** 恢复与中断经门面提供的能力：状态收敛、工具装配与循环调度都不属于本模块。 */
export interface RecoveryHost {
  requireRun(runId: string): Promise<AgentRunRecord>
  findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  emitterFor(run: AgentRunRecord): Promise<ChunkEmitter>
  releaseIdleEmitter(runId: string): void
  failRun(runId: string, errorCode: string): Promise<void>
  settleUnknownOutcome(runId: string, errorCode: string): Promise<void>
  settleCancelled(runId: string): Promise<void>
  transition(runId: string, next: AgentRunStatus): Promise<void>
  scheduleLoop(run: AgentRunRecord): void
  rearmPendingAsk(run: AgentRunRecord): Promise<void>
  prepareSkills(
    runId: string,
    definition: AgentDefinition,
    emitter: ChunkEmitter
  ): Promise<{ skills: LoadedSkill[]; rejectedCount: number; loadFailed: boolean }>
  skillRuntimeOf(): SkillRuntime
  buildToolRegistry(
    run: AgentRunRecord,
    definition: AgentDefinition,
    activeSkills: LoadedSkill[],
    allowedTools: readonly string[],
    signal: AbortSignal | null
  ): Promise<ToolRegistry>
  /** 解析一次 run 的单次输入上下文预算。 */
  messageBudgetTokensOf(run: AgentRunRecord, definition: AgentDefinition): Promise<number>
}

/** 恢复与中断共享实例状态：活跃控制器、取消登记与并发 resume 都在这里汇聚。 */
export interface RecoveryDeps {
  state: HarnessState
  runStore: AgentRunStore
  clock: Clock
  invocationAudit: InvocationAuditDeps
  baseVerifier?: AgentBaseVerifier
  host: RecoveryHost
}

async function verifyResumeBase(deps: RecoveryDeps, run: AgentRunRecord): Promise<boolean> {
  if (!deps.baseVerifier) return true
  let recorded: Record<string, string> | null = null
  for (const event of await deps.runStore.readEvents(run.id, 0)) {
    const hashes = checkpointBaseHashes(event)
    if (hashes) recorded = hashes
  }
  if (!recorded) return true
  const changed = await deps.baseVerifier.verify(run.scope, recorded)
  if (changed.length === 0) return true
  // 变更清单随 error 事件持久化，resume 失败的原因在事件流里可核对。
  try {
    const emitter = await deps.host.emitterFor(run)
    await emitter.emit({
      kind: 'error',
      code: 'AGENT_RESUME_BASE_CHANGED',
      retryable: false,
      details: { changed }
    })
  } catch {
    // 审计事件写入失败不能阻止 run 收敛到失败
  }
  await deps.host.failRun(run.id, 'AGENT_RESUME_BASE_CHANGED')
  return false
}

/** 恢复重放只需要工具集合：Skill 审计由随后的正常循环重新落一次，这里不重复写事件。 */
async function recoverySkills(
  deps: RecoveryDeps,
  run: AgentRunRecord,
  definition: AgentDefinition
): Promise<LoadedSkill[]> {
  if ((definition.skills?.length ?? 0) === 0) return []
  const silent: ChunkEmitter = {
    async emit() {},
    state: () => ({ lastSeq: 0, lastHash: null })
  }
  try {
    return (await deps.host.prepareSkills(run.id, definition, silent)).skills
  } catch {
    return []
  }
}

/**
 * 受控重放一次中断的调用：只处理已开始且没有 completed/result 的调用，
 * 用同一份 argumentsJson 重新校验并执行，然后把 completed 与 result 追加到原事件链尾。
 * 只读/纯计算调用与等待子级时的派发可以重放；external_agent 派发的 start 没有幂等键，
 * 崩溃后只补一条中断失败结果，绝不再次启动外部运行。其它副作用调用返回 false，
 * 保持原状交给扫描收敛。执行失败也按失败结果补齐链尾，run 仍可继续下一步。
 */
export async function recoverInterruptedCalls(
  deps: RecoveryDeps,
  run: AgentRunRecord,
  definition: AgentDefinition
): Promise<boolean> {
  const events = await deps.runStore.readEvents(run.id, 0)
  // 重放执行任何工具之前先验链：不可信的记录不能驱动副作用，也不能成为重放参数。
  if (!verifyEventChain(events).ok) return false
  const unresolved = interruptedStartedCalls(events)
  if (unresolved === null || unresolved.length === 0) return false
  const waitingChild = run.status === 'waiting_child'
  // 只有悬空调用真的用到 Skill 参考读取时才加载 Skill，避免恢复路径重复 Skill 账本写入。
  const activeSkills = unresolved.some(
    (call) => call.toolId === 'skill.read_reference' || call.toolId === 'skill.read_instructions'
  )
    ? await recoverySkills(deps, run, definition)
    : []
  const allowedTools =
    activeSkills.length === 0
      ? definition.allowedTools
      : deps.host.skillRuntimeOf().effectiveTools(definition, activeSkills)
  const registry = await deps.host.buildToolRegistry(run, definition, activeSkills, allowedTools, null)
  const attempts = unresolved.map((call) => {
    const spec = registry.resolve(call.toolId)
    return {
      call,
      prepared: registry.prepare({
        toolId: call.toolId,
        version: spec?.version ?? '1.0.0',
        argumentsJson: call.argumentsJson,
        allowedTools
      })
    }
  })
  const isExternalDispatch = (attempt: (typeof attempts)[number]): boolean => {
    if (attempt.call.toolId !== 'orchestration.dispatch' || !attempt.prepared.ok) return false
    const input = attempt.prepared.call.parsedInput
    return (
      typeof input === 'object' &&
      input !== null &&
      (input as { nodeType?: unknown }).nodeType === 'external_agent'
    )
  }
  const replayable = attempts.filter((attempt) => !isExternalDispatch(attempt))
  const resumable = replayable.every((attempt) => {
    const spec = registry.resolve(attempt.call.toolId)
    if (!spec) return false
    // 派发声明 external，但子 run 以 callId 形成幂等键：等待子级的父 run 可以重放。
    if (attempt.call.toolId === 'orchestration.dispatch') return waitingChild
    return spec.sideEffect === 'none' || spec.sideEffect === 'read'
  })
  if (!resumable) return false
  if (waitingChild && !unresolved.some((call) => call.toolId === 'orchestration.dispatch')) {
    return false
  }
  // 先全部校验参数再执行：任一可重放调用与持久化 inputHash 不一致时整体拒绝，
  // 避免前半批已重放、后半批才发现记录不可信；不重放的外部调用不参与该校验。
  for (const attempt of replayable) {
    if (
      attempt.prepared.ok &&
      attempt.call.inputHash !== null &&
      attempt.prepared.call.inputHash !== attempt.call.inputHash
    ) {
      return false
    }
  }
  const emitter = await deps.host.emitterFor(run)
  const remainingContextTokens = await deps.host.messageBudgetTokensOf(run, definition)
  try {
    for (const attempt of attempts) {
      if (isExternalDispatch(attempt)) {
        // 外部 run 已经在崩溃前启动过：补一条失败结果让事件链闭合，模型据此继续。
        const result = { ok: false, code: 'AGENT_RUN_INTERRUPTED', detail: null }
        await emitter.emit({ kind: 'tool.call.completed', callId: attempt.call.callId })
        await emitter.emit({ kind: 'tool.result', callId: attempt.call.callId, result })
        await markRecoveredInvocation(deps.invocationAudit, run.id, attempt.call.callId, 'failed', {
          errorCode: 'AGENT_RUN_INTERRUPTED'
        })
        continue
      }
      const { call, prepared } = attempt
      let result: unknown
      let status: 'succeeded' | 'failed'
      let patch: { outputHash?: string; errorCode?: string }
      if (!prepared.ok) {
        result = { ok: false, code: prepared.code, detail: prepared.detail ?? null }
        status = 'failed'
        patch = { errorCode: prepared.code }
      } else {
        const outcome = await registry.executePrepared(prepared.call, {
          runId: run.id,
          callId: call.callId,
          signal: new AbortController().signal,
          clock: deps.clock,
          budget: { remainingContextTokens }
        })
        if (outcome.ok) {
          result = { ok: true, output: outcome.output }
          status = 'succeeded'
          patch = { outputHash: outcome.outputHash }
        } else if (outcome.unknownOutcome) {
          // 受控重放已经越过可判定边界（例如超时），不能把未知副作用伪装成普通失败后继续。
          await emitter.emit({ kind: 'error', code: outcome.code, retryable: false })
          await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, 'failed', {
            errorCode: outcome.code
          })
          await deps.host.settleUnknownOutcome(run.id, outcome.code)
          return true
        } else {
          result = { ok: false, code: outcome.code, detail: outcome.detail ?? null }
          status = 'failed'
          patch = { errorCode: outcome.code }
        }
      }
      await emitter.emit({ kind: 'tool.call.completed', callId: call.callId })
      await emitter.emit({ kind: 'tool.result', callId: call.callId, result })
      await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, status, patch)
    }
  } finally {
    deps.host.releaseIdleEmitter(run.id)
  }
  return true
}

/** 旧同步派发仍要求重放成功；异步派发已有 pending 回执，父循环可以直接续跑。 */
function shouldRemainWaiting(recovered: boolean, pendingDispatch: boolean): boolean {
  return !recovered && !pendingDispatch
}

/** 派发工具已返回 pending 回执：子 run 仍需等待，父循环可以安全续跑。 */
function hasPendingDispatch(events: readonly PersistedAgentEvent[]): boolean {
  for (const event of events) {
    if (event.kind !== 'tool.result') continue
    const payload = event.payload as Record<string, unknown> | null
    const result = payload?.['result']
    if (result === null || typeof result !== 'object') continue
    const wrapper = result as Record<string, unknown>
    const receipt = (wrapper['output'] ?? wrapper) as Record<string, unknown>
    if (receipt['status'] === 'pending') return true
  }
  return false
}

async function performResume(deps: RecoveryDeps, runId: string): Promise<AgentRunRecord> {
  const run = await deps.host.requireRun(runId)
  // 终态 run 不再接受任何推进请求：恢复一个已经收敛的运行只会掩盖调用方的状态误判。
  if (isTerminalRunStatus(run.status)) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
  }
  // 活跃 loop 拥有该 run：恢复请求不能在中途重验基底，否则会把正在推进的运行判死。
  if (deps.state.controllers.has(runId)) return deps.host.requireRun(runId)
  if (!(await verifyResumeBase(deps, run))) return deps.host.requireRun(runId)
  // 等待外部输入的运行没有可继续推进的步骤：问答从事件流重新装填，审批保持原状。
  if (run.status === 'waiting_user' || run.status === 'waiting_approval') {
    // 进程内等待点在重启后已丢失：从事件流重建问题并重新计时，run 保持等待中。
    if (run.status === 'waiting_user') await deps.host.rearmPendingAsk(run)
    return deps.host.requireRun(runId)
  }
  // 等待子级时只有悬空的派发调用可以按 callId 幂等重放；没有可重放调用时保持等待。
  if (run.status === 'waiting_child') {
    const definition = deps.host.findDefinition(run.definitionId, run.definitionVersion)
    if (!definition) return deps.host.requireRun(runId)
    const pendingDispatch = hasPendingDispatch(await deps.runStore.readEvents(runId, 0))
    const recovered = await recoverInterruptedCalls(deps, run, definition)
    if (shouldRemainWaiting(recovered, pendingDispatch)) return deps.host.requireRun(runId)
    const latest = await deps.host.requireRun(runId)
    if (latest.status === 'waiting_child') await deps.host.transition(runId, 'running')
    const current = await deps.host.requireRun(runId)
    if (current.status === 'running') deps.host.scheduleLoop(current)
    return deps.host.requireRun(runId)
  }
  const definition = deps.host.findDefinition(run.definitionId, run.definitionVersion)
  if (definition) await recoverInterruptedCalls(deps, run, definition)
  deps.host.scheduleLoop(run)
  return deps.host.requireRun(runId)
}

/** 同一 run 的并发 resume 共享一次验证与失败写入，避免重复发射基底变更事件。 */
export function resume(deps: RecoveryDeps, runId: string): Promise<AgentRunRecord> {
  const active = deps.state.resumeTasks.get(runId)
  if (active) return active
  const task = performResume(deps, runId).finally(() => {
    if (deps.state.resumeTasks.get(runId) === task) deps.state.resumeTasks.delete(runId)
  })
  deps.state.resumeTasks.set(runId, task)
  return task
}

/**
 * 中断按级联处理：先登记取消并停父循环，再逐个中断活跃与已持久化的非终态子 run。
 * 没有活跃循环的 run 直接收敛为 cancelled，避免中断被静默忽略留下悬空 run。
 */
export async function interrupt(deps: RecoveryDeps, runId: string): Promise<void> {
  const run = await deps.host.requireRun(runId)
  if (isTerminalRunStatus(run.status)) return
  deps.state.cancelledParents.add(runId)
  deps.state.controllers.get(runId)?.abort()
  const active = deps.state.activeChildren.get(runId)
  const childIds = new Set<string>(active ?? [])
  for (const child of await deps.runStore.listChildRuns(runId)) {
    if (!isTerminalRunStatus(child.status)) childIds.add(child.id)
  }
  for (const childId of childIds) {
    const child = await deps.runStore.getRun(childId)
    if (!child || isTerminalRunStatus(child.status)) continue
    await interrupt(deps, childId)
  }
  deps.state.activeChildren.delete(runId)
  if (!deps.state.controllers.has(runId)) {
    const current = await deps.runStore.getRun(runId)
    if (current && !isTerminalRunStatus(current.status)) {
      try {
        await deps.host.settleCancelled(runId)
      } catch (error) {
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
    }
  }
}
