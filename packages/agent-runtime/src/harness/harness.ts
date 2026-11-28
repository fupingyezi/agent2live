import {
  hashCanonical,
  isTerminalRunStatus,
  type AgentAskUserAnswers,
  type AgentOutput,
  type AgentRunStatus
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  canTransition,
  validateAgentDefinition,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentEventBus,
  type AgentMessage,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentStreamItem,
  type ArtifactStore,
  type Clock,
  type CreateRunInput,
  type EventSink,
  type IdGenerator,
  type LiveAgentEvent,
  type MediaResolver,
  type PendingApproval,
  type SnapshotProvider
} from '../contracts'
import { assembleContext } from '../context/assembler'
import { createChunkEmitter, type ChunkEmitter } from '../events/emitter'
import { createAskUserTool, type AskUserInput, type UserAnswers } from '../interaction/ask-user'
import type { ApprovalGate } from '../interaction/approval'
import { createRunInbox, type RunInbox } from '../interaction/inbox'
import { createRunBudget, runLoop, type LoopOutcome } from '../loop/engine'
import { createDefaultPolicyEngine } from '../policy/engine'
import { rebuildHistory, verifyEventChain, verifyReplay, verifySystemHash } from '../replay/rebuild'
import type { AgentToolGateway } from '../tools/definition'
import { createToolRegistry } from '../tools/registry'
import { createStoreApprovalGate, withApprovalLifecycle, DEFAULT_APPROVAL_TIMEOUT_MS } from './approval-gate'
import { createToolInvocationRecorder } from './invocation-recorder'
import { checkpointBaseHashes, resolveHistoryMedia } from './replay-support'
import { loadLoopSnapshot, resolveRunSnapshot } from './snapshot'
import { delay, pause } from './timing'

/** 存储型审批门仍从门面模块导出，宿主与测试的装配路径保持不变。 */
export { createStoreApprovalGate } from './approval-gate'
export type { StoreApprovalGate } from './approval-gate'

/** 事件轮询兜底间隔；终态通知优先走内存 deferred，轮询只负责跨进程或漏通知的场景。 */
const POLL_INTERVAL_MS = 25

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
  baseVerifier?: AgentBaseVerifier
  /** 阶段快照解析；配置时必须同时提供 artifacts，否则拒绝创建 run。 */
  snapshots?: SnapshotProvider
  /** 大对象存储；run 行只保存快照引用，恢复时按内容 hash 校验。 */
  artifacts?: ArtifactStore
  /** 测试注入的审批门：不落持久审批行也不受超时约束，生产路径固定使用存储门。 */
  approvalGate?: ApprovalGate
  eventBus?: AgentEventBus
}

/** 唯一 Agent 运行时门面：run 生命周期、运行中交互与事件订阅。 */
export interface AgentHarness {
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
  awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord>
  subscribe(runId: string, afterSeq?: number, signal?: AbortSignal): AsyncIterable<AgentStreamItem>
  close(): Promise<void>
}

/** 终态写入的载荷；finishedAt 由门面统一补充，避免调用方各写各的时间。 */
interface SettlePatch {
  status: AgentRunStatus
  output?: AgentOutput | null
  errorCode?: string | null
}

export function createAgentHarness(deps: HarnessDeps): AgentHarness {
  const controllers = new Map<string, AbortController>()
  const emitters = new Map<string, ChunkEmitter>()
  const pendingEmitters = new Map<string, Promise<ChunkEmitter>>()
  const inboxes = new Map<string, RunInbox>()
  const loopTasks = new Set<Promise<void>>()
  const resumeTasks = new Map<string, Promise<AgentRunRecord>>()
  const terminalWaiters = new Map<string, Set<(run: AgentRunRecord) => void>>()
  const userWaiters = new Map<string, (answers: UserAnswers) => void>()
  const policy = createDefaultPolicyEngine()

  function findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null {
    return (
      deps.definitions.find(
        (candidate) => candidate.id === definitionId && candidate.version === definitionVersion
      ) ?? null
    )
  }

  async function approvalTimeoutMs(runId: string): Promise<number> {
    const run = await deps.runStore.getRun(runId)
    const definition = run ? findDefinition(run.definitionId, run.definitionVersion) : null
    return definition?.limits.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  }

  async function requireRun(runId: string): Promise<AgentRunRecord> {
    const run = await deps.runStore.getRun(runId)
    if (!run) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId })
    return run
  }

  async function notifyTerminal(runId: string): Promise<void> {
    const waiters = terminalWaiters.get(runId)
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
    await deps.runStore.updateRun(runId, { ...patch, finishedAt: deps.clock.now() })
    deps.eventSink.publishStatus(runId, patch.status)
    inboxes.delete(runId)
    releaseIdleEmitter(runId)
    await notifyTerminal(runId)
  }

  /** 未预期异常也必须经状态机收敛，保证与未来 store 的 canTransition 校验兼容。 */
  async function failRun(runId: string, errorCode: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    if (!canTransition(current.status, 'failed')) return
    await deps.runStore.updateRun(runId, {
      status: 'failed',
      errorCode,
      finishedAt: deps.clock.now()
    })
    deps.eventSink.publishStatus(runId, 'failed')
    inboxes.delete(runId)
    // 状态已落库后再中止，挂起的 loop 醒来时看到终态，不会再推进新步骤。
    controllers.get(runId)?.abort()
    releaseIdleEmitter(runId)
    await notifyTerminal(runId)
  }

  async function settleOutcome(runId: string, outcome: LoopOutcome): Promise<void> {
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

  function inboxOf(runId: string): RunInbox {
    const existing = inboxes.get(runId)
    if (existing) return existing
    const inbox = createRunInbox()
    inboxes.set(runId, inbox)
    return inbox
  }

  /** 无活跃 loop 时释放恢复路径留下的 emitter；活跃 loop 的 emitter 由其 finally 清理。 */
  function releaseIdleEmitter(runId: string): void {
    if (!controllers.has(runId)) emitters.delete(runId)
  }

  /**
   * 恢复路径优先复用活跃 loop 的 emitter；没有活跃 loop 时按事件链尾重建并登记，
   * 并发的恢复共享同一次构建，避免各自从同一链尾发出重复 seq。
   */
  async function emitterFor(run: AgentRunRecord): Promise<ChunkEmitter> {
    const active = emitters.get(run.id)
    if (active) return active
    const pending = pendingEmitters.get(run.id)
    if (pending) return pending
    const build = (async (): Promise<ChunkEmitter> => {
      const events = await deps.runStore.readEvents(run.id, 0)
      const registered = emitters.get(run.id)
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
      emitters.set(run.id, emitter)
      return emitter
    })()
    pendingEmitters.set(run.id, build)
    try {
      return await build
    } finally {
      if (pendingEmitters.get(run.id) === build) pendingEmitters.delete(run.id)
    }
  }

  async function returnToRunning(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'waiting_user') await transition(runId, 'running')
  }

  /**
   * 等待用户回答。回答路径由 answerUser 负责恢复 running；超时与中断在这里自行恢复，
   * 保证调用 loop 时 run 已回到可运行状态。
   */
  async function waitForUserAnswer(
    run: AgentRunRecord,
    input: AskUserInput,
    signal: AbortSignal
  ): Promise<UserAnswers> {
    await transition(run.id, 'waiting_user')
    let answers: UserAnswers
    try {
      answers = await new Promise<UserAnswers>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        function finish(apply: () => void): void {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          userWaiters.delete(run.id)
          apply()
        }
        function onAbort(): void {
          finish(() => reject(new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: run.id })))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        userWaiters.set(run.id, (value) => {
          finish(() => resolve(value))
        })
        timer = setTimeout(() => {
          const defaulted = input.questions.every((question) => typeof question.defaultValue === 'string')
          if (!defaulted) {
            finish(() => reject(new AgentRuntimeError('AGENT_ASK_TIMED_OUT', { runId: run.id })))
            return
          }
          finish(() =>
            resolve({
              answers: input.questions.map((question) => ({
                questionId: question.id,
                value: question.defaultValue ?? null,
                usedDefault: true
              }))
            })
          )
        }, input.timeoutMs)
      })
    } catch (error) {
      await returnToRunning(run.id)
      throw error
    }
    await returnToRunning(run.id)
    return answers
  }

  function scheduleLoop(run: AgentRunRecord): void {
    // 同一 run 只允许一个活跃循环；控制器存在说明已经有循环在推进该 run。
    if (controllers.has(run.id)) return
    const task = startLoop(run).catch(() => undefined)
    loopTasks.add(task)
    void task.then(() => {
      loopTasks.delete(task)
    })
  }

  async function startLoop(run: AgentRunRecord): Promise<void> {
    if (controllers.has(run.id)) return
    const controller = new AbortController()
    controllers.set(run.id, controller)
    let emitter: ChunkEmitter | null = null
    try {
      const existing = await deps.runStore.readEvents(run.id, 0)
      const last = existing[existing.length - 1]
      const start = { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
      const current = await deps.runStore.getRun(run.id)
      if (!current || isTerminalRunStatus(current.status)) return
      if (current.status !== 'running') await transition(run.id, 'running')
      const definition = findDefinition(run.definitionId, run.definitionVersion)
      if (!definition) {
        await failRun(run.id, 'AGENT_DEFINITION_NOT_FOUND')
        return
      }
      emitter = createChunkEmitter({
        runId: run.id,
        parentRunId: run.parentRunId,
        clock: deps.clock,
        ids: deps.ids,
        sink: deps.eventSink,
        start
      })
      emitters.set(run.id, emitter)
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
        await failRun(run.id, 'AGENT_REPLAY_INVALID')
        return
      }
      // 快照在每次循环启动时解析一次，后续步骤复用同一份对象；引用损坏时不退回内联输入。
      let loopSnapshot: unknown = run.context
      if (run.snapshotRef) {
        const loaded = await loadLoopSnapshot(run.snapshotRef, deps.artifacts)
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
          await failRun(run.id, 'AGENT_REPLAY_INVALID')
          return
        }
        loopSnapshot = loaded.snapshot
      }
      let initialHistory: AgentMessage[] = []
      if (definition.executionMode === 'model') {
        try {
          // 恢复只接受可重放的记录：请求 hash、系统提示词承诺与历史重建任一不符都拒绝继续。
          const replay = verifyReplay(existing)
          if (!replay.ok) {
            throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
              reason: 'REQUEST_HASH_MISMATCH',
              seq: replay.seq
            })
          }
          if (!verifySystemHash(existing, definition.systemPolicy)) {
            throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SYSTEM_HASH_MISMATCH' })
          }
          // 崩溃点落在 user 与 assistant 事件之间时，重建历史已含该输入，循环仍会按投影再装配
          // 一条；相邻 user 消息对重放 hash 是一致的，待持久执行复用未消费输入后再消除。
          initialHistory = await resolveHistoryMedia(rebuildHistory(existing), deps.media)
        } catch (error) {
          const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_REPLAY_INVALID'
          try {
            await emitter.emit({ kind: 'error', code, retryable: false })
          } catch {
            // 审计事件写入失败不能阻止 run 收敛到失败
          }
          await failRun(run.id, code)
          return
        }
      }
      const registry = createToolRegistry()
      const handles = deps.toolGateway.list()
      for (const handle of handles) registry.register(handle)
      const askUserProvided = handles.some((handle) => handle.id === 'agent.ask_user')
      if (definition.allowedTools.includes('agent.ask_user') && !askUserProvided) {
        registry.register(createAskUserTool((input) => waitForUserAnswer(run, input, controller.signal)))
      }
      const approvalGate = deps.approvalGate
        ? withApprovalLifecycle(deps.approvalGate, {
            enter: enterApprovalWait,
            leave: leaveApprovalWait
          })
        : storeApproval.gate
      const outcome = await runLoop({
        runId: run.id,
        scope: run.scope,
        definition,
        snapshot: loopSnapshot,
        registry,
        gateway: deps.providerGateways,
        provider: run.provider,
        emitter,
        inbox: inboxOf(run.id),
        clock: deps.clock,
        media: deps.media,
        budget: createRunBudget(definition.limits, deps.clock),
        signal: controller.signal,
        baseHashes: run.baseHashes,
        invocations: createToolInvocationRecorder({
          runId: run.id,
          runStore: deps.runStore,
          ids: deps.ids,
          clock: deps.clock
        }),
        policy,
        approvalGate,
        initialHistory,
        assemble: async (input) => {
          const assembled = await assembleContext({
            systemPolicy: definition.systemPolicy,
            projection: definition.projection,
            snapshot: input.snapshot,
            steers: input.steers,
            injected: input.injected,
            history: input.history,
            budgetTokens: definition.limits.contextBudgetTokens ?? 32_000,
            media: deps.media
          })
          return {
            messages: assembled.messages,
            contextHash: assembled.contextHash,
            estimatedTokens: assembled.estimatedTokens,
            truncations: assembled.truncations
          }
        }
      })
      await settleOutcome(run.id, outcome)
    } catch {
      if (emitter) {
        try {
          await emitter.emit({ kind: 'error', code: 'SYS_INTERNAL', retryable: false })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
      }
      await failRun(run.id, 'SYS_INTERNAL')
    } finally {
      if (controllers.get(run.id) === controller) controllers.delete(run.id)
      if (emitter && emitters.get(run.id) === emitter) emitters.delete(run.id)
    }
  }

  /** 幂等键只能复现同一份请求：输入 hash 与 Provider 选择任一不同都说明键被复用。 */
  function assertSameRequest(
    existing: AgentRunRecord,
    inputHash: string,
    provider: { connectionId: string; modelId: string } | null
  ): void {
    const sameProvider =
      existing.provider === null || provider === null
        ? existing.provider === provider
        : existing.provider.connectionId === provider.connectionId &&
          existing.provider.modelId === provider.modelId
    if (existing.inputHash !== inputHash || !sameProvider) {
      throw new AgentRuntimeError('IDEMPOTENCY_KEY_REUSED', { scope: 'agentRun' })
    }
  }

  async function createRun(request: CreateRunInput): Promise<AgentRunRecord> {
    const inputHash = hashCanonical({
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      context: request.context
    })
    const existing = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
    if (existing) {
      assertSameRequest(existing, inputHash, request.provider)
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
    if (definition.executionMode === 'model' && request.provider === null) {
      throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: definition.id })
    }
    if (definition.executionMode === 'tool_workflow' && request.provider !== null) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
        reason: 'TOOL_WORKFLOW_PROVIDER_NOT_ALLOWED'
      })
    }
    const runId = deps.ids.next('agentRun')
    const snapshot = await resolveRunSnapshot(deps, runId, request)
    let run: AgentRunRecord
    try {
      run = await deps.runStore.createRun({
        id: runId,
        sessionId: deps.ids.next('agentSession'),
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        workflowName: null,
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
      assertSameRequest(winner, inputHash, request.provider)
      return winner
    }
    scheduleLoop(run)
    return run
  }

  async function verifyResumeBase(run: AgentRunRecord): Promise<boolean> {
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
      const emitter = await emitterFor(run)
      await emitter.emit({
        kind: 'error',
        code: 'AGENT_RESUME_BASE_CHANGED',
        retryable: false,
        details: { changed }
      })
    } catch {
      // 审计事件写入失败不能阻止 run 收敛到失败
    }
    await failRun(run.id, 'AGENT_RESUME_BASE_CHANGED')
    return false
  }

  async function performResume(runId: string): Promise<AgentRunRecord> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) return run
    // 活跃 loop 拥有该 run：恢复请求不能在中途重验基底，否则会把正在推进的运行判死。
    if (controllers.has(runId)) return requireRun(runId)
    if (!(await verifyResumeBase(run))) return requireRun(runId)
    // 等待态没有可继续推进的步骤：问答与审批都需要外部输入，重启它们会重复副作用。
    if (
      run.status === 'waiting_user' ||
      run.status === 'waiting_approval' ||
      run.status === 'waiting_child'
    ) {
      return requireRun(runId)
    }
    scheduleLoop(run)
    return requireRun(runId)
  }

  /** 同一 run 的并发 resume 共享一次验证与失败写入，避免重复发射基底变更事件。 */
  function resume(runId: string): Promise<AgentRunRecord> {
    const active = resumeTasks.get(runId)
    if (active) return active
    const task = performResume(runId).finally(() => {
      if (resumeTasks.get(runId) === task) resumeTasks.delete(runId)
    })
    resumeTasks.set(runId, task)
    return task
  }

  async function interrupt(runId: string): Promise<void> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) return
    controllers.get(runId)?.abort()
  }

  async function deliver(runId: string, kind: 'steer' | 'inject', text: string): Promise<void> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
    }
    const inbox = inboxOf(runId)
    if (kind === 'steer') inbox.pushSteer(text)
    else inbox.pushInject(text)
  }

  async function steer(runId: string, text: string): Promise<void> {
    await deliver(runId, 'steer', text)
  }

  async function injectContext(runId: string, text: string): Promise<void> {
    await deliver(runId, 'inject', text)
  }

  async function answerUser(runId: string, answers: AgentAskUserAnswers): Promise<void> {
    const waiter = userWaiters.get(runId)
    if (!waiter) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
    }
    await transition(runId, 'running')
    userWaiters.delete(runId)
    waiter({
      answers: answers.answers.map((answer) => ({
        questionId: answer.questionId,
        value: answer.value,
        usedDefault: false
      }))
    })
  }

  async function awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord> {
    const initial = await requireRun(runId)
    if (isTerminalRunStatus(initial.status)) return initial
    if (signal?.aborted) {
      await interrupt(runId)
      throw new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId })
    }
    return new Promise<AgentRunRecord>((resolve, reject) => {
      let done = false
      function onTerminal(run: AgentRunRecord): void {
        finish(run)
      }
      function onAbort(): void {
        // 等待被中止时先停下运行，避免调用方已经放弃而 run 继续消耗模型预算。
        void interrupt(runId)
          .catch(() => undefined)
          .finally(() => {
            fail(new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId }))
          })
      }
      function cleanup(): void {
        signal?.removeEventListener('abort', onAbort)
        const waiters = terminalWaiters.get(runId)
        waiters?.delete(onTerminal)
        if (waiters && waiters.size === 0) terminalWaiters.delete(runId)
      }
      function finish(run: AgentRunRecord): void {
        if (done) return
        done = true
        cleanup()
        resolve(run)
      }
      function fail(error: Error): void {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const waiters = terminalWaiters.get(runId) ?? new Set<(run: AgentRunRecord) => void>()
      terminalWaiters.set(runId, waiters)
      waiters.add(onTerminal)
      signal?.addEventListener('abort', onAbort, { once: true })
      const poll = async (): Promise<void> => {
        try {
          while (!done) {
            const run = await deps.runStore.getRun(runId)
            if (!run) {
              fail(new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId }))
              return
            }
            if (isTerminalRunStatus(run.status)) {
              finish(run)
              return
            }
            await delay(POLL_INTERVAL_MS)
          }
        } catch (error) {
          fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
        }
      }
      void poll()
    })
  }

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
    if (busIterator) {
      const iterator = busIterator
      const readLive = async (): Promise<void> => {
        try {
          while (!closed) {
            const next = await iterator.next()
            if (next.done || closed) return
            if (next.value.kind === 'live') liveQueue.push(next.value.event)
          }
        } catch {
          // 实时流只服务展示；持久事件与状态轮询才是事实来源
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
        await pause(POLL_INTERVAL_MS, signal)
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

  async function close(): Promise<void> {
    for (const controller of controllers.values()) controller.abort()
    await Promise.allSettled([...loopTasks])
  }

  async function decideApproval(
    approvalId: string,
    decision: 'approved' | 'denied'
  ): Promise<{ proofId: string | null }> {
    return storeApproval.decide(approvalId, decision)
  }

  function getApproval(approvalId: string): Promise<PendingApproval | null> {
    return deps.runStore.getApproval(approvalId)
  }

  const storeApproval = createStoreApprovalGate({
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    transition,
    resolveTimeoutMs: approvalTimeoutMs
  })

  return {
    createRun,
    getRun: (runId) => deps.runStore.getRun(runId),
    resume,
    interrupt,
    steer,
    injectContext,
    answerUser,
    decideApproval,
    getApproval,
    awaitTerminal,
    subscribe,
    close
  }
}
