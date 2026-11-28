import {
  hashCanonical,
  isTerminalRunStatus,
  type AgentAskUserAnswers,
  type AgentOutput,
  type AgentRunStatus,
  type CreateAgentRunRequest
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
  type AgentStreamItem,
  type Clock,
  type EventSink,
  type IdGenerator,
  type MediaResolver,
  type PersistedAgentEvent
} from '../contracts'
import { assembleContext } from '../context/assembler'
import { createChunkEmitter } from '../events/emitter'
import { createAskUserTool, type AskUserInput, type UserAnswers } from '../interaction/ask-user'
import type { ApprovalGate } from '../interaction/approval'
import { createRunInbox, type RunInbox } from '../interaction/inbox'
import { createRunBudget, runLoop, type LoopOutcome } from '../loop/engine'
import type { AgentToolGateway } from '../tools/definition'
import { createToolRegistry } from '../tools/registry'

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
  approvalGate?: ApprovalGate
  eventBus?: AgentEventBus
}

/** 唯一 Agent 运行时门面：run 生命周期、运行中交互与事件订阅。 */
export interface AgentHarness {
  createRun(request: CreateAgentRunRequest): Promise<AgentRunRecord>
  getRun(runId: string): Promise<AgentRunRecord | null>
  resume(runId: string): Promise<AgentRunRecord>
  interrupt(runId: string): Promise<void>
  steer(runId: string, text: string): Promise<void>
  injectContext(runId: string, text: string): Promise<void>
  answerUser(runId: string, answers: AgentAskUserAnswers): Promise<void>
  decideApproval(approvalId: string, decision: 'approved' | 'denied'): Promise<void>
  awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord>
  subscribe(runId: string, afterSeq?: number): AsyncIterable<AgentStreamItem>
  close(): Promise<void>
  /** 审批挂起门；工具流水线在需要人工确认时调用，决定由 decideApproval 注入。 */
  approvalGate: ApprovalGate
}

/** 终态写入的载荷；finishedAt 由门面统一补充，避免调用方各写各的时间。 */
interface SettlePatch {
  status: AgentRunStatus
  output?: AgentOutput | null
  errorCode?: string | null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** checkpoint 是恢复的唯一入口；只有带 baseHashes 的记录才参与重验，未知结构视为无记录。 */
function checkpointBaseHashes(event: PersistedAgentEvent): Record<string, string> | null {
  if (event.kind !== 'checkpoint') return null
  if (typeof event.payload !== 'object' || event.payload === null) return null
  const candidate = (event.payload as { baseHashes?: unknown }).baseHashes
  if (typeof candidate !== 'object' || candidate === null) return null
  const entries = Object.entries(candidate)
  if (!entries.every(([, value]) => typeof value === 'string')) return null
  return candidate as Record<string, string>
}

export function createAgentHarness(deps: HarnessDeps): AgentHarness {
  const controllers = new Map<string, AbortController>()
  const inboxes = new Map<string, RunInbox>()
  const loopTasks = new Set<Promise<void>>()
  const terminalWaiters = new Map<string, Set<(run: AgentRunRecord) => void>>()
  const userWaiters = new Map<string, (answers: UserAnswers) => void>()
  const approvalWaiters = new Map<string, (decision: 'approved' | 'denied') => void>()

  function findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null {
    return (
      deps.definitions.find(
        (candidate) => candidate.id === definitionId && candidate.version === definitionVersion
      ) ?? null
    )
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
    await notifyTerminal(runId)
  }

  /** 未预期异常必须把 run 收敛到终态，否则等待方会永久阻塞；该路径不经过状态机。 */
  async function forceFailure(runId: string, errorCode: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    await deps.runStore.updateRun(runId, {
      status: 'failed',
      errorCode,
      finishedAt: deps.clock.now()
    })
    deps.eventSink.publishStatus(runId, 'failed')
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
    const task = startLoop(run).catch(() => undefined)
    loopTasks.add(task)
    void task.then(() => {
      loopTasks.delete(task)
    })
  }

  async function startLoop(run: AgentRunRecord): Promise<void> {
    const controller = new AbortController()
    controllers.set(run.id, controller)
    try {
      const existing = await deps.runStore.readEvents(run.id, 0)
      const last = existing[existing.length - 1]
      const start = { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
      const current = await deps.runStore.getRun(run.id)
      if (!current || isTerminalRunStatus(current.status)) return
      if (current.status !== 'running') await transition(run.id, 'running')
      const definition = findDefinition(run.definitionId, run.definitionVersion)
      if (!definition) {
        await forceFailure(run.id, 'AGENT_DEFINITION_NOT_FOUND')
        return
      }
      const emitter = createChunkEmitter({
        runId: run.id,
        parentRunId: run.parentRunId,
        clock: deps.clock,
        ids: deps.ids,
        sink: deps.eventSink,
        start
      })
      const registry = createToolRegistry()
      const handles = deps.toolGateway.list()
      for (const handle of handles) registry.register(handle)
      const askUserProvided = handles.some((handle) => handle.id === 'agent.ask_user')
      if (definition.allowedTools.includes('agent.ask_user') && !askUserProvided) {
        registry.register(createAskUserTool((input) => waitForUserAnswer(run, input, controller.signal)))
      }
      const outcome = await runLoop({
        runId: run.id,
        definition,
        snapshot: run.context,
        registry,
        gateway: deps.providerGateways,
        provider: run.provider,
        emitter,
        inbox: inboxOf(run.id),
        clock: deps.clock,
        media: deps.media,
        budget: createRunBudget(definition.limits, deps.clock),
        signal: controller.signal,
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
            estimatedTokens: assembled.estimatedTokens
          }
        }
      })
      await settleOutcome(run.id, outcome)
    } catch {
      await forceFailure(run.id, 'SYS_INTERNAL')
    } finally {
      if (controllers.get(run.id) === controller) controllers.delete(run.id)
    }
  }

  async function createRun(request: CreateAgentRunRequest): Promise<AgentRunRecord> {
    const existing = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
    if (existing) return existing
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
    const inputHash = hashCanonical({
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      context: request.context
    })
    const run = await deps.runStore.createRun({
      id: deps.ids.next('agentRun'),
      sessionId: deps.ids.next('agentSession'),
      parentRunId: null,
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      inputHash,
      context: request.context,
      provider: request.provider,
      idempotencyKey: request.idempotencyKey,
      createdAt: deps.clock.now()
    })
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
    if (canTransition(run.status, 'failed')) {
      await settle(run.id, { status: 'failed', errorCode: 'AGENT_RESUME_BASE_CHANGED' })
    } else {
      await forceFailure(run.id, 'AGENT_RESUME_BASE_CHANGED')
    }
    return false
  }

  async function resume(runId: string): Promise<AgentRunRecord> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) return run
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

  async function decideApproval(approvalId: string, decision: 'approved' | 'denied'): Promise<void> {
    const waiter = approvalWaiters.get(approvalId)
    if (!waiter) throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
    approvalWaiters.delete(approvalId)
    await deps.runStore.resolveApproval(approvalId, decision)
    waiter(decision)
  }

  async function awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord> {
    const initial = await requireRun(runId)
    if (isTerminalRunStatus(initial.status)) return initial
    if (signal?.aborted) throw new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId })
    return new Promise<AgentRunRecord>((resolve, reject) => {
      let done = false
      function onTerminal(run: AgentRunRecord): void {
        finish(run)
      }
      function onAbort(): void {
        fail(new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId }))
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
      }
      void poll()
    })
  }

  async function* subscribe(runId: string, afterSeq = 0): AsyncGenerator<AgentStreamItem, void, void> {
    const initial = await requireRun(runId)
    let lastSeq = afterSeq
    for (const event of await deps.runStore.readEvents(runId, afterSeq)) {
      lastSeq = event.seq
      yield { kind: 'durable', event }
    }
    if (isTerminalRunStatus(initial.status)) {
      yield { kind: 'status', status: initial.status }
      return
    }
    if (deps.eventBus) {
      for await (const item of deps.eventBus.subscribe(runId)) {
        yield item
        if (item.kind === 'status' && isTerminalRunStatus(item.status)) return
      }
    }
    while (true) {
      for (const event of await deps.runStore.readEvents(runId, lastSeq)) {
        lastSeq = event.seq
        yield { kind: 'durable', event }
      }
      const current = await requireRun(runId)
      if (isTerminalRunStatus(current.status)) {
        yield { kind: 'status', status: current.status }
        return
      }
      await delay(POLL_INTERVAL_MS)
    }
  }

  async function close(): Promise<void> {
    for (const controller of controllers.values()) controller.abort()
    await Promise.allSettled([...loopTasks])
  }

  /**
   * 审批记录先落库再挂起运行，保证重启后仍能查到待决项；决定由 decideApproval 写入并把
   * 运行状态恢复为 running。中断时释放待决记录，避免审批被后续误消费。
   */
  function createStoreApprovalGate(): ApprovalGate {
    return {
      async request(request) {
        const approvalId = deps.ids.next('agentApproval')
        await deps.runStore.createApproval({
          id: approvalId,
          runId: request.runId,
          toolCallRecordId: request.toolCallRecordId,
          toolId: request.toolId,
          status: 'pending',
          createdAt: deps.clock.now(),
          resolvedAt: null
        })
        await transition(request.runId, 'waiting_approval')
        let settled = false
        const decision = await new Promise<'approved' | 'denied'>((resolve, reject) => {
          function onAbort(): void {
            if (settled) return
            settled = true
            approvalWaiters.delete(approvalId)
            reject(new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: request.runId }))
          }
          if (request.signal.aborted) {
            onAbort()
            return
          }
          request.signal.addEventListener('abort', onAbort, { once: true })
          approvalWaiters.set(approvalId, (value) => {
            if (settled) return
            settled = true
            request.signal.removeEventListener('abort', onAbort)
            resolve(value)
          })
        }).catch(async (error: unknown) => {
          await deps.runStore.resolveApproval(approvalId, 'denied')
          throw error
        })
        const current = await deps.runStore.getRun(request.runId)
        if (current && current.status === 'waiting_approval') {
          await transition(request.runId, 'running')
        }
        return decision
      }
    }
  }

  const approvalGate = deps.approvalGate ?? createStoreApprovalGate()

  return {
    createRun,
    getRun: (runId) => deps.runStore.getRun(runId),
    resume,
    interrupt,
    steer,
    injectContext,
    answerUser,
    decideApproval,
    awaitTerminal,
    subscribe,
    close,
    approvalGate
  }
}
