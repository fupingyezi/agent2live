import { hashCanonical, type AgentChildResultOutput, type AgentProposalOutput } from '@agent2live/contracts'
import {
  DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  FALLBACK_MAX_OUTPUT_TOKENS,
  resolveMessageBudget
} from '../budget/resolve'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentMessage,
  type AgentProviderCapabilities,
  type NonPipelineAgentDefinition,
  type ProviderChatInput,
  type ProviderChatResult,
  type ProviderToolSpec,
  type ToolWorkflowStep
} from '../contracts'
import { resolveCompactionStrategy } from '../context/compaction-strategy'
import { chronologicalMessages, retainedUserText } from '../context/history'
import {
  createContextManager,
  type AssembledLoopContext,
  type ContextManager,
  type ContextStepInput
} from '../context/manager'
import { compileOutputContract, type CompiledOutputContract } from '../output/contract'
import { toolSpecOf } from '../tools/definition'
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
import { budgetReminderSection, type BudgetStatus } from './step-budget'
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
import { cancelled, checkpointBody, messageBudgetOf, type LoopInput, type LoopOutcome } from './types'

/**
 * 快照输入的步骤只对冻结的 run 快照求值一次：工具调用请求、输入 hash 与重放都只消费
 * 解析后的 JSON，函数本身从不进入持久记录。解析结果不做预校验，仍由工具输入 schema
 * 在正常边界拒绝不合法参数，工作流循环不维护第二套 schema 判断。
 */
function resolveWorkflowStepInput(step: ToolWorkflowStep, snapshot: unknown): unknown {
  return 'inputFromSnapshot' in step ? step.inputFromSnapshot(snapshot) : step.input
}

interface WorkflowStepResult {
  ok: boolean
  output?: unknown
  outcome?: LoopOutcome
}

async function runWorkflowStep(
  input: LoopInput,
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

async function finalizeWorkflow(input: LoopInput, lastOutput: unknown): Promise<LoopOutcome> {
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
async function runToolWorkflow(input: LoopInput): Promise<LoopOutcome> {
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

/** 预算耗尽/墙钟越界的统一失败收敛：先落 budget.exhausted，再落 error 并返回 failed。 */
async function failBudgetExhausted(
  input: LoopInput,
  status: Extract<BudgetStatus, { stage: 'exhausted' }>
): Promise<LoopOutcome> {
  const code = budgetErrorCodeFor(status)
  await input.emitter.emit({ kind: 'budget.exhausted', reason: status.reason, usage: status.usage })
  await input.emitter.emit({ kind: 'error', code, retryable: false })
  return { status: 'failed', code }
}

function budgetErrorCodeFor(status: Extract<BudgetStatus, { stage: 'exhausted' }>): string {
  if (status.reason === 'wall_time') return 'AGENT_BUDGET_WALLTIME'
  if (status.reason === 'rollout_budget') return 'AGENT_BUDGET_ROLLOUT_BUDGET'
  if (status.reason === 'usd') return 'AGENT_BUDGET_USD'
  if (status.reason === 'tokens') return 'AGENT_BUDGET_TOKENS'
  return 'AGENT_BUDGET_EXHAUSTED'
}

interface LoopResources {
  outputContract: CompiledOutputContract
  capabilities: AgentProviderCapabilities | null
  messageBudgetTokens: number
  structuredOutputs: boolean
  maxTokens: number
}

interface ModelLoopState {
  input: LoopInput
  provider: { connectionId: string; modelId: string }
  resources: LoopResources
  history: AgentMessage[]
  toolResultSeqs: Map<string, number>
  runtimeMedia: RuntimeMediaTracker
  assistantSeqs: Map<number, AgentMessage>
  historyOrigins: WeakMap<AgentMessage, number>
  contextManager: ContextManager
  warningAnnounced: boolean
  outputRepairs: number
  outputContinuations: number
  continuationText: string
}

interface StepContext {
  stepInput: {
    steers: string[]
    injected: string[]
    inputIds?: string[]
  }
  stepIndex: number
  assembled: AssembledLoopContext
  budgetReminder: ReturnType<typeof budgetReminderSection>
}

interface TurnRequest {
  stepIndex: number
  request: {
    connectionId: string
    modelId: string
    maxTokens: number
    responseFormat: NonNullable<ProviderChatInput['responseFormat']>
    promptCacheKey?: string
    systemHash: string
    systemPolicyVersion?: string
    contextHash: string
    outputContractHash: string
  }
  requestHash: string
  toolSchemaHash: string
  toolSpecs: ProviderToolSpec[]
  responseFormat: NonNullable<ProviderChatInput['responseFormat']>
  promptCacheKey: string | undefined
  ordered: ReturnType<typeof chronologicalMessages>
  userMessage: AgentMessage | null
  retainedText: string | undefined
  emittedUserSeq: number
}

function maxTokensFor(
  definition: NonPipelineAgentDefinition,
  capabilities: AgentProviderCapabilities | null
): number {
  const requested =
    definition.limits.maxOutputTokens ??
    (capabilities?.maxOutputTokens === undefined
      ? FALLBACK_MAX_OUTPUT_TOKENS
      : Math.min(capabilities.maxOutputTokens, DEFAULT_MODEL_MAX_OUTPUT_TOKENS))
  return capabilities?.maxOutputTokens === undefined
    ? requested
    : Math.min(requested, capabilities.maxOutputTokens)
}

async function resolveLoopResources(
  input: LoopInput,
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
    structuredOutputs: capabilities?.structuredOutputs === true,
    maxTokens: maxTokensFor(input.definition, capabilities)
  }
}

function createLoopContextManager(
  input: LoopInput,
  provider: { connectionId: string; modelId: string },
  resources: LoopResources,
  state: Pick<ModelLoopState, 'history' | 'toolResultSeqs' | 'assistantSeqs' | 'historyOrigins'>
): ContextManager {
  const strategy = resolveCompactionStrategy(
    input.definition.limits.compactionStrategy,
    resources.capabilities
  )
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
    historyOrigins: state.historyOrigins,
    fromIndex: input.historyBaseLength ?? input.initialHistory?.length ?? 0,
    signal: input.signal,
    summary: {
      gateway: input.gateway,
      provider,
      runId: input.runId,
      definitionId: input.definition.id,
      capabilities: resources.capabilities,
      ...(input.definition.limits.maxApiRetries === undefined
        ? {}
        : { maxRetries: input.definition.limits.maxApiRetries }),
      ...(input.definition.limits.apiRetryBaseMs === undefined
        ? {}
        : { baseMs: input.definition.limits.apiRetryBaseMs })
    }
  })
}

function createModelLoopState(
  input: LoopInput,
  provider: { connectionId: string; modelId: string },
  resources: LoopResources
): ModelLoopState {
  const history: AgentMessage[] = [...(input.initialHistory ?? [])]
  const toolResultSeqs = new Map(input.initialToolResultSeqs ?? [])
  const assistantSeqs = new Map<number, AgentMessage>(input.initialAssistantSeqs)
  const historyOrigins = new WeakMap<AgentMessage, number>()
  const stateInput: LoopInput = {
    ...input,
    capabilities: resources.capabilities,
    messageBudgetTokens: resources.messageBudgetTokens,
    historyOrigins
  }
  const baseState = {
    input: stateInput,
    provider,
    resources,
    history,
    toolResultSeqs,
    runtimeMedia: createRuntimeMediaTracker(undefined, input.definition.limits.runtimeMediaMaxSteps),
    assistantSeqs,
    historyOrigins,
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

async function prepareStep(
  state: ModelLoopState
): Promise<{ kind: 'outcome'; outcome: LoopOutcome } | { kind: 'ok'; step: StepContext }> {
  const input = state.input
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
      remainingWallTimeMs: budgetStatus.remainingWallTimeMs,
      remainingTokens: budgetStatus.remainingTokens
    })
  }
  const budgetReminder = budgetReminderSection({ status: budgetStatus })
  // 压缩先于边界检查点：检查点链尾落在压缩事件之后，按它恢复得到同一份历史。
  const compactedAtStep = await state.contextManager.compactAtStep()
  if (!compactedAtStep.ok) {
    await input.emitter.emit({ kind: 'error', code: compactedAtStep.code, retryable: false })
    return { kind: 'outcome', outcome: { status: 'failed', code: compactedAtStep.code } }
  }
  await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps))
  const stepInput = await input.inbox.claim()
  const stepIndex = input.budget.snapshot().steps
  await input.emitter.emit({ kind: 'status', phase: 'thinking', stepIndex })
  const mediaSection = runtimeMediaSection(state.runtimeMedia.latest())
  const assembledResult = await state.contextManager.assembleStep({
    steers: stepInput.steers,
    injected: stepInput.injected,
    ...(mediaSection === null ? {} : { runtimeMedia: mediaSection }),
    ...(budgetReminder === null ? {} : { budgetReminder })
  })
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
    step: { stepInput, stepIndex, assembled: assembledResult.assembled, budgetReminder }
  }
}

function responseFormatOf(
  toolSpecs: readonly ProviderToolSpec[],
  structuredOutputs: boolean,
  outputContract: CompiledOutputContract
): NonNullable<ProviderChatInput['responseFormat']> {
  if (toolSpecs.length > 0) return 'json'
  if (!structuredOutputs) return 'json'
  return {
    type: 'json_schema',
    name: 'agent_output',
    strict: true,
    schema: outputContract.jsonSchema
  }
}

function promptCacheKeyOf(
  capabilities: AgentProviderCapabilities | null,
  systemHash: string,
  outputContractHash: string,
  toolSchemaHash: string
): string | undefined {
  if (capabilities?.promptCache !== true) return undefined
  return hashCanonical({ systemHash, outputContractHash, toolSchemaHash })
}

async function emitStepUserMessage(
  state: ModelLoopState,
  step: StepContext,
  ordered: ReturnType<typeof chronologicalMessages>,
  retainedText: string | undefined
): Promise<number> {
  const input = state.input
  const userMessage = ordered.user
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
    source: messageSource(step.stepInput),
    contextHash: step.assembled.contextHash,
    contextOnly: true,
    ...(retainedText === undefined ? {} : { retainedText }),
    ...(step.stepInput.inputIds && step.stepInput.inputIds.length > 0
      ? { inputIds: [...step.stepInput.inputIds] }
      : {})
  })
  if (step.stepInput.inputIds && step.stepInput.inputIds.length > 0) {
    await input.inbox.consume?.(step.stepInput.inputIds)
  }
  return input.emitter.state().lastSeq
}

async function prepareTurn(state: ModelLoopState, step: StepContext): Promise<TurnRequest> {
  const input = state.input
  const toolSpecs = input.registry
    .listFor(input.allowedTools ?? input.definition.allowedTools)
    .map(toolSpecOf)
  const toolSchemaHash = hashCanonical(toolSpecs)
  const systemHash = hashCanonical(input.definition.systemPolicy)
  const responseFormat = responseFormatOf(
    toolSpecs,
    state.resources.structuredOutputs,
    state.resources.outputContract
  )
  const promptCacheKey = promptCacheKeyOf(
    state.resources.capabilities,
    systemHash,
    state.resources.outputContract.schemaHash,
    toolSchemaHash
  )
  const ordered = chronologicalMessages(step.assembled.messages)
  // 系统提示词与投影 hash 一并进入请求描述：事件流不持久化 system，恢复时只能靠承诺重验。
  const request = {
    connectionId: state.provider.connectionId,
    modelId: state.provider.modelId,
    maxTokens: state.resources.maxTokens,
    responseFormat,
    ...(promptCacheKey === undefined ? {} : { promptCacheKey }),
    systemHash,
    ...(input.definition.systemPolicyVersion === undefined
      ? {}
      : { systemPolicyVersion: input.definition.systemPolicyVersion }),
    contextHash: step.assembled.contextHash,
    outputContractHash: state.resources.outputContract.schemaHash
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
    promptCacheKey,
    ordered,
    userMessage: ordered.user,
    retainedText,
    emittedUserSeq
  }
}

function requestTurnChat(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest
): Promise<ChatAttemptResult> {
  return requestChatWithRetry(state.input, {
    runId: state.input.runId,
    stepIndex: step.stepIndex,
    definitionId: state.input.definition.id,
    connectionId: state.provider.connectionId,
    modelId: state.provider.modelId,
    messages: [...turn.ordered.system, ...turn.ordered.conversation],
    tools: turn.toolSpecs,
    maxTokens: state.resources.maxTokens,
    responseFormat: turn.responseFormat,
    ...(turn.promptCacheKey === undefined ? {} : { promptCacheKey: turn.promptCacheKey })
  })
}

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
  state.historyOrigins.set(contextUser, seq)
}

async function handleContextOverflow(state: ModelLoopState, turn: TurnRequest): Promise<LoopOutcome | null> {
  const overflow = await state.contextManager.compactAfterOverflow()
  if (!overflow.ok) {
    await state.input.emitter.emit({ kind: 'error', code: overflow.code, retryable: false })
    return { status: 'failed', code: overflow.code }
  }
  appendContextUser(state, turn.userMessage, turn.retainedText, turn.emittedUserSeq)
  return null
}

async function recordUsage(
  state: ModelLoopState,
  response: ProviderChatResult,
  assembled: AssembledLoopContext
): Promise<LoopOutcome | null> {
  const input = state.input
  input.budget.resetCompactionFailures()
  input.budget.chargeUsage(response.usage)
  state.contextManager.observeUsage(response.usage, assembled.estimatedTokens)
  await input.emitter.emit({
    kind: 'usage',
    usage: response.usage ?? { inputTokens: null, outputTokens: null, costUsd: null }
  })
  // 这次响应可能刚好把账本或预算推过上限：在当前记账边界中止，不再发起下一次请求。
  const afterUsage = input.budget.status()
  if (afterUsage.stage === 'exhausted') return failBudgetExhausted(input, afterUsage)
  return null
}

async function continueAfterLength(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  const input = state.input
  if (state.outputContinuations >= (input.definition.limits.maxOutputContinuations ?? 3)) {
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
    state.historyOrigins.set(continuationMessage, continuationSeq)
    state.assistantSeqs.set(continuationSeq, continuationMessage)
  }
  const continuationPrompt: AgentMessage = { role: 'user', text: OUTPUT_CONTINUATION_PROMPT }
  state.history.push(continuationPrompt)
  await input.emitter.emit({
    kind: 'user.message',
    message: { text: OUTPUT_CONTINUATION_PROMPT, images: [] },
    source: 'repair',
    contextHash: step.assembled.contextHash
  })
  state.historyOrigins.set(continuationPrompt, input.emitter.state().lastSeq)
  return null
}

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
  state.historyOrigins.set(assistant, emittedAssistantSeq)
  state.assistantSeqs.set(emittedAssistantSeq, assistant)
  return runToolBatches(
    state.input,
    toolCalls,
    step.stepIndex,
    state.history,
    step.assembled.estimatedTokens,
    state.toolResultSeqs,
    state.runtimeMedia
  )
}

async function repairRejectedOutput(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  responseText: string,
  emittedAssistantSeq: number,
  parsed: Extract<Awaited<ReturnType<typeof parseFinalOutput>>, { ok: false }>
): Promise<LoopOutcome | null> {
  const input = state.input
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
  state.outputRepairs += 1
  appendContextUser(state, turn.userMessage, retainedUserText(step.stepInput), turn.emittedUserSeq)
  const rejectedAssistant: AgentMessage = { role: 'assistant', text: responseText }
  state.history.push(rejectedAssistant)
  state.historyOrigins.set(rejectedAssistant, emittedAssistantSeq)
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
  state.historyOrigins.set(repair, input.emitter.state().lastSeq)
  return null
}

async function finalizeModelOutput(
  state: ModelLoopState,
  output: Extract<Awaited<ReturnType<typeof parseFinalOutput>>, { ok: true }>['output']
): Promise<LoopOutcome> {
  const input = state.input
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

async function handleFinalText(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  responseText: string,
  emittedAssistantSeq: number
): Promise<LoopOutcome | null> {
  const parsed = await parseFinalOutput(
    state.input.definition,
    responseText,
    state.input.isChild,
    state.input.snapshot,
    state.input.completionGuard !== undefined
  )
  if (!parsed.ok) {
    return repairRejectedOutput(state, step, turn, responseText, emittedAssistantSeq, parsed)
  }
  return finalizeModelOutput(state, parsed.output)
}

async function handleModelResponse(
  state: ModelLoopState,
  step: StepContext,
  turn: TurnRequest,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  const input = state.input
  const usageOutcome = await recordUsage(state, response, step.assembled)
  if (usageOutcome) return usageOutcome
  const finishFailure = await finishReasonFailure(input, response)
  if (finishFailure) return finishFailure
  if (response.finishReason === 'length') return continueAfterLength(state, step, turn, response)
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

async function runIteration(state: ModelLoopState): Promise<LoopOutcome | null> {
  if (cancelled(state.input.signal)) return { status: 'cancelled' }
  const prepared = await prepareStep(state)
  if (prepared.kind === 'outcome') return prepared.outcome
  const turn = await prepareTurn(state, prepared.step)
  const chatResult = await requestTurnChat(state, prepared.step, turn)
  if (chatResult.status === 'context_overflow') return handleContextOverflow(state, turn)
  if (chatResult.status !== 'ok') return chatResult
  return handleModelResponse(state, prepared.step, turn, chatResult.response)
}

/** model 模式每轮重新装配上下文并调用模型，直到模型给出无工具调用的结构化输出。 */
export async function runLoop(input: LoopInput): Promise<LoopOutcome> {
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
