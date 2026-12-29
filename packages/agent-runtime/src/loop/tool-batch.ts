import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentMessage, type ProviderToolCall } from './messages'
import { type ContextSection } from '../context/types'
import { type PolicyContext, type PolicyDecision, type ScopeBinding } from '../policy/types'
import { type PermissionDecision } from '@agent2live/contracts'
import {
  createAgentOperation,
  updateAgentOperation,
  type AgentOperation,
  type AgentOperationPatch
} from '../operations/model'
import type { ApprovalResult } from '../interaction/approval'
import { genericToolView, safeToolView } from '../operations/presentation'
import { createOperationProgressReporter } from '../operations/progress'
import { applyCompaction, compactedToolResultText } from '../persistence/compaction'
import {
  AGENT_TOOL_OUTPUT_LIMIT,
  AGENT_TOOL_RESULT_MESSAGE_LIMIT,
  toolSpecOf,
  type ToolMediaOutput
} from '../tools/definition'
import { normalizeAdditionalContexts } from '../tools/errors'
import type { ExecuteOutcome, PreparedToolCall } from '../tools/registry'
import { cancelled, messageBudgetOf, type AgentState, type LoopOutcome } from './types'

/** 单批并发的 safe 工具上限：限制同时打开的副作用窗口与首帧事件延迟。 */
export const MAX_PARALLEL_SAFE_TOOLS = 4

/** 一步工具最多带回几张图：一次前后对比加一张局部裁剪即可覆盖自检需要。 */
export const RUNTIME_MEDIA_MAX_PER_STEP = 4

/** 图片只保留最近几步：更早的图对当前判断没有增量，还会挤占上下文预算。 */
export const RUNTIME_MEDIA_MAX_STEPS = 2

/**
 * 运行中产出的图按步累积：每步截断到上限，整体只留最近几步，读取时按 assetId 去重。
 * 去重保留最新的那条，避免同一张图重复出现让模型误判成新版本。
 */
export interface RuntimeMediaTracker {
  push(items: readonly ToolMediaOutput[]): void
  latest(): ToolMediaOutput[]
}

export function createRuntimeMediaTracker(
  maxPerStep = RUNTIME_MEDIA_MAX_PER_STEP,
  maxSteps = RUNTIME_MEDIA_MAX_STEPS
): RuntimeMediaTracker {
  const steps: ToolMediaOutput[][] = []
  return {
    push(items) {
      if (items.length === 0) return
      steps.push(items.slice(0, maxPerStep))
      while (steps.length > maxSteps) steps.shift()
    },
    latest() {
      const seen = new Map<string, ToolMediaOutput>()
      for (const step of steps) {
        for (const item of step) seen.set(item.assetId, item)
      }
      return [...seen.values()]
    }
  }
}

const TOOL_RESULT_READ_TOOL_NAME = 'agent.tool_result.read'

/** 按 75/25 比例切出头尾窗口，头尾不重叠且保持字符边界。 */
function splitTruncationWindow(points: readonly string[], count: number): { head: string; tail: string } {
  const headCount = Math.min(points.length, Math.floor((count * 3) / 4))
  const tailCount = Math.min(points.length - headCount, count - headCount)
  return {
    head: points.slice(0, headCount).join(''),
    tail: tailCount > 0 ? points.slice(points.length - tailCount).join('') : ''
  }
}

function truncationPlaceholder(full: string, callId: string, limit: number): string {
  const bytes = Buffer.byteLength(full, 'utf8')
  const points = Array.from(full)
  const build = (count: number): string => {
    const { head, tail } = splitTruncationWindow(points, count)
    return JSON.stringify({
      truncated: true,
      callId,
      readWith: TOOL_RESULT_READ_TOOL_NAME,
      bytes,
      head,
      tail
    })
  }
  // JSON 转义会放大窗口字节，按码点二分找到信封不超过上限的最长窗口。
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(build(middle), 'utf8') <= limit) low = middle
    else high = middle - 1
  }
  return build(low)
}

/**
 * 模型可见的工具结果受全局可见字节上限约束；持久 tool.result 仍是完整结果，
 * 超限时返回头尾窗口的结构化 JSON 占位，模型可按需读回全文。
 */
function toolResultMessage(call: ProviderToolCall, result: unknown): AgentMessage {
  const full = JSON.stringify(result)
  if (
    call.name === TOOL_RESULT_READ_TOOL_NAME ||
    Buffer.byteLength(full, 'utf8') <= AGENT_TOOL_OUTPUT_LIMIT
  ) {
    return { role: 'tool', toolCallId: call.id, text: full }
  }
  return {
    role: 'tool',
    toolCallId: call.id,
    text: truncationPlaceholder(full, call.id, AGENT_TOOL_OUTPUT_LIMIT)
  }
}

/**
 * tool.result 的持久 seq 是压缩事件定位结果的唯一依据：发射完成后立即记录，
 * 只有本 run 记录过的调用才可能被折叠。
 */
async function emitToolResult(
  input: AgentState,
  call: ProviderToolCall,
  result: unknown,
  toolResultSeqs?: Map<string, number>
): Promise<void> {
  await input.emitter.emit({ kind: 'tool.result', callId: call.id, result })
  toolResultSeqs?.set(call.id, input.emitter.state().lastSeq)
  input.onToolResult?.(call, result)
}

type ToolDenial = { ok: false; code: string; detail: string | null }

type InvocationAuthorization =
  | { kind: 'ready'; recordId: string }
  | { kind: 'denied'; result: ToolDenial }
  | { kind: 'cancelled'; result: ToolDenial }

function denial(code: string): ToolDenial {
  return { ok: false, code, detail: null }
}

/**
 * 审批拒绝与超时都落在同一终态：工具不执行，结果作为可继续的模型输入返回。
 * 结果事件由记录阶段按原调用顺序补发，拒绝本身只推进审计终态。
 */
async function denyAfterApproval(
  input: AgentState,
  recordId: string,
  code = 'TOOL_APPROVAL_DENIED'
): Promise<InvocationAuthorization> {
  const result = denial(code)
  await input.invocations.mark(recordId, 'denied', {
    errorCode: result.code,
    finishedAt: input.clock.now()
  })
  return { kind: 'denied', result }
}

/**
 * 审批返回时 run 已经中断：中断不再驱动执行，调用按取消收敛并留下可对账的终态。
 * 返回 cancelled 让宿主把 run 收敛为取消，而不是把中断误报成工具失败。
 */
async function cancelAfterApproval(input: AgentState, recordId: string): Promise<InvocationAuthorization> {
  const result = denial('AGENT_RUN_CANCELLED')
  await input.invocations.mark(recordId, 'denied', {
    errorCode: result.code,
    finishedAt: input.clock.now()
  })
  return { kind: 'cancelled', result }
}

/**
 * 绑定只能由宿主解析：解析抛错按 null 交给策略统一拒绝，
 * 循环里不维护第二套越权判断，工具实现也无法用口头声明影响结果。
 */
async function resolveBindingOf(input: AgentState, prepared: PreparedToolCall): Promise<ScopeBinding | null> {
  if (!prepared.scope) return null
  try {
    return await prepared.scope.resolveBinding(prepared.parsedInput, {
      run: { id: input.runId, scope: input.scope }
    })
  } catch {
    return null
  }
}

function policyToolOf(prepared: PreparedToolCall): PolicyContext['tool'] {
  return {
    id: prepared.toolId,
    sideEffect: prepared.sideEffect,
    approval: prepared.approval,
    ...(prepared.requiresApproval ? { requiresApproval: true } : {}),
    ...(prepared.scope ? { scope: prepared.scope } : {})
  }
}

/** 工具声明多个权限能力时取最严格结果；策略在每次判定时现读，不随 run 冻结。 */
function permissionOf(input: AgentState, prepared: PreparedToolCall): PolicyContext['permission'] {
  const resolver = input.permissionResolver
  const capabilities = prepared.capabilities ?? []
  if (resolver === undefined || capabilities.length === 0) return undefined
  const rank: Record<PermissionDecision, number> = { allow: 1, ask: 2, deny: 3 }
  let decision: PermissionDecision = 'allow'
  for (const capability of capabilities) {
    const current = resolver(capability)
    if (rank[current] > rank[decision]) decision = current
  }
  return { capabilities, decision }
}

/** 审批等待可能跨越宿主状态变化：执行前重解析绑定并重跑同一策略，绑定不离开判定边界。 */
async function evaluatePolicy(input: AgentState, prepared: PreparedToolCall): Promise<PolicyDecision> {
  const binding = await resolveBindingOf(input, prepared)
  const permission = permissionOf(input, prepared)
  return input.policy.decide({
    run: { id: input.runId, scope: input.scope, baseHashes: input.baseHashes },
    tool: policyToolOf(prepared),
    binding,
    ...(permission === undefined ? {} : { permission }),
    definition: input.definition
  })
}

/** 工具调用策略完全交给策略引擎；预算提醒只注入上下文，不改变工具可见性。 */
async function decideInvocationPolicy(
  input: AgentState,
  prepared: PreparedToolCall
): Promise<PolicyDecision> {
  return evaluatePolicy(input, prepared)
}

/** 审批等待失败时收回挂起的调用：取消补记 denied 终态，其它异常原样上抛。 */
async function requestApproval(
  input: AgentState,
  call: ProviderToolCall,
  prepared: PreparedToolCall,
  recordId: string
): Promise<
  { kind: 'approval'; approval: ApprovalResult } | { kind: 'result'; authorization: InvocationAuthorization }
> {
  try {
    const spec = input.registry.resolve(prepared.toolId)
    const reviewKind = spec?.approvalReview
    const preview = reviewKind ? spec?.approvalPreview?.(prepared.parsedInput, input.runId) : undefined
    const approval = await input.approvalGate!.request({
      ...(preview ? { preview } : {}),
      ...(reviewKind ? { reviewKind } : {}),
      runId: input.runId,
      toolCallRecordId: recordId,
      toolId: prepared.toolId,
      toolCallId: call.id,
      inputHash: prepared.inputHash,
      signal: input.signal
    })
    return { kind: 'approval', approval }
  } catch (error) {
    const cancelledNow = cancelled(input.signal)
    let code = 'SYS_INTERNAL'
    if (cancelledNow) code = 'AGENT_RUN_CANCELLED'
    else if (error instanceof AgentRuntimeError) code = error.code
    await input.invocations.mark(recordId, 'denied', {
      errorCode: code,
      finishedAt: input.clock.now()
    })
    if (cancelledNow) return { kind: 'result', authorization: { kind: 'cancelled', result: denial(code) } }
    throw error
  }
}

/** 批准后重跑同一策略引擎；只有 deny 才会改变决定，allow 继续执行。 */
async function recheckAfterApproval(
  input: AgentState,
  call: ProviderToolCall,
  prepared: PreparedToolCall,
  recordId: string
): Promise<InvocationAuthorization | null> {
  const fresh = await evaluatePolicy(input, prepared)
  if (fresh.outcome !== 'deny') return null
  await input.emitter.emit({
    kind: 'tool.call.decided',
    callId: call.id,
    outcome: fresh.outcome,
    rule: fresh.rule
  })
  const result = denial(fresh.code)
  await input.invocations.mark(recordId, 'denied', {
    errorCode: result.code,
    finishedAt: input.clock.now()
  })
  return { kind: 'denied', result }
}

/**
 * 策略是执行前的唯一放行点：拒绝不创建生命周期，只落一行终态审计；
 * 放行或待审才 begin，审批通过后重验作用域、基底与权限。
 * 返回 ready 表示授权完成，started 由实际的批次启动点推进。
 */
async function authorizeInvocation(
  input: AgentState,
  call: ProviderToolCall,
  prepared: PreparedToolCall,
  onWaiting: () => Promise<void>
): Promise<InvocationAuthorization> {
  const decision = await decideInvocationPolicy(input, prepared)
  await input.emitter.emit({
    kind: 'tool.call.decided',
    callId: call.id,
    outcome: decision.outcome,
    rule: decision.rule
  })
  if (decision.outcome === 'deny') {
    await input.invocations.recordDenied(prepared, {
      callId: call.id,
      rule: decision.rule,
      errorCode: decision.code
    })
    return { kind: 'denied', result: denial(decision.code) }
  }
  const recordId = await input.invocations.begin({
    runId: input.runId,
    toolId: prepared.toolId,
    toolVersion: prepared.toolVersion,
    callId: call.id,
    inputHash: prepared.inputHash,
    policyRule: decision.rule,
    startedAt: input.clock.now()
  })
  if (decision.outcome === 'require_approval') {
    if (!input.approvalGate) return denyAfterApproval(input, recordId)
    await input.invocations.mark(recordId, 'pending_approval')
    await onWaiting()
    const requested = await requestApproval(input, call, prepared, recordId)
    if (requested.kind === 'result') return requested.authorization
    if (requested.approval.decision === 'denied') return denyAfterApproval(input, recordId)
    // 批准只覆盖挂起本身：中断在批准之后到达时不能继续执行副作用。
    if (cancelled(input.signal)) return cancelAfterApproval(input, recordId)
    // 审批等待期间宿主可能已把资源移出 scope、改写基底或调整权限；批准不能覆盖重验出的 deny。
    const denied = await recheckAfterApproval(input, call, prepared, recordId)
    if (denied !== null) return denied
  }
  // 启动前的最后一道检查：中断已在批准之后到达时，不把调用推进到执行。
  if (cancelled(input.signal)) return cancelAfterApproval(input, recordId)
  return { kind: 'ready', recordId }
}

/** 执行结果只推进一次终态；outputHash、错误码与审计诊断按成功与否分别写入。 */
async function finishInvocation(input: AgentState, recordId: string, outcome: ExecuteOutcome): Promise<void> {
  await input.invocations.mark(
    recordId,
    outcome.ok ? 'succeeded' : 'failed',
    outcome.ok
      ? { outputHash: outcome.outputHash, finishedAt: input.clock.now() }
      : {
          errorCode: outcome.code,
          ...(outcome.diagnostics === undefined ? {} : { diagnostics: outcome.diagnostics }),
          finishedAt: input.clock.now()
        }
  )
}

/** 转向优先于补充上下文：同时存在时，用户的最新指示决定本轮消息来源。 */
export function messageSource(input: {
  steers: readonly string[]
  injected: readonly string[]
}): 'input' | 'steer' | 'inject' {
  if (input.steers.length > 0) return 'steer'
  if (input.injected.length > 0) return 'inject'
  return 'input'
}

function resolveVersion(input: AgentState, toolId: string): string {
  return input.registry.resolve(toolId)?.version ?? '1.0.0'
}

/** 未注册或未声明并发类别的工具按 exclusive 处理：无法证明可并行时不并行。 */
function concurrencyOf(input: AgentState, call: ProviderToolCall): 'safe' | 'exclusive' {
  return input.registry.resolve(call.name)?.concurrency ?? 'exclusive'
}

/** 连续 safe 调用合成一批；exclusive 调用单独成批，充当前后批次之间的屏障。 */
function toolGroupAt(
  input: AgentState,
  calls: readonly ProviderToolCall[],
  start: number
): readonly ProviderToolCall[] {
  const first = calls[start]
  if (!first) return []
  if (concurrencyOf(input, first) === 'exclusive') return [first]
  const batch: ProviderToolCall[] = []
  let index = start
  while (index < calls.length && batch.length < MAX_PARALLEL_SAFE_TOOLS) {
    const call = calls[index]
    if (!call || concurrencyOf(input, call) === 'exclusive') break
    batch.push(call)
    index += 1
  }
  return batch
}

/** 已授权、尚未推进到执行的调用；outcome 在批执行结束后回填，记录阶段只读取它。 */
interface ExecutableSlot {
  readonly kind: 'executable'
  readonly call: ProviderToolCall
  readonly prepared: PreparedToolCall
  readonly recordId: string
  readonly remainingContextTokens: number
  readonly initialView: Pick<AgentOperation, 'kind' | 'title' | 'subtitle' | 'content'>
  operation: AgentOperation
  outcome: ExecuteOutcome | null
}

/** 无需执行的终态结果：参数校验失败、策略拒绝或取消。 */
interface ResultSlot {
  readonly kind: 'result'
  readonly call: ProviderToolCall
  readonly result: ToolDenial
  readonly validatedInput?: unknown
  operation: AgentOperation
}

type ToolSlot = ExecutableSlot | ResultSlot

type ToolAttempt =
  | { kind: 'ready'; slot: ExecutableSlot }
  | { kind: 'denied'; slot: ResultSlot }
  | { kind: 'prepare_failed'; slot: ResultSlot }
  | { kind: 'cancelled'; slot: ResultSlot }

/** 推理阶段先以 pending 状态生成 operation 展示快照，事件与 UI 共用同一份结构。 */
function operationForCall(
  input: AgentState,
  call: ProviderToolCall,
  stepIndex: number,
  prepared: PreparedToolCall | undefined
): AgentOperation {
  const spec = input.registry.resolve(call.name)
  const presentation =
    (prepared && spec?.ui ? safeToolView(() => spec.ui.pending(prepared.parsedInput)) : undefined) ??
    genericToolView(spec?.id)
  return createAgentOperation({
    id: call.id,
    runId: input.runId,
    turnIndex: 0,
    stepIndex,
    parentOperationId: null,
    kind: presentation.kind,
    status: 'pending',
    title: presentation.title,
    subtitle: presentation.subtitle,
    content: presentation.content,
    locations: [],
    startedAt: input.clock.now(),
    endedAt: null,
    errorCode: null
  })
}

function failureView(input: AgentState, call: ProviderToolCall, code: string, validatedInput: unknown) {
  const spec = input.registry.resolve(call.name)
  const render = spec?.ui?.failure
  if (!render) return undefined
  return safeToolView(() => render(validatedInput, { code }))
}

/** operation 状态变更与事件成对提交，每次 upsert 后返回新快照供槽位继续更新。 */
async function changeOperation(
  input: AgentState,
  operation: AgentOperation,
  patch: AgentOperationPatch,
  event: 'updated' | 'finished' = 'updated'
): Promise<AgentOperation> {
  const next = updateAgentOperation(operation, patch)
  if (event === 'finished') {
    await input.emitter.emit({ kind: 'operation.finished', operation: next })
  } else {
    await input.emitter.emit({ kind: 'operation.updated', operation: next })
  }
  return next
}

/**
 * 单次调用的请求阶段：发 requested、校验参数、发 prepared 并完成授权。
 * 授权可能串行等待审批；返回的槽位由调用方按原调用顺序收集。
 */
export async function prepareInvocation(
  input: AgentState,
  call: ProviderToolCall,
  stepIndex: number,
  remainingContextTokens: number
): Promise<ToolAttempt> {
  await input.emitter.emit({ kind: 'tool.call.requested', call })
  const prepared = input.registry.prepare({
    toolId: call.name,
    version: resolveVersion(input, call.name),
    argumentsJson: call.argumentsJson,
    allowedTools: input.allowedTools ?? input.definition.allowedTools
  })
  // 参数校验失败也先生成 operation 展示，界面不会出现只有 decided 没有 started 的空档。
  let operation = operationForCall(input, call, stepIndex, prepared.ok ? prepared.call : undefined)
  await input.emitter.emit({ kind: 'operation.started', operation })
  if (!prepared.ok) {
    return {
      kind: 'prepare_failed',
      slot: {
        kind: 'result',
        call,
        result: { ok: false, code: prepared.code, detail: prepared.detail ?? null },
        operation
      }
    }
  }
  await input.emitter.emit({
    kind: 'tool.call.prepared',
    callId: call.id,
    inputHash: prepared.call.inputHash,
    schemaHash: prepared.call.schemaHash
  })
  const authorization = await authorizeInvocation(input, call, prepared.call, async () => {
    operation = await changeOperation(input, operation, { status: 'waiting-approval' })
  })
  if (authorization.kind !== 'ready') {
    return {
      kind: authorization.kind,
      slot: {
        kind: 'result',
        call,
        result: authorization.result,
        operation,
        validatedInput: prepared.call.parsedInput
      }
    }
  }
  return {
    kind: 'ready',
    slot: {
      kind: 'executable',
      call,
      prepared: prepared.call,
      recordId: authorization.recordId,
      remainingContextTokens,
      initialView: {
        kind: operation.kind,
        title: operation.title,
        subtitle: operation.subtitle,
        content: operation.content
      },
      operation,
      outcome: null
    }
  }
}

/** started 状态先落库再发事件：事件出现时审计已能对账，执行体随后才能启动。 */
export async function startSlot(input: AgentState, slot: ExecutableSlot): Promise<void> {
  await input.invocations.mark(slot.recordId, 'started')
  slot.operation = await changeOperation(input, slot.operation, {
    status: 'running',
    startedAt: slot.operation.startedAt ?? input.clock.now()
  })
  await input.emitter.emit({ kind: 'tool.call.started', callId: slot.call.id })
}

/** 执行结果回填到槽位；并发执行只改变完成顺序，不改变调用槽位的记录顺序。 */
export async function executeSlot(input: AgentState, slot: ExecutableSlot): Promise<ExecuteOutcome> {
  const progress = createOperationProgressReporter({
    ui: input.registry.resolve(slot.prepared.toolId, slot.prepared.toolVersion)?.ui,
    parsedInput: slot.prepared.parsedInput,
    signal: input.signal,
    update: async (patch) => {
      slot.operation = await changeOperation(input, slot.operation, patch)
    }
  })
  try {
    const outcome = await input.registry.executePrepared(slot.prepared, {
      runId: input.runId,
      callId: slot.call.id,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      definitionId: input.definition.id,
      scope: input.scope,
      signal: input.signal,
      reportProgress: progress.report,
      clock: input.clock,
      budget: { remainingContextTokens: slot.remainingContextTokens },
      snapshot: input.snapshot
    })
    slot.outcome = outcome
    return outcome
  } finally {
    await progress.close()
  }
}

/** 工具结果消息进入历史时登记持久 seq，摘要压缩按它核对被替换源消息。 */
function pushToolResultMessage(
  input: AgentState,
  history: AgentMessage[] | undefined,
  call: ProviderToolCall,
  result: unknown,
  toolResultSeqs?: Map<string, number>
): void {
  if (!history) return
  const message = toolResultMessage(call, result)
  history.push(message)
  const seq = toolResultSeqs?.get(call.id)
  if (seq !== undefined) input.messageEventSeq?.set(message, seq)
}

function terminalStatus(code: string | null | undefined): 'completed' | 'cancelled' | 'failed' {
  if (!code) return 'completed'
  return code === 'AGENT_RUN_CANCELLED' ? 'cancelled' : 'failed'
}

/**
 * 结果按原调用顺序落一次：可执行调用先推进终态，再发 completed/result 并追加工具消息；
 * 无需执行的结果只补发 result 与消息，让模型看到的工具消息序列保持连续。
 */
export async function recordSlot(
  input: AgentState,
  slot: ToolSlot,
  history?: AgentMessage[],
  toolResultSeqs?: Map<string, number>
): Promise<ExecuteOutcome | null> {
  if (slot.kind === 'result') {
    const failed = typeof slot.result.code === 'string' && slot.result.code.length > 0
    slot.operation = await changeOperation(
      input,
      slot.operation,
      {
        ...(failed ? failureView(input, slot.call, slot.result.code, slot.validatedInput) : {}),
        status: terminalStatus(slot.result.code),
        endedAt: input.clock.now(),
        errorCode: failed ? slot.result.code : null
      },
      'finished'
    )
    await emitToolResult(input, slot.call, slot.result, toolResultSeqs)
    pushToolResultMessage(input, history, slot.call, slot.result, toolResultSeqs)
    return null
  }
  const outcome = slot.outcome
  if (outcome === null) throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'OUTCOME_MISSING' })
  await finishInvocation(input, slot.recordId, outcome)
  slot.operation = await changeOperation(
    input,
    slot.operation,
    {
      ...slot.initialView,
      ...(outcome.ok ? outcome.view : failureView(input, slot.call, outcome.code, slot.prepared.parsedInput)),
      status: terminalStatus(outcome.ok ? null : outcome.code),
      endedAt: input.clock.now(),
      errorCode: outcome.ok ? null : outcome.code
    },
    'finished'
  )
  await input.emitter.emit({ kind: 'tool.call.completed', callId: slot.call.id })
  // 模型结果只保留 code/detail 安全摘要；完整 diagnostics 已由 finishInvocation 写入审计行。
  const result = outcome.ok
    ? { ok: true, output: outcome.output }
    : { ok: false, code: outcome.code, detail: outcome.detail ?? null }
  await emitToolResult(input, slot.call, result, toolResultSeqs)
  pushToolResultMessage(input, history, slot.call, result, toolResultSeqs)
  return outcome
}

/** 授权完成但批次在启动前中断：调用不再执行，按取消留下终态结果而不是悬空的 started。 */
async function settleCancelledSlot(
  input: AgentState,
  slot: ToolSlot,
  history?: AgentMessage[],
  toolResultSeqs?: Map<string, number>
): Promise<void> {
  if (slot.kind === 'result') {
    await recordSlot(input, slot, history, toolResultSeqs)
    return
  }
  const result = denial('AGENT_RUN_CANCELLED')
  await input.invocations.mark(slot.recordId, 'denied', {
    errorCode: result.code,
    finishedAt: input.clock.now()
  })
  slot.operation = await changeOperation(
    input,
    slot.operation,
    {
      ...slot.initialView,
      ...failureView(input, slot.call, result.code, slot.prepared.parsedInput),
      status: 'cancelled',
      endedAt: input.clock.now(),
      errorCode: result.code
    },
    'finished'
  )
  await emitToolResult(input, slot.call, result, toolResultSeqs)
  pushToolResultMessage(input, history, slot.call, result, toolResultSeqs)
}

interface RecordedOutcomes {
  unknownCode: string | null
  askTimedOutCode: string | null
  cancelled: boolean
  additionalContexts: string[]
}

/**
 * 记录阶段不截断：已执行的调用必须与 started 事件配对，否则恢复会把 run 判成不可判定。
 * 每个结果记录前重读中断状态，只决定 run 的终态，不跳过本批剩余结果。
 */
async function recordSlots(
  input: AgentState,
  slots: readonly ToolSlot[],
  history: AgentMessage[],
  toolResultSeqs?: Map<string, number>
): Promise<RecordedOutcomes> {
  const recorded: RecordedOutcomes = {
    unknownCode: null,
    askTimedOutCode: null,
    cancelled: false,
    additionalContexts: []
  }
  // 遍历全部槽位逐一落库：cancelled 只决定 run 终态，已开始的调用仍必须补齐结果事件。
  for (const slot of slots) {
    if (cancelled(input.signal)) recorded.cancelled = true
    const outcome = await recordSlot(input, slot, history, toolResultSeqs)
    if (outcome?.additionalContexts !== undefined) {
      recorded.additionalContexts.push(...outcome.additionalContexts)
    }
    if (!outcome || outcome.ok) continue
    if (outcome.unknownOutcome && recorded.unknownCode === null) recorded.unknownCode = outcome.code
    if (outcome.code === 'AGENT_ASK_TIMED_OUT') recorded.askTimedOutCode = outcome.code
  }
  return recorded
}

/** 折叠后的占位文本按 callId 逐字稳定，重放能用同一事件还原模型可见历史。 */
function compactedBytes(callId: string): number {
  return Buffer.byteLength(compactedToolResultText(callId), 'utf8')
}

/**
 * 单条 assistant 消息的全部工具结果共享模型可见预算：超出时从最早的调用开始折叠为
 * 占位文本，原始结果仍留在 durable tool.result 中按需取回。折叠以压缩事件落链，
 * 运行时与重放使用同一条确定性规则，不做会让 run 失败的硬拒绝。
 */
async function enforceToolResultBudget(
  input: AgentState,
  history: AgentMessage[],
  fromIndex: number,
  toolResultSeqs: ReadonlyMap<string, number>
): Promise<void> {
  const candidates: Array<{ callId: string; seq: number; bytes: number }> = []
  let total = 0
  for (let index = fromIndex; index < history.length; index += 1) {
    const message = history[index]
    if (!message) continue
    const bytes = Buffer.byteLength(message.text, 'utf8')
    total += bytes
    if (message.role !== 'tool' || !message.toolCallId) continue
    const seq = toolResultSeqs.get(message.toolCallId)
    if (seq === undefined) continue
    if (message.text === compactedToolResultText(message.toolCallId)) continue
    candidates.push({ callId: message.toolCallId, seq, bytes })
  }
  if (total <= AGENT_TOOL_RESULT_MESSAGE_LIMIT) return
  candidates.sort((left, right) => left.seq - right.seq)
  const replaced: Array<{ callId: string; seq: number }> = []
  for (const candidate of candidates) {
    if (total <= AGENT_TOOL_RESULT_MESSAGE_LIMIT) break
    total -= candidate.bytes - compactedBytes(candidate.callId)
    replaced.push({ callId: candidate.callId, seq: candidate.seq })
  }
  if (replaced.length === 0) return
  applyCompaction(
    history,
    replaced.map((entry) => entry.callId),
    fromIndex
  )
  await input.emitter.emit({
    kind: 'context.compacted',
    fromSeq: replaced[0]!.seq,
    toSeq: replaced[replaced.length - 1]!.seq,
    replacedToolResults: replaced.length,
    replacedCallIds: replaced.map((entry) => entry.callId)
  })
}

/**
 * 收集本批成功调用声明的图片。声明函数抛错只丢这一批图：回传是增强，
 * 不能因为某个工具写错 mediaOutputs 就让整轮运行失败。
 */
function collectSlotMedia(input: AgentState, slots: readonly ToolSlot[]): ToolMediaOutput[] {
  const items: ToolMediaOutput[] = []
  for (const slot of slots) {
    if (slot.kind !== 'executable') continue
    const outcome = slot.outcome
    if (!outcome?.ok) continue
    const spec = input.registry.resolve(slot.prepared.toolId, slot.prepared.toolVersion)
    if (!spec?.mediaOutputs) continue
    try {
      items.push(...spec.mediaOutputs(outcome.output))
    } catch {
      // 无效声明按无图片处理
    }
  }
  return items
}

/** 图片节只在确实有图时出现，避免空 section 固定占用上下文文本与 hash。 */
export function runtimeMediaSection(items: readonly ToolMediaOutput[]): ContextSection | null {
  if (items.length === 0) return null
  return {
    id: 'tool-output-media',
    kind: 'sampled',
    text: [
      '最近两步工具产出的图，可直接查看：',
      ...items.map((item) => `- ${item.assetId}${item.label ? `：${item.label}` : ''}`)
    ].join('\n'),
    media: items.map((item) => ({ assetId: item.assetId, mimeType: item.mimeType }))
  }
}

/**
 * 一批调用共享请求阶段：预算、requested、prepared、授权按原顺序逐条完成，
 * started 帧按顺序发出后才并发执行；结果仍按原顺序记录。
 * 返回非空表示本 run 在此终止，不再启动后续批次。
 */
async function runToolGroup(
  input: AgentState,
  group: readonly ProviderToolCall[],
  stepIndex: number,
  history: AgentMessage[],
  estimatedTokens: number,
  toolResultSeqs?: Map<string, number>,
  runtimeMedia?: RuntimeMediaTracker,
  additionalContexts?: string[]
): Promise<LoopOutcome | null> {
  const remainingContextTokens = Math.max(0, messageBudgetOf(input) - estimatedTokens)
  const slots: ToolSlot[] = []
  let cancelledBeforeStart = false
  for (const call of group) {
    if (cancelled(input.signal)) {
      cancelledBeforeStart = true
      break
    }
    // 工具次数只记账不设闸门：成本与时间由预算状态机在模型步边界判定。
    input.budget.advanceToolCall()
    const attempt = await prepareInvocation(input, call, stepIndex, remainingContextTokens)
    slots.push(attempt.slot)
    if (attempt.kind === 'cancelled') {
      cancelledBeforeStart = true
      break
    }
  }
  if (cancelledBeforeStart || cancelled(input.signal)) {
    for (const slot of slots) await settleCancelledSlot(input, slot, history, toolResultSeqs)
    return { status: 'cancelled' }
  }
  // 启动帧按调用顺序先全部发出，再并发执行同批 safe 工具；结果仍按槽位顺序回收。
  const executable = slots.filter((slot): slot is ExecutableSlot => slot.kind === 'executable')
  for (const slot of executable) await startSlot(input, slot)
  await Promise.all(executable.map((slot) => executeSlot(input, slot)))
  const recordStartIndex = history.length
  const recorded = await recordSlots(input, slots, history, toolResultSeqs)
  additionalContexts?.push(...recorded.additionalContexts)
  runtimeMedia?.push(collectSlotMedia(input, slots))
  if (recorded.unknownCode !== null) {
    await input.emitter.emit({ kind: 'error', code: recorded.unknownCode, retryable: false })
    return { status: 'unknown_outcome', code: recorded.unknownCode }
  }
  if (recorded.askTimedOutCode !== null) {
    await input.emitter.emit({ kind: 'error', code: recorded.askTimedOutCode, retryable: false })
    return { status: 'failed', code: recorded.askTimedOutCode }
  }
  if (recorded.cancelled) return { status: 'cancelled' }
  await enforceToolResultBudget(input, history, recordStartIndex, toolResultSeqs ?? new Map())
  return null
}

/** 工具批次的追加上下文在全部调用结果落库后注入，保证重放的未闭合调用检查通过。 */
async function appendToolAdditionalContexts(
  input: AgentState,
  history: AgentMessage[],
  contexts: readonly string[]
): Promise<void> {
  const normalized = normalizeAdditionalContexts(contexts)
  if (normalized === undefined) return
  const text = normalized.join('\n\n')
  const message: AgentMessage = { role: 'user', text }
  history.push(message)
  await input.emitter.emit({
    kind: 'user.message',
    message: { text, images: [] },
    source: 'tool',
    contextHash: hashCanonical({ toolContexts: normalized })
  })
  input.messageEventSeq?.set(message, input.emitter.state().lastSeq)
}

/** 按原调用顺序处理一次 assistant 消息的全部工具调用；返回非空表示本 run 在此终止。 */
export async function runToolBatches(
  input: AgentState,
  calls: readonly ProviderToolCall[],
  stepIndex: number,
  history: AgentMessage[],
  estimatedTokens: number,
  toolResultSeqs?: Map<string, number>,
  runtimeMedia?: RuntimeMediaTracker
): Promise<LoopOutcome | null> {
  let index = 0
  const additionalContexts: string[] = []
  // safe 调用按并发上限成组执行，exclusive 调用单独成批；追加上下文在全部组结束后统一注入。
  while (index < calls.length) {
    if (cancelled(input.signal)) return { status: 'cancelled' }
    const group = toolGroupAt(input, calls, index)
    index += group.length
    const outcome = await runToolGroup(
      input,
      group,
      stepIndex,
      history,
      estimatedTokens,
      toolResultSeqs,
      runtimeMedia,
      additionalContexts
    )
    if (outcome) return outcome
  }
  await appendToolAdditionalContexts(input, history, additionalContexts)
  return null
}
