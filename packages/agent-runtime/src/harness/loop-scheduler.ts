import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { assembleContext, createProjectionCache } from '../context/assembler'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../context/tokens'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentMessage,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionMemory,
  type ArtifactStore,
  type Clock,
  type ContextSection,
  type EventSink,
  type IdGenerator,
  type MediaResolver,
  type PermissionCapability,
  type PermissionDecision,
  type PersistedAgentEvent
} from '../contracts'
import { createChunkEmitter, type ChunkEmitter } from '../events/emitter'
import type { BudgetLedger } from '../budget/ledger'
import type { ApprovalGate } from '../interaction/approval'
import type { RunInbox } from '../interaction/inbox'
import { createRunBudget, runLoop, type CompletionGuardResult, type LoopOutcome } from '../loop/engine'
import { compileOutputContract } from '../output/contract'
import { createDefaultPolicyEngine } from '../policy/engine'
import {
  materializeSessionHistory,
  rebuildHistory,
  verifyEventChain,
  verifyReplay,
  verifySystemPolicy
} from '../replay/rebuild'
import type { SkillRuntime } from '../skills/runtime'
import type { LoadedSkill } from '../skills/types'
import type { ToolRegistry } from '../tools/registry'
import type { HarnessState } from './harness-state'
import { createToolInvocationRecorder } from './invocation-recorder'
import { fencedEmitter, fencedRecorder } from './lease-guard'
import { recoverLastCheckpoint, resolveHistoryMedia, toolResultSeqsOf } from './replay-support'
import { loadLoopSnapshot } from './snapshot'
import type { HarnessTimers } from './timing'
import { withToolResultRead } from './tool-exposure'

/** 租约有效期：持有者失联后，其它 worker 需要等过这个窗口才能接管同一个 run。 */
export const LEASE_TTL_MS = 60_000

/** 续约间隔：TTL 的三分之一，允许连续两次续约失败仍在过期前收敛。 */
export const LEASE_HEARTBEAT_MS = 20_000

const policy = createDefaultPolicyEngine()

/** 编排阶段是硬约束：渲染成稳定上下文节，模型不必靠错误码反推顺序与数量。 */
function workflowStagesSection(definition: AgentDefinition): ContextSection | null {
  const stages = definition.orchestration?.stages
  if (!stages || stages.length === 0) return null
  const lines = stages.map((stage, index) => {
    const nodeType = stage.nodeType ?? 'agent'
    const count =
      stage.minCount === stage.maxCount ? `exactly ${stage.maxCount}` : `${stage.minCount}-${stage.maxCount}`
    return `${index + 1}. ${stage.definitionId} (${nodeType}): ${count}`
  })
  return {
    id: 'workflow-stages',
    kind: 'summary',
    text: [
      'Dispatch children with orchestration.dispatch in the following stages:',
      ...lines,
      'A later stage is rejected until every prior stage has reached its minimum count.'
    ].join('\n')
  }
}

/**
 * 恢复时按事件顺序对齐 assistant 消息；数量不一致（会话前缀、repair 消息）时放弃映射，
 * 只折叠本次执行段新产生的 assistant 消息。
 */
function initialAssistantSeqsOf(
  events: readonly PersistedAgentEvent[],
  history: readonly AgentMessage[]
): Map<number, AgentMessage> {
  const assistantMessages = history.filter((message) => message.role === 'assistant')
  const assistantEvents = events.filter((event) => event.kind === 'assistant.message')
  if (assistantMessages.length !== assistantEvents.length) return new Map()
  return new Map(assistantEvents.map((event, index) => [event.seq, assistantMessages[index]!]))
}

/** 循环装配经门面提供的能力：定义解析、状态推进、会话历史、工具与收敛都不属于本模块。 */
export interface LoopSchedulerHost {
  findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  transition(runId: string, next: AgentRunStatus): Promise<void>
  failRun(runId: string, errorCode: string): Promise<void>
  settleOutcome(runId: string, outcome: LoopOutcome): Promise<void>
  settleLeaseLost(runId: string): Promise<void>
  releaseRunLease(runId: string, generation?: number): Promise<void>
  prepareSessionHistory(
    run: AgentRunRecord,
    signal: AbortSignal
  ): Promise<{ messages: AgentMessage[]; memory: AgentSessionMemory | null }>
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
  budgetLedgerFor(run: AgentRunRecord, definition: AgentDefinition): Promise<BudgetLedger | undefined>
  /** 按 run 构造最终完成守卫；无任何守卫时返回 null。 */
  completionGuard(
    run: AgentRunRecord,
    definition: AgentDefinition
  ): (() => Promise<CompletionGuardResult>) | null
  /** 收尾前等待活跃子 run，并返回需要注入的结算通知。 */
  childBarrier(
    run: AgentRunRecord,
    signal: AbortSignal
  ): Promise<{ status: 'ready'; notices: string[]; acknowledgedCallIds: string[] } | { status: 'cancelled' }>
  storeApprovalGate(): ApprovalGate
  inboxOf(runId: string): RunInbox
}

/** 循环调度只依赖宿主接口与实例状态；租约、事件与循环任务登记都经同一个状态对象。 */
export interface LoopSchedulerDeps {
  state: HarnessState
  runStore: AgentRunStore
  eventSink: EventSink
  clock: Clock
  ids: IdGenerator
  ownerId: string
  timers: HarnessTimers
  media: MediaResolver
  providerGateways: AgentProviderGateway
  artifacts?: ArtifactStore
  /** 宿主按能力读取权限策略；缺省时不启用 capability 判定。 */
  permissionResolver?: (capability: PermissionCapability) => PermissionDecision
  /** warning 阶段冻结的高成本工具；未提供时不启用冻结。 */
  budgetFrozenToolIds?: ReadonlySet<string> | undefined
  host: LoopSchedulerHost
}

/** 同一 run 只保留一个活跃循环；任务登记后由完成回调自行摘除。 */
export function scheduleLoop(
  deps: LoopSchedulerDeps,
  run: AgentRunRecord,
  controller?: AbortController
): void {
  // 同一 run 只允许一个活跃循环；已登记的其它控制器说明有循环在推进该 run。
  if (deps.state.controllers.has(run.id) && deps.state.controllers.get(run.id) !== controller) return
  const task = startLoop(deps, run, controller).catch(() => undefined)
  deps.state.loopTasks.add(task)
  deps.state.loopTaskByRun.set(run.id, task)
  void task.then(() => {
    deps.state.loopTasks.delete(task)
    if (deps.state.loopTaskByRun.get(run.id) === task) deps.state.loopTaskByRun.delete(run.id)
  })
}

/**
 * 一次循环的完整生命周期：取得租约、建立心跳与事件链、核对恢复前提、装配工具与预算，
 * 运行循环后把结果收敛到状态机。失败路径统一先落错误事件再收敛，租约丢失后不再写入。
 */
export async function startLoop(
  deps: LoopSchedulerDeps,
  run: AgentRunRecord,
  registered?: AbortController
): Promise<void> {
  if (!registered && deps.state.controllers.has(run.id)) return
  const controller = registered ?? new AbortController()
  deps.state.controllers.set(run.id, controller)
  // emitter 从创建起就带租约护栏；lossEmitter 只保留给心跳追加唯一一条丢失事件。
  let emitter: ChunkEmitter | null = null
  let lossEmitter: ChunkEmitter | null = null
  let heartbeat: unknown = null
  let heartbeatActive = false
  let generation: number | null = null
  function stopHeartbeat(): void {
    if (!heartbeatActive) return
    heartbeatActive = false
    deps.timers.clearInterval(heartbeat)
    heartbeat = null
  }
  async function heartbeatTick(heldGeneration: number): Promise<void> {
    if (deps.state.closing || !heartbeatActive || controller.signal.aborted) return
    if (deps.state.leasedRuns.get(run.id) !== heldGeneration || deps.state.lostLeases.has(run.id)) return
    let renewed = false
    try {
      renewed = await deps.runStore.renewLease(run.id, deps.ownerId, deps.clock.now() + LEASE_TTL_MS)
    } catch {
      // 续约读不到租约行与续约被拒绝等价：不继续以持有者身份推进。
      renewed = false
    }
    if (
      renewed ||
      deps.state.closing ||
      controller.signal.aborted ||
      !heartbeatActive ||
      deps.state.leasedRuns.get(run.id) !== heldGeneration
    ) {
      return
    }
    // 唯一一条终态 error 先入队再设置护栏：emit 先于标记调用即可排在链尾，
    // 同时标记在 emit 返回前设置，避免循环在等待写入期间追加下一条事件。
    const lossEvent = lossEmitter
      ? lossEmitter.emit({ kind: 'error', code: 'AGENT_LEASE_LOST', retryable: false })
      : Promise.resolve()
    deps.state.lostLeases.add(run.id)
    stopHeartbeat()
    // 先落终态再中止：循环收到的取消/异常不能把租约丢失覆盖成 cancelled/failed。
    // 收敛失败也必须中止循环；错误只上报，不让丢失持有权的进程继续推进。
    let settlementError: unknown = null
    try {
      await lossEvent.catch(() => undefined)
      await deps.host.settleLeaseLost(run.id)
    } catch (error) {
      settlementError = error
    } finally {
      controller.abort()
    }
    if (settlementError !== null) {
      console.error('agent lease loss settlement failed', settlementError)
    }
  }
  try {
    // 另一个存活 worker 持有租约时不启动循环：本进程既不写事件也不改终态。
    // 获取本身失败（存储异常）同样不代表所有权争抢失败：不写终态，只上报并结束本次调度。
    let acquired = false
    try {
      acquired = await deps.runStore.acquireLease(run.id, deps.ownerId, deps.clock.now() + LEASE_TTL_MS)
    } catch (error) {
      console.error('agent lease acquire failed', error)
      return
    }
    if (!acquired) return
    deps.state.leaseSequence += 1
    generation = deps.state.leaseSequence
    deps.state.leasedRuns.set(run.id, generation)
    heartbeatActive = true
    heartbeat = deps.timers.setInterval(() => {
      void heartbeatTick(generation ?? 0).catch((error: unknown) => {
        console.error('agent lease heartbeat failed', error)
      })
    }, LEASE_HEARTBEAT_MS)
    deps.state.loopShutdowns.set(run.id, stopHeartbeat)
    const existing = await deps.runStore.readEvents(run.id, 0)
    const last = existing[existing.length - 1]
    const start = { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
    const current = await deps.runStore.getRun(run.id)
    if (!current || isTerminalRunStatus(current.status)) return
    if (current.status !== 'running') await deps.host.transition(run.id, 'running')
    const definition = deps.host.findDefinition(run.definitionId, run.definitionVersion)
    if (!definition) {
      await deps.host.failRun(run.id, 'AGENT_DEFINITION_NOT_FOUND')
      return
    }
    const rawEmitter = createChunkEmitter({
      runId: run.id,
      parentRunId: run.parentRunId,
      clock: deps.clock,
      ids: deps.ids,
      sink: deps.eventSink,
      start
    })
    lossEmitter = rawEmitter
    emitter = fencedEmitter(deps.state, run.id, rawEmitter)
    deps.state.emitters.set(run.id, emitter)
    // 两种执行模式都先校验事件链：seq 缺口或 hash 不符说明记录被删除或改写，继续运行会把
    // 篡改后的历史当作事实。首个可疑 seq 随错误事件持久化，便于事后定位。
    const chain = verifyEventChain(existing)
    if (!chain.ok) {
      try {
        await emitter.emit({
          kind: 'error',
          code: 'AGENT_REPLAY_INVALID',
          retryable: false,
          details: { seq: chain.seq }
        })
      } catch {
        // 审计事件写入失败不能阻止 run 收敛到失败
      }
      await deps.host.failRun(run.id, 'AGENT_REPLAY_INVALID')
      return
    }
    // 恢复先核对最后一条检查点：水位越过已持久化尾部说明事件被截断，快照承诺不符说明
    // 本轮读取的输入与记录不同。两者都按重放失败收敛，不能从不可信的状态继续推进。
    const checkpointRecovery = recoverLastCheckpoint(existing, run.snapshotRef?.hash ?? null)
    if (!checkpointRecovery.ok) {
      try {
        await emitter.emit({
          kind: 'error',
          code: 'AGENT_REPLAY_INVALID',
          retryable: false,
          details: checkpointRecovery.details
        })
      } catch {
        // 审计事件写入失败不能阻止 run 收敛到失败
      }
      await deps.host.failRun(run.id, 'AGENT_REPLAY_INVALID')
      return
    }
    // 快照在每次循环启动时解析一次，后续步骤复用同一份对象；引用损坏时不退回内联输入。
    let loopSnapshot: unknown = run.context
    if (run.snapshotRef) {
      const loaded = await loadLoopSnapshot(run.snapshotRef, run.id, deps.artifacts)
      if (!loaded.ok) {
        try {
          await emitter.emit({
            kind: 'error',
            code: 'AGENT_REPLAY_INVALID',
            retryable: false,
            details: { reason: loaded.reason }
          })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
        await deps.host.failRun(run.id, 'AGENT_REPLAY_INVALID')
        return
      }
      loopSnapshot = loaded.snapshot
    }
    let initialHistory: AgentMessage[] = []
    let sessionPrefix: AgentMessage[] = []
    if (definition.kind !== 'workflow') {
      try {
        // 会话前缀先于本 run 的事件进入模型历史；恢复时它也必须参与请求 hash 复算。
        sessionPrefix = (await deps.host.prepareSessionHistory(run, controller.signal)).messages
        // 运行时与重放必须使用同一份物化前缀：旧装配全文退化为有界摘录。
        const replayPrefix = materializeSessionHistory(sessionPrefix)
        // 恢复只接受可重放的记录：请求 hash、系统提示词承诺与历史重建任一不符都拒绝继续。
        const replay = verifyReplay(existing, replayPrefix)
        if (!replay.ok) {
          throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
            reason: 'REQUEST_HASH_MISMATCH',
            seq: replay.seq
          })
        }
        // 显式升级版本表示作者声明变更兼容，恢复继续；未升级而 hash 漂移按定义被改写拒绝。
        const systemCheck = verifySystemPolicy(
          existing,
          definition.systemPolicy,
          definition.systemPolicyVersion
        )
        if (systemCheck === 'system_changed') {
          throw new AgentRuntimeError('AGENT_SYSTEM_POLICY_CHANGED', {
            reason: 'SYSTEM_HASH_MISMATCH'
          })
        }
        // 崩溃点落在 user 与 assistant 事件之间时，重建历史已含该输入，循环仍会按投影再装配
        // 一条；相邻 user 消息对重放 hash 是一致的，待持久执行复用未消费输入后再消除。
        initialHistory = await resolveHistoryMedia(rebuildHistory(existing, replayPrefix), deps.media)
      } catch (error) {
        const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_REPLAY_INVALID'
        const details =
          error instanceof AgentRuntimeError && Object.keys(error.details).length > 0
            ? error.details
            : undefined
        try {
          await emitter.emit({
            kind: 'error',
            code,
            retryable: false,
            ...(details === undefined ? {} : { details })
          })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
        await deps.host.failRun(run.id, code)
        return
      }
    }
    let activeSkills: LoadedSkill[] = []
    if ((definition.skills?.length ?? 0) > 0) {
      const prepared = await deps.host.prepareSkills(run.id, definition, emitter)
      if (definition.skillsRequired === true) {
        const failureCode = prepared.loadFailed
          ? 'SKILL_INVALID'
          : prepared.rejectedCount > 0
            ? 'SKILL_PENDING_REAPPROVAL'
            : null
        if (failureCode !== null) {
          try {
            await emitter.emit({ kind: 'error', code: failureCode, retryable: false })
          } catch {
            // 审计事件写入失败不能阻止 run 收敛到失败
          }
          await deps.host.failRun(run.id, failureCode)
          return
        }
      }
      activeSkills = prepared.skills
    }
    const skillScopedTools =
      activeSkills.length === 0
        ? definition.allowedTools
        : deps.host.skillRuntimeOf().effectiveTools(definition, activeSkills)
    if (definition.allowedTools.length > 0 && skillScopedTools.length === 0) {
      await emitter.emit({ kind: 'error', code: 'SKILL_TOOL_SET_EMPTY', retryable: false })
      await deps.host.failRun(run.id, 'SKILL_TOOL_SET_EMPTY')
      return
    }
    const allowedTools = withToolResultRead(skillScopedTools)
    const registry = await deps.host.buildToolRegistry(
      run,
      definition,
      activeSkills,
      allowedTools,
      controller.signal
    )
    const completionGuard = deps.host.completionGuard(run, definition)
    const approvalGate = deps.host.storeApprovalGate()
    // 指令摘要按绑定顺序固定生成一次；每步装配复用同一份文本，保证 contextHash 稳定。
    const skillSections =
      activeSkills.length > 0 ? deps.host.skillRuntimeOf().contributeSections(activeSkills) : []
    const branchLedger = await deps.host.budgetLedgerFor(run, definition)
    // 预算从最后检查点继续，墙钟始终从 run 创建时间起算：多次恢复不会重置任何上限。
    const budget = createRunBudget(definition.limits, deps.clock, {
      ...(branchLedger === undefined ? {} : { ledger: branchLedger }),
      ...(checkpointRecovery.budget === null ? {} : { initial: checkpointRecovery.budget }),
      startedAt: run.createdAt
    })
    const loopInvocations = fencedRecorder(
      deps.state,
      run.id,
      createToolInvocationRecorder({
        runId: run.id,
        runStore: deps.runStore,
        ids: deps.ids,
        clock: deps.clock
      })
    )
    // 阶段计划在 run 内不变，随每次装配进入上下文并参与 contextHash。
    const workflowSection = workflowStagesSection(definition)
    const projectionCache = createProjectionCache()
    const outcome = await runLoop({
      runId: run.id,
      scope: run.scope,
      definition,
      allowedTools,
      snapshot: loopSnapshot,
      registry,
      gateway: deps.providerGateways,
      provider: run.provider,
      emitter,
      inbox: deps.host.inboxOf(run.id),
      clock: deps.clock,
      media: deps.media,
      budget,
      signal: controller.signal,
      isChild: run.parentRunId !== null,
      ...(completionGuard ? { completionGuard } : {}),
      childBarrier: () => deps.host.childBarrier(run, controller.signal),
      budgetFrozenToolIds: deps.budgetFrozenToolIds,
      baseHashes: run.baseHashes,
      invocations: loopInvocations,
      policy,
      ...(deps.permissionResolver === undefined ? {} : { permissionResolver: deps.permissionResolver }),
      approvalGate,
      initialHistory,
      initialAssistantSeqs: initialAssistantSeqsOf(existing, initialHistory),
      historyBaseLength: sessionPrefix.length,
      initialToolResultSeqs: toolResultSeqsOf(existing),
      snapshotRefHash: run.snapshotRef?.hash ?? null,
      ...(skillSections.length > 0 ? { skillSections } : {}),
      outputContract: compileOutputContract(definition.outputSchema, definition.proposalSchema),
      assemble: async (input) => {
        const assembled = await assembleContext({
          systemPolicy: definition.systemPolicy,
          projection: definition.projection,
          snapshot: input.snapshot,
          steers: input.steers,
          injected: input.injected,
          history: input.history,
          budgetTokens: definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
          media: deps.media,
          projectionCache,
          ...(workflowSection || input.budgetNotice
            ? {
                extraSections: [
                  ...(workflowSection ? [workflowSection] : []),
                  ...(input.budgetNotice ? [input.budgetNotice] : [])
                ]
              }
            : {}),
          ...(input.runtimeMedia ? { runtimeMedia: input.runtimeMedia } : {}),
          ...(input.outputContract ? { outputContract: input.outputContract } : {}),
          ...(input.skillSections ? { skillSections: input.skillSections } : {})
        })
        return {
          messages: assembled.messages,
          contextHash: assembled.contextHash,
          estimatedTokens: assembled.estimatedTokens,
          truncations: assembled.truncations
        }
      }
    })
    await deps.host.settleOutcome(run.id, outcome)
  } catch {
    // 租约丢失已按状态机落库并中止循环；兜底路径不再追加事件或覆盖该终态。
    if (!deps.state.lostLeases.has(run.id)) {
      if (emitter) {
        try {
          await emitter.emit({ kind: 'error', code: 'SYS_INTERNAL', retryable: false })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
      }
      await deps.host.failRun(run.id, 'SYS_INTERNAL')
    }
  } finally {
    stopHeartbeat()
    if (deps.state.loopShutdowns.get(run.id) === stopHeartbeat) deps.state.loopShutdowns.delete(run.id)
    if (deps.state.controllers.get(run.id) === controller) deps.state.controllers.delete(run.id)
    if (emitter && deps.state.emitters.get(run.id) === emitter) deps.state.emitters.delete(run.id)
    // 循环已停止写入；按本次代次释放，迟到的旧循环不会清掉新循环刚取得的租约。
    if (generation !== null) await deps.host.releaseRunLease(run.id, generation)
    deps.state.lostLeases.delete(run.id)
  }
}
