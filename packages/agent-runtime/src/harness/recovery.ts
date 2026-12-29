import { scopedToolIds, withToolResultRead } from './tool-exposure'
import {
  agentOperationDtoSchema,
  hashCanonical,
  isTerminalRunStatus,
  type AgentRunStatus
} from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentBaseVerifier, type Clock } from '../ports/runtime'
import { type AgentDefinition, type NonPipelineAgentDefinition } from '../agent/definitions'
import { type AgentRunRecord, type AgentRunStore } from '../ports/store'
import { type PersistedAgentEvent } from '../events/types'
import type { ChunkEmitter } from '../events/emitter'
import { updateAgentOperation, type AgentOperation } from '../operations/model'
import { verifyEventChain } from '../replay/rebuild'
import { recoverToolExposure, lastRequestedToolNames } from '../replay/tool-exposure'
import { createToolSearch, TOOL_SEARCH_ID } from '../tools/search'
import { toolSpecOf } from '../tools/definition'
import type { SkillRuntime } from '../skills/runtime'
import type { LoadedSkill } from '../skills/types'
import type { PrepareOutcome, ToolRegistry } from '../tools/registry'
import { eventRecord } from './event-payload'
import type { HarnessState } from './harness-state'
import {
  interruptedStartedCalls,
  markRecoveredInvocation,
  type InterruptedCall,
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
    definition: NonPipelineAgentDefinition,
    emitter: ChunkEmitter
  ): Promise<{ skills: LoadedSkill[]; rejectedCount: number; loadFailed: boolean }>
  resolveToolIds?(definition: NonPipelineAgentDefinition): Promise<readonly string[]>
  skillRuntimeOf(): SkillRuntime
  buildToolRegistry(
    run: AgentRunRecord,
    definition: NonPipelineAgentDefinition,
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
  definition: NonPipelineAgentDefinition
): Promise<LoadedSkill[] | null> {
  if ((definition.skills?.length ?? 0) === 0) return []
  const silent: ChunkEmitter = {
    async emit() {},
    state: () => ({ lastSeq: 0, lastHash: null })
  }
  try {
    const result = await deps.host.prepareSkills(run.id, definition, silent)
    return result.loadFailed || (definition.skillsRequired && result.rejectedCount > 0) ? null : result.skills
  } catch {
    return null
  }
}

/** 恢复重放按调用记录的工具版本绑定定义；读不到记录时不猜当前版本。 */
async function recordedToolVersions(deps: RecoveryDeps, runId: string): Promise<Map<string, string>> {
  const versions = new Map<string, string>()
  try {
    for (const record of await deps.runStore.listToolCalls(runId)) {
      versions.set(record.callId, record.toolVersion)
    }
  } catch {
    // 审计行不可读时保持空表：重放 fail closed，不按当前注册表猜测历史版本。
  }
  return versions
}

/** 已持久化的最新 operation 快照；损坏的载荷不参与重放收尾。 */
function persistedOperationOf(events: readonly PersistedAgentEvent[], callId: string): AgentOperation | null {
  let found: AgentOperation | null = null
  for (const event of events) {
    if (
      event.kind !== 'operation.started' &&
      event.kind !== 'operation.updated' &&
      event.kind !== 'operation.finished'
    ) {
      continue
    }
    const parsed = agentOperationDtoSchema.safeParse(eventRecord(event)?.operation)
    if (!parsed.success || parsed.data.id !== callId) continue
    found = parsed.data as unknown as AgentOperation
  }
  return found
}

/** 重放补齐的工具结果同时收尾对应的标准 operation，界面不会停留在运行中。 */
async function finishRecoveredOperation(input: {
  events: readonly PersistedAgentEvent[]
  callId: string
  status: 'completed' | 'failed'
  errorCode: string | null
  clock: Clock
  emitter: ChunkEmitter
}): Promise<void> {
  const operation = persistedOperationOf(input.events, input.callId)
  if (operation === null) return
  if (operation.status === 'completed' || operation.status === 'failed' || operation.status === 'cancelled') {
    return
  }
  const next = updateAgentOperation(operation, {
    status: input.status,
    errorCode: input.errorCode,
    endedAt: input.clock.now()
  })
  await input.emitter.emit({ kind: 'operation.finished', operation: next })
}

interface ReplayAttempt {
  call: InterruptedCall
  spec: ReturnType<ToolRegistry['resolve']>
  prepared: PrepareOutcome
}

function replayAllowedTools(
  registry: ToolRegistry,
  allowedTools: readonly string[],
  events: readonly PersistedAgentEvent[]
) {
  const names = lastRequestedToolNames(events)
  if (names === null) return allowedTools
  const catalog = recoverToolExposure(events).catalog ?? []
  const allowed = registry
    .listFor(allowedTools)
    .filter(
      (tool) =>
        names.includes(tool.id) &&
        catalog.some(
          (item) =>
            item.name === tool.id &&
            item.version === tool.version &&
            item.schemaHash === hashCanonical(toolSpecOf(tool))
        )
    )
    .map((tool) => tool.id)
  if (names.includes(TOOL_SEARCH_ID)) {
    registry.register(
      createToolSearch(() => ({
        matches: [],
        unavailable: [],
        message: '上一次搜索被中断，请在后续步骤重新查询。'
      }))
    )
    allowed.push(TOOL_SEARCH_ID)
  }
  return allowed
}

/** 重放候选按调用审计记录的工具版本绑定；版本缺失或未注册时不回退到其它版本。 */
function replayAttemptsOf(
  registry: ToolRegistry,
  unresolved: readonly InterruptedCall[],
  versions: ReadonlyMap<string, string>,
  allowedTools: readonly string[]
): ReplayAttempt[] {
  return unresolved.map((call) => {
    const version = versions.get(call.callId)
    const spec = version === undefined ? null : registry.resolve(call.toolId, version)
    const prepared: PrepareOutcome =
      spec === null
        ? { ok: false, code: 'TOOL_NOT_FOUND' }
        : registry.prepare({
            toolId: call.toolId,
            version: spec.version,
            argumentsJson: call.argumentsJson,
            allowedTools
          })
    return { call, spec, prepared }
  })
}

/** 只读与纯计算调用可以重放；任一调用版本不可解析或参数输入 hash 不符时整体拒绝。 */
function replayInputsMatch(attempts: readonly ReplayAttempt[]): boolean {
  return attempts.every((attempt) => {
    if (attempt.spec === null) return false
    if (attempt.spec.sideEffect !== 'none' && attempt.spec.sideEffect !== 'read') return false
    if (!attempt.prepared.ok) return true
    return attempt.call.inputHash === null || attempt.prepared.call.inputHash === attempt.call.inputHash
  })
}

async function emitRecoveredResult(emitter: ChunkEmitter, callId: string, result: unknown): Promise<void> {
  await emitter.emit({ kind: 'tool.call.completed', callId })
  await emitter.emit({ kind: 'tool.result', callId, result })
}

interface ReplayAttemptInput {
  deps: RecoveryDeps
  run: AgentRunRecord
  registry: ToolRegistry
  emitter: ChunkEmitter
  events: readonly PersistedAgentEvent[]
  attempt: ReplayAttempt
  remainingContextTokens: number
}

/** 执行并记录一次重放尝试；返回 true 表示已按未知副作用收敛，调用方必须停止后续重放。 */
async function replayAttempt(input: ReplayAttemptInput): Promise<boolean> {
  const { deps, run, registry, emitter, events, attempt, remainingContextTokens } = input
  const { call, prepared } = attempt
  if (!prepared.ok) {
    const code = prepared.code
    await finishRecoveredOperation({
      events,
      callId: call.callId,
      status: 'failed',
      errorCode: code,
      clock: deps.clock,
      emitter
    })
    await emitRecoveredResult(emitter, call.callId, {
      ok: false,
      code,
      detail: prepared.detail ?? null
    })
    await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, 'failed', {
      errorCode: code
    })
    return false
  }
  const outcome = await registry.executePrepared(prepared.call, {
    runId: run.id,
    callId: call.callId,
    signal: new AbortController().signal,
    clock: deps.clock,
    budget: { remainingContextTokens },
    snapshot: run.context
  })
  if (outcome.ok) {
    await finishRecoveredOperation({
      events,
      callId: call.callId,
      status: 'completed',
      errorCode: null,
      clock: deps.clock,
      emitter
    })
    await emitRecoveredResult(emitter, call.callId, { ok: true, output: outcome.output })
    await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, 'succeeded', {
      outputHash: outcome.outputHash
    })
    return false
  }
  await finishRecoveredOperation({
    events,
    callId: call.callId,
    status: 'failed',
    errorCode: outcome.code,
    clock: deps.clock,
    emitter
  })
  if (outcome.unknownOutcome) {
    // 受控重放已经越过可判定边界（例如超时），不能把未知副作用伪装成普通失败后继续。
    await emitter.emit({ kind: 'error', code: outcome.code, retryable: false })
    await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, 'failed', {
      errorCode: outcome.code
    })
    await deps.host.settleUnknownOutcome(run.id, outcome.code)
    return true
  }
  await emitRecoveredResult(emitter, call.callId, {
    ok: false,
    code: outcome.code,
    detail: outcome.detail ?? null
  })
  await markRecoveredInvocation(deps.invocationAudit, run.id, call.callId, 'failed', {
    errorCode: outcome.code
  })
  return false
}

/**
 * 受控重放一次中断的调用：只处理已开始且没有 completed/result 的调用，
 * 用同一份 argumentsJson 重新校验并执行，然后把 completed 与 result 追加到原事件链尾。
 * 只读与纯计算调用可以重放；其它副作用调用返回 false，保持原状交给扫描收敛。
 * 重放绑定 run 记录的工具版本，版本未注册或哈希不符时同样拒绝执行。
 * pipeline 不产生模型工具调用，恢复走自身子 run 幂等键，不进入此路径。
 */
export async function recoverInterruptedCalls(
  deps: RecoveryDeps,
  run: AgentRunRecord,
  definition: NonPipelineAgentDefinition
): Promise<boolean> {
  const events = await deps.runStore.readEvents(run.id, 0)
  // 重放执行任何工具之前先验链：不可信的记录不能驱动副作用，也不能成为重放参数。
  if (!verifyEventChain(events).ok) return false
  const unresolved = interruptedStartedCalls(events)
  if (unresolved === null || unresolved.length === 0) return false
  // 恢复也重新核对本次绑定的 Skill，保留原授权交集。
  const activeSkills = await recoverySkills(deps, run, definition)
  if (activeSkills === null) return false
  const scoped = await scopedToolIds(deps.host, definition, activeSkills)
  if (scoped.emptyScope) return false
  const allowedTools = withToolResultRead(scoped.tools)
  const registry = await deps.host.buildToolRegistry(run, definition, activeSkills, allowedTools, null)
  const recordedVersions = await recordedToolVersions(deps, run.id)
  const attempts = replayAttemptsOf(
    registry,
    unresolved,
    recordedVersions,
    replayAllowedTools(registry, allowedTools, events)
  )
  if (!replayInputsMatch(attempts)) return false
  const emitter = await deps.host.emitterFor(run)
  const remainingContextTokens = await deps.host.messageBudgetTokensOf(run, definition)
  try {
    for (const attempt of attempts) {
      const settled = await replayAttempt({
        deps,
        run,
        registry,
        emitter,
        events,
        attempt,
        remainingContextTokens
      })
      if (settled) return true
    }
  } finally {
    deps.host.releaseIdleEmitter(run.id)
  }
  return true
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
  const definition = deps.host.findDefinition(run.definitionId, run.definitionVersion)
  if (definition === null) {
    // 注册表只提供当前定义：记录的版本缺失即按失败收敛，不借用其它版本继续推进。
    await deps.host.failRun(run.id, 'AGENT_DEFINITION_NOT_FOUND')
    return deps.host.requireRun(runId)
  }
  if (definition.kind === 'pipeline') {
    // pipeline 的恢复由阶段日志与子 run 幂等键承担；重新调度后复用已有子 run。
    deps.host.scheduleLoop(run)
    return deps.host.requireRun(runId)
  }
  if (run.status === 'waiting_child') return deps.host.requireRun(runId)
  await recoverInterruptedCalls(deps, run, definition)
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
