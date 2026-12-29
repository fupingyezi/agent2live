import { AgentRuntimeError } from '../agent/errors'
import {
  type AgentChunkBody,
  type PipelineChildrenSummary,
  type PipelineStageCompletedChild
} from '../events/chunks'
import { type PersistedAgentEvent } from '../events/types'
import {
  type PipelineAgentDefinition,
  type PipelineAgentRequest,
  type PipelineChildResult,
  type PipelineContext
} from '../agent/definitions'
import type { ChunkEmitter } from '../events/emitter'
import { combineSignals } from './signals'
import type { PipelineChildRuntime } from './types'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'unknown_outcome'])

export interface StageJournalEntry {
  started: boolean
  completed: Extract<AgentChunkBody, { kind: 'pipeline.stage.completed' }> | null
}

interface StageRecord {
  kind: 'pipeline.stage.started' | 'pipeline.stage.completed'
  stageId: string
  payload: Record<string, unknown>
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOf(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function replayMismatch(
  reason: string,
  details: { stageId?: string | undefined; slotId?: string | undefined } = {}
): never {
  throw new AgentRuntimeError('AGENT_PIPELINE_REPLAY_MISMATCH', {
    reason,
    ...details
  })
}

function completedChildOf(value: unknown): PipelineStageCompletedChild | null {
  const record = recordOf(value)
  if (record === null) return null
  const slotId = stringOf(record, 'slotId')
  const childRunId = stringOf(record, 'childRunId')
  const definitionId = stringOf(record, 'definitionId')
  const definitionVersion = stringOf(record, 'definitionVersion')
  const status = stringOf(record, 'status')
  const resultHash = record['resultHash']
  const errorCode = record['errorCode']
  if (
    slotId === null ||
    childRunId === null ||
    definitionId === null ||
    definitionVersion === null ||
    status === null ||
    !TERMINAL_STATUSES.has(status) ||
    (resultHash !== null && typeof resultHash !== 'string') ||
    (errorCode !== null && typeof errorCode !== 'string')
  ) {
    return null
  }
  return {
    slotId,
    childRunId,
    definitionId,
    definitionVersion,
    status: status as PipelineStageCompletedChild['status'],
    resultHash,
    errorCode
  }
}

function stageRecordOf(event: PersistedAgentEvent): StageRecord | null {
  if (event.kind !== 'pipeline.stage.started' && event.kind !== 'pipeline.stage.completed') return null
  const payload = recordOf(event.payload)
  if (payload === null) replayMismatch('STAGE_EVENT_INVALID')
  const stageId = stringOf(payload, 'stageId')
  if (stageId === null || payload['kind'] !== event.kind) {
    replayMismatch('STAGE_EVENT_INVALID', { stageId: stageId ?? undefined })
  }
  return { kind: event.kind, stageId, payload }
}

function completedChildrenOf(
  payload: Record<string, unknown>,
  stageId: string
): PipelineStageCompletedChild[] {
  if (
    payload['status'] !== 'completed' &&
    payload['status'] !== 'failed' &&
    payload['status'] !== 'cancelled'
  ) {
    replayMismatch('STAGE_EVENT_INVALID', { stageId })
  }
  if (!Array.isArray(payload['children'])) replayMismatch('STAGE_EVENT_INVALID', { stageId })
  return payload['children'].map((child) => {
    const parsed = completedChildOf(child)
    if (parsed === null) replayMismatch('STAGE_EVENT_INVALID', { stageId })
    return parsed
  })
}

function childrenSummaryOf(children: readonly PipelineStageCompletedChild[]): PipelineChildrenSummary {
  const summary: PipelineChildrenSummary = { completed: 0, failed: 0, cancelled: 0, unknownOutcome: 0 }
  for (const child of children) {
    if (child.status === 'completed') summary.completed += 1
    else if (child.status === 'failed') summary.failed += 1
    else if (child.status === 'cancelled') summary.cancelled += 1
    else summary.unknownOutcome += 1
  }
  return summary
}

/** 阶段状态由子 run 终态推导：任何子 run 失败或结果未知都不能把阶段报成完成。 */
function stageStatusOf(
  children: readonly PipelineStageCompletedChild[]
): 'completed' | 'failed' | 'cancelled' {
  if (children.some((child) => child.status === 'failed' || child.status === 'unknown_outcome')) {
    return 'failed'
  }
  if (children.some((child) => child.status === 'cancelled')) return 'cancelled'
  return 'completed'
}

function sameSummary(left: PipelineChildrenSummary, right: PipelineChildrenSummary): boolean {
  return (
    left.completed === right.completed &&
    left.failed === right.failed &&
    left.cancelled === right.cancelled &&
    left.unknownOutcome === right.unknownOutcome
  )
}

function completedSummaryOf(
  payload: Record<string, unknown>,
  children: readonly PipelineStageCompletedChild[],
  stageId: string
): PipelineChildrenSummary {
  const derived = childrenSummaryOf(children)
  const raw = payload['childrenSummary']
  // 旧事件没有聚合字段时按 children 推导，与当前写入的显式摘要保持同一表示。
  if (raw === undefined) return derived
  const record = recordOf(raw)
  const count = (key: string): number | null => {
    const value = record?.[key]
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
  }
  const completed = count('completed')
  const failed = count('failed')
  const cancelled = count('cancelled')
  const unknownOutcome = count('unknownOutcome')
  if (completed === null || failed === null || cancelled === null || unknownOutcome === null) {
    replayMismatch('STAGE_EVENT_INVALID', { stageId })
  }
  const recorded = { completed, failed, cancelled, unknownOutcome }
  if (!sameSummary(recorded, derived)) replayMismatch('STAGE_EVENT_INVALID', { stageId })
  return recorded
}

function applyStageRecord(journal: Map<string, StageJournalEntry>, record: StageRecord): void {
  const entry = journal.get(record.stageId) ?? { started: false, completed: null }
  if (record.kind === 'pipeline.stage.started') {
    if (entry.started) replayMismatch('STAGE_STARTED_DUPLICATE', { stageId: record.stageId })
    entry.started = true
    journal.set(record.stageId, entry)
    return
  }
  if (entry.completed !== null) replayMismatch('STAGE_COMPLETED_DUPLICATE', { stageId: record.stageId })
  const children = completedChildrenOf(record.payload, record.stageId)
  entry.completed = {
    kind: 'pipeline.stage.completed',
    stageId: record.stageId,
    status: record.payload['status'] as 'completed' | 'failed' | 'cancelled',
    children,
    childrenSummary: completedSummaryOf(record.payload, children, record.stageId)
  }
  journal.set(record.stageId, entry)
}

/** 从父 run 的 durable 事件还原阶段日志；重复或损坏的日志说明记录不可继续信任。 */
export function readStageJournal(events: readonly PersistedAgentEvent[]): Map<string, StageJournalEntry> {
  const journal = new Map<string, StageJournalEntry>()
  for (const event of events) {
    const record = stageRecordOf(event)
    if (record !== null) applyStageRecord(journal, record)
  }
  return journal
}

/** 已写入父事件链的子任务结算；恢复重放时据此跳过重复消息。 */
export function readSettledChildRunIds(events: readonly PersistedAgentEvent[]): Set<string> {
  const settled = new Set<string>()
  for (const event of events) {
    if (event.kind !== 'child.settled') continue
    const payload = recordOf(event.payload)
    const childRunId = payload === null ? null : stringOf(payload, 'childRunId')
    if (childRunId !== null) settled.add(childRunId)
  }
  return settled
}

function sameChildren(
  left: readonly PipelineStageCompletedChild[],
  right: readonly PipelineStageCompletedChild[]
): boolean {
  if (left.length !== right.length) return false
  return left.every((child, index) => {
    const other = right[index]
    return (
      other !== undefined &&
      child.slotId === other.slotId &&
      child.childRunId === other.childRunId &&
      child.definitionId === other.definitionId &&
      child.definitionVersion === other.definitionVersion &&
      child.status === other.status &&
      child.resultHash === other.resultHash &&
      child.errorCode === other.errorCode
    )
  })
}

function validRequest(request: PipelineAgentRequest): boolean {
  return (
    request !== null &&
    typeof request === 'object' &&
    typeof request.definitionId === 'string' &&
    request.definitionId.length > 0 &&
    typeof request.definitionVersion === 'string' &&
    request.definitionVersion.length > 0 &&
    typeof request.task === 'string' &&
    request.task.length > 0 &&
    request.context !== null &&
    typeof request.context === 'object' &&
    !Array.isArray(request.context)
  )
}

function cancelledError(): AgentRuntimeError {
  return new AgentRuntimeError('AGENT_RUN_CANCELLED')
}

/** 子任务结算的一行摘要与可见文本：写入时固化，读侧不再推断。 */
const SETTLED_TEXT_LIMIT = 2_000

function settledSummaryOf(result: PipelineChildResult): string {
  const parts = [`slot=${result.slotId}`, `status=${result.status}`]
  if (result.errorCode !== null) parts.push(`error=${result.errorCode}`)
  if (result.result !== null) parts.push(`resultHash=${result.result.resultHash}`)
  return parts.join(' ')
}

function settledTextOf(result: PipelineChildResult): string {
  const header = `子任务 ${result.slotId}：${result.status}`
  if (result.errorCode !== null) return `${header}（${result.errorCode}）`.slice(0, SETTLED_TEXT_LIMIT)
  if (result.result === null) return header.slice(0, SETTLED_TEXT_LIMIT)
  let payload: string
  try {
    payload = JSON.stringify(result.result.payload)
  } catch {
    payload = null as unknown as string
  }
  if (typeof payload !== 'string' || payload.length === 0) {
    return `${header}`.slice(0, SETTLED_TEXT_LIMIT)
  }
  return `${header} ${payload}`.slice(0, SETTLED_TEXT_LIMIT)
}

interface InternalStageState {
  stageId: string
  controller: AbortController
  signal: AbortSignal
  disposeSignal: () => void
  children: Map<string, PipelineStageCompletedChild>
  order: string[]
  pending: Set<Promise<unknown>>
  launched: Set<string>
  /** 从 journal 恢复的已完成 stage：重放子结果时不重复写会话消息。 */
  replay: boolean
}

export interface PipelineContextRuntimeInput {
  runId: string
  snapshot: unknown
  input: Record<string, unknown>
  signal: AbortSignal
  emitter: ChunkEmitter
  definition: PipelineAgentDefinition
  journal: ReadonlyMap<string, StageJournalEntry>
  /** 已写入父事件链的子任务结算，用于恢复时去重。 */
  settledChildRunIds?: ReadonlySet<string>
  childRuntime: PipelineChildRuntime
  host?: Readonly<Record<string, unknown>>
}

export interface PipelineContextRuntime {
  context: PipelineContext
  degradedBy: () => readonly string[]
}

function summariesOf(stageState: InternalStageState): PipelineStageCompletedChild[] {
  return stageState.order.flatMap((slotId) => {
    const summary = stageState.children.get(slotId)
    return summary === undefined ? [] : [summary]
  })
}

async function cancelStageWork(
  childRuntime: PipelineChildRuntime,
  stageState: InternalStageState
): Promise<void> {
  stageState.controller.abort()
  try {
    await childRuntime.cancelChildren([...stageState.launched])
  } catch {
    // 原始阶段错误优先；残留子 run 的取消由父 run 取消路径兜底。
  }
  await Promise.allSettled([...stageState.pending])
}

function recordChildOutcome(
  stageState: InternalStageState,
  slotId: string,
  result: PipelineChildResult
): void {
  if (stageState.children.has(slotId)) return
  stageState.order.push(slotId)
  stageState.children.set(slotId, {
    slotId,
    childRunId: result.childRunId,
    definitionId: result.definitionId,
    definitionVersion: result.definitionVersion,
    status: result.status,
    resultHash: result.result?.resultHash ?? null,
    errorCode: result.errorCode
  })
}

type StageAttempt<T> = { ok: true; result: T } | { ok: false; failure: unknown }

class PipelineExecutionContext implements PipelineContext {
  readonly runId: string
  readonly snapshot: unknown
  readonly input: Record<string, unknown>
  readonly signal: AbortSignal
  readonly host?: Readonly<Record<string, unknown>>
  private readonly emitter: ChunkEmitter
  private readonly definition: PipelineAgentDefinition
  private readonly journal: ReadonlyMap<string, StageJournalEntry>
  private readonly settledChildRunIds: Set<string>
  private readonly childRuntime: PipelineChildRuntime
  private readonly degradedIds: string[] = []
  private readonly degradedIdSet = new Set<string>()
  private readonly usedSlots = new Set<string>()
  private readonly calledStages = new Set<string>()
  private currentStage: InternalStageState | null = null

  constructor(contextInput: PipelineContextRuntimeInput) {
    this.runId = contextInput.runId
    this.snapshot = contextInput.snapshot
    this.input = contextInput.input
    this.signal = contextInput.signal
    if (contextInput.host !== undefined) this.host = contextInput.host
    this.emitter = contextInput.emitter
    this.definition = contextInput.definition
    this.journal = contextInput.journal
    this.settledChildRunIds = new Set(contextInput.settledChildRunIds ?? [])
    this.childRuntime = contextInput.childRuntime
  }

  get degradedBy(): readonly string[] {
    return [...this.degradedIds]
  }

  degradedSnapshot(): readonly string[] {
    return [...this.degradedIds]
  }

  async stage<T>(stageId: string, execute: () => Promise<T>): Promise<T> {
    const entry = this.prepareStage(stageId, execute)
    const controller = new AbortController()
    const combined = combineSignals([this.signal, controller.signal])
    const stageState: InternalStageState = {
      stageId,
      controller,
      signal: combined.signal,
      disposeSignal: combined.dispose,
      children: new Map(),
      order: [],
      pending: new Set(),
      launched: new Set(),
      replay: entry.completed !== null
    }
    this.currentStage = stageState
    const attempt = await this.executeStage(stageState, entry, execute)
    if (attempt.ok) return this.succeedStage(stageState, entry, attempt.result)
    return this.failStage(stageState, entry, attempt.failure)
  }

  async runAgent<T = unknown>(
    slotId: string,
    request: PipelineAgentRequest
  ): Promise<PipelineChildResult<T>> {
    const stageState = this.currentStage
    this.assertSlotCall(stageState, slotId, request)
    const activeStage = stageState as InternalStageState
    this.usedSlots.add(slotId)
    if (activeStage.signal.aborted) throw cancelledError()
    const operation = this.launchChild<T>(activeStage, slotId, request)
    activeStage.pending.add(operation)
    void operation.then(
      () => activeStage.pending.delete(operation),
      () => activeStage.pending.delete(operation)
    )
    return operation
  }

  private prepareStage(stageId: string, execute: unknown): StageJournalEntry {
    if (typeof stageId !== 'string' || stageId.trim().length === 0) {
      throw new AgentRuntimeError('AGENT_PIPELINE_STAGE_CONFLICT', { reason: 'STAGE_ID_REQUIRED' })
    }
    if (this.currentStage !== null) {
      throw new AgentRuntimeError('AGENT_PIPELINE_STAGE_CONFLICT', {
        stageId,
        reason: 'NESTED_STAGE'
      })
    }
    if (this.calledStages.has(stageId)) {
      throw new AgentRuntimeError('AGENT_PIPELINE_STAGE_CONFLICT', {
        stageId,
        reason: 'STAGE_DUPLICATE'
      })
    }
    if (typeof execute !== 'function') {
      throw new AgentRuntimeError('AGENT_PIPELINE_STAGE_CONFLICT', {
        stageId,
        reason: 'STAGE_EXECUTE_REQUIRED'
      })
    }
    if (this.signal.aborted) throw cancelledError()
    this.calledStages.add(stageId)
    return this.journal.get(stageId) ?? { started: false, completed: null }
  }

  private async executeStage<T>(
    stageState: InternalStageState,
    entry: StageJournalEntry,
    execute: () => Promise<T>
  ): Promise<StageAttempt<T>> {
    let result: T | undefined
    let failure: unknown = null
    try {
      if (!entry.started)
        await this.emitter.emit({ kind: 'pipeline.stage.started', stageId: stageState.stageId })
      if (this.signal.aborted) throw cancelledError()
      result = await execute()
      if (this.signal.aborted) throw cancelledError()
    } catch (error) {
      failure = error
    } finally {
      this.currentStage = null
    }
    return failure === null ? { ok: true, result: result as T } : { ok: false, failure }
  }

  private async succeedStage<T>(
    stageState: InternalStageState,
    entry: StageJournalEntry,
    result: T
  ): Promise<T> {
    const children = summariesOf(stageState)
    const childrenSummary = childrenSummaryOf(children)
    const status = stageStatusOf(children)
    if (entry.completed !== null) {
      if (
        entry.completed.status !== status ||
        !sameChildren(entry.completed.children, children) ||
        !sameSummary(entry.completed.childrenSummary, childrenSummary)
      ) {
        stageState.disposeSignal()
        replayMismatch('STAGE_RESULT_MISMATCH', { stageId: stageState.stageId })
      }
      stageState.disposeSignal()
      return result
    }
    await this.emitter.emit({
      kind: 'pipeline.stage.completed',
      stageId: stageState.stageId,
      status,
      children,
      childrenSummary
    })
    stageState.disposeSignal()
    return result
  }

  private async failStage(
    stageState: InternalStageState,
    entry: StageJournalEntry,
    failure: unknown
  ): Promise<never> {
    await cancelStageWork(this.childRuntime, stageState)
    if (entry.completed !== null) {
      stageState.disposeSignal()
      if (this.signal.aborted) throw failure
      replayMismatch('STAGE_RESULT_MISMATCH', { stageId: stageState.stageId })
    }
    const status = this.signal.aborted ? 'cancelled' : 'failed'
    const children = summariesOf(stageState)
    try {
      await this.emitter.emit({
        kind: 'pipeline.stage.completed',
        stageId: stageState.stageId,
        status,
        children,
        childrenSummary: childrenSummaryOf(children)
      })
    } catch {
      // 阶段失败事件写入失败不覆盖原始错误，run 仍按原始失败收敛。
    }
    stageState.disposeSignal()
    throw failure
  }

  private assertSlotCall(
    stageState: InternalStageState | null,
    slotId: string,
    request: PipelineAgentRequest
  ): void {
    if (stageState === null) throw new AgentRuntimeError('AGENT_PIPELINE_STAGE_REQUIRED')
    if (typeof slotId !== 'string' || slotId.trim().length === 0) {
      throw new AgentRuntimeError('AGENT_PIPELINE_SLOT_CONFLICT', { slotId: 'empty' })
    }
    if (this.usedSlots.has(slotId)) {
      throw new AgentRuntimeError('AGENT_PIPELINE_SLOT_CONFLICT', { slotId })
    }
    if (!validRequest(request)) {
      throw new AgentRuntimeError('AGENT_PIPELINE_FAILED', {
        stageId: stageState.stageId,
        slotId,
        reason: 'INVALID_CHILD_REQUEST'
      })
    }
    const allowed = this.definition.allowedChildren.some(
      (ref) =>
        ref.definitionId === request.definitionId && ref.definitionVersion === request.definitionVersion
    )
    if (!allowed) {
      throw new AgentRuntimeError('AGENT_PIPELINE_CHILD_NOT_ALLOWED', {
        parentDefinitionId: this.definition.id,
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion
      })
    }
  }

  private async launchChild<T>(
    stageState: InternalStageState,
    slotId: string,
    request: PipelineAgentRequest
  ): Promise<PipelineChildResult<T>> {
    const result = await this.childRuntime.runChild(
      {
        parentRunId: this.runId,
        slotId,
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion,
        task: request.task,
        context: request.context,
        label: request.label ?? request.task.slice(0, 80),
        delivery: request.delivery ?? 'parent'
      },
      stageState.signal,
      (childRunId) => stageState.launched.add(childRunId)
    )
    if (result.status === 'completed' && result.result === null) {
      throw new AgentRuntimeError('AGENT_PIPELINE_FAILED', {
        stageId: stageState.stageId,
        slotId,
        childRunId: result.childRunId,
        errorCode: 'AGENT_PIPELINE_OUTPUT_INVALID',
        reason: 'CHILD_RESULT_MISSING'
      })
    }
    recordChildOutcome(stageState, slotId, result)
    if (result.status !== 'completed' && !this.degradedIdSet.has(result.childRunId)) {
      this.degradedIdSet.add(result.childRunId)
      this.degradedIds.push(result.childRunId)
    }
    // parent 投递：子任务结算作为一条会话可见消息写入父事件链，写入时固化文本与归属；
    // caller 投递：只返回结果给 pipeline function，不注入父会话。
    if (
      !stageState.replay &&
      !this.settledChildRunIds.has(result.childRunId) &&
      (request.delivery ?? 'parent') === 'parent'
    ) {
      const summary = settledSummaryOf(result)
      await this.emitter.emit(
        {
          kind: 'child.settled',
          slotId,
          childRunId: result.childRunId,
          status: result.status,
          text: settledTextOf(result),
          resultHash: result.result?.resultHash ?? null,
          errorCode: result.errorCode
        },
        {
          surfaceOp: 'append',
          source: {
            kind: 'subagent-settled',
            form: 'notice',
            summary,
            senderSessionId: result.sessionId ?? result.childRunId,
            status: result.status,
            resultHash: result.result?.resultHash ?? null,
            errorCode: result.errorCode
          }
        }
      )
      this.settledChildRunIds.add(result.childRunId)
    }
    return result as PipelineChildResult<T>
  }
}

/** 构造单次 pipeline 执行的上下文；阶段与槽位状态只存在于当前调用栈和事件日志中。 */
export function createPipelineContext(input: PipelineContextRuntimeInput): PipelineContextRuntime {
  const runtime = new PipelineExecutionContext(input)
  return {
    context: runtime,
    degradedBy: () => runtime.degradedSnapshot()
  }
}
