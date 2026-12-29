import {
  hashCanonical,
  isTerminalRunStatus,
  type AgentAskUserAnswers,
  type AgentRunStatus
} from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentEventBus, type PersistedAgentEvent } from '../events/types'
import { type AgentRunRecord, type AgentRunStore } from '../ports/store'
import { type Clock, type IdGenerator } from '../ports/runtime'
import type { ChunkEmitter } from '../events/emitter'
import { askUserInputSchema, type AskUserInput, type UserAnswers } from '../interaction/ask-user'
import { createRunInbox, type RunInbox } from '../interaction/inbox'
import { eventRecord, stringField } from './event-payload'
import type { HarnessState, PendingAsk, UserWaiter } from './harness-state'
import { pause } from './timing'

/** 无事件总线时的终态轮询间隔：只在宿主未提供 eventBus 的嵌入场景生效。 */
const TERMINAL_POLL_MS = 250

/** 从事件流还原的悬空提问：callId 与问题原文都来自调用开始时写入的 requested 事件。 */
interface PendingAskCall {
  callId: string
  input: AskUserInput
}

/**
 * 事件流里最后一个已开始但未结束的提问调用。问题与超时取自 requested 的原始参数，
 * 结束以 completed 或 tool.result 为准；两者同时缺失才说明调用仍悬空，
 * 恢复不能凭消息内容猜测提问。
 */
function pendingAskCallOf(events: PersistedAgentEvent[]): PendingAskCall | null {
  const calls = new Map<
    string,
    { name: string; argumentsJson: string; started: boolean; finished: boolean }
  >()
  let lastAskId: string | null = null
  for (const event of events) {
    const payload = eventRecord(event)
    if (event.kind === 'tool.call.requested') {
      const rawCall = payload?.call
      if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) continue
      const call = rawCall as Record<string, unknown>
      const id = stringField(call, 'id')
      const name = stringField(call, 'name')
      const argumentsJson = stringField(call, 'argumentsJson')
      if (id === null || name === null || argumentsJson === null) continue
      calls.set(id, { name, argumentsJson, started: false, finished: false })
      if (name === 'agent.ask_user') lastAskId = id
      continue
    }
    const callId = stringField(payload, 'callId')
    if (callId === null) continue
    const call = calls.get(callId)
    if (!call) continue
    if (event.kind === 'tool.call.started') call.started = true
    if (event.kind === 'tool.call.completed' || event.kind === 'tool.result') call.finished = true
  }
  if (lastAskId === null) return null
  const call = calls.get(lastAskId)
  if (!call || !call.started || call.finished) return null
  let value: unknown
  try {
    value = JSON.parse(call.argumentsJson)
  } catch {
    return null
  }
  const parsed = askUserInputSchema.safeParse(value)
  return parsed.success ? { callId: lastAskId, input: parsed.data } : null
}

/** 等待用户回答的定时器不得阻止进程退出；关闭后是否继续等待由门面的 closing 标记决定。 */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object') (timer as { unref?: () => void }).unref?.()
}

/** 回答必须逐题命中恢复出的问题集合：缺题、重复与未知题号都拒绝，不把部分答案写成结果。 */
function normalizedAnswers(input: AskUserInput, answers: AgentAskUserAnswers): UserAnswers {
  const expected = new Set(input.questions.map((question) => question.id))
  const seen = new Set<string>()
  const normalized = answers.answers.map((answer) => {
    if (!expected.has(answer.questionId) || seen.has(answer.questionId)) {
      throw new AgentRuntimeError('TOOL_INPUT_INVALID', { reason: 'ANSWER_QUESTION_MISMATCH' })
    }
    seen.add(answer.questionId)
    return { questionId: answer.questionId, value: answer.value, usedDefault: false }
  })
  if (seen.size !== expected.size) {
    throw new AgentRuntimeError('TOOL_INPUT_INVALID', { reason: 'ANSWER_INCOMPLETE' })
  }
  return { answers: normalized }
}

/** 每题都声明默认值时给出超时答案；缺一题就是无默认值，必须按超时失败处理。 */
function defaultAnswersOf(input: AskUserInput): UserAnswers | null {
  const everyDefaulted = input.questions.every((question) => typeof question.defaultValue === 'string')
  if (!everyDefaulted) return null
  return {
    answers: input.questions.map((question) => ({
      questionId: question.id,
      value: question.defaultValue ?? null,
      usedDefault: true
    }))
  }
}

/** 提问生命周期经门面提供的能力：状态推进、事件写入与循环调度都不属于本模块。 */
export interface InteractionHost {
  requireRun(runId: string): Promise<AgentRunRecord>
  transition(runId: string, next: AgentRunStatus): Promise<void>
  failRun(runId: string, errorCode: string): Promise<void>
  emitterFor(run: AgentRunRecord): Promise<ChunkEmitter>
  releaseIdleEmitter(runId: string): void
  scheduleLoop(run: AgentRunRecord): void
  interrupt(runId: string): Promise<void>
}

/** 提问等待点与终态等待点都收在实例状态里；关闭标记与租约归属同样由状态对象提供。 */
export interface InteractionDeps {
  state: HarnessState
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  ownerId: string
  eventBus?: AgentEventBus
  host: InteractionHost
}

/**
 * 运行中的输入通道按 run 驻留：宿主提供持久队列时读写持久行，
 * 否则退化为进程内队列，语义保持一致。
 */
export function inboxOf(deps: InteractionDeps, runId: string): RunInbox {
  const existing = deps.state.inboxes.get(runId)
  if (existing) return existing
  const enqueue = deps.runStore.enqueueRunInput
  const claim = deps.runStore.claimRunInputs
  const consume = deps.runStore.consumeRunInputs
  const count = deps.runStore.countQueuedRunInputs
  const inbox: RunInbox =
    enqueue && claim && consume && count
      ? {
          async pushSteer(text) {
            await enqueue.call(deps.runStore, {
              id: deps.ids.next('agentRunInput'),
              runId,
              kind: 'steer',
              text,
              createdAt: deps.clock.now()
            })
          },
          async pushInject(text) {
            await enqueue.call(deps.runStore, {
              id: deps.ids.next('agentRunInput'),
              runId,
              kind: 'inject',
              text,
              createdAt: deps.clock.now()
            })
          },
          async claim() {
            const records = await claim.call(deps.runStore, runId)
            return {
              steers: records.filter((record) => record.kind === 'steer').map((record) => record.text),
              injected: records.filter((record) => record.kind === 'inject').map((record) => record.text),
              inputIds: records.map((record) => record.id)
            }
          },
          consume: (inputIds) => consume.call(deps.runStore, runId, inputIds),
          size: () => count.call(deps.runStore, runId)
        }
      : createRunInbox()
  deps.state.inboxes.set(runId, inbox)
  return inbox
}

/** 终态或关闭时丢弃装填的提问：迟到超时与迟到的回答都不能再改写已收敛的 run。 */
export function clearPendingAsk(deps: InteractionDeps, runId: string): void {
  const pending = deps.state.pendingAsks.get(runId)
  if (!pending) return
  pending.settled = true
  if (pending.timer !== null) clearTimeout(pending.timer)
  deps.state.pendingAsks.delete(runId)
}

/** 原调用审计行按恢复出的 callId 落终态；行缺失时 durable 结果仍是权威记录。 */
async function markPendingInvocation(
  deps: InteractionDeps,
  pending: PendingAsk,
  status: 'succeeded' | 'failed',
  patch: { outputHash?: string; errorCode?: string }
): Promise<void> {
  if (pending.invocationId === null) return
  await deps.runStore.updateToolCallStatus(pending.invocationId, status, {
    ...patch,
    finishedAt: deps.clock.now()
  })
}

/**
 * 补齐悬空调用的尾部：completed 与 result 经当前链尾的 emitter 追加，
 * seq/hash 与后续回放共享同一条链，调度下一段循环时不需要重写已完成的步骤。
 */
async function appendAskTail(
  deps: InteractionDeps,
  runId: string,
  callId: string,
  result: unknown
): Promise<void> {
  const run = await deps.host.requireRun(runId)
  const emitter = await deps.host.emitterFor(run)
  await emitter.emit({ kind: 'tool.call.completed', callId })
  await emitter.emit({ kind: 'tool.result', callId, result })
  deps.host.releaseIdleEmitter(runId)
}

/**
 * 恢复等待：问题与超时重新计时，原始调用保持运行中，回答后由 answerUser 补齐结果。
 *
 * 预算仍从最近检查点恢复：检查点之前的步数、工具调用与用量原样保留，
 * 检查点之后发生的调用（包括这次被补齐的提问）不会被重新计数。
 * 这与“从检查点边界继续”的既有语义一致，宁可少算一次工具调用，也不重放已完成步骤。
 */
export async function rearmPendingAsk(deps: InteractionDeps, run: AgentRunRecord): Promise<void> {
  if (deps.state.pendingAsks.has(run.id)) return
  const pendingCall = pendingAskCallOf(await deps.runStore.readEvents(run.id, 0))
  if (!pendingCall) return
  let invocationId: string | null = null
  try {
    for (const record of await deps.runStore.listToolCalls(run.id)) {
      if (record.callId === pendingCall.callId && record.toolId === 'agent.ask_user') {
        invocationId = record.id
      }
    }
  } catch {
    // 审计行读取失败不阻止恢复：结果事件仍能补齐调用，行状态只是对账信息。
    invocationId = null
  }
  const deadline = deps.clock.now() + pendingCall.input.timeoutMs
  const pending: PendingAsk = {
    callId: pendingCall.callId,
    input: pendingCall.input,
    invocationId,
    deadline,
    timer: null,
    settled: false
  }
  deps.state.pendingAsks.set(run.id, pending)
  pending.timer = setTimeout(
    () => {
      if (pending.settled || deps.state.closing) return
      trackAsk(
        deps,
        expirePendingAsk(deps, run.id).catch((error: unknown) => {
          console.error('agent ask timeout failed', error)
        })
      )
    },
    Math.max(0, deadline - deps.clock.now())
  )
  unrefTimer(pending.timer)
}

/**
 * 恢复后的提问超时：有默认值时按默认值完成调用并继续循环；
 * 缺默认值时按既有超时语义留下失败结果与错误事件，run 直接失败。
 *
 * 关闭只允许在提交点之前撤回：领取等待点并产生第一条写入后，
 * completed 与 result 必须成对补齐，否则事件流会留下无法再触发的悬空调用。
 */
async function expirePendingAsk(deps: InteractionDeps, runId: string): Promise<void> {
  if (deps.state.closing) return
  const pending = deps.state.pendingAsks.get(runId)
  if (!pending || pending.settled) return
  const run = await deps.runStore.getRun(runId)
  if (deps.state.closing) return
  if (!run || run.status !== 'waiting_user') return
  // 状态读取期间回答可能已经领取并提交：复查后再摘除，避免追加第二对事件。
  if (pending.settled || deps.state.pendingAsks.get(runId) !== pending) return
  pending.settled = true
  deps.state.pendingAsks.delete(runId)
  if (pending.timer !== null) clearTimeout(pending.timer)
  const defaults = defaultAnswersOf(pending.input)
  if (defaults) {
    await markPendingInvocation(deps, pending, 'succeeded', { outputHash: hashCanonical(defaults) })
    await appendAskTail(deps, runId, pending.callId, { ok: true, output: defaults })
    await deps.host.transition(runId, 'running')
    const latest = await deps.runStore.getRun(runId)
    if (latest && latest.status === 'running') deps.host.scheduleLoop(latest)
    return
  }
  await markPendingInvocation(deps, pending, 'failed', { errorCode: 'AGENT_ASK_TIMED_OUT' })
  await appendAskTail(deps, runId, pending.callId, {
    ok: false,
    code: 'AGENT_ASK_TIMED_OUT',
    detail: null
  })
  const current = await deps.host.requireRun(runId)
  const emitter = await deps.host.emitterFor(current)
  await emitter.emit({ kind: 'error', code: 'AGENT_ASK_TIMED_OUT', retryable: false })
  deps.host.releaseIdleEmitter(runId)
  await deps.host.failRun(runId, 'AGENT_ASK_TIMED_OUT')
}

/** 关闭过程中的回答与超时提交统一登记：close 必须先等它们落定，再判断哪些循环可以保留。 */
function trackAsk(deps: InteractionDeps, task: Promise<unknown>): void {
  const settled = task.then(
    () => undefined,
    () => undefined
  )
  deps.state.askTasks.add(settled)
  void settled.then(() => {
    deps.state.askTasks.delete(settled)
  })
}

/** 恢复等待态：并发回答可能已把状态推进到 running，关闭后必须回到可重装的等待点。 */
async function restoreWaiting(deps: InteractionDeps, runId: string): Promise<void> {
  let current: AgentRunRecord | null = null
  try {
    current = await deps.runStore.getRun(runId)
  } catch {
    return
  }
  if (!current || current.status !== 'running') return
  try {
    await deps.host.transition(runId, 'waiting_user')
  } catch (error) {
    // 并发关闭或重复修复可能已先落库；重复等待态不是错误。
    if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
      throw error
    }
  }
}

/**
 * 关闭后的等待态修复只作用于本实例仍持有的 run：租约已转手时不能把
 * 新持有者的 running 强行改回 waiting_user。修复失败只记录，
 * 关闭本身必须完成，遗留状态交给重启后的 resume 与扫描收敛。
 */
export async function restoreRetainedAfterClose(deps: InteractionDeps, runId: string): Promise<void> {
  try {
    const current = await deps.runStore.getRun(runId)
    if (!current || current.status !== 'running') return
    if (current.leaseOwner !== deps.ownerId) return
    await deps.host.transition(runId, 'waiting_user')
  } catch (error) {
    console.error('agent suspension restore failed', error)
  }
}

/** 回答或超时结算后把仍处于等待态的 run 恢复到 running；其它状态保持不变。 */
async function returnToRunning(deps: InteractionDeps, runId: string): Promise<void> {
  const current = await deps.runStore.getRun(runId)
  if (current && current.status === 'waiting_user') await deps.host.transition(runId, 'running')
}

/**
 * 等待用户回答。回答路径由 answerUser 负责恢复 running；超时与中断在这里自行恢复，
 * 保证调用 loop 时 run 已回到可运行状态。等待点先于状态迁移登记，
 * 关闭时只要状态已是 waiting_user，就一定能观察到对应的挂起。
 */
export async function waitForUserAnswer(
  deps: InteractionDeps,
  run: AgentRunRecord,
  input: AskUserInput,
  signal: AbortSignal
): Promise<UserAnswers> {
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveAnswer: ((value: UserAnswers) => void) | null = null
  let rejectAnswer: ((error: Error) => void) | null = null
  const answer = new Promise<UserAnswers>((resolve, reject) => {
    resolveAnswer = resolve
    rejectAnswer = reject
  })
  void answer.catch(() => undefined)
  function detach(): void {
    if (timer !== undefined) clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    deps.state.userWaiters.delete(run.id)
    deps.state.userSuspensions.delete(run.id)
  }
  function finish(apply: () => void): boolean {
    if (settled) return false
    settled = true
    detach()
    apply()
    return true
  }
  function onAbort(): void {
    finish(() => rejectAnswer?.(new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: run.id })))
  }
  function suspend(): boolean {
    // 关闭不写取消结果：等待中的循环保留在 await 上，重启后由事件流重新装填。
    if (settled) return false
    settled = true
    detach()
    return true
  }
  deps.state.userWaiters.set(run.id, {
    input,
    resolve: (value) => finish(() => resolveAnswer?.(value))
  } satisfies UserWaiter)
  deps.state.userSuspensions.set(run.id, suspend)
  timer = setTimeout(() => {
    if (settled || deps.state.closing) return
    const defaults = defaultAnswersOf(input)
    if (!defaults) {
      finish(() => rejectAnswer?.(new AgentRuntimeError('AGENT_ASK_TIMED_OUT', { runId: run.id })))
      return
    }
    finish(() => resolveAnswer?.(defaults))
  }, input.timeoutMs)
  unrefTimer(timer)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    await deps.host.transition(run.id, 'waiting_user')
  } catch (error) {
    settled = true
    detach()
    throw error
  }
  let answers: UserAnswers
  try {
    answers = await answer
  } catch (error) {
    await returnToRunning(deps, run.id)
    throw error
  }
  await returnToRunning(deps, run.id)
  return answers
}

/** 运行中的输入通道：steer 与 inject 走同一个条目存储，由循环在步骤边界领取。 */
export async function deliver(
  deps: InteractionDeps,
  runId: string,
  kind: 'steer' | 'inject',
  text: string
): Promise<void> {
  const run = await deps.host.requireRun(runId)
  if (isTerminalRunStatus(run.status)) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
  }
  const inbox = inboxOf(deps, runId)
  if (kind === 'steer') await inbox.pushSteer(text)
  else await inbox.pushInject(text)
}

/** 关闭已经开始的统一拒绝：客户端在重启后重新提交，而不是接受一半写入的回答。 */
function refuseClosing(runId: string): AgentRuntimeError {
  return new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'SERVICE_CLOSING' })
}

export async function answerUser(
  deps: InteractionDeps,
  runId: string,
  answers: AgentAskUserAnswers
): Promise<void> {
  if (deps.state.closing) throw refuseClosing(runId)
  const task = performAnswerUser(deps, runId, answers)
  trackAsk(deps, task)
  await task
}

/**
 * 回答的提交分两段：提交点之前任何一次关闭检查失败都整体拒绝；
 * 领取等待点并产生第一条写入之后必须补齐成对事件，否则事件流无法再恢复该调用。
 */
async function performAnswerUser(
  deps: InteractionDeps,
  runId: string,
  answers: AgentAskUserAnswers
): Promise<void> {
  const run = await deps.host.requireRun(runId)
  if (isTerminalRunStatus(run.status)) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
  }
  if (deps.state.closing) throw refuseClosing(runId)
  const waiter = deps.state.userWaiters.get(runId)
  if (waiter) {
    const normalized = normalizedAnswers(waiter.input, answers)
    if (deps.state.closing) throw refuseClosing(runId)
    // 等待点先于状态迁移登记：读取时状态可能仍是 running，由等待方在返回时完成迁移。
    if (run.status === 'waiting_user') {
      try {
        await deps.host.transition(runId, 'running')
      } catch (error) {
        // 并发回答可能已经先完成迁移：本调用是输家，等待点由赢家结算。
        if (error instanceof AgentRuntimeError && error.code === 'AGENT_STATE_TRANSITION_INVALID') {
          throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
            runId,
            reason: 'NO_PENDING_QUESTION'
          })
        }
        throw error
      }
      if (deps.state.closing) {
        await restoreWaiting(deps, runId)
        throw refuseClosing(runId)
      }
    } else if (run.status !== 'running') {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
    }
    if (!waiter.resolve(normalized)) {
      // 等待点已由赢家或超时结算；状态归等待方与循环所有，这里不能回退。
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
    }
    return
  }
  // 重启后的回答不唤醒内存循环：先把悬空调用补齐为成功结果，再从下一段循环继续。
  const pending = deps.state.pendingAsks.get(runId)
  if (!pending) {
    if (deps.state.closing) throw refuseClosing(runId)
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
  }
  const normalized = normalizedAnswers(pending.input, answers)
  if (deps.state.closing) throw refuseClosing(runId)
  // 领取等待点前先确认 run 仍在等待提问：关闭或其它推进可能已越过回答窗口。
  const current = await deps.runStore.getRun(runId)
  if (deps.state.closing) throw refuseClosing(runId)
  if (!current || current.status !== 'waiting_user') {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
      runId,
      status: current?.status ?? 'missing'
    })
  }
  // 复查与摘除在同一同步段完成：并发超时已经结算时不能追加第二对事件。
  if (pending.settled || deps.state.pendingAsks.get(runId) !== pending) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
  }
  pending.settled = true
  if (pending.timer !== null) clearTimeout(pending.timer)
  deps.state.pendingAsks.delete(runId)
  await markPendingInvocation(deps, pending, 'succeeded', { outputHash: hashCanonical(normalized) })
  await appendAskTail(deps, runId, pending.callId, { ok: true, output: normalized })
  await deps.host.transition(runId, 'running')
  const latest = await deps.runStore.getRun(runId)
  if (latest && latest.status === 'running') deps.host.scheduleLoop(latest)
}

/**
 * 等待 run 进入终态：事件总线负责进程内唤醒，无总线时保留低频轮询；
 * 中止等待会先中断运行，避免调用方放弃后 run 继续消耗预算。
 */
export async function awaitTerminal(
  deps: InteractionDeps,
  runId: string,
  signal?: AbortSignal
): Promise<AgentRunRecord> {
  const initial = await deps.host.requireRun(runId)
  if (isTerminalRunStatus(initial.status)) return initial
  if (signal?.aborted) {
    await deps.host.interrupt(runId)
    throw new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId })
  }
  return new Promise<AgentRunRecord>((resolve, reject) => {
    let done = false
    const eventIterator = deps.eventBus ? deps.eventBus.subscribe(runId)[Symbol.asyncIterator]() : null
    function onTerminal(run: AgentRunRecord): void {
      finish(run)
    }
    function onAbort(): void {
      // 等待被中止时先停下运行，避免调用方已经放弃而 run 继续消耗模型预算。
      void deps.host
        .interrupt(runId)
        .catch(() => undefined)
        .finally(() => {
          fail(new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId }))
        })
    }
    function cleanup(): void {
      if (eventIterator) void eventIterator.return?.()
      signal?.removeEventListener('abort', onAbort)
      const waiters = deps.state.terminalWaiters.get(runId)
      waiters?.delete(onTerminal)
      if (waiters && waiters.size === 0) deps.state.terminalWaiters.delete(runId)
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
    const waiters = deps.state.terminalWaiters.get(runId) ?? new Set<(run: AgentRunRecord) => void>()
    deps.state.terminalWaiters.set(runId, waiters)
    waiters.add(onTerminal)
    signal?.addEventListener('abort', onAbort, { once: true })
    const inspect = async (): Promise<void> => {
      const run = await deps.runStore.getRun(runId)
      if (!run) {
        fail(new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId }))
        return
      }
      if (isTerminalRunStatus(run.status)) finish(run)
    }
    const consumeEvents = async (): Promise<void> => {
      // 没有事件总线时保留低频轮询：只靠启动时的一次 inspect 会让未终止的等待永久挂起。
      if (!eventIterator) {
        try {
          while (!done) {
            await pause(TERMINAL_POLL_MS)
            if (done) return
            await inspect()
          }
        } catch (error) {
          fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
        }
        return
      }
      try {
        while (!done) {
          const next = await eventIterator.next()
          if (next.done || done) break
          await inspect()
        }
        if (!done) await inspect()
      } catch (error) {
        fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
      }
    }
    void inspect().catch((error: unknown) => {
      fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
    })
    void consumeEvents()
  })
}
