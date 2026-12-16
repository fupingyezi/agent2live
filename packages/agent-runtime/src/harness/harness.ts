import {
  externalRunSummarySchema,
  hashCanonical,
  isTerminalRunStatus,
  type AgentAskUserAnswers,
  type AgentOutput,
  type AgentRunStatus,
  type AgentSessionMemory,
  type AgentSessionMessage,
  type AgentSessionState
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  canTransition,
  validateAgentDefinition,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentEventBus,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionRecord,
  type AgentSessionListFilter,
  type AgentSessionSummary,
  type AgentSkillBindingRecord,
  type AgentStreamItem,
  type ArtifactStore,
  type Clock,
  type CreateRunInput,
  type EventSink,
  type IdGenerator,
  type LiveAgentEvent,
  type PermissionCapability,
  type PermissionDecision,
  type MediaResolver,
  type PendingApproval,
  type PersistedAgentEvent,
  type SnapshotProvider
} from '../contracts'
import { SESSION_COMPACT_RATIO } from '../context/tokens'
import { resolveMessageBudget } from '../budget/resolve'
import { createChunkEmitter, type ChunkEmitter } from '../events/emitter'
import type { ExternalAgentRegistry } from '../external/adapter'
import { createAskUserTool } from '../interaction/ask-user'
import type { ApprovalGate } from '../interaction/approval'
import type { CompletionGuardResult, LoopOutcome } from '../loop/engine'
import {
  createDispatchTool,
  createDispatchTracker,
  type ChildRunFactory,
  type ChildRunRequest
} from '../orchestration/tool'
import { createSkillRuntime, type SkillRuntime } from '../skills/runtime'
import { createSkillReadInstructionsTool, createSkillReadReferenceTool } from '../skills/tool'
import type {
  LoadedSkill,
  SkillApprovalRecord,
  SkillLoadResult,
  SkillRejection,
  SkillStore
} from '../skills/types'
import { createArtifactReadTool } from '../tools/artifact'
import { createToolResultReadTool } from '../tools/tool-result'
import type { AgentToolGateway, ToolHook } from '../tools/definition'
import { createToolRegistry, type ToolRegistry } from '../tools/registry'
import { createStoreApprovalGate, withApprovalLifecycle, DEFAULT_APPROVAL_TIMEOUT_MS } from './approval-gate'
import { eventRecord } from './event-payload'
import { createChildBarrier } from './child-barrier'
import { createChildSettlement } from './child-settlement'
import { createHarnessState } from './harness-state'
import {
  answerUser as answerUserOf,
  awaitTerminal as awaitTerminalOf,
  clearPendingAsk,
  deliver,
  inboxOf,
  rearmPendingAsk,
  restoreRetainedAfterClose,
  waitForUserAnswer,
  type InteractionDeps
} from './interaction'
import type { InvocationAuditDeps } from './invocation-audit'
import { scheduleLoop, type LoopSchedulerDeps } from './loop-scheduler'
import {
  appendChildResult,
  awaitChildTerminal,
  rolloutBudgetFor,
  childCompletionGuard,
  createChildRun,
  waitForChildRunsSettled,
  type OrchestrationDeps
} from './orchestration'
import { interrupt as interruptRun, resume as resumeRun, type RecoveryDeps } from './recovery'
import { assertSameRequest } from './run-idempotency'
import type { SessionMemoryProjection } from './session-memory'
import { runSharedSessionCompaction, type SessionCompactionDeps } from './session-compact'
import { prepareSessionHistory, type SessionHistoryDeps } from './session-history'
import { createSessionScope } from './session-scope'
import { resolveRunSnapshot } from './snapshot'
import { pause, type HarnessTimers } from './timing'
import { TOOL_RESULT_READ_TOOL_ID } from './tool-exposure'

/** 存储型审批门仍从门面模块导出，宿主与测试的装配路径保持不变。 */
export { createStoreApprovalGate } from './approval-gate'
export type { StoreApprovalGate } from './approval-gate'

/** 持久事件兜底轮询间隔；总线通知负责进程内唤醒，跨进程写入靠这一低频轮询补齐。 */
const SUBSCRIBE_FALLBACK_MS = 500

export { SESSION_COMPACT_RATIO }
export {
  AGENT_SESSION_COMPACT_DEFINITION_ID,
  AGENT_SESSION_COMPACT_DEFINITION_VERSION
} from './session-compact'
export { LEASE_HEARTBEAT_MS, LEASE_TTL_MS } from './loop-scheduler'
export type { HarnessTimers } from './timing'

type DispatchHistoryEntry = {
  resultHash: string | null
  definitionId: string
  evidenceOnly?: boolean
}

/** 判断历史根 run 是否与当前 run 同会话、同定义版本且同作用域。 */
function isPriorRootRun(candidate: AgentRunRecord, run: AgentRunRecord): boolean {
  return (
    candidate.id !== run.id &&
    candidate.parentRunId === null &&
    candidate.depth === 0 &&
    isTerminalRunStatus(candidate.status) &&
    candidate.definitionId === run.definitionId &&
    candidate.definitionVersion === run.definitionVersion &&
    candidate.scope.kind === run.scope.kind &&
    candidate.scope.id === run.scope.id
  )
}

function externalSummaryEvidence(event: PersistedAgentEvent): DispatchHistoryEntry | null {
  if (event.kind !== 'external_agent.summary') return null
  const summary = externalRunSummarySchema.safeParse(eventRecord(event)?.summary)
  if (!summary.success || summary.data.status !== 'completed') return null
  if (summary.data.outputHash === null) return null
  return { resultHash: summary.data.outputHash, definitionId: summary.data.externalRunId }
}

/** 汇总本 run 与同 session 同定义先前根 run 的子结果证据；先前根 run 只补阶段完成计数。 */
async function appendPriorRootEvidence(
  history: DispatchHistoryEntry[],
  runStore: AgentRunStore,
  run: AgentRunRecord
): Promise<void> {
  if (run.parentRunId !== null) return
  const sessionRuns = await runStore.listSessionRuns(run.sessionId)
  for (const prior of sessionRuns.filter((candidate) => isPriorRootRun(candidate, run))) {
    for (const record of await runStore.listChildResults(prior.id)) {
      if (record.resultHash === null) continue
      history.push({
        resultHash: record.resultHash,
        definitionId: record.definitionId,
        evidenceOnly: true
      })
    }
  }
}

async function dispatchHistoryFor(
  runStore: AgentRunStore,
  run: AgentRunRecord
): Promise<DispatchHistoryEntry[]> {
  const history: DispatchHistoryEntry[] = []
  await appendPriorRootEvidence(history, runStore, run)
  for (const record of await runStore.listChildResults(run.id)) {
    if (record.novelty === 'not_applicable') continue
    history.push({ resultHash: record.resultHash, definitionId: record.definitionId })
  }
  for (const event of await runStore.readEvents(run.id, 0)) {
    const evidence = externalSummaryEvidence(event)
    if (evidence !== null) history.push(evidence)
  }
  return history
}

/** 按模型能力解析单次输入上下文预算，供调度层、恢复层与历史装配共享。 */
async function resolveRunMessageBudget(
  providerGateways: AgentProviderGateway,
  run: AgentRunRecord,
  definition: AgentDefinition
): Promise<number> {
  const capabilities =
    run.provider !== null && providerGateways.capabilities
      ? await providerGateways.capabilities(run.provider).catch(() => null)
      : null
  return resolveMessageBudget({ definitionLimits: definition.limits, capabilities }).messageBudgetTokens
}

/** Harness 需要的全部宿主能力；所有持久化与副作用都由这些接口经手。 */
export interface HarnessDeps {
  definitions: AgentDefinition[]
  toolGateway: AgentToolGateway
  providerGateways: AgentProviderGateway
  runStore: AgentRunStore
  eventSink: EventSink
  clock: Clock
  ids: IdGenerator
  media: MediaResolver
  /** 进程实例标识：写入 run 租约，续约与释放只在 owner 匹配时生效。 */
  ownerId: string
  /** 心跳定时器；省略时使用全局定时器，测试可注入假实现。 */
  timers?: HarnessTimers
  baseVerifier?: AgentBaseVerifier
  /** 阶段快照解析；配置时必须同时提供 artifacts，否则拒绝创建 run。 */
  snapshots?: SnapshotProvider
  /** 大对象存储；run 行只保存快照引用，恢复时按内容 hash 校验。 */
  artifacts?: ArtifactStore
  /** 测试注入的审批门：不落持久审批行也不受超时约束，生产路径固定使用存储门。 */
  approvalGate?: ApprovalGate
  eventBus?: AgentEventBus
  /** Skill 版本来源；未提供时带 Skill 绑定的 run 在加载阶段失败并标记审计。 */
  skillStore?: SkillStore
  /** 外部 Agent 运行器注册表；提供后 dispatch 的 external_agent 节点可桥接外部运行。 */
  externalAgents?: ExternalAgentRegistry
  /** 宿主级工具钩子：在每个工具执行前后调用；不传时保持无钩子行为。 */
  toolHooks?: readonly ToolHook[]
  /** 宿主按能力读取权限策略；缺省时不启用 capability 判定。 */
  permissionResolver?: (capability: PermissionCapability) => PermissionDecision
  /**
   * 宿主级完成守卫：按 run 构造，在输出交付前与编排守卫并行执行。
   * 宿主可读取 run/definition 决定检查内容；抛错按拒绝处理。
   */
  completionGuard?: (input: {
    run: AgentRunRecord
    definition: AgentDefinition
  }) => Promise<CompletionGuardResult>
}

/** 唯一 Agent 运行时门面：run 生命周期、运行中交互与事件订阅。 */
export interface AgentHarness {
  ensureSession(input: {
    surface: string
    scope: { kind: string; id: string }
    state?: AgentSessionState
  }): Promise<{ session: AgentSessionRecord; created: boolean }>
  createSession(
    input: {
      surface: string
      scope: { kind: string; id: string }
      title?: string
      state?: AgentSessionState
    },
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }>
  listSessions(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]>
  updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord>
  archiveSession(id: string, expectedRowVersion: number): Promise<void>
  compactSessionIfNeeded(
    run: AgentRunRecord,
    projection: SessionMemoryProjection
  ): Promise<AgentSessionMemory | null>
  createRun(request: CreateRunInput): Promise<AgentRunRecord>
  getRun(runId: string): Promise<AgentRunRecord | null>
  resume(runId: string): Promise<AgentRunRecord>
  interrupt(runId: string): Promise<void>
  steer(runId: string, text: string): Promise<void>
  injectContext(runId: string, text: string): Promise<void>
  answerUser(runId: string, answers: AgentAskUserAnswers): Promise<void>
  decideApproval(approvalId: string, decision: 'approved' | 'denied'): Promise<{ proofId: string | null }>
  /** 审批进度查询：只读审批行，proof 绑定与调用记录不外露。 */
  getApproval(approvalId: string): Promise<PendingApproval | null>
  /** 会话只读投影：会话行与归属 run 一并返回；会话不存在时为 null。 */
  getSession(sessionId: string): Promise<
    | (AgentSessionRecord & {
        messages: AgentSessionMessage[]
        runs: AgentRunRecord[]
      })
    | null
  >
  awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord>
  subscribe(runId: string, afterSeq?: number, signal?: AbortSignal): AsyncIterable<AgentStreamItem>
  /** 仅供 orchestration.dispatch 工具经 ChildRunFactory 调用；HTTP 层不暴露该入口。 */
  createChildRun(input: ChildRunRequest): Promise<{ runId: string; created: boolean }>
  /** 直接子 run 按创建顺序返回；只读查询，不推进任何编排状态。 */
  listChildRuns(parentRunId: string): Promise<AgentRunRecord[]>
  close(): Promise<void>
}

/** 终态写入的载荷；finishedAt 由门面统一补充，避免调用方各写各的时间。 */
interface SettlePatch {
  status: AgentRunStatus
  output?: AgentOutput | null
  errorCode?: string | null
}

/**
 * 合并宿主守卫与编排守卫：两者并行执行，任一拒绝即拒绝；
 * degradedBy 合并去重。宿主守卫抛异常时按拒绝处理，不让确定性门禁被异常绕过。
 */
function combineCompletionGuards(
  orchestrationGuard: (() => Promise<CompletionGuardResult>) | null,
  hostGuard: (() => Promise<CompletionGuardResult>) | null
): () => Promise<CompletionGuardResult> {
  return async () => {
    const results = await Promise.all([
      orchestrationGuard ? safeGuard(orchestrationGuard) : Promise.resolve(null),
      hostGuard ? safeGuard(hostGuard) : Promise.resolve(null)
    ])
    const rejected = results.find((result) => result !== null && !result.ok)
    if (rejected && !rejected.ok) return rejected
    const degradedBy = results.flatMap((result) =>
      result && result.ok && result.degradedBy ? result.degradedBy : []
    )
    return degradedBy.length > 0 ? { ok: true, degradedBy: [...new Set(degradedBy)] } : { ok: true }
  }
}

async function safeGuard(guard: () => Promise<CompletionGuardResult>): Promise<CompletionGuardResult> {
  try {
    return await guard()
  } catch {
    return { ok: false, code: 'AGENT_COMPLETION_GUARD_FAILED' }
  }
}

/** 编排守卫与宿主守卫并行：两者都执行，任一拒绝即拒绝；宿主异常按拒绝处理。 */
function hostCompletionGuard(
  deps: HarnessDeps,
  orchestration: OrchestrationDeps,
  run: AgentRunRecord,
  definition: AgentDefinition
): (() => Promise<CompletionGuardResult>) | null {
  const orchestrationGuard = definition.orchestration
    ? childCompletionGuard(orchestration, run.id, definition.childFailurePolicy ?? 'fail_workflow')
    : null
  const hostGuard = deps.completionGuard ? () => deps.completionGuard!({ run, definition }) : null
  if (!orchestrationGuard && !hostGuard) return null
  return combineCompletionGuards(orchestrationGuard, hostGuard)
}

/**
 * Agent 运行时门面：按依赖顺序装配会话、压缩、历史、循环、交互、编排与恢复模块，
 * 并在同一实例内串行化 run 状态机收敛；阶段实现位于同目录的独立模块。
 */
// organization-exempt: coordinator — 组合根按固定顺序装配各阶段模块，业务细节均在独立模块或具名函数中

export function createAgentHarness(deps: HarnessDeps): AgentHarness {
  // ─── 组合根：实例状态与模块装配 ───
  const state = createHarnessState()
  const timers: HarnessTimers = deps.timers ?? {
    setInterval: (handler, ms) => setInterval(handler, ms),
    clearInterval: (handle) => {
      clearInterval(handle as ReturnType<typeof setInterval>)
    }
  }
  const childSettlement = createChildSettlement({
    runStore: deps.runStore,
    emitterFor
  })
  // 同进程结算完成信号：屏障与 watchChild 都会补写 child result，先对齐再补。
  const childSettlementWaits = new Map<string, Promise<void>>()

  const childFactory: ChildRunFactory = {
    createChildRun: (input) => createChildRun(orchestrationRuntime, input),
    awaitChildTerminal: (runId, signal) => awaitChildTerminal(orchestrationRuntime, runId, signal),
    watchChild: (runId, callId, onSettled) => {
      let resolveSettled: () => void = () => undefined
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve
      })
      childSettlementWaits.set(runId, settled)
      childSettlement.watchChild(
        runId,
        callId,
        (childRunId) => awaitChildTerminal(orchestrationRuntime, childRunId, new AbortController().signal),
        async (terminal) => {
          try {
            await onSettled(terminal)
          } finally {
            resolveSettled()
            childSettlementWaits.delete(runId)
          }
        }
      )
    },
    interruptChild: (runId) => interruptRun(recovery, runId),
    waitForActiveChildren: async (parentRunId, signal) => {
      await waitForChildRunsSettled(orchestrationRuntime, parentRunId, signal)
      await Promise.all([...childSettlementWaits.values()])
    }
  }

  function findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null {
    return (
      deps.definitions.find(
        (candidate) => candidate.id === definitionId && candidate.version === definitionVersion
      ) ?? null
    )
  }

  const sessionScope = createSessionScope({
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    definitionOf: findDefinition
  })

  const invocationAudit: InvocationAuditDeps = {
    runStore: deps.runStore,
    clock: deps.clock
  }

  const loopScheduler: LoopSchedulerDeps = {
    state,
    runStore: deps.runStore,
    eventSink: deps.eventSink,
    clock: deps.clock,
    ids: deps.ids,
    ownerId: deps.ownerId,
    timers,
    media: deps.media,
    providerGateways: deps.providerGateways,
    ...(deps.permissionResolver === undefined ? {} : { permissionResolver: deps.permissionResolver }),
    ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
    host: {
      findDefinition,
      transition,
      failRun,
      settleOutcome,
      settleLeaseLost,
      releaseRunLease,
      prepareSessionHistory: (run, signal, messageBudgetTokens) =>
        prepareSessionHistory(sessionHistory, run, messageBudgetTokens, signal),
      prepareSkills,
      skillRuntimeOf,
      buildToolRegistry,
      rolloutBudgetFor: (run, definition) => rolloutBudgetFor(orchestrationRuntime, run, definition),
      completionGuard: (run, definition) => hostCompletionGuard(deps, orchestrationRuntime, run, definition),
      childBarrier: (run, signal) => childBarrierHost.barrier(run, signal),
      storeApprovalGate: () =>
        deps.approvalGate
          ? withApprovalLifecycle(deps.approvalGate, {
              enter: enterApprovalWait,
              leave: leaveApprovalWait
            })
          : storeApproval.gate,
      inboxOf: (runId) => inboxOf(interaction, runId)
    }
  }

  const interaction: InteractionDeps = {
    state,
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    ownerId: deps.ownerId,
    ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
    host: {
      requireRun,
      transition,
      failRun,
      emitterFor,
      releaseIdleEmitter,
      scheduleLoop: (run) => scheduleLoop(loopScheduler, run),
      interrupt: (runId) => interruptRun(recovery, runId)
    }
  }

  const orchestrationRuntime: OrchestrationDeps = {
    state,
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
    ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
    host: {
      requireRun,
      findDefinition,
      settleCancelled: (runId) => settle(runId, { status: 'cancelled' }),
      reconcileParentStatus,
      bindLoadedSkills,
      scheduleLoop: (run, controller) => scheduleLoop(loopScheduler, run, controller),
      awaitTerminal: (runId, signal) => awaitTerminalOf(interaction, runId, signal)
    }
  }

  const childBarrierHost = createChildBarrier({
    runStore: deps.runStore,
    clock: deps.clock,
    transition,
    reconcileParentStatus,
    scheduleLoop: (child) => scheduleLoop(loopScheduler, child),
    awaitTerminal: (runId, signal) => awaitTerminalOf(interaction, runId, signal),
    emitChildSettled: childSettlement.emitChildSettled,
    appendChildResult: (workflowRunId, result) =>
      appendChildResult(orchestrationRuntime, workflowRunId, result)
  })

  const recovery: RecoveryDeps = {
    state,
    runStore: deps.runStore,
    clock: deps.clock,
    invocationAudit,
    ...(deps.baseVerifier ? { baseVerifier: deps.baseVerifier } : {}),
    host: {
      requireRun,
      findDefinition,
      emitterFor,
      releaseIdleEmitter,
      failRun,
      settleUnknownOutcome: (runId, errorCode) => settle(runId, { status: 'unknown_outcome', errorCode }),
      settleCancelled: (runId) => settle(runId, { status: 'cancelled' }),
      transition,
      scheduleLoop: (run) => scheduleLoop(loopScheduler, run),
      rearmPendingAsk: (run) => rearmPendingAsk(interaction, run),
      prepareSkills,
      skillRuntimeOf,
      buildToolRegistry,
      messageBudgetTokensOf: (run, definition) =>
        resolveRunMessageBudget(deps.providerGateways, run, definition)
    }
  }

  const sessionCompaction: SessionCompactionDeps = {
    runStore: deps.runStore,
    clock: deps.clock,
    definitionOf: findDefinition,
    providerGateways: deps.providerGateways,
    emit: async (run, chunk) => {
      const emitter = await emitterFor(run)
      await emitter.emit(chunk)
    }
  }

  const sessionHistory: SessionHistoryDeps = {
    runStore: deps.runStore,
    media: deps.media,
    definitionOf: findDefinition,
    compactSession: (run, projection, messageBudgetTokens, signal) =>
      runSharedSessionCompaction(
        sessionCompaction,
        state.sessionCompactTasks,
        run,
        projection,
        signal,
        messageBudgetTokens
      )
  }

  async function approvalTimeoutMs(runId: string): Promise<number> {
    const run = await deps.runStore.getRun(runId)
    const definition = run ? findDefinition(run.definitionId, run.definitionVersion) : null
    return definition?.limits.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  }

  // ─── Skill 装配 ───

  /** Skill 运行时按 store 惰性创建一次：加载快照按 id/版本/hash 驻留，可跨 run 复用。 */
  function skillRuntimeOf(): SkillRuntime {
    if (!deps.skillStore) {
      throw new AgentRuntimeError('SKILL_INVALID', { reason: 'SKILL_STORE_MISSING' })
    }
    state.skillRuntimeInstance ??= createSkillRuntime({ store: deps.skillStore })
    return state.skillRuntimeInstance
  }

  /**
   * 加载 run 绑定的 Skill 并发出一次审计。不可用项统一在进入上下文前排除：加载拒绝、
   * 绑定后再变化的 hash、非 active、超出 definition 工具白名单，以及存在审批账本时
   * 没有有效绑定的 Skill，都不进入指令摘要，也不进入可读集合。
   *
   * 绑定 hash 是创建 run 时的授权快照；审批账本（`readApproval`）是当前可运行的授权。
   * 两者缺一即视为待重审：旧 run 不会因为账本刷新而静默获得新内容，未完成绑定的 run
   * 也不会在账本存在时退化成“无绑定直接加载”。审批账本只由实现了该可选能力的宿主提供，
   * 测试/嵌入来源没有账本时保留仅按绑定比较的既有语义。
   */
  async function prepareSkills(
    runId: string,
    definition: AgentDefinition,
    emitter: ChunkEmitter
  ): Promise<{ skills: LoadedSkill[]; rejectedCount: number; loadFailed: boolean }> {
    const refs = definition.skills ?? []
    let loaded: SkillLoadResult
    let bindings: AgentSkillBindingRecord[]
    let approvals: Map<string, SkillApprovalRecord | null> | null = null
    try {
      loaded = await skillRuntimeOf().load(refs)
      bindings = await deps.runStore.listSkillBindings(runId)
      const store = deps.skillStore
      const readApproval = store?.readApproval
      if (store && readApproval) {
        approvals = new Map()
        for (const skill of loaded.skills) {
          approvals.set(
            `${skill.id}@${skill.version}`,
            await readApproval.call(store, { id: skill.id, version: skill.version })
          )
        }
      }
    } catch {
      await emitter.emit({
        kind: 'skill.loaded',
        skills: [],
        rejected: refs.map((ref) => ({ id: ref.id, version: ref.version, reason: 'SKILL_INVALID' as const })),
        ignored: []
      })
      return { skills: [], rejectedCount: refs.length, loadFailed: true }
    }
    const runtime = skillRuntimeOf()
    const skills: LoadedSkill[] = []
    const rejected: SkillRejection[] = [...loaded.rejected]
    for (const skill of loaded.skills) {
      const ref = { id: skill.id, version: skill.version }
      const binding = bindings.find(
        (candidate) => candidate.skillId === skill.id && candidate.skillVersion === skill.version
      )
      // 绑定本身已处于待重审：宿主此前已判定内容变化，无需重复标记；仍记录两侧 hash 供核对。
      if (binding?.status === 'pending_reapproval') {
        rejected.push({
          ref,
          reason: 'SKILL_PENDING_REAPPROVAL',
          detail: `bindingHash=${binding.skillHash};currentHash=${skill.hash}`
        })
        continue
      }
      // 绑定 hash 只代表创建该 run 时看到的内容；之后的任何改动都使授权失效。
      if (binding && binding.skillHash !== skill.hash) {
        try {
          await deps.skillStore?.markPending?.(skill.id, skill.version, skill.hash)
        } catch {
          // 标记失败不改变本次判定：内容与绑定不符时仍不得进入上下文。
        }
        rejected.push({
          ref,
          reason: 'SKILL_HASH_CHANGED',
          detail: `bindingHash=${binding.skillHash};currentHash=${skill.hash}`
        })
        continue
      }
      // 加载结果本身带 pending 状态时同样排除；当前加载器恒返回 active，这里保留为防御。
      if (skill.status !== 'active') {
        rejected.push({ ref, reason: 'SKILL_HASH_CHANGED' })
        continue
      }
      if (!runtime.skillToolsAllowed(definition, skill)) {
        rejected.push({ ref, reason: 'SKILL_TOOL_NOT_ALLOWED' })
        continue
      }
      // 有审批账本时，运行必须同时持有该 run 的绑定与账本当前批准；任一缺失都失败关闭。
      if (approvals !== null) {
        const approval = approvals.get(`${skill.id}@${skill.version}`) ?? null
        if (!binding || approval?.status !== 'active' || approval.hash !== skill.hash) {
          const parts = [
            binding ? `bindingHash=${binding.skillHash}` : 'binding=none',
            `currentHash=${skill.hash}`,
            approval ? `approvalHash=${approval.hash};approvalStatus=${approval.status}` : 'approval=none'
          ]
          rejected.push({ ref, reason: 'SKILL_PENDING_REAPPROVAL', detail: parts.join(';') })
          continue
        }
      }
      skills.push(skill)
    }
    await emitter.emit({
      kind: 'skill.loaded',
      skills: skills.map((skill) => ({
        id: skill.id,
        version: skill.version,
        hash: skill.hash,
        status: skill.status
      })),
      rejected: rejected.map((rejection) => ({
        id: rejection.ref.id,
        version: rejection.ref.version,
        reason: rejection.reason,
        ...(rejection.detail === undefined ? {} : { detail: rejection.detail })
      })),
      ignored: loaded.ignored.flatMap((entry) =>
        entry.paths.map((path) => ({ id: entry.ref.id, version: entry.ref.version, path }))
      )
    })
    return { skills, rejectedCount: rejected.length, loadFailed: false }
  }

  // ─── 状态机收敛 ───

  async function requireRun(runId: string): Promise<AgentRunRecord> {
    const run = await deps.runStore.getRun(runId)
    if (!run) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId })
    return run
  }

  async function notifyTerminal(runId: string): Promise<void> {
    const waiters = state.terminalWaiters.get(runId)
    if (!waiters || waiters.size === 0) return
    const run = await deps.runStore.getRun(runId)
    if (!run) return
    for (const waiter of [...waiters]) waiter(run)
  }

  async function transition(runId: string, next: AgentRunStatus): Promise<void> {
    const current = await requireRun(runId)
    if (!canTransition(current.status, next)) {
      throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
        runId,
        from: current.status,
        to: next
      })
    }
    await deps.runStore.updateRun(runId, { status: next })
    deps.eventSink.publishStatus(runId, next)
  }

  /**
   * 父 run 的等待态判定按父命令串行：并发派发与子级收敛都在同一条链上读写活跃集合，
   * 迟到的子级注册不会被上一轮“已无活跃子级”的结论覆盖。
   */
  function withParentStatusLock<T>(parentRunId: string, task: () => Promise<T>): Promise<T> {
    const previous = state.parentStatusLocks.get(parentRunId) ?? Promise.resolve()
    const run = previous.then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    state.parentStatusLocks.set(parentRunId, tail)
    return run.finally(() => {
      if (state.parentStatusLocks.get(parentRunId) === tail) state.parentStatusLocks.delete(parentRunId)
    })
  }

  /** 编排结束后释放父级串行链；仍有排队的收敛任务时由它们各自收尾。 */
  function releaseParentStatusLock(parentRunId: string): void {
    state.parentStatusLocks.delete(parentRunId)
  }

  /**
   * 从活跃子集合派生父 run 状态：有活跃子级 ⇒ waiting_child，全部收敛 ⇒ running。
   * 判定与写入同处一个临界区；审批挂起优先级更高，两个方向都不覆盖 waiting_approval。
   */
  async function reconcileParentStatus(parentRunId: string): Promise<void> {
    await withParentStatusLock(parentRunId, async () => {
      if (state.cancelledParents.has(parentRunId)) {
        if ((state.activeChildren.get(parentRunId)?.size ?? 0) === 0) state.activeChildren.delete(parentRunId)
        return
      }
      const active = state.activeChildren.get(parentRunId)
      if (active && active.size > 0) {
        const current = await deps.runStore.getRun(parentRunId)
        if (!current || current.status !== 'running' || state.cancelledParents.has(parentRunId)) return
        await transition(parentRunId, 'waiting_child')
        return
      }
      state.activeChildren.delete(parentRunId)
      const parent = await deps.runStore.getRun(parentRunId)
      if (!parent || parent.status !== 'waiting_child' || state.cancelledParents.has(parentRunId)) return
      try {
        await transition(parentRunId, 'running')
      } catch (error) {
        // 父 run 可能在读取状态后已并发收敛；子 run 的终态写入不能因此失败。
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
    })
  }

  /**
   * 子 run 收敛后推进父状态：先移除已登记的子级，再由活跃集合派生父状态。
   * 仍在等待其它子级时保持 waiting_child，全部收敛后才回到 running。
   */
  async function afterRunSettled(runId: string): Promise<void> {
    const settled = await deps.runStore.getRun(runId)
    const parentRunId = settled?.parentRunId ?? null
    if (!parentRunId) return
    const remaining = state.activeChildren.get(parentRunId)
    if (!remaining) return
    remaining.delete(runId)
    await reconcileParentStatus(parentRunId)
  }

  /** 外部 gate 不感知 run 状态，进入/离开挂起时按当前状态推进，重复调用保持幂等。 */
  async function enterApprovalWait(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'running') await transition(runId, 'waiting_approval')
  }

  async function leaveApprovalWait(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'waiting_approval') await transition(runId, 'running')
  }

  async function settle(runId: string, patch: SettlePatch): Promise<void> {
    const current = await requireRun(runId)
    if (!canTransition(current.status, patch.status)) {
      throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
        runId,
        from: current.status,
        to: patch.status
      })
    }
    clearPendingAsk(interaction, runId)
    await deps.runStore.updateRun(runId, { ...patch, finishedAt: deps.clock.now() })
    deps.eventSink.publishStatus(runId, patch.status)
    state.inboxes.delete(runId)
    releaseIdleEmitter(runId)
    // 先推进父状态再唤醒等待方：dispatch 工具恢复执行时父 run 已回到 running。
    await afterRunSettled(runId)
    releaseParentStatusLock(runId)
    await notifyTerminal(runId)
    // 还有活跃循环时由其 finally 在停止写入后释放，避免下一个持有者接手时旧循环仍在追加事件。
    if (!state.controllers.has(runId)) await releaseRunLease(runId)
  }

  /** 未预期异常也必须经状态机收敛，保证与未来 store 的 canTransition 校验兼容。 */
  async function failRun(runId: string, errorCode: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    if (!canTransition(current.status, 'failed')) return
    clearPendingAsk(interaction, runId)
    await deps.runStore.updateRun(runId, {
      status: 'failed',
      errorCode,
      finishedAt: deps.clock.now()
    })
    deps.eventSink.publishStatus(runId, 'failed')
    state.inboxes.delete(runId)
    // 状态已落库后再中止，挂起的 loop 醒来时看到终态，不会再推进新步骤。
    state.controllers.get(runId)?.abort()
    releaseIdleEmitter(runId)
    await afterRunSettled(runId)
    releaseParentStatusLock(runId)
    await notifyTerminal(runId)
    if (!state.controllers.has(runId)) await releaseRunLease(runId)
  }

  async function settleOutcome(runId: string, outcome: LoopOutcome): Promise<void> {
    // 租约已丢失时本进程不再拥有推进权：abort 后的取消结果不能覆盖新持有者或待扫描的 run。
    if (state.lostLeases.has(runId)) return
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    if (outcome.status === 'completed') {
      await settle(runId, { status: 'completed', output: outcome.output })
    } else if (outcome.status === 'failed' || outcome.status === 'unknown_outcome') {
      await settle(runId, { status: outcome.status, errorCode: outcome.code })
    } else {
      await settle(runId, { status: 'cancelled' })
    }
  }

  /**
   * 释放本实例持有的租约；失败不改变已落库的终态，租约到期后仍可被接管。
   * 传入代次时只有当代次仍持有时才释放，迟到的旧循环不会清掉新循环刚取得的租约。
   */
  async function releaseRunLease(runId: string, generation?: number): Promise<void> {
    const current = state.leasedRuns.get(runId)
    if (current === undefined) return
    if (generation !== undefined && current !== generation) return
    state.leasedRuns.delete(runId)
    try {
      await deps.runStore.releaseLease(runId, deps.ownerId)
    } catch {
      // 释放失败只让租约多存活一个 TTL；新持有者需要等过期，终态本身不受影响。
    }
  }

  /**
   * 租约丢失的落点必须服从状态机：running、waiting_approval 与 waiting_child 可以进入
   * unknown_outcome；waiting_user 只能 failed。两者都带 AGENT_LEASE_LOST，交由其后的
   * 业务重试因果说明为何没有结果。
   *
   * 只负责状态行：唯一的终态 error 已由心跳在设置护栏前入队，本函数与之后的
   * 任何路径都不再追加事件；新持有者接管后事件链不会与旧进程的写入交叉。
   */
  async function settleLeaseLost(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    const target: AgentRunStatus | null = canTransition(current.status, 'unknown_outcome')
      ? 'unknown_outcome'
      : canTransition(current.status, 'failed')
        ? 'failed'
        : null
    if (target === null) return
    try {
      await settle(runId, { status: target, errorCode: 'AGENT_LEASE_LOST' })
    } catch (error) {
      // 与其它终态写入竞争时以先落库者为准；重复收敛不改变结果。
      if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
        throw error
      }
    }
  }

  // ─── 事件与工具装配 ───

  function releaseIdleEmitter(runId: string): void {
    if (!state.controllers.has(runId)) state.emitters.delete(runId)
  }

  /**
   * 恢复路径优先复用活跃 loop 的 emitter；没有活跃 loop 时按事件链尾重建并登记，
   * 并发的恢复共享同一次构建，避免各自从同一链尾发出重复 seq。
   */
  async function emitterFor(run: AgentRunRecord): Promise<ChunkEmitter> {
    const active = state.emitters.get(run.id)
    if (active) return active
    const pending = state.pendingEmitters.get(run.id)
    if (pending) return pending
    const build = (async (): Promise<ChunkEmitter> => {
      const events = await deps.runStore.readEvents(run.id, 0)
      const registered = state.emitters.get(run.id)
      if (registered) return registered
      const last = events[events.length - 1]
      const emitter = createChunkEmitter({
        runId: run.id,
        parentRunId: run.parentRunId,
        clock: deps.clock,
        ids: deps.ids,
        sink: deps.eventSink,
        start: { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
      })
      state.emitters.set(run.id, emitter)
      return emitter
    })()
    state.pendingEmitters.set(run.id, build)
    try {
      return await build
    } finally {
      if (state.pendingEmitters.get(run.id) === build) state.pendingEmitters.delete(run.id)
    }
  }

  async function buildToolRegistry(
    run: AgentRunRecord,
    definition: AgentDefinition,
    activeSkills: LoadedSkill[],
    allowedTools: readonly string[],
    signal: AbortSignal | null
  ): Promise<ToolRegistry> {
    if (allowedTools.some((toolId) => toolId.startsWith('mcp.')) && deps.toolGateway.ready) {
      await deps.toolGateway.ready()
    }
    const registry = createToolRegistry(deps.toolHooks ?? [])
    const handles = deps.toolGateway.list()
    for (const handle of handles) registry.register(handle)
    // artifact 读取依赖内容寻址存储；注册不代表可见，模型仍需定义白名单授权。
    if (deps.artifacts && !handles.some((handle) => handle.id === 'artifact.read')) {
      registry.register(createArtifactReadTool(deps.artifacts))
    }
    if (!handles.some((handle) => handle.id === TOOL_RESULT_READ_TOOL_ID)) {
      registry.register(
        createToolResultReadTool({
          async read(currentRunId, callId) {
            // 存储层支持按 callId 定位时走索引查询；没有该能力的嵌入来源退回事件扫描。
            const lookup = deps.runStore.findToolResult
            if (lookup) return lookup.call(deps.runStore, currentRunId, callId)
            const events = await deps.runStore.readEvents(currentRunId, 0)
            for (const event of events) {
              const payload = eventRecord(event)
              if (event.kind !== 'tool.result' || payload?.callId !== callId) continue
              return payload.result
            }
            return null
          }
        })
      )
    }
    // Skill 参考读取工具只服务本轮实际加载成功的 Skill；未声明白名单时不暴露。
    if (
      activeSkills.length > 0 &&
      allowedTools.includes('skill.read_reference') &&
      !handles.some((handle) => handle.id === 'skill.read_reference')
    ) {
      registry.register(createSkillReadReferenceTool(skillRuntimeOf(), activeSkills))
    }
    if (
      activeSkills.length > 0 &&
      allowedTools.includes('skill.read_instructions') &&
      !handles.some((handle) => handle.id === 'skill.read_instructions')
    ) {
      registry.register(createSkillReadInstructionsTool(skillRuntimeOf(), activeSkills))
    }
    const askUserProvided = handles.some((handle) => handle.id === 'agent.ask_user')
    if (signal !== null && allowedTools.includes('agent.ask_user') && !askUserProvided) {
      registry.register(createAskUserTool((input) => waitForUserAnswer(interaction, run, input, signal)))
    }
    const orchestration = definition.orchestration
    if (orchestration) {
      if (!handles.some((handle) => handle.id === 'orchestration.dispatch')) {
        // 配额与证据链按 run 持有；同 session 同定义的先前根 run 子结果只提供阶段证据。
        const history = await dispatchHistoryFor(deps.runStore, run)
        registry.register(
          createDispatchTool({
            factory: childFactory,
            asyncDispatch: signal !== null,
            workflow: orchestration,
            tracker: createDispatchTracker(orchestration, history, run.depth),
            parentRunId: run.id,
            onResult: (result) => appendChildResult(orchestrationRuntime, run.id, result),
            ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
            // 外部 run 不落 agent_runs 行，摘要经本 run 的事件链持久化；
            // 工具的 onResult 只服务子 run，外部节点不写入 child_result。
            ...(deps.externalAgents ? { externalAgents: deps.externalAgents } : {}),
            emitSummary: async (summary) => {
              // 外部成本不经过模型用量事件，必须在这里记入共享账本才会参与预算上限。
              if (summary.costUsd !== null && Number.isFinite(summary.costUsd) && summary.costUsd >= 0) {
                const rolloutBudget = await rolloutBudgetFor(orchestrationRuntime, run, definition)
                rolloutBudget?.charge({ inputTokens: 0, outputTokens: 0, costUsd: summary.costUsd })
              }
              const emitter = await emitterFor(run)
              await emitter.emit({ kind: 'external_agent.summary', summary })
            }
          })
        )
      }
    }
    return registry
  }

  /** 子结果随工具回执落库：恢复时按同一 hash 与新颖度重建证据链。 */
  // ─── Run 创建与恢复 ───

  async function createRun(request: CreateRunInput): Promise<AgentRunRecord> {
    const inputHash = hashCanonical({
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      context: request.context
    })
    const existing = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
    if (existing) {
      assertSameRequest(existing, inputHash, request.provider, request.sessionId, request.causedByRunId)
      return existing
    }
    const definition = findDefinition(request.definitionId, request.definitionVersion)
    if (!definition) {
      throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion
      })
    }
    const errors = validateAgentDefinition(definition)
    if (errors.length > 0) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', { errors })
    }
    if (definition.kind !== 'workflow' && request.provider === null) {
      throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: definition.id })
    }
    if (definition.kind === 'workflow' && request.provider !== null) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
        reason: 'TOOL_WORKFLOW_PROVIDER_NOT_ALLOWED'
      })
    }
    // 显式会话必须已存在：归入不存在的会话会让历史与因果指向无法解析的目标。
    if (request.sessionId !== undefined) {
      const session = await deps.runStore.getSession(request.sessionId)
      if (!session) {
        throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: request.sessionId })
      }
      if (
        session.scope !== null &&
        (session.scope.kind !== request.scope.kind || session.scope.id !== request.scope.id)
      ) {
        throw new AgentRuntimeError('AGENT_SESSION_SCOPE_MISMATCH', {
          sessionId: session.id,
          expected: session.scope,
          actual: request.scope
        })
      }
    }
    // 因果只连接已收敛的运行：未终态的前置 run 可能失败或改写结果，不能作为既成事实。
    if (request.causedByRunId !== undefined) {
      const cause = await deps.runStore.getRun(request.causedByRunId)
      if (!cause) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId: request.causedByRunId })
      if (!isTerminalRunStatus(cause.status)) {
        throw new AgentRuntimeError('AGENT_CAUSE_NOT_TERMINAL', {
          causedByRunId: cause.id,
          status: cause.status
        })
      }
    }
    const runId = deps.ids.next('agentRun')
    const snapshot = await resolveRunSnapshot(deps, runId, request)
    let run: AgentRunRecord
    try {
      run = await deps.runStore.createRun({
        id: runId,
        sessionId: request.sessionId ?? deps.ids.next('agentSession'),
        parentRunId: null,
        parentSessionId: null,
        causedByRunId: request.causedByRunId ?? null,
        depth: 0,
        workflowName: definition.orchestration?.name ?? null,
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion,
        scope: request.scope,
        inputHash,
        context: request.context,
        baseHashes: snapshot.baseHashes,
        snapshotRef: snapshot.snapshotRef,
        provider: request.provider,
        idempotencyKey: request.idempotencyKey,
        createdAt: deps.clock.now()
      })
    } catch (error) {
      // 并发创建可能输在唯一约束上：胜者已写入同一个键时按幂等语义返回它。
      const winner = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
      if (!winner) throw error
      assertSameRequest(winner, inputHash, request.provider, request.sessionId, request.causedByRunId)
      return winner
    }
    await bindLoadedSkills(run, definition)
    scheduleLoop(loopScheduler, run)
    return run
  }

  /**
   * 绑定是加载结果的审计副本：只记录当次校验通过的 active Skill，拒绝项已由循环起始的
   * skill.loaded 事件记录。工具声明超出 definition 白名单的 Skill 不写绑定——它没有获得
   * 运行资格，绑定行只应代表真正可能加载进上下文的内容。
   *
   * 来源实现审批账本时，绑定必须与账本一致：首次使用（无批准行）以当前内容激活后绑定；
   * 账本活动且 hash 相同则绑定；账本缺失、待重审或 hash 不同则只写待重审绑定并标记账本，
   * 运行在循环起始会按“无有效绑定”失败关闭。没有账本的测试/嵌入来源沿用仅按 hash 绑定。
   * 加载或写入失败不阻断 run 创建：存在账本时循环不会因为没有绑定而放行 Skill。
   */
  async function bindLoadedSkills(run: AgentRunRecord, definition: AgentDefinition): Promise<void> {
    if ((definition.skills?.length ?? 0) === 0 || !deps.skillStore) return
    try {
      const store = deps.skillStore
      const runtime = skillRuntimeOf()
      const loaded = await runtime.load(definition.skills ?? [])
      const readApproval = store.readApproval
      for (const skill of loaded.skills) {
        if (skill.status !== 'active') continue
        if (!runtime.skillToolsAllowed(definition, skill)) continue
        const ref = { id: skill.id, version: skill.version }
        let status: 'active' | 'pending_reapproval' = 'active'
        if (readApproval) {
          const approval = await readApproval.call(store, ref)
          if (!approval) {
            // 首次使用没有批准行：以当前内容写入活动状态，让本次运行有可核对的授权。
            if (store.activate) {
              await store.activate.call(store, ref, skill.hash)
            } else {
              status = 'pending_reapproval'
            }
          } else if (approval.status !== 'active' || approval.hash !== skill.hash) {
            await store.markPending?.(skill.id, skill.version, skill.hash)
            status = 'pending_reapproval'
          }
        }
        await deps.runStore.recordSkillBinding({
          id: deps.ids.next('skillBinding'),
          runId: run.id,
          skillId: skill.id,
          skillVersion: skill.version,
          skillHash: skill.hash,
          status,
          createdAt: deps.clock.now()
        })
      }
    } catch {
      // skill.loaded 仍是失败运行的权威审计；绑定缺口由循环起始的失败关闭规则兜底。
    }
  }

  // ─── 流式订阅 ───

  async function* subscribe(
    runId: string,
    afterSeq = 0,
    signal?: AbortSignal
  ): AsyncGenerator<AgentStreamItem, void, void> {
    await requireRun(runId)
    if (signal?.aborted) return
    let lastSeq = afterSeq
    const liveQueue: LiveAgentEvent[] = []
    let closed = false
    let busIterator: AsyncIterator<AgentStreamItem> | null = null
    if (deps.eventBus) {
      try {
        busIterator = deps.eventBus.subscribe(runId)[Symbol.asyncIterator]()
      } catch {
        busIterator = null
      }
    }
    // 总线通知只负责唤醒：持久事件仍从存储读取，通知丢失由低频轮询兜底。
    let wakePending: (() => void) | null = null
    let wakePromise: Promise<void> | null = null
    function wake(): void {
      const resolve = wakePending
      wakePending = null
      wakePromise = null
      resolve?.()
    }
    function waitForWake(): Promise<void> {
      wakePromise ??= new Promise((resolve) => {
        wakePending = resolve
      })
      return wakePromise
    }
    if (busIterator) {
      const iterator = busIterator
      const readLive = async (): Promise<void> => {
        try {
          while (!closed) {
            const next = await iterator.next()
            if (next.done || closed) return
            if (next.value.kind === 'live') liveQueue.push(next.value.event)
            wake()
          }
        } catch {
          // 实时流只服务展示；持久事件与状态轮询才是事实来源
        } finally {
          wake()
        }
      }
      void readLive()
    }
    try {
      while (true) {
        if (signal?.aborted) return
        for (const event of await deps.runStore.readEvents(runId, lastSeq)) {
          if (event.seq <= lastSeq) continue
          lastSeq = event.seq
          yield { kind: 'durable', event }
          if (signal?.aborted) return
        }
        while (liveQueue.length > 0) {
          const event = liveQueue.shift()
          if (event) yield { kind: 'live', event }
          if (signal?.aborted) return
        }
        const current = await requireRun(runId)
        if (isTerminalRunStatus(current.status)) {
          yield { kind: 'status', status: current.status }
          return
        }
        await Promise.race([waitForWake(), pause(SUBSCRIBE_FALLBACK_MS, signal)])
      }
    } finally {
      closed = true
      try {
        // 存储层订阅队列只在推送或终态时唤醒；不能等待 return 完成，否则中止路径会一直挂起。
        void busIterator?.return?.()?.catch(() => undefined)
      } catch {
        // 关闭实时流失败不影响已重放的持久事件
      }
    }
  }

  /**
   * 关闭门面等同进程退出：普通循环按取消停止，等待用户回答的循环保留等待点。
   * 保留只能在真正摘除等待点时成立：已经结算的回答由其循环自行收敛，
   * 否则会留下没有驱动与租约的 running run。保留的循环不写取消结果、不再续约，
   * 只停心跳并释放租约；关闭期间任何迟到的超时或心跳都不得再产生写入。
   */
  // ─── 关闭与查询 ───

  async function close(): Promise<void> {
    state.closing = true
    // 进行中的回答先落定：要么完成持久提交，要么在提交点前拒绝，关闭不与之交叉。
    await Promise.allSettled([...state.askTasks])
    const candidates = new Set<string>(state.userWaiters.keys())
    for (const runId of state.suspendedLoops) candidates.add(runId)
    for (const runId of state.controllers.keys()) {
      try {
        const run = await deps.runStore.getRun(runId)
        if (run?.status === 'waiting_user') candidates.add(runId)
      } catch {
        // 状态不可读时按普通循环中止，关闭不能被单个存储错误永久阻塞。
      }
    }
    const retained = new Set<string>()
    for (const runId of candidates) {
      state.loopShutdowns.get(runId)?.()
      const suspendedNow = state.userSuspensions.get(runId)?.() ?? false
      if (suspendedNow || state.suspendedLoops.has(runId)) {
        state.suspendedLoops.add(runId)
        retained.add(runId)
      }
    }
    for (const runId of [...state.pendingAsks.keys()]) clearPendingAsk(interaction, runId)
    for (const [runId, controller] of state.controllers) {
      if (!retained.has(runId)) controller.abort()
    }
    const suspendedTasks = new Set<Promise<void>>()
    for (const [runId, task] of state.loopTaskByRun) {
      if (state.suspendedLoops.has(runId)) suspendedTasks.add(task)
    }
    await Promise.allSettled([...state.loopTasks].filter((task) => !suspendedTasks.has(task)))
    // 并发回答可能在关闭开始后把状态推进到 running：保留的循环必须回到等待态，
    // 重启后的 resume 才能在事件流上重新装填问题。修复早于租约释放，
    // 以本实例仍持有租约为前提；租约已转手的 run 保持新持有者的状态。
    for (const runId of retained) await restoreRetainedAfterClose(interaction, runId)
    // 循环在 finally 里释放自己持有的租约；保留的等待点与未进入循环的登记项在这里兜底释放。
    await Promise.allSettled([...state.leasedRuns.keys()].map((runId) => releaseRunLease(runId)))
    state.activeChildren.clear()
    state.parentStatusLocks.clear()
    state.cancelledParents.clear()
    state.rolloutBudgets.clear()
  }

  async function decideApproval(
    approvalId: string,
    decision: 'approved' | 'denied'
  ): Promise<{ proofId: string | null }> {
    // 审批属于某个 run 的推进；run 已终态时决定不再有意义，也不能再铸造 proof。
    const approval = await deps.runStore.getApproval(approvalId)
    const run = approval ? await deps.runStore.getRun(approval.runId) : null
    if (run && isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId: run.id, status: run.status })
    }
    return storeApproval.decide(approvalId, decision)
  }

  function getApproval(approvalId: string): Promise<PendingApproval | null> {
    return deps.runStore.getApproval(approvalId)
  }

  /** 层级查询只看持久化行：活跃子 run 在创建时即落库，与编排态无关。 */
  function listChildRuns(parentRunId: string): Promise<AgentRunRecord[]> {
    return deps.runStore.listChildRuns(parentRunId)
  }

  const storeApproval = createStoreApprovalGate({
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    transition,
    resolveTimeoutMs: approvalTimeoutMs
  })

  return {
    ...sessionScope,
    compactSessionIfNeeded: (run, projection) =>
      runSharedSessionCompaction(
        sessionCompaction,
        state.sessionCompactTasks,
        run,
        projection,
        new AbortController().signal
      ),
    createRun,
    getRun: (runId) => deps.runStore.getRun(runId),
    resume: (runId) => resumeRun(recovery, runId),
    interrupt: (runId) => interruptRun(recovery, runId),
    steer: (runId, text) => deliver(interaction, runId, 'steer', text),
    injectContext: (runId, text) => deliver(interaction, runId, 'inject', text),
    answerUser: (runId, answers) => answerUserOf(interaction, runId, answers),
    decideApproval,
    getApproval,
    awaitTerminal: (runId, signal) => awaitTerminalOf(interaction, runId, signal),
    subscribe,
    createChildRun: (input) => createChildRun(orchestrationRuntime, input),
    listChildRuns,
    close
  }
}
