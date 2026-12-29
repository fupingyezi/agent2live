import { hashCanonical, type AgentChildResultOutput, type AgentProposalOutput } from '@agent2live/contracts'
import { effectiveMaxOutputTokens, resolveMessageBudget } from '../budget/resolve'
import { AgentRuntimeError } from '../agent/errors'
import { serializableMessages, type AgentMessage } from './messages'
import {
  type AgentProviderCapabilities,
  type ProviderChatInput,
  type ProviderChatResult,
  type ProviderToolSpec
} from '../ports/provider'
import { type NonPipelineAgentDefinition, type ToolWorkflowStep } from '../agent/definitions'
import { resolveCompactionStrategy } from '../context/compaction-strategy'
import { chronologicalMessages, retainedUserText } from '../context/history'
import {
  createContextManager,
  type AssembledLoopContext,
  type ContextManager,
  type ContextStepInput
} from '../context/manager'
import { compileOutputContract, type CompiledOutputContract } from '../output/contract'
import { createToolExposure } from '../tools/exposure'
import { estimateHistoryTokens, estimateTokens } from '../context/tokens'
import { historyForNextStep } from '../context/history'
import { applyDegradedBy, emitFinalChunk } from './final-output'
import { requestChatWithRetry, type ChatAttemptResult } from './model-call'
import {
  evaluateCompletionGuard,
  finishReasonFailure,
  mergeContinuation,
  OUTPUT_CONTINUATION_PROMPT,
  outputLooksTruncated,
  parseFinalOutput,
  repairMessage
} from './output-validator'
import { budgetErrorCode, budgetReminderSection, type BudgetStatus } from './step-budget'
import {
  createRuntimeMediaTracker,
  executeSlot,
  messageSource,
  prepareInvocation,
  recordSlot,
  runToolBatches,
  runtimeMediaSection,
  startSlot,
  type RuntimeMediaTracker
} from './tool-batch'
import { cancelled, checkpointBody, messageBudgetOf, type AgentState, type LoopOutcome } from './types'

/** 输出被截断后的自动续写次数上限。 */
const DEFAULT_OUTPUT_CONTINUATIONS = 3

/**
 * 快照输入的步骤只对冻结的 run 快照求值一次：工具调用请求、输入 hash 与重放都只消费
 * 解析后的 JSON，函数本身从不进入持久记录。解析结果不做预校验，仍由工具输入 schema
 * 在正常边界拒绝不合法参数，工作流循环不维护第二套 schema 判断。
 */
function resolveWorkflowStepInput(step: ToolWorkflowStep, snapshot: unknown): unknown {
  return 'inputFromSnapshot' in step ? step.inputFromSnapshot(snapshot) : step.input
}

/** 工作流单步要么产出最后一步结果，要么直接收敛成 run 终态。 */
interface WorkflowStepResult {
  ok: boolean
  output?: unknown
  outcome?: LoopOutcome
}

/** 串行执行单个声明步骤：参数校验/授权失败按拒绝结果回填，执行超时保留 unknownOutcome 语义。 */
async function runWorkflowStep(
  input: AgentState,
  step: ToolWorkflowStep,
  stepIndex: number
): Promise<WorkflowStepResult> {
  const call = {
    id: `wf_${input.budget.snapshot().toolCalls}`,
    name: step.toolId,
    argumentsJson: JSON.stringify(resolveWorkflowStepInput(step, input.snapshot))
  }
  // 工作流一次只执行一步，但仍走与 model 模式相同的请求/记录 helper，策略语义不旁落。
  const attempt = await prepareInvocation(input, call, stepIndex, messageBudgetOf(input))
  if (attempt.kind !== 'ready') {
    await recordSlot(input, attempt.slot)
    if (attempt.kind === 'cancelled') return { ok: false, outcome: { status: 'cancelled' } }
    await input.emitter.emit({ kind: 'error', code: attempt.slot.result.code, retryable: false })
    return { ok: false, outcome: { status: 'failed', code: attempt.slot.result.code } }
  }
  await startSlot(input, attempt.slot)
  const outcome = await executeSlot(input, attempt.slot)
  await recordSlot(input, attempt.slot)
  if (!outcome.ok) {
    await input.emitter.emit({ kind: 'error', code: outcome.code, retryable: false })
    return {
      ok: false,
      outcome: outcome.unknownOutcome
        ? { status: 'unknown_outcome', code: outcome.code }
        : { status: 'failed', code: outcome.code }
    }
  }
  return { ok: true, output: outcome.output }
}

function workflowOutputOf(
  definition: NonPipelineAgentDefinition,
  payload: unknown,
  isChild: boolean
): AgentProposalOutput | AgentChildResultOutput {
  return isChild
    ? {
        kind: 'child_result',
        resultSchema: definition.proposalSchema,
        resultHash: hashCanonical(payload),
        payload
      }
    : {
        kind: 'proposal',
        proposalSchema: definition.proposalSchema,
        proposalHash: hashCanonical(payload),
        payload
      }
}

/** 工作流最终输出只来自最后一步工具结果；完成守卫在 schema 通过后执行，拒绝时不产出 proposal。 */
async function finalizeWorkflow(input: AgentState, lastOutput: unknown): Promise<LoopOutcome> {
  const validated = input.definition.outputSchema.safeParse(lastOutput)
  if (!validated.success) {
    await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_SCHEMA_INVALID', retryable: false })
    return { status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' }
  }
  const guard = await evaluateCompletionGuard(input)
  if (!guard.ok) return { status: 'failed', code: guard.code }
  const raw = workflowOutputOf(input.definition, validated.data, input.isChild)
  const output = applyDegradedBy(raw, guard.degradedBy)
  await emitFinalChunk(input.emitter, output)
  await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps + 1))
  return { status: 'completed', output }
}

/** 工作流按声明顺序串行执行，前一步失败立即终止；最终输出只由最后一步工具结果产生。 */
async function runToolWorkflow(input: AgentState): Promise<LoopOutcome> {
  const steps = input.definition.toolWorkflow ?? []
  let lastOutput: unknown = null
  for (const step of steps) {
    if (cancelled(input.signal)) return { status: 'cancelled' }
    input.budget.advanceStep()
    input.budget.advanceToolCall()
    const budgetStatus = input.budget.status()
    if (budgetStatus.stage === 'exhausted') return failBudgetExhausted(input, budgetStatus)
    await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps))
    const result = await runWorkflowStep(input, step, input.budget.snapshot().steps)
    if (!result.ok) return result.outcome!
    lastOutput = result.output
  }
  return finalizeWorkflow(input, lastOutput)
}

/** 预算耗尽的统一失败收敛：先落带账本快照的 budget.exhausted，再落 error。 */
async function failBudgetExhausted(
  input: AgentState,
  status: Extract<BudgetStatus, { stage: 'exhausted' }>
): Promise<LoopOutcome> {
  const code = budgetErrorCode(status.reason)
  await input.emitter.emit({
    kind: 'budget.exhausted',
    reason: status.reason,
    usage: status.usage,
    scope: status.scope,
    ledger: status.ledger
  })
  await input.emitter.emit({ kind: 'error', code, retryable: false })
  return { status: 'failed', code }
}

/** 预算耗尽的统一失败收敛：先落 budget.exhausted，再落 error 并返回 failed。 */

/** 一次 model run 解析出的稳定资源：输出契约、Provider 能力与单次请求的 token 上限。 */
interface LoopResources {
  outputContract: CompiledOutputContract
  capabilities: AgentProviderCapabilities | null
  messageBudgetTokens: number
  maxTokens: number
}

/** 循环期间的累积状态：历史、持久 seq 映射、媒体追踪、压缩管理器与续写/修复计数。 */
interface ModelLoopState {
  agent: AgentState
  provider: { connectionId: string; modelId: string }
  resources: LoopResources
  history: AgentMessage[]
  toolResultSeqs: Map<string, number>
  runtimeMedia: RuntimeMediaTracker
  assistantSeqs: Map<number, AgentMessage>
  messageEventSeq: WeakMap<AgentMessage, number>
  contextManager: ContextManager
  toolExposure: ReturnType<typeof createToolExposure>
  catalogRecorded: boolean
  warningAnnounced: boolean
  outputRepairs: number
  outputContinuations: number
  continuationText: string
}

/** 单步装配结果：当前步输入、模型可见上下文和本步生效的预算提醒。 */
interface StepContext {
  toolSpecs: ProviderToolSpec[]
  effectiveBudget: number
  stepInput: {
    steers: string[]
    injected: string[]
    inputIds?: string[]
  }
  stepIndex: number
  assembled: AssembledLoopContext
  budgetReminder: ReturnType<typeof budgetReminderSection>
}

/** 一次模型请求的完整描述；requestHash 与 assistant.message 事件共用同一份承诺。 */
interface TurnRequest {
  stepIndex: number
  request: {
    connectionId: string
    modelId: string
    maxTokens: number
    responseFormat: NonNullable<ProviderChatInput['responseFormat']>
    systemHash: string
    systemPromptVersion?: string
    contextHash: string
    outputContractHash: string
    toolNames: string[]
    toolCatalogHash: string
  }
  requestHash: string
  toolSchemaHash: string
  toolSpecs: ProviderToolSpec[]
  responseFormat: NonNullable<ProviderChatInput['responseFormat']>
  ordered: ReturnType<typeof chronologicalMessages>
  userMessage: AgentMessage | null
  retainedText: string | undefined
  emittedUserSeq: number
}

/** 能力协商与上下文预算只解析一次，后续步骤共享同一份契约和预算口径。 */
async function resolveLoopResources(
  input: AgentState,
  provider: { connectionId: string; modelId: string }
): Promise<LoopResources> {
  const outputContract =
    input.outputContract ??
    compileOutputContract(input.definition.outputSchema, input.definition.proposalSchema)
  const capabilities =
    input.capabilities !== undefined
      ? input.capabilities
      : input.gateway.capabilities
        ? await input.gateway.capabilities(provider).catch(() => null)
        : null
  const messageBudgetTokens =
    input.messageBudgetTokens ??
    resolveMessageBudget({ definitionLimits: input.definition.limits, capabilities }).messageBudgetTokens
  return {
    outputContract,
    capabilities,
    messageBudgetTokens,
    maxTokens: effectiveMaxOutputTokens(input.definition.limits, capabilities)
  }
}

/** ContextManager 持有历史/seq 映射与预算对象的引用，摘要和折叠直接作用于循环累积状态。 */
function createLoopContextManager(
  input: AgentState,
  provider: { connectionId: string; modelId: string },
  resources: LoopResources,
  state: Pick<ModelLoopState, 'history' | 'toolResultSeqs' | 'assistantSeqs' | 'messageEventSeq'>
): ContextManager {
  const strategy = resolveCompactionStrategy(input.definition.limits.compactionStrategy)
  return createContextManager({
    definition: input.definition,
    capabilities: resources.capabilities,
    messageBudgetTokens: resources.messageBudgetTokens,
    snapshot: input.snapshot,
    ...(input.skillSections === undefined ? {} : { skillSections: input.skillSections }),
    outputContract: resources.outputContract,
    assemble: input.assemble,
    emitter: input.emitter,
    budget: input.budget,
    strategy,
    history: state.history,
    toolResultSeqs: state.toolResultSeqs,
    assistantSeqs: state.assistantSeqs,
    messageEventSeq: state.messageEventSeq,
    fromIndex: input.historyBaseLength ?? input.initialHistory?.length ?? 0,
    signal: input.signal,
    summary: {
      gateway: input.gateway,
      provider,
      runId: input.runId,
      definitionId: input.definition.id,
      capabilities: resources.capabilities
    }
  })
}

/** 初始化本 run 的历史副本与持久 seq 映射；origin map 让后续压缩事件能记录来源事件定位。 */
function createModelLoopState(
  input: AgentState,
  provider: { connectionId: string; modelId: string },
  resources: LoopResources
): ModelLoopState {
  // history 拷贝恢复前缀；后续压缩与追加都不回写调用方数组。
  const history: AgentMessage[] = [...(input.initialHistory ?? [])]
  // toolResultSeqs 与 assistantSeqs 跨恢复继续填充，压缩事件据此定位持久事件。
  const toolResultSeqs = new Map(input.initialToolResultSeqs ?? [])
  const messageEventSeq = new WeakMap<AgentMessage, number>()
  const assistantSeqs = new Map<number, AgentMessage>(input.initialAssistantSeqs)
  const stateInput: AgentState = {
    ...input,
    capabilities: resources.capabilities,
    messageBudgetTokens: resources.messageBudgetTokens,
    messageEventSeq
  }
  const baseState = {
    agent: stateInput,
    provider,
    resources,
    history,
    toolResultSeqs,
    runtimeMedia: createRuntimeMediaTracker(),
    assistantSeqs,
    messageEventSeq,
    toolExposure: createToolExposure(
      input.registry,
      input.allowedTools ?? input.definition.allowedTools,
      input.initialToolExposure,
      resources.capabilities?.estimateToolTokens
    ),
    catalogRecorded: input.initialToolExposure?.catalog != null,
    warningAnnounced: false,
    outputRepairs: 0,
    outputContinuations: 0,
    continuationText: ''
  }
  return {
    ...baseState,
    contextManager: createLoopContextManager(input, provider, resources, baseState)
  }
}

/** 推进 step 预算并在边界处先压缩、再写检查点、再装配；任何失败在装配前收敛成终态。 */
async function prepareStep(
  state: ModelLoopState
): Promise<{ kind: 'outcome'; outcome: LoopOutcome } | { kind: 'ok'; step: StepContext }> {
  const input = state.agent
  input.budget.advanceStep()
  const budgetStatus = input.budget.status()
  if (budgetStatus.stage === 'exhausted') {
    return { kind: 'outcome', outcome: await failBudgetExhausted(input, budgetStatus) }
  }
  if (budgetStatus.stage === 'warning' && !state.warningAnnounced) {
    state.warningAnnounced = true
    await input.emitter.emit({
      kind: 'budget.warning',
      reason: budgetStatus.reason,
      remainingTokens: budgetStatus.remainingTokens,
      scope: budgetStatus.scope,
      ledger: budgetStatus.ledger
    })
  }
  // 预算提醒只随步注入模型上下文，不改变工具可见性或检查点计数。
  const budgetReminder = budgetReminderSection({ status: budgetStatus })
  // 压缩先于边界检查点：检查点链尾落在压缩事件之后，按它恢复得到同一份历史。
  const effectiveBudget = Math.floor(
    state.resources.messageBudgetTokens / state.contextManager.calibrationRatio()
  )
  const estimatedContext =
    estimateHistoryTokens(historyForNextStep(state.history)) + estimateTokens(input.definition.systemPrompt)
  let toolSpecs = state.toolExposure.select(effectiveBudget - estimatedContext)
  let toolTokens = state.toolExposure.estimateTokens(toolSpecs)
  const compactedAtStep = await state.contextManager.compactAtStep(toolTokens)
  if (!compactedAtStep.ok) {
    await input.emitter.emit({ kind: 'error', code: compactedAtStep.code, retryable: false })
    return { kind: 'outcome', outcome: { status: 'failed', code: compactedAtStep.code } }
  }
  await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps))
  const stepInput = await input.inbox.claim()
  const stepIndex = input.budget.snapshot().steps
  await input.emitter.emit({ kind: 'status', phase: 'thinking', stepIndex })
  const mediaSection = runtimeMediaSection(state.runtimeMedia.latest())
  const assemblyInput: ContextStepInput = {
    steers: stepInput.steers,
    injected: stepInput.injected,
    ...(mediaSection === null ? {} : { runtimeMedia: mediaSection }),
    ...(budgetReminder === null ? {} : { budgetReminder })
  }
  if (state.toolExposure.hasDeferred) {
    const capacity = await state.contextManager.availableToolTokens(assemblyInput)
    toolSpecs = state.toolExposure.select(capacity)
    toolTokens = state.toolExposure.estimateTokens(toolSpecs)
  }
  const assembledResult = await state.contextManager.assembleStep({ ...assemblyInput, toolTokens })
  if (!assembledResult.ok) {
    await input.emitter.emit({ kind: 'error', code: assembledResult.code, retryable: false })
    return { kind: 'outcome', outcome: { status: 'failed', code: assembledResult.code } }
  }
  if (assembledResult.assembled.truncations.length > 0) {
    await input.emitter.emit({
      kind: 'context.truncated',
      sections: assembledResult.assembled.truncations
    })
  }
  return {
    kind: 'ok',
    step: {
      toolSpecs,
      effectiveBudget,
      stepInput,
      stepIndex,
      assembled: assembledResult.assembled,
      budgetReminder
    }
  }
}

/** 统一使用 json 对象模式，输出契约由 system 文本约束。 */
function responseFormatOf(): NonNullable<ProviderChatInput['responseFormat']> {
  return 'json'
}

/** 当前步装配消息以 contextOnly user 事件落链，保证请求 hash 可重放且不把投影塞进长期历史。 */
async function emitStepUserMessage(
  state: ModelLoopState,
  step: StepContext,
  ordered: ReturnType<typeof chronologicalMessages>,
  retainedText: string | undefined
): Promise<number> {
  const input = state.agent
  const userMessage = ordered.user
  const source = messageSource(step.stepInput)
  const sessionUserText = source === 'input' ? (input.sessionUserText?.trim() ?? '') : ''
  await input.emitter.emit({
    kind: 'user.message',
    message: {
      text: userMessage?.text ?? '',
      images: (userMessage?.images ?? []).map((image) => ({
        assetId: image.assetId,
        mimeType: image.mimeType,
        hash: image.hash
      }))
    },
    source,
    contextHash: step.assembled.contextHash,
    contextOnly: true,
    ...(state.catalogRecorded ? {} : { toolCatalog: state.toolExposure.catalog }),
    toolNames: step.toolSpecs.map((tool) => tool.name),
    ...(step.assembled.accounting
      ? {
          contextAccounting: {
            ...step.assembled.accounting,
            inputBudget: step.effectiveBudget,
            visibleTools: step.toolSpecs.length,
            deferredTools: state.toolExposure.deferredCount()
          }
        }
      : {}),
    ...(sessionUserText.length > 0 ? { userText: sessionUserText } : {}),
    ...(retainedText === undefined ? {} : { retainedText }),
    ...(step.stepInput.steers.length > 0 ? { steers: [...step.stepInput.steers] } : {}),
    ...(step.stepInput.injected.length > 0 ? { injected: [...step.stepInput.injected] } : {}),
    ...(step.stepInput.inputIds && step.stepInput.inputIds.length > 0
      ? { inputIds: [...step.stepInput.inputIds] }
      : {})
  })
  state.catalogRecorded = true
  if (step.stepInput.inputIds && step.stepInput.inputIds.length > 0) {
    await input.inbox.consume?.(step.stepInput.inputIds)
  }
  return input.emitter.state().lastSeq
}

/** 组装工具清单、请求格式与 hash；user 事件发出后再取 seq，确保后续上下文消息能回链到该事件。 */
async function prepareTurn(state: ModelLoopState, step: StepContext): Promise<TurnRequest> {
  const input = state.agent
  const toolSpecs = step.toolSpecs
  const toolSchemaHash = hashCanonical(toolSpecs)
  const systemHash = hashCanonical(input.definition.systemPrompt)
  const responseFormat = responseFormatOf()
  const ordered = chronologicalMessages(step.assembled.messages)
  // requestHash 覆盖请求参数与序列化后的非 system 对话，恢复按同一口径复算校验。
  const request = {
    connectionId: state.provider.connectionId,
    modelId: state.provider.modelId,
    maxTokens: state.resources.maxTokens,
    responseFormat,
    systemHash,
    ...(input.definition.systemPromptVersion === undefined
      ? {}
      : { systemPromptVersion: input.definition.systemPromptVersion }),
    contextHash: step.assembled.contextHash,
    outputContractHash: state.resources.outputContract.schemaHash,
    toolNames: toolSpecs.map((tool) => tool.name),
    toolCatalogHash: hashCanonical(state.toolExposure.catalog)
  }
  const requestHash = hashCanonical({
    ...request,
    messages: serializableMessages(ordered.conversation),
    toolSchemaHash
  })
  const retainedText = retainedUserText(step.stepInput)
  const emittedUserSeq = await emitStepUserMessage(state, step, ordered, retainedText)
  return {
    stepIndex: step.stepIndex,
    request,
    requestHash,
    toolSchemaHash,
    toolSpecs,
    responseFormat,
    ordered,
    userMessage: ordered.user,
    retainedText,
    emittedUserSeq
  }
}

/** 请求重试和流式增量都在 model-call 内处理；本函数只负责传递组装结果。 */
function requestTurnChat(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest
): Promise<ChatAttemptResult> {
  return requestChatWithRetry(state.agent, {
    runId: state.agent.runId,
    stepIndex: step.stepIndex,
    definitionId: state.agent.definition.id,
    connectionId: state.provider.connectionId,
    modelId: state.provider.modelId,
    messages: [...turn.ordered.system, ...turn.ordered.conversation],
    tools: turn.toolSpecs,
    maxTokens: state.resources.maxTokens,
    responseFormat: turn.responseFormat
  })
}

/** 当前步用户装配消息延迟到工具/溢出/修复分支才进入 history，同时登记来源事件 seq。 */
function appendContextUser(
  state: ModelLoopState,
  userMessage: AgentMessage | null,
  retainedText: string | undefined,
  seq: number
): void {
  if (!userMessage) return
  const contextUser: AgentMessage = {
    ...userMessage,
    contextOnly: true,
    ...(retainedText === undefined ? {} : { retainedText })
  }
  state.history.push(contextUser)
  state.messageEventSeq.set(contextUser, seq)
}

/** Provider 报上下文超限时走反应式压缩；成功后重放当前用户上下文并让循环重新装配。 */
async function handleContextOverflow(state: ModelLoopState, turn: TurnRequest): Promise<LoopOutcome | null> {
  const overflow = await state.contextManager.compactAfterOverflow()
  if (!overflow.ok) {
    await state.agent.emitter.emit({ kind: 'error', code: overflow.code, retryable: false })
    return { status: 'failed', code: overflow.code }
  }
  appendContextUser(state, turn.userMessage, turn.retainedText, turn.emittedUserSeq)
  return null
}

/** 响应记账边界：写入 usage、校准估算并检查预算；到达上限时不再发起下一次请求。 */
async function recordUsage(
  state: ModelLoopState,
  response: ProviderChatResult,
  assembled: AssembledLoopContext
): Promise<LoopOutcome | null> {
  const input = state.agent
  input.budget.resetCompactionFailures()
  input.budget.chargeUsage(response.usage)
  state.contextManager.observeUsage(response.usage, assembled.estimatedTokens)
  await input.emitter.emit({
    kind: 'usage',
    usage: response.usage ?? { inputTokens: null, outputTokens: null },
    estimatedInputTokens: assembled.estimatedTokens
  })
  // 这次响应可能刚好把账本或预算推过上限：在当前记账边界中止，不再发起下一次请求。
  const afterUsage = input.budget.status()
  if (afterUsage.stage === 'exhausted') return failBudgetExhausted(input, afterUsage)
  return null
}

/** 输出被 Provider 截断时累积续写文本，并把续写片段与续写提示分别落成可重放事件。 */
async function continueAfterLength(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  const input = state.agent
  if (state.outputContinuations >= DEFAULT_OUTPUT_CONTINUATIONS) {
    await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
    return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
  }
  state.outputContinuations += 1
  state.continuationText = mergeContinuation(state.continuationText, response.text)
  if (response.text.length > 0) {
    const continuationMessage: AgentMessage = { role: 'assistant', text: response.text }
    state.history.push(continuationMessage)
    await input.emitter.emit({
      kind: 'assistant.message',
      text: response.text,
      toolCalls: [],
      requestHash: turn.requestHash,
      toolSchemaHash: turn.toolSchemaHash,
      request: turn.request,
      stepIndex: step.stepIndex
    })
    const continuationSeq = input.emitter.state().lastSeq
    state.messageEventSeq.set(continuationMessage, continuationSeq)
    state.assistantSeqs.set(continuationSeq, continuationMessage)
  }
  // 续写提示以 repair 来源 user 事件落链，保证模型请求与持久历史逐条对齐。
  const continuationPrompt: AgentMessage = { role: 'user', text: OUTPUT_CONTINUATION_PROMPT }
  state.history.push(continuationPrompt)
  await input.emitter.emit({
    kind: 'user.message',
    message: { text: OUTPUT_CONTINUATION_PROMPT, images: [] },
    source: 'repair',
    contextHash: step.assembled.contextHash
  })
  state.messageEventSeq.set(continuationPrompt, input.emitter.state().lastSeq)
  return null
}

/** 模型请求工具时先把当前用户消息、assistant 调用与 assistant 结果 seq 依次补齐，再执行工具批次。 */
async function handleToolCallsTurn(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  responseText: string,
  toolCalls: ProviderChatResult['toolCalls'],
  emittedAssistantSeq: number
): Promise<LoopOutcome | null> {
  appendContextUser(state, turn.userMessage, turn.retainedText, turn.emittedUserSeq)
  const assistant: AgentMessage = { role: 'assistant', text: responseText, toolCalls }
  state.history.push(assistant)
  state.messageEventSeq.set(assistant, emittedAssistantSeq)
  state.assistantSeqs.set(emittedAssistantSeq, assistant)
  return runToolBatches(
    {
      ...state.agent,
      messageBudgetTokens: step.effectiveBudget,
      allowedTools: turn.toolSpecs.map((tool) => tool.name),
      onToolResult: (call, result) => state.toolExposure.record(call.name, result)
    },
    toolCalls,
    step.stepIndex,
    state.history,
    step.assembled.estimatedTokens,
    state.toolResultSeqs,
    state.runtimeMedia
  )
}

/** 输出被拒时先用未闭合 JSON 识别截断，再消耗修复轮次注入字段级修复提示；耗尽后直接失败。 */
async function repairRejectedOutput(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  responseText: string,
  emittedAssistantSeq: number,
  parsed: Extract<Awaited<ReturnType<typeof parseFinalOutput>>, { ok: false }>
): Promise<LoopOutcome | null> {
  const input = state.agent
  const maxOutputRepairs = input.definition.outputRepairAttempts ?? 1
  if (parsed.issues.some((issue) => issue.code === 'invalid_json') && outputLooksTruncated(responseText)) {
    await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
    return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
  }
  await input.emitter.emit({
    kind: 'output.rejected',
    schemaHash: state.resources.outputContract.schemaHash,
    attempt: state.outputRepairs + 1,
    issues: parsed.issues
  })
  if (state.outputRepairs >= maxOutputRepairs) {
    await input.emitter.emit({ kind: 'error', code: parsed.code, retryable: false })
    return { status: 'failed', code: parsed.code }
  }
  // 消耗一次修复预算，并把当前用户上下文与失败 assistant 留在历史里供下一次请求复述。
  state.outputRepairs += 1
  appendContextUser(state, turn.userMessage, retainedUserText(step.stepInput), turn.emittedUserSeq)
  const rejectedAssistant: AgentMessage = { role: 'assistant', text: responseText }
  state.history.push(rejectedAssistant)
  state.messageEventSeq.set(rejectedAssistant, emittedAssistantSeq)
  const repair: AgentMessage = {
    role: 'user',
    text: repairMessage(parsed.issues, state.resources.outputContract.jsonSchema)
  }
  state.history.push(repair)
  await input.emitter.emit({
    kind: 'user.message',
    message: { text: repair.text, images: [] },
    source: 'repair',
    contextHash: step.assembled.contextHash
  })
  state.messageEventSeq.set(repair, input.emitter.state().lastSeq)
  return null
}

/** 最终输出门禁：schema 通过后运行完成守卫，合并降级来源并写最终检查点。 */
async function finalizeModelOutput(
  state: ModelLoopState,
  output: Extract<Awaited<ReturnType<typeof parseFinalOutput>>, { ok: true }>['output']
): Promise<LoopOutcome> {
  const input = state.agent
  // 守卫只在 schema/动态 guard 已通过后运行：拒绝时不产生 proposal/child result。
  const guard = await evaluateCompletionGuard(input)
  if (!guard.ok) return { status: 'failed', code: guard.code }
  const finalOutput = output === null ? null : applyDegradedBy(output, guard.degradedBy)
  if (finalOutput !== null) {
    await emitFinalChunk(input.emitter, finalOutput)
  } else if (guard.degradedBy && guard.degradedBy.length > 0) {
    // 空最终文本同样要留下降级审计：没有 proposal 可承载 degradedBy。
    await input.emitter.emit({
      kind: 'error',
      code: 'AGENT_OUTPUT_SCHEMA_INVALID',
      retryable: false,
      details: { degradedBy: guard.degradedBy }
    })
  }
  await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps + 1))
  return { status: 'completed', output: finalOutput }
}

/** 非工具响应先按定义输出契约解析，失败进入修复分支，成功进入完成守卫。 */
async function handleFinalText(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  responseText: string,
  emittedAssistantSeq: number
): Promise<LoopOutcome | null> {
  const parsed = await parseFinalOutput(
    state.agent.definition,
    responseText,
    state.agent.isChild,
    state.agent.snapshot,
    state.agent.completionGuard !== undefined
  )
  if (!parsed.ok) {
    return repairRejectedOutput(state, step, turn, responseText, emittedAssistantSeq, parsed)
  }
  return finalizeModelOutput(state, parsed.output)
}

/** 正常响应分支：先把长度续写单独处理，再合并续写片段并分流到工具批次或最终输出。 */
async function handleModelResponse(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  const input = state.agent
  const usageOutcome = await recordUsage(state, response, step.assembled)
  if (usageOutcome) return usageOutcome
  const finishFailure = await finishReasonFailure(input, response)
  if (finishFailure) return finishFailure
  if (response.finishReason === 'length') return continueAfterLength(state, step, turn, response)
  // 上一次长度续写残余与本轮文本合并后再判定工具调用或最终输出；新响应从空续写开始。
  const continuedFromPartial = state.continuationText.length > 0
  const responseText = mergeContinuation(state.continuationText, response.text)
  // 一次非截断响应已经交卷；后续 schema 修复必须从完整新值开始。
  state.continuationText = ''
  if (response.toolCalls.length > 0 && continuedFromPartial) {
    await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
    return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
  }
  await input.emitter.emit({
    kind: 'assistant.message',
    text: responseText,
    toolCalls: response.toolCalls,
    requestHash: turn.requestHash,
    toolSchemaHash: turn.toolSchemaHash,
    request: turn.request,
    stepIndex: step.stepIndex
  })
  const emittedAssistantSeq = input.emitter.state().lastSeq
  if (response.toolCalls.length > 0) {
    return handleToolCallsTurn(state, step, turn, responseText, response.toolCalls, emittedAssistantSeq)
  }
  return handleFinalText(state, step, turn, responseText, emittedAssistantSeq)
}

/** 单轮循环要么返回 run 终态，要么返回 null 让外层继续下一步；所有状态修改留在 state 中。 */
async function runIteration(state: ModelLoopState): Promise<LoopOutcome | null> {
  if (cancelled(state.agent.signal)) return { status: 'cancelled' }
  const prepared = await prepareStep(state)
  if (prepared.kind === 'outcome') return prepared.outcome
  const turn = await prepareTurn(state, prepared.step)
  const chatResult = await requestTurnChat(state, prepared.step, turn)
  if (chatResult.status === 'context_overflow') return handleContextOverflow(state, turn)
  if (chatResult.status !== 'ok') return chatResult
  return handleModelResponse(state, prepared.step, turn, chatResult.response)
}

/** model 模式每轮重新装配上下文并调用模型，直到模型给出无工具调用的结构化输出。 */
export async function runLoop(input: AgentState): Promise<LoopOutcome> {
  if (cancelled(input.signal)) return { status: 'cancelled' }
  if (input.definition.kind === 'workflow') return runToolWorkflow(input)
  if (!input.provider) return { status: 'failed', code: 'AGENT_PROVIDER_REQUIRED' }
  const provider = input.provider
  const resources = await resolveLoopResources(input, provider)
  const state = createModelLoopState(input, provider, resources)
  for (;;) {
    const outcome = await runIteration(state)
    if (outcome) return outcome
  }
}

export type { ContextStepInput }
