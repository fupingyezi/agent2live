import {
  hashCanonical,
  type AgentChildResultOutput,
  type AgentOutput,
  type AgentProposalOutput
} from '@agent2live/contracts'
import type { BudgetLedger } from '../budget/ledger'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentBudgetReason,
  type AgentChunkBody,
  type AgentDefinition,
  type AgentMessage,
  type AgentOutputIssue,
  type AgentProviderGateway,
  type AgentUsage,
  type ApprovalProofBindings,
  type CheckpointBudget,
  type Clock,
  type ContextSection,
  type ContextTruncation,
  type MediaResolver,
  type PolicyContext,
  type PolicyDecision,
  type PolicyEngine,
  type ProviderChatInput,
  type PermissionCapability,
  type PermissionDecision,
  type ProviderChatResult,
  type ProviderToolCall,
  type ScopeBinding,
  type ToolInvocationRecorder,
  type ToolWorkflowStep
} from '../contracts'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../context/tokens'
import type { ChunkEmitter } from '../events/emitter'
import { pause } from '../harness/timing'
import type { ApprovalGate, ApprovalResult } from '../interaction/approval'
import { compileOutputContract, type CompiledOutputContract } from '../output/contract'
import {
  applyCompaction,
  compactAssistantHistory,
  compactHistory,
  compactedToolResultText
} from '../persistence/compaction'
import {
  createAgentOperation,
  updateAgentOperation,
  type AgentOperation,
  type AgentOperationPatch
} from '../operations/model'
import { operationPresentation } from '../operations/presentation'
import {
  AGENT_TOOL_OUTPUT_LIMIT,
  AGENT_TOOL_RESULT_MESSAGE_LIMIT,
  toolSpecOf,
  type ToolMediaOutput
} from '../tools/definition'
import type { ExecuteOutcome, PreparedToolCall, ToolRegistry } from '../tools/registry'
import {
  apiRetryDelay,
  apiRetryInfo,
  DEFAULT_API_RETRY_BASE_MS,
  DEFAULT_MAX_API_RETRIES
} from './provider-retry'

/** 单批并发的 safe 工具上限：限制同时打开的副作用窗口与首帧事件延迟。 */
export const MAX_PARALLEL_SAFE_TOOLS = 4

/** 一步工具最多带回几张图：一次前后对比加一张局部裁剪即可覆盖自检需要。 */
export const RUNTIME_MEDIA_MAX_PER_STEP = 4

/** 图片只保留最近几步：更早的图对当前判断没有增量，还会挤占上下文预算。 */
export const RUNTIME_MEDIA_MAX_STEPS = 2

export { AGENT_TOOL_RESULT_MESSAGE_LIMIT } from '../tools/definition'

/**
 * 运行中产出的图按步累积：每步截断到上限，整体只留最近几步，读取时按 assetId 去重。
 * 去重保留最新的那条，避免同一张图重复出现让模型误判成新版本。
 */
export interface RuntimeMediaLedger {
  push(items: readonly ToolMediaOutput[]): void
  latest(): ToolMediaOutput[]
}

export function createRuntimeMediaLedger(
  maxPerStep = RUNTIME_MEDIA_MAX_PER_STEP,
  maxSteps = RUNTIME_MEDIA_MAX_STEPS
): RuntimeMediaLedger {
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

export interface StepInbox {
  claim():
    | { steers: string[]; injected: string[]; inputIds?: string[] }
    | Promise<{ steers: string[]; injected: string[]; inputIds?: string[] }>
  consume?(inputIds: readonly string[]): void | Promise<void>
}

/** 单 run 的默认 token 软收尾线：只约束成本，不按执行次数判死。 */
export const DEFAULT_SOFT_STOP_TOKENS = 200_000

/** 未声明输出预算时给高能力模型的默认上限；未知模型仍回落到保守值。 */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 65_536

/** Provider 未声明输出上限时使用的保守请求值。 */
export const FALLBACK_MAX_OUTPUT_TOKENS = 12_000

/** 墙钟软收尾线默认占硬墙钟的 80%，剩余时间留给收尾回合。 */
export const DEFAULT_SOFT_STOP_WALL_TIME_RATIO = 0.8

/** 达到软收尾线 80% 时发一次预算提示，让模型提前收敛。 */
export const BUDGET_WARNING_RATIO = 0.8

/** 预算判定的三档动作：warning 只提示，soft_stop 禁工具收尾，hard_stop 终止。 */
export type BudgetStage = 'ok' | 'warning' | 'soft_stop' | 'hard_stop'

interface BudgetStatusFields {
  usage: CheckpointBudget
  /** 距硬墙钟的剩余毫秒数；硬停时为 0。 */
  remainingWallTimeMs: number
  /** 距 token 软收尾线的剩余量；用于警告注入。 */
  remainingTokens: number
}

export type BudgetStatus =
  | ({ stage: 'ok'; reason: null } & BudgetStatusFields)
  | ({ stage: Exclude<BudgetStage, 'ok'>; reason: AgentBudgetReason } & BudgetStatusFields)

/** 预算只读取与记账；是否收尾由循环决定，预算本身从不终止 run。 */
export interface RunBudget {
  advanceStep(): void
  advanceToolCall(): void
  chargeUsage(usage: AgentUsage | null): void
  status(): BudgetStatus
  /** 固化软收尾原因：收尾期间的额外消耗不会改写起因，检查点也用它恢复。 */
  markSoftStop(reason: AgentBudgetReason): void
  snapshot(): CheckpointBudget
}

/** 恢复参数：计数从最近检查点继续，墙钟始终从 run 创建时间起算。 */
export interface RunBudgetOptions {
  ledger?: BudgetLedger
  initial?: CheckpointBudget
  startedAt?: number
}

/**
 * 预算以成本为边界：token 账本、单 run token 与可选的美元预算触发软收尾；
 * 墙钟分软硬两线；步数与工具调用只记账，供事件审计与 UI 展示。
 */
export function createRunBudget(
  limits: AgentDefinition['limits'],
  clock: Clock,
  options: RunBudgetOptions = {}
): RunBudget {
  let steps = options.initial?.steps ?? 0
  let toolCalls = options.initial?.toolCalls ?? 0
  let inputTokens = options.initial?.inputTokens ?? 0
  let outputTokens = options.initial?.outputTokens ?? 0
  let costUsd = options.initial?.costUsd ?? 0
  let softStopReason = options.initial?.softStop ?? null
  const startedAt = options.startedAt ?? clock.now()
  const softStopWallTimeMs =
    limits.maxWallTimeMs * (limits.softStopWallTimeRatio ?? DEFAULT_SOFT_STOP_WALL_TIME_RATIO)
  const warningWallTimeMs = softStopWallTimeMs * BUDGET_WARNING_RATIO
  const softStopTokens = limits.softStopTokens ?? DEFAULT_SOFT_STOP_TOKENS

  const usedTokens = (): number => inputTokens + outputTokens
  const costUsed = (): number => (limits.costBudget?.meter === 'usd' ? costUsd : usedTokens())
  const costExhausted = (): boolean =>
    limits.costBudget !== undefined && costUsed() >= limits.costBudget.limit

  const snapshot = (): CheckpointBudget => ({
    steps,
    toolCalls,
    inputTokens,
    outputTokens,
    costUsd,
    ...(softStopReason === null ? {} : { softStop: softStopReason })
  })

  return {
    advanceStep() {
      steps += 1
    },
    advanceToolCall() {
      toolCalls += 1
    },
    chargeUsage(usage) {
      if (!usage) return
      inputTokens += usage.inputTokens ?? 0
      outputTokens += usage.outputTokens ?? 0
      costUsd += usage.costUsd ?? 0
      options.ledger?.charge(usage)
    },
    status() {
      const elapsed = clock.now() - startedAt
      const remainingWallTimeMs = Math.max(0, limits.maxWallTimeMs - elapsed)
      const usage = snapshot()
      const softStop = (reason: AgentBudgetReason): BudgetStatus => ({
        stage: 'soft_stop',
        reason,
        usage,
        remainingWallTimeMs,
        remainingTokens: Math.max(0, softStopTokens - usedTokens())
      })
      const warning = (reason: AgentBudgetReason): BudgetStatus => ({
        stage: 'warning',
        reason,
        usage,
        remainingWallTimeMs,
        remainingTokens: Math.max(0, softStopTokens - usedTokens())
      })
      if (elapsed > limits.maxWallTimeMs) {
        return {
          stage: 'hard_stop',
          reason: 'wall_time',
          usage,
          remainingWallTimeMs: 0,
          remainingTokens: Math.max(0, softStopTokens - usedTokens())
        }
      }
      // 已固化原因的收尾优先于重新判定：记账继续增长也不会改写收尾起因。
      if (softStopReason !== null) return softStop(softStopReason)
      if (elapsed >= softStopWallTimeMs) return softStop('wall_time')
      if (options.ledger?.exhausted()) return softStop('ledger')
      if (costExhausted()) return softStop('cost')
      if (usedTokens() >= softStopTokens) return softStop('tokens')
      if (options.ledger?.nearExhaustion(BUDGET_WARNING_RATIO)) return warning('ledger')
      if (elapsed >= warningWallTimeMs) return warning('wall_time')
      if (limits.costBudget !== undefined && costUsed() >= limits.costBudget.limit * BUDGET_WARNING_RATIO) {
        return warning('cost')
      }
      if (usedTokens() >= softStopTokens * BUDGET_WARNING_RATIO) return warning('tokens')
      return {
        stage: 'ok',
        reason: null,
        usage,
        remainingWallTimeMs,
        remainingTokens: Math.max(0, softStopTokens - usedTokens())
      }
    },
    markSoftStop(reason) {
      if (softStopReason === null) softStopReason = reason
    },
    snapshot
  }
}

function budgetLabel(reason: AgentBudgetReason): string {
  if (reason === 'wall_time') return '运行时间'
  if (reason === 'ledger') return '共享 token 账本'
  if (reason === 'cost') return '成本预算'
  return '单 run token'
}

/**
 * 预算提示节：警告时给出剩余额度引导模型收敛；收尾时明确禁用工具并要求立即输出。
 * 该节随步重算，与运行期媒体一样只在有话说时出现。
 */
function budgetNoticeSection(input: {
  wrapUpReason: AgentBudgetReason | null
  status: BudgetStatus
}): ContextSection | null {
  if (input.wrapUpReason !== null) {
    return {
      id: 'budget',
      kind: 'summary',
      text: [
        `预算已到达收尾线（${budgetLabel(input.wrapUpReason)}）。`,
        '本轮起禁止调用工具；立即基于已有信息输出符合 output contract 的最终 JSON，不要再请求更多数据。'
      ].join('\n')
    }
  }
  if (input.status.stage === 'warning') {
    return {
      id: 'budget',
      kind: 'summary',
      text: `预算接近上限（${budgetLabel(input.status.reason)}）：剩余墙钟约 ${Math.ceil(input.status.remainingWallTimeMs / 1000)} 秒，剩余 token 约 ${input.status.remainingTokens}。请收敛验证并尽快给出最终结果。`
    }
  }
  return null
}

/** 预算原因到稳定错误码：只在收尾失败或越过硬线时使用。 */
export function budgetErrorCode(reason: AgentBudgetReason | null): string {
  if (reason === 'wall_time') return 'AGENT_BUDGET_WALLTIME'
  if (reason === 'ledger') return 'AGENT_BUDGET_LEDGER'
  return 'AGENT_BUDGET_COST'
}

export type LoopOutcome =
  | { status: 'completed'; output: AgentOutput | null }
  | { status: 'failed'; code: string }
  | { status: 'unknown_outcome'; code: string }
  | { status: 'cancelled' }

const OUTPUT_CONTINUATION_PROMPT = [
  'Your previous response reached the Provider output limit.',
  'Continue the same JSON value exactly where it stopped.',
  'Do not repeat the prefix. Do not include markdown, commentary or a new explanation.',
  'If you were forming a tool call, return a smaller, complete tool call instead.'
].join(' ')

/** 续写重复累计前缀时保留一份，避免拼成两个 JSON 对象。 */
function mergeContinuation(prefix: string, suffix: string): string {
  if (prefix.length === 0) return suffix
  if (suffix.startsWith(prefix)) return suffix
  return prefix + suffix
}

/** 完成守卫的判定结果：拒绝时携带稳定错误码，降级时携带导致降级的子 run 列表。 */
export type CompletionGuardResult =
  | { ok: true; degradedBy?: string[] }
  | { ok: false; code: string; details?: unknown }

export interface LoopInput {
  runId: string
  /** run 创建时固定的资源作用域；工具解析出的根 scope 必须与它一致。 */
  scope: { kind: string; id: string }
  definition: AgentDefinition
  snapshot: unknown
  registry: ToolRegistry
  gateway: AgentProviderGateway
  provider: { connectionId: string; modelId: string } | null
  emitter: ChunkEmitter
  inbox: StepInbox
  clock: Clock
  media: MediaResolver
  budget: RunBudget
  signal: AbortSignal
  baseHashes: Record<string, string>
  invocations: ToolInvocationRecorder
  policy: PolicyEngine
  /** 宿主按能力读取当前权限策略；缺省时不启用 capability 判定。 */
  permissionResolver?: (capability: PermissionCapability) => PermissionDecision
  approvalGate?: ApprovalGate
  /** 子 run 的最终输出是 child result；只有 depth 0 的 run 输出 proposal。 */
  isChild: boolean
  /** 最终输出前的完成守卫；拒绝时不发 proposal 也不返回输出。 */
  completionGuard?: () => Promise<CompletionGuardResult>
  /** warning 阶段冻结的高成本工具；由宿主按定义声明，不在模型步内动态推断。 */
  budgetFrozenToolIds?: ReadonlySet<string> | undefined
  /** 模型准备收尾时等待活跃子 run，并返回需要注入的结算通知。 */
  childBarrier?: () => Promise<
    { status: 'ready'; notices: string[]; acknowledgedCallIds: string[] } | { status: 'cancelled' }
  >
  /** 恢复时从持久事件重建的历史；新 run 为空，循环从它继续累积。 */
  initialHistory?: AgentMessage[]
  /** 恢复时从事件重建的 assistant.message seq → 消息映射，供压缩定位。 */
  initialAssistantSeqs?: ReadonlyMap<number, AgentMessage>
  /** 会话前缀条数：步骤边界压缩只折叠本 run 追加的历史，前缀永远保持原样。 */
  historyBaseLength?: number
  /** 本 run 已持久化的工具结果 seq；恢复后旧结果仍参与同一份最近窗口。 */
  initialToolResultSeqs?: ReadonlyMap<string, number>
  /** 检查点记录的快照引用 hash；null 表示上下文内联在 run 行里。 */
  snapshotRefHash?: string | null
  /** 绑定 Skill 的指令摘要；每步装配都原样附加，本身不参与预算截断。 */
  skillSections?: ContextSection[]
  /** 绑定 Skill 后实际可调用的工具集；Skill 只能收窄定义白名单。 */
  allowedTools?: readonly string[]
  /** 本次定义的结构化输出契约；由 harness 从 outputSchema 预先编译。 */
  outputContract?: CompiledOutputContract
  assemble: (input: {
    definition: AgentDefinition
    snapshot: unknown
    steers: readonly string[]
    injected: readonly string[]
    history: AgentMessage[]
    skillSections?: ContextSection[]
    /** 运行中工具产出的图；投影按启动快照求值，只有这里能把新图带进下一步。 */
    runtimeMedia?: ContextSection
    /** 预算警告或收尾指令；随步重算，不进入投影与检查点。 */
    budgetNotice?: ContextSection
    outputContract?: CompiledOutputContract
  }) => Promise<{
    messages: AgentMessage[]
    contextHash: string
    estimatedTokens: number
    truncations: ContextTruncation[]
  }>
}

/**
 * 模型可见的工具结果受可见字节上限约束；持久 tool.result 仍是完整结果，
 * 超限时只返回带 readWith/callId 的合法 JSON 占位，模型可按需读回全文。
 */
function toolResultMessage(input: LoopInput, call: ProviderToolCall, result: unknown): AgentMessage {
  const full = JSON.stringify(result)
  const limit = input.definition.limits.toolResultModelVisibleBytes ?? AGENT_TOOL_OUTPUT_LIMIT
  if (Buffer.byteLength(full, 'utf8') <= limit) {
    return { role: 'tool', toolCallId: call.id, text: full }
  }
  return {
    role: 'tool',
    toolCallId: call.id,
    text: JSON.stringify({
      truncated: true,
      callId: call.id,
      readWith: 'agent.tool_result.read',
      bytes: Buffer.byteLength(full, 'utf8'),
      preview: full.slice(0, Math.max(0, limit - 512))
    })
  }
}

/**
 * tool.result 的持久 seq 是压缩事件定位结果的唯一依据：发射完成后立即记录，
 * 只有本 run 记录过的调用才可能被折叠。
 */
async function emitToolResult(
  input: LoopInput,
  callId: string,
  result: unknown,
  toolResultSeqs?: Map<string, number>
): Promise<void> {
  await input.emitter.emit({ kind: 'tool.result', callId, result })
  toolResultSeqs?.set(callId, input.emitter.state().lastSeq)
}

/**
 * 步骤边界压缩：超过阈值时把本 run 较早的工具结果折叠为占位文本。
 * 只作用于本 run 记录过 seq 的结果；没有实际替换时不发事件，重复边界因此幂等。
 */
async function compactHistoryAtStep(
  input: LoopInput,
  history: AgentMessage[],
  toolResultSeqs: ReadonlyMap<string, number>,
  assistantSeqs: ReadonlyMap<number, AgentMessage>,
  historyBaseLength: number
): Promise<void> {
  const contextBudgetTokens = input.definition.limits.contextBudgetTokens
  const plan = compactHistory({
    history,
    toolResultSeqs,
    ...(contextBudgetTokens === undefined ? {} : { contextBudgetTokens }),
    fromIndex: historyBaseLength
  })
  if (plan) {
    await input.emitter.emit({
      kind: 'context.compacted',
      fromSeq: plan.fromSeq,
      toSeq: plan.toSeq,
      replacedToolResults: plan.replacedCallIds.length,
      replacedCallIds: plan.replacedCallIds
    })
  }
  const assistantPlan = compactAssistantHistory({
    history,
    assistantSeqs,
    ...(contextBudgetTokens === undefined ? {} : { contextBudgetTokens })
  })
  if (assistantPlan.replacedSeqs.length > 0) {
    await input.emitter.emit({
      kind: 'context.assistant_compacted',
      replacedAssistantSeqs: assistantPlan.replacedSeqs,
      freedTokens: assistantPlan.freedTokens
    })
  }
}

/**
 * 装配结果按 system、当前用户消息、既有历史的顺序返回；Provider 请求改按时间顺序排列，
 * 当前用户消息移到历史之后，使同一份顺序也能从持久消息事件逐条重建。
 */
function chronologicalMessages(messages: AgentMessage[]): {
  system: AgentMessage[]
  conversation: AgentMessage[]
  user: AgentMessage | null
} {
  const system: AgentMessage[] = []
  const rest: AgentMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') system.push(message)
    else if (!message.contextOnly) rest.push(message)
  }
  const user = rest[0]
  if (!user || user.role !== 'user') return { system, conversation: rest, user: null }
  return { system, conversation: [...rest.slice(1), user], user }
}

/** 旧装配消息只保留用户转向和补充事实；投影、媒体与输出契约由下一步重新装配。 */
function historyForNextStep(history: readonly AgentMessage[]): AgentMessage[] {
  const next: AgentMessage[] = []
  for (const message of history) {
    if (!message.contextOnly) {
      next.push(message)
      continue
    }
    const retainedText = message.retainedText?.trim() ?? ''
    if (retainedText.length > 0) {
      next.push({ role: 'user', text: retainedText })
    }
  }
  return next
}

function retainedUserText(input: {
  steers: readonly string[]
  injected: readonly string[]
}): string | undefined {
  const parts = [
    ...(input.injected.length > 0
      ? [`## 用户补充上下文\n${input.injected.map((text) => `- ${text}`).join('\n')}`]
      : []),
    ...(input.steers.length > 0
      ? [`## 用户转向指示\n${input.steers.map((text) => `- ${text}`).join('\n')}`]
      : [])
  ]
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function cancelled(signal: AbortSignal): boolean {
  return signal.aborted
}

/**
 * 步骤边界快照：stepIndex 是边界之后将要执行的步骤序号，链位置、投影版本与输入基底一并固化。
 * id 由边界序号与链尾 seq 组成，同一 run 内不会重复且无需额外发号。
 */
function checkpointBody(input: LoopInput, stepIndex: number): AgentChunkBody {
  const state = input.emitter.state()
  const projection = input.definition.projection
  return {
    kind: 'checkpoint',
    checkpointId: `cp_${stepIndex}_${state.lastSeq}`,
    stepIndex,
    lastSeq: state.lastSeq,
    lastHash: state.lastHash,
    projection: projection ? { id: projection.id, version: projection.version } : null,
    baseHashes: input.baseHashes,
    budget: input.budget.snapshot(),
    snapshotRefHash: input.snapshotRefHash ?? null
  }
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
 * 审批拒绝、超时与 proof 失败都落在同一终态：工具不执行，结果作为可继续的模型输入返回。
 * 结果事件由记录阶段按原调用顺序补发，拒绝本身只推进审计终态。
 */
async function denyAfterApproval(
  input: LoopInput,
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
 * 审批返回时 run 已经中断：证明不再驱动执行，调用按取消收敛并留下可对账的终态。
 * 返回 cancelled 让宿主把 run 收敛为取消，而不是把中断误报成工具失败。
 */
async function cancelAfterApproval(input: LoopInput, recordId: string): Promise<InvocationAuthorization> {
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
async function resolveBindingOf(input: LoopInput, prepared: PreparedToolCall): Promise<ScopeBinding | null> {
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
    proof: prepared.proof,
    ...(prepared.scope ? { scope: prepared.scope } : {})
  }
}

/** 工具声明多个权限能力时取最严格结果；策略在每次判定时现读，不随 run 冻结。 */
function permissionOf(input: LoopInput, prepared: PreparedToolCall): PolicyContext['permission'] {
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
async function evaluatePolicy(input: LoopInput, prepared: PreparedToolCall): Promise<PolicyDecision> {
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

/**
 * proof 只在审批后重验通过后消费；门不提供消费能力或缺失 proofId 按证明无效拒绝，
 * 消费失败沿用服务抛出的错误码。返回 null 表示证明已消费，可以进入执行。
 */
async function consumeProofOf(
  input: LoopInput,
  recordId: string,
  proofId: string | null,
  bindings: ApprovalProofBindings
): Promise<InvocationAuthorization | null> {
  const gate = input.approvalGate
  if (proofId === null || !gate?.consumeProof) {
    return denyAfterApproval(input, recordId, 'AGENT_APPROVAL_PROOF_INVALID')
  }
  try {
    await gate.consumeProof(proofId, bindings)
  } catch (error) {
    const code = error instanceof AgentRuntimeError ? error.code : 'SYS_INTERNAL'
    return denyAfterApproval(input, recordId, code)
  }
  return null
}

/** 有副作用/外部成本的工具默认视为高成本；宿主名单可再补充自定义工具。 */
function isHighCostTool(input: LoopInput, toolId: string): boolean {
  if (input.budgetFrozenToolIds?.has(toolId) === true) return true
  const sideEffect = input.registry.resolve(toolId)?.sideEffect
  return sideEffect === 'external' || sideEffect === 'workspace-write'
}

/** warning 档的降本动作：定义开启冻结时拒绝高成本工具，其余交给策略引擎。 */
async function decideInvocationPolicy(input: LoopInput, prepared: PreparedToolCall): Promise<PolicyDecision> {
  if (
    input.definition.limits.budgetWarningFreezeTools === true &&
    input.budget.status().stage === 'warning' &&
    isHighCostTool(input, prepared.toolId)
  ) {
    return { outcome: 'deny', rule: 'BUDGET_FROZEN', code: 'AGENT_TOOL_FROZEN_BY_BUDGET' }
  }
  return evaluatePolicy(input, prepared)
}

/**
 * 策略是执行前的唯一放行点：拒绝不创建生命周期，只落一行终态审计；
 * 放行或待审才 begin，审批通过后重验作用域与基底，需要 proof 时再单次消费。
 * 返回 ready 表示授权完成，started 由实际的批次启动点推进。
 */
async function authorizeInvocation(
  input: LoopInput,
  call: ProviderToolCall,
  prepared: PreparedToolCall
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
    // 审批与 proof 必须绑定同一份服务端计算值：状态基底 hash 与工具输入 hash 都由循环提供。
    const stateHash = hashCanonical(input.baseHashes)
    const contentHash = hashCanonical(prepared.parsedInput)
    let approval: ApprovalResult
    try {
      approval = await input.approvalGate.request({
        runId: input.runId,
        toolCallRecordId: recordId,
        toolId: prepared.toolId,
        toolCallId: call.id,
        inputHash: prepared.inputHash,
        stateHash,
        contentHash,
        requiresProof: decision.requiresProof,
        signal: input.signal
      })
    } catch (error) {
      const cancelledNow = cancelled(input.signal)
      let code = 'SYS_INTERNAL'
      if (cancelledNow) code = 'AGENT_RUN_CANCELLED'
      else if (error instanceof AgentRuntimeError) code = error.code
      await input.invocations.mark(recordId, 'denied', {
        errorCode: code,
        finishedAt: input.clock.now()
      })
      if (cancelledNow) return { kind: 'cancelled', result: denial(code) }
      throw error
    }
    if (approval.decision === 'denied') return denyAfterApproval(input, recordId)
    // 批准只覆盖挂起本身：中断在批准之后到达时不能再消费证明或执行副作用。
    if (cancelled(input.signal)) return cancelAfterApproval(input, recordId)
    // 审批等待期间宿主可能已把资源移出 scope 或改写基底；批准不能覆盖重验出的 deny，
    // 否则批准会变成绕过作用域的后门。重验拒绝同样落 decided 事件，审计按规则归因。
    const fresh = await evaluatePolicy(input, prepared)
    if (fresh.outcome === 'deny') {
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
    if (decision.requiresProof) {
      const proofFailure = await consumeProofOf(input, recordId, approval.proofId, {
        toolCallId: call.id,
        stateHash,
        contentHash
      })
      if (proofFailure) return proofFailure
    }
  }
  // 启动前的最后一道检查：中断已在批准或证明消费之后到达时，不把调用推进到执行。
  if (cancelled(input.signal)) return cancelAfterApproval(input, recordId)
  return { kind: 'ready', recordId }
}

/** 执行结果只推进一次终态；outputHash 与错误码按成功与否分别写入。 */
async function finishInvocation(input: LoopInput, recordId: string, outcome: ExecuteOutcome): Promise<void> {
  await input.invocations.mark(
    recordId,
    outcome.ok ? 'succeeded' : 'failed',
    outcome.ok
      ? { outputHash: outcome.outputHash, finishedAt: input.clock.now() }
      : { errorCode: outcome.code, finishedAt: input.clock.now() }
  )
}

/** 转向优先于补充上下文：同时存在时，用户的最新指示决定本轮消息来源。 */
function messageSource(input: {
  steers: readonly string[]
  injected: readonly string[]
}): 'input' | 'steer' | 'inject' {
  if (input.steers.length > 0) return 'steer'
  if (input.injected.length > 0) return 'inject'
  return 'input'
}

function resolveVersion(input: LoopInput, toolId: string): string {
  return input.registry.resolve(toolId)?.version ?? '1.0.0'
}

/** 未注册或未声明并发类别的工具按 exclusive 处理：无法证明可并行时不并行。 */
function concurrencyOf(input: LoopInput, call: ProviderToolCall): 'safe' | 'exclusive' {
  return input.registry.resolve(call.name)?.concurrency ?? 'exclusive'
}

/** 连续 safe 调用合成一批；exclusive 调用单独成批，充当前后批次之间的屏障。 */
function toolGroupAt(
  input: LoopInput,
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
  operation: AgentOperation
  outcome: ExecuteOutcome | null
}

/** 无需执行的终态结果：参数校验失败、策略拒绝或取消。 */
interface ResultSlot {
  readonly kind: 'result'
  readonly call: ProviderToolCall
  readonly result: ToolDenial
  operation: AgentOperation
}

type ToolSlot = ExecutableSlot | ResultSlot

type ToolAttempt =
  | { kind: 'ready'; slot: ExecutableSlot }
  | { kind: 'denied'; slot: ResultSlot }
  | { kind: 'prepare_failed'; slot: ResultSlot }
  | { kind: 'cancelled'; slot: ResultSlot }

function toolArguments(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}

function operationForCall(
  input: LoopInput,
  call: ProviderToolCall,
  stepIndex: number,
  parsedInput: unknown
): AgentOperation {
  const spec = input.registry.resolve(call.name)
  const presentation = operationPresentation(call.name, parsedInput, 'pending', spec?.presentation)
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

async function changeOperation(
  input: LoopInput,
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
async function prepareInvocation(
  input: LoopInput,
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
  const operation = operationForCall(
    input,
    call,
    stepIndex,
    prepared.ok ? prepared.call.parsedInput : toolArguments(call.argumentsJson)
  )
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
  const authorization = await authorizeInvocation(input, call, prepared.call)
  if (authorization.kind !== 'ready') {
    return {
      kind: authorization.kind,
      slot: { kind: 'result', call, result: authorization.result, operation }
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
      operation,
      outcome: null
    }
  }
}

/** started 状态先落库再发事件：事件出现时审计已能对账，执行体随后才能启动。 */
async function startSlot(input: LoopInput, slot: ExecutableSlot): Promise<void> {
  await input.invocations.mark(slot.recordId, 'started')
  slot.operation = await changeOperation(input, slot.operation, {
    status: 'running',
    startedAt: slot.operation.startedAt ?? input.clock.now()
  })
  await input.emitter.emit({ kind: 'tool.call.started', callId: slot.call.id })
}

async function executeSlot(input: LoopInput, slot: ExecutableSlot): Promise<ExecuteOutcome> {
  const outcome = await input.registry.executePrepared(slot.prepared, {
    runId: input.runId,
    callId: slot.call.id,
    signal: input.signal,
    clock: input.clock,
    budget: { remainingContextTokens: slot.remainingContextTokens }
  })
  slot.outcome = outcome
  return outcome
}

/**
 * 结果按原调用顺序落一次：可执行调用先推进终态，再发 completed/result 并追加工具消息；
 * 无需执行的结果只补发 result 与消息，让模型看到的工具消息序列保持连续。
 */
async function recordSlot(
  input: LoopInput,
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
        status: slot.result.code === 'AGENT_RUN_CANCELLED' ? 'cancelled' : failed ? 'failed' : 'completed',
        endedAt: input.clock.now(),
        errorCode: failed ? slot.result.code : null
      },
      'finished'
    )
    await emitToolResult(input, slot.call.id, slot.result, toolResultSeqs)
    history?.push(toolResultMessage(input, slot.call, slot.result))
    return null
  }
  const outcome = slot.outcome
  if (outcome === null) throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'OUTCOME_MISSING' })
  await finishInvocation(input, slot.recordId, outcome)
  slot.operation = await changeOperation(
    input,
    slot.operation,
    {
      status: outcome.ok ? 'completed' : 'failed',
      endedAt: input.clock.now(),
      errorCode: outcome.ok ? null : outcome.code
    },
    'finished'
  )
  await input.emitter.emit({ kind: 'tool.call.completed', callId: slot.call.id })
  const result = outcome.ok
    ? { ok: true, output: outcome.output }
    : { ok: false, code: outcome.code, detail: outcome.detail ?? null }
  await emitToolResult(input, slot.call.id, result, toolResultSeqs)
  history?.push(toolResultMessage(input, slot.call, result))
  return outcome
}

/** 授权完成但批次在启动前中断：调用不再执行，按取消留下终态结果而不是悬空的 started。 */
async function settleCancelledSlot(
  input: LoopInput,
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
      status: 'cancelled',
      endedAt: input.clock.now(),
      errorCode: result.code
    },
    'finished'
  )
  await emitToolResult(input, slot.call.id, result, toolResultSeqs)
  history?.push(toolResultMessage(input, slot.call, result))
}

interface RecordedOutcomes {
  unknownCode: string | null
  askTimedOutCode: string | null
  cancelled: boolean
}

/**
 * 记录阶段不截断：已执行的调用必须与 started 事件配对，否则恢复会把 run 判成不可判定。
 * 每个结果记录前重读中断状态，只决定 run 的终态，不跳过本批剩余结果。
 */
async function recordSlots(
  input: LoopInput,
  slots: readonly ToolSlot[],
  history: AgentMessage[],
  toolResultSeqs?: Map<string, number>
): Promise<RecordedOutcomes> {
  const recorded: RecordedOutcomes = {
    unknownCode: null,
    askTimedOutCode: null,
    cancelled: false
  }
  for (const slot of slots) {
    if (cancelled(input.signal)) recorded.cancelled = true
    const outcome = await recordSlot(input, slot, history, toolResultSeqs)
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
  input: LoopInput,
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
function collectSlotMedia(input: LoopInput, slots: readonly ToolSlot[]): ToolMediaOutput[] {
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
function runtimeMediaSection(items: readonly ToolMediaOutput[]): ContextSection | null {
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
  input: LoopInput,
  group: readonly ProviderToolCall[],
  stepIndex: number,
  history: AgentMessage[],
  estimatedTokens: number,
  toolResultSeqs?: Map<string, number>,
  runtimeMedia?: RuntimeMediaLedger
): Promise<LoopOutcome | null> {
  const remainingContextTokens = Math.max(
    0,
    (input.definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS) - estimatedTokens
  )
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
  const executable = slots.filter((slot): slot is ExecutableSlot => slot.kind === 'executable')
  for (const slot of executable) await startSlot(input, slot)
  await Promise.all(executable.map((slot) => executeSlot(input, slot)))
  const recordStartIndex = history.length
  const recorded = await recordSlots(input, slots, history, toolResultSeqs)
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

/** 按原调用顺序处理一次 assistant 消息的全部工具调用；返回非空表示本 run 在此终止。 */
async function runToolBatches(
  input: LoopInput,
  calls: readonly ProviderToolCall[],
  stepIndex: number,
  history: AgentMessage[],
  estimatedTokens: number,
  toolResultSeqs?: Map<string, number>,
  runtimeMedia?: RuntimeMediaLedger
): Promise<LoopOutcome | null> {
  let index = 0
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
      runtimeMedia
    )
    if (outcome) return outcome
  }
  return null
}

/** 模型常把 JSON 包进说明或代码围栏；先试整段，再退化为首个 `{` 到最后一个 `}` 的切片。 */
function outputCandidates(text: string): string[] {
  const trimmed = text.trim()
  const candidates = [trimmed]
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1))
  return candidates
}

function issueList(
  issues: readonly { path: PropertyKey[]; code: string; message: string }[]
): AgentOutputIssue[] {
  return issues.slice(0, 20).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : '$',
    code: issue.code,
    message: issue.message.slice(0, 500)
  }))
}

function invalidJsonIssue(): AgentOutputIssue {
  return {
    path: '$',
    code: 'invalid_json',
    message: 'Return one complete JSON object without markdown or surrounding text.'
  }
}

/**
 * 部分兼容端点不回传 finish_reason；未闭合的 JSON 对象是输出被截断的直接证据，
 * 不能把它当成一次可修复的 schema 违约，否则只会消耗修复轮次后同样失败。
 */
function outputLooksTruncated(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return false
  let depth = 0
  let inString = false
  let escaped = false
  for (const character of trimmed) {
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}') depth -= 1
  }
  return depth > 0
}

function schemaRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function schemaAtPath(root: Record<string, unknown>, path: string): Record<string, unknown> {
  if (path === '$') return root
  let current = root
  for (const segment of path.split('.').filter(Boolean)) {
    // 数组索引按 items 下钻：返回整个数组 schema 会把一条字段错误放大成上千 token。
    if (/^\d+$/.test(segment)) {
      const items = schemaRecord(current.items)
      if (!items) break
      current = items
      continue
    }
    const properties = schemaRecord(current.properties)
    const direct = properties?.[segment]
    const items = schemaRecord(current.items)
    const itemProperty = schemaRecord(items?.properties)?.[segment]
    const next = schemaRecord(direct ?? itemProperty)
    if (next) {
      current = next
      continue
    }
    const branches = [current.oneOf, current.anyOf, current.allOf].find(Array.isArray)
    const branch = Array.isArray(branches)
      ? branches.map(schemaRecord).find((candidate) => {
          const branchProperties = schemaRecord(candidate?.properties)
          return branchProperties?.[segment] !== undefined
        })
      : null
    const branchSchema = schemaRecord(schemaRecord(branch)?.properties)
    const selected = schemaRecord(branchSchema?.[segment])
    if (!selected) break
    current = selected
  }
  return current
}

function repairMessage(issues: readonly AgentOutputIssue[], jsonSchema: Record<string, unknown>): string {
  const fieldSchemas = Object.fromEntries(
    issues.map((issue) => [issue.path, schemaAtPath(jsonSchema, issue.path)])
  )
  return [
    'Your previous response did not satisfy the required output contract.',
    'Return ONLY one corrected JSON object. Do not include reasoning, markdown, or commentary.',
    `Issues: ${JSON.stringify(issues)}`,
    `Field schemas: ${JSON.stringify(fieldSchemas)}`
  ].join('\n')
}

async function parseFinalOutput(
  definition: AgentDefinition,
  text: string,
  isChild: boolean,
  snapshot: unknown,
  allowEmpty = false
): Promise<
  | { ok: true; output: AgentProposalOutput | AgentChildResultOutput | null }
  | { ok: false; code: string; issues: AgentOutputIssue[] }
> {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    if (isChild || allowEmpty) return { ok: true, output: null }
    return { ok: false, code: 'AGENT_OUTPUT_SCHEMA_INVALID', issues: [invalidJsonIssue()] }
  }
  let lastIssues: AgentOutputIssue[] = []
  for (const candidate of outputCandidates(trimmed)) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      lastIssues = [invalidJsonIssue()]
      continue
    }
    const validated = definition.outputSchema.safeParse(value)
    if (!validated.success) {
      lastIssues = issueList(validated.error.issues)
      continue
    }
    if (definition.outputGuard) {
      const guarded = await definition.outputGuard({ snapshot, value: validated.data })
      if (!guarded.ok) {
        lastIssues = guarded.issues.slice(0, 20).map((issue) => ({
          path: issue.path || '$',
          code: issue.code,
          message: issue.message.slice(0, 500)
        }))
        continue
      }
    }
    const payload = validated.data
    if (isChild) {
      return {
        ok: true,
        output: {
          kind: 'child_result',
          resultSchema: definition.proposalSchema,
          resultHash: hashCanonical(payload),
          payload
        }
      }
    }
    return {
      ok: true,
      output: {
        kind: 'proposal',
        proposalSchema: definition.proposalSchema,
        proposalHash: hashCanonical(payload),
        payload
      }
    }
  }
  return {
    ok: false,
    code: 'AGENT_OUTPUT_SCHEMA_INVALID',
    issues: lastIssues.length > 0 ? lastIssues : [invalidJsonIssue()]
  }
}

/**
 * 降级清单进入结果载荷后才能被下游业务看到：对象载荷合并一个字段，
 * 非对象载荷包一层保留原值，两种形态的 hash 都与最终载荷一致。
 */
function withDegradedBy(payload: unknown, degradedBy: readonly string[]): unknown {
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ...(payload as Record<string, unknown>), degradedBy: [...degradedBy] }
  }
  return { value: payload, degradedBy: [...degradedBy] }
}

/** 守卫拒绝时不产生任何候选；continue_degraded 只重封载荷，不改变结果种类。 */
function applyDegradedBy(
  output: AgentProposalOutput | AgentChildResultOutput,
  degradedBy: readonly string[] | undefined
): AgentProposalOutput | AgentChildResultOutput {
  if (!degradedBy || degradedBy.length === 0) return output
  const payload = withDegradedBy(output.payload, degradedBy)
  if (output.kind === 'child_result') {
    return { ...output, resultHash: hashCanonical(payload), payload }
  }
  return { ...output, proposalHash: hashCanonical(payload), payload, degradedBy: [...degradedBy] }
}

/** 最终输出的 durable 事件按结果种类区分：子 run 发 child.result，根 run 发 proposal。 */
async function emitFinalChunk(
  input: LoopInput,
  output: AgentProposalOutput | AgentChildResultOutput
): Promise<void> {
  if (output.kind === 'child_result') {
    await input.emitter.emit({
      kind: 'child.result',
      resultSchema: output.resultSchema,
      resultHash: output.resultHash,
      payload: output.payload
    })
    return
  }
  await input.emitter.emit({
    kind: 'proposal',
    proposalSchema: output.proposalSchema,
    proposalHash: output.proposalHash,
    payload: output.payload
  })
}

/**
 * 完成守卫在最终输出之前运行一次：拒绝时落一条 durable error 并终止 run，
 * 降级时把失败子 run 列表带回调用方，由输出重封与审计使用。
 */
async function evaluateCompletionGuard(
  input: LoopInput
): Promise<{ ok: true; degradedBy?: string[] } | { ok: false; code: string }> {
  const result = await input.completionGuard?.()
  if (!result) return { ok: true }
  if (result.ok) {
    return result.degradedBy && result.degradedBy.length > 0
      ? { ok: true, degradedBy: result.degradedBy }
      : { ok: true }
  }
  await input.emitter.emit({ kind: 'error', code: result.code, retryable: false, details: result.details })
  return { ok: false, code: result.code }
}

/**
 * 快照输入的步骤只对冻结的 run 快照求值一次：工具调用请求、输入 hash 与重放都只消费
 * 解析后的 JSON，函数本身从不进入持久记录。解析结果不做预校验，仍由工具输入 schema
 * 在正常边界拒绝不合法参数，工作流循环不维护第二套 schema 判断。
 */
function resolveWorkflowStepInput(step: ToolWorkflowStep, snapshot: unknown): unknown {
  return 'inputFromSnapshot' in step ? step.inputFromSnapshot(snapshot) : step.input
}

/** 工作流按声明顺序串行执行，前一步失败立即终止；最终输出只由最后一步工具结果产生。 */
async function runToolWorkflow(input: LoopInput): Promise<LoopOutcome> {
  const steps = input.definition.toolWorkflow ?? []
  let lastOutput: unknown = null
  for (const step of steps) {
    if (cancelled(input.signal)) return { status: 'cancelled' }
    input.budget.advanceStep()
    input.budget.advanceToolCall()
    const workflowStepIndex = input.budget.snapshot().steps
    // 确定性工作流没有模型收尾可降级，只保留墙钟硬停。
    const budgetStatus = input.budget.status()
    if (budgetStatus.stage === 'hard_stop') {
      const code = budgetErrorCode(budgetStatus.reason)
      await input.emitter.emit({ kind: 'error', code, retryable: false })
      return { status: 'failed', code }
    }
    await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps))
    const stepInput = resolveWorkflowStepInput(step, input.snapshot)
    const call: ProviderToolCall = {
      id: `wf_${input.budget.snapshot().toolCalls}`,
      name: step.toolId,
      argumentsJson: JSON.stringify(stepInput)
    }
    // 工作流一次只执行一步，但仍走与 model 模式相同的请求/记录 helper，策略与 proof 语义不旁落。
    const attempt = await prepareInvocation(
      input,
      call,
      workflowStepIndex,
      input.definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
    )
    if (attempt.kind !== 'ready') {
      await recordSlot(input, attempt.slot)
      if (attempt.kind === 'cancelled') return { status: 'cancelled' }
      await input.emitter.emit({ kind: 'error', code: attempt.slot.result.code, retryable: false })
      return { status: 'failed', code: attempt.slot.result.code }
    }
    await startSlot(input, attempt.slot)
    const outcome = await executeSlot(input, attempt.slot)
    await recordSlot(input, attempt.slot)
    if (!outcome.ok) {
      await input.emitter.emit({ kind: 'error', code: outcome.code, retryable: false })
      return outcome.unknownOutcome
        ? { status: 'unknown_outcome', code: outcome.code }
        : { status: 'failed', code: outcome.code }
    }
    lastOutput = outcome.output
  }
  const validated = input.definition.outputSchema.safeParse(lastOutput)
  if (!validated.success) {
    await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_SCHEMA_INVALID', retryable: false })
    return { status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' }
  }
  const guard = await evaluateCompletionGuard(input)
  if (!guard.ok) return { status: 'failed', code: guard.code }
  const payload = validated.data
  const raw: AgentProposalOutput | AgentChildResultOutput = input.isChild
    ? {
        kind: 'child_result',
        resultSchema: input.definition.proposalSchema,
        resultHash: hashCanonical(payload),
        payload
      }
    : {
        kind: 'proposal',
        proposalSchema: input.definition.proposalSchema,
        proposalHash: hashCanonical(payload),
        payload
      }
  const output = applyDegradedBy(raw, guard.degradedBy)
  await emitFinalChunk(input, output)
  await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps + 1))
  return { status: 'completed', output }
}

type ChatAttemptResult =
  | { status: 'ok'; response: ProviderChatResult }
  | { status: 'failed'; code: string }
  | { status: 'cancelled' }

type RetryDecision = { kind: 'retry'; attempt: number } | { kind: 'done'; result: ChatAttemptResult }

/** 一次重试的判定与等待：不可重试/耗尽/取消/预算终止都收敛成 done，否则返回下一次尝试序号。 */
async function nextChatAttempt(
  input: LoopInput,
  request: Omit<ProviderChatInput, 'signal' | 'onDelta' | 'onReasoningDelta'>,
  error: unknown,
  attempt: number,
  maxRetries: number,
  baseMs: number
): Promise<RetryDecision> {
  if (cancelled(input.signal)) return { kind: 'done', result: { status: 'cancelled' } }
  const info = apiRetryInfo(error)
  if (!info.retryable || attempt >= maxRetries) {
    await input.emitter.emit({
      kind: 'error',
      code: info.code,
      retryable: info.retryable,
      ...(info.retryAfterMs === null ? {} : { details: { retryAfterMs: info.retryAfterMs } })
    })
    return { kind: 'done', result: { status: 'failed', code: info.code } }
  }
  const nextAttempt = attempt + 1
  const beforeDelay = input.budget.status()
  if (beforeDelay.remainingWallTimeMs <= 0) {
    const code = budgetErrorCode(beforeDelay.reason)
    await input.emitter.emit({ kind: 'error', code, retryable: false })
    return { kind: 'done', result: { status: 'failed', code } }
  }
  // 退避不得越过剩余墙钟：否则会先睡过 hard_stop 再补一次失败事件。
  const delayMs = Math.min(
    apiRetryDelay(baseMs, nextAttempt, info.retryAfterMs),
    beforeDelay.remainingWallTimeMs
  )
  await input.emitter.emit({
    kind: 'api.retry',
    code: info.code,
    attempt: nextAttempt,
    maxRetries,
    delayMs,
    retryAfterMs: info.retryAfterMs,
    stepIndex: request.stepIndex
  })
  // pause 可被中断：取消后立即返回，重试等待不拖住用户停止操作。
  await pause(delayMs, input.signal)
  if (cancelled(input.signal)) return { kind: 'done', result: { status: 'cancelled' } }
  const afterDelay = input.budget.status()
  if (afterDelay.stage === 'hard_stop') {
    const code = budgetErrorCode(afterDelay.reason)
    await input.emitter.emit({ kind: 'error', code, retryable: false })
    return { kind: 'done', result: { status: 'failed', code } }
  }
  return { kind: 'retry', attempt: nextAttempt }
}

/**
 * 一次请求的所有尝试共享同一个 chatInput：重试只重发字节，不重跑装配。
 * 首次尝试的增量照常投影；一旦进入重试，后续增量全部抑制，最终以 assistant.message 为准。
 */
async function requestChatWithRetry(
  input: LoopInput,
  request: Omit<ProviderChatInput, 'signal' | 'onDelta' | 'onReasoningDelta'>
): Promise<ChatAttemptResult> {
  const maxRetries = input.definition.limits.maxApiRetries ?? DEFAULT_MAX_API_RETRIES
  const baseMs = input.definition.limits.apiRetryBaseMs ?? DEFAULT_API_RETRY_BASE_MS
  let attempt = 0
  const chatInput: ProviderChatInput = {
    ...request,
    signal: input.signal,
    onDelta: (text) => {
      if (cancelled(input.signal) || attempt > 0) return
      void input.emitter
        .emit({ kind: 'message.delta', text, stepIndex: request.stepIndex })
        .catch(() => undefined)
    },
    onReasoningDelta: (text) => {
      if (cancelled(input.signal) || attempt > 0) return
      void input.emitter
        .emit({ kind: 'reasoning.delta', text, stepIndex: request.stepIndex })
        .catch(() => undefined)
    }
  }
  for (;;) {
    try {
      return { status: 'ok', response: await input.gateway.chat(chatInput) }
    } catch (error) {
      const decision = await nextChatAttempt(input, request, error, attempt, maxRetries, baseMs)
      if (decision.kind === 'done') return decision.result
      attempt = decision.attempt
    }
  }
}

/**
 * 收尾前的子 run 屏障：有通知时先注入为 durable user 消息并重新请求模型，
 * 避免消费一份没看到子结果的最终输出；无活跃子级时原样继续。
 */
async function maybeAwaitChildrenBeforeFinal(
  input: LoopInput,
  history: AgentMessage[],
  assembled: { contextHash: string }
): Promise<'ready' | 'continue' | 'cancelled'> {
  if (!input.childBarrier) return 'ready'
  const barrier = await input.childBarrier()
  if (barrier.status === 'cancelled') return 'cancelled'
  if (barrier.notices.length === 0) return 'ready'
  const text = barrier.notices.join('\n')
  history.push({ role: 'user', text })
  await input.emitter.emit({
    kind: 'user.message',
    message: { text, images: [] },
    source: 'repair',
    contextHash: assembled.contextHash,
    childCallIds: barrier.acknowledgedCallIds
  })
  return 'continue'
}

type AssembledLoopContext = {
  messages: AgentMessage[]
  contextHash: string
  estimatedTokens: number
  truncations: ContextTruncation[]
}

type AssembleParams = Parameters<LoopInput['assemble']>[0]

/**
 * 装配触顶时先折叠工具结果与 assistant 纯文本，再重试一次；
 * 只在真正产生替换时重试，避免无候选时重复装配。
 */
/** 触顶时折叠工具与 assistant 历史并写压缩事件；返回是否真的发生了替换。 */
async function compactForBudget(
  input: LoopInput,
  history: AgentMessage[],
  toolResultSeqs: ReadonlyMap<string, number>,
  assistantSeqs: ReadonlyMap<number, AgentMessage>
): Promise<boolean> {
  const contextBudgetTokens = input.definition.limits.contextBudgetTokens
  const toolPlan = compactHistory({
    history,
    toolResultSeqs,
    ...(contextBudgetTokens === undefined ? {} : { contextBudgetTokens }),
    keepRecent: 0,
    force: true
  })
  const assistantPlan = compactAssistantHistory({
    history,
    assistantSeqs,
    ...(contextBudgetTokens === undefined ? {} : { contextBudgetTokens }),
    keepRecent: 0,
    force: true
  })
  if (!toolPlan && assistantPlan.replacedSeqs.length === 0) return false
  if (toolPlan) {
    await input.emitter.emit({
      kind: 'context.compacted',
      fromSeq: toolPlan.fromSeq,
      toSeq: toolPlan.toSeq,
      replacedToolResults: toolPlan.replacedCallIds.length,
      replacedCallIds: toolPlan.replacedCallIds
    })
  }
  if (assistantPlan.replacedSeqs.length > 0) {
    await input.emitter.emit({
      kind: 'context.assistant_compacted',
      replacedAssistantSeqs: assistantPlan.replacedSeqs,
      freedTokens: assistantPlan.freedTokens
    })
  }
  return true
}

async function assembleWithCompactionRetry(
  input: LoopInput,
  params: AssembleParams,
  history: AgentMessage[],
  toolResultSeqs: ReadonlyMap<string, number>,
  assistantSeqs: ReadonlyMap<number, AgentMessage>
): Promise<{ ok: true; assembled: AssembledLoopContext } | { ok: false; code: string }> {
  try {
    return { ok: true, assembled: await input.assemble(params) }
  } catch (error) {
    if (!(error instanceof AgentRuntimeError) || error.code !== 'CONTEXT_BUDGET_EXCEEDED') {
      return { ok: false, code: error instanceof AgentRuntimeError ? error.code : 'SYS_INTERNAL' }
    }
    if (!(await compactForBudget(input, history, toolResultSeqs, assistantSeqs))) {
      return { ok: false, code: 'CONTEXT_BUDGET_EXCEEDED' }
    }
    try {
      return {
        ok: true,
        assembled: await input.assemble({ ...params, history: historyForNextStep(history) })
      }
    } catch (retryError) {
      return {
        ok: false,
        code: retryError instanceof AgentRuntimeError ? retryError.code : 'SYS_INTERNAL'
      }
    }
  }
}

/** 内容审查拒绝是稳定失败：provider 未抛错时也按专属错误码收敛。 */
async function finishReasonFailure(
  input: LoopInput,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  if (response.finishReason !== 'content_filter') return null
  await input.emitter.emit({ kind: 'error', code: 'PROVIDER_CONTENT_FILTERED', retryable: false })
  return { status: 'failed', code: 'PROVIDER_CONTENT_FILTERED' }
}

/** model 模式每轮重新装配上下文并调用模型，直到模型给出无工具调用的结构化输出。 */
export async function runLoop(input: LoopInput): Promise<LoopOutcome> {
  if (cancelled(input.signal)) return { status: 'cancelled' }
  if (input.definition.kind === 'workflow') {
    return runToolWorkflow(input)
  }
  if (!input.provider) return { status: 'failed', code: 'AGENT_PROVIDER_REQUIRED' }

  const outputContract =
    input.outputContract ??
    compileOutputContract(input.definition.outputSchema, input.definition.proposalSchema)
  const capabilities =
    input.provider && input.gateway.capabilities
      ? await input.gateway.capabilities(input.provider).catch(() => null)
      : null
  const structuredOutputs = capabilities?.structuredOutputs === true
  // 定义声明的是任务期望上限；未声明时利用 Provider 协商出的模型能力，但仍保留运行时的
  // 通用默认上限，避免所有非专用 Agent 都按超长产物模型的最大值请求。
  const requestedMaxTokens =
    input.definition.limits.maxOutputTokens ??
    (capabilities?.maxOutputTokens === undefined
      ? FALLBACK_MAX_OUTPUT_TOKENS
      : Math.min(capabilities.maxOutputTokens, DEFAULT_MODEL_MAX_OUTPUT_TOKENS))
  // Provider 声明的是实际上限；两者取小，避免请求被上游拒绝。
  const maxTokens =
    capabilities?.maxOutputTokens === undefined
      ? requestedMaxTokens
      : Math.min(requestedMaxTokens, capabilities.maxOutputTokens)
  const maxOutputContinuations = input.definition.limits.maxOutputContinuations ?? 3
  const maxOutputRepairs = input.definition.outputRepairAttempts ?? 1
  let outputRepairs = 0
  let outputContinuations = 0
  let continuationText = ''
  const history: AgentMessage[] = [...(input.initialHistory ?? [])]
  // 工具结果的持久 seq 在恢复时从既有事件继续填充；压缩只按这份映射认定可折叠的调用。
  const toolResultSeqs = new Map(input.initialToolResultSeqs ?? [])
  // 运行中产出的图按步累积；它不进入检查点，恢复后从后续工具调用重新积累。
  const runtimeMedia = createRuntimeMediaLedger(undefined, input.definition.limits.runtimeMediaMaxSteps)
  // 软收尾原因随检查点恢复：已收尾的 run 恢复后直接续在收尾回合，不退回正常步骤。
  let wrapUpReason: AgentBudgetReason | null = input.budget.snapshot().softStop ?? null
  // 恢复时原收尾事件已在检查点之前落链，不重复发射。
  let softStopAnnounced = wrapUpReason !== null
  let warningAnnounced = false
  // 会话前缀不是本 run 的折叠对象；恢复后的边界必须从本 run 第一条消息起算。
  const historyBaseLength = input.historyBaseLength ?? input.initialHistory?.length ?? 0
  // 每条进入 history 的 assistant 消息按持久 seq 登记，压缩事件据此在重放中定位。
  const assistantSeqs = new Map<number, AgentMessage>(input.initialAssistantSeqs)
  while (true) {
    if (cancelled(input.signal)) return { status: 'cancelled' }
    input.budget.advanceStep()
    const budgetStatus = input.budget.status()
    if (budgetStatus.stage === 'hard_stop') {
      const code = budgetErrorCode(budgetStatus.reason)
      await input.emitter.emit({ kind: 'error', code, retryable: false })
      return { status: 'failed', code }
    }
    if (budgetStatus.stage === 'soft_stop' && wrapUpReason === null) {
      wrapUpReason = budgetStatus.reason
      input.budget.markSoftStop(wrapUpReason)
      if (!softStopAnnounced) {
        softStopAnnounced = true
        await input.emitter.emit({
          kind: 'budget.soft_stop',
          reason: wrapUpReason,
          usage: budgetStatus.usage
        })
      }
    }
    if (budgetStatus.stage === 'warning' && wrapUpReason === null && !warningAnnounced) {
      warningAnnounced = true
      await input.emitter.emit({
        kind: 'budget.warning',
        reason: budgetStatus.reason,
        remainingWallTimeMs: budgetStatus.remainingWallTimeMs,
        remainingTokens: budgetStatus.remainingTokens
      })
    }
    const budgetNotice = budgetNoticeSection({ wrapUpReason, status: budgetStatus })
    // 压缩先于边界检查点：检查点链尾落在压缩事件之后，按它恢复得到同一份历史。
    await compactHistoryAtStep(input, history, toolResultSeqs, assistantSeqs, historyBaseLength)
    await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps))

    const stepInput = await input.inbox.claim()
    const stepIndex = input.budget.snapshot().steps
    await input.emitter.emit({ kind: 'status', phase: 'thinking', stepIndex })
    const mediaSection = runtimeMediaSection(runtimeMedia.latest())
    const assembledResult = await assembleWithCompactionRetry(
      input,
      {
        definition: input.definition,
        snapshot: input.snapshot,
        steers: stepInput.steers,
        injected: stepInput.injected,
        history: historyForNextStep(history),
        ...(structuredOutputs ? {} : { outputContract }),
        ...(mediaSection ? { runtimeMedia: mediaSection } : {}),
        ...(budgetNotice ? { budgetNotice } : {}),
        ...(input.skillSections ? { skillSections: input.skillSections } : {})
      },
      history,
      toolResultSeqs,
      assistantSeqs
    )
    if (!assembledResult.ok) {
      await input.emitter.emit({ kind: 'error', code: assembledResult.code, retryable: false })
      return { status: 'failed', code: assembledResult.code }
    }
    const assembled = assembledResult.assembled
    if (assembled.truncations.length > 0) {
      await input.emitter.emit({ kind: 'context.truncated', sections: assembled.truncations })
    }

    // 收尾回合不提供工具：模型只能基于已有证据给最终输出。
    const toolSpecs =
      wrapUpReason === null
        ? input.registry.listFor(input.allowedTools ?? input.definition.allowedTools).map(toolSpecOf)
        : []
    const toolSchemaHash = hashCanonical(toolSpecs)
    const systemHash = hashCanonical(input.definition.systemPolicy)
    // 工具调用步骤不能使用 strict JSON Schema：约束的是最终 proposal，会诱使模型跳过工具。
    // 有工具时统一走 json_object；无工具且 Provider 支持时才启用结构化输出。
    const responseFormat =
      toolSpecs.length > 0
        ? ('json' as const)
        : structuredOutputs
          ? {
              type: 'json_schema' as const,
              name: 'agent_output',
              strict: true as const,
              schema: outputContract.jsonSchema
            }
          : ('json' as const)
    const promptCacheKey =
      capabilities?.promptCache === true
        ? hashCanonical({
            systemHash,
            outputContractHash: outputContract.schemaHash,
            toolSchemaHash
          })
        : undefined
    const ordered = chronologicalMessages(assembled.messages)
    // 系统提示词与投影 hash 一并进入请求描述：事件流不持久化 system，恢复时只能靠承诺重验。
    const request = {
      connectionId: input.provider.connectionId,
      modelId: input.provider.modelId,
      maxTokens,
      responseFormat,
      ...(promptCacheKey === undefined ? {} : { promptCacheKey }),
      systemHash,
      ...(input.definition.systemPolicyVersion === undefined
        ? {}
        : { systemPolicyVersion: input.definition.systemPolicyVersion }),
      contextHash: assembled.contextHash,
      outputContractHash: outputContract.schemaHash
    }
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages(ordered.conversation),
      toolSchemaHash
    })
    const userMessage = ordered.user
    const retainedText = retainedUserText(stepInput)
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
      source: messageSource(stepInput),
      contextHash: assembled.contextHash,
      contextOnly: true,
      ...(retainedText === undefined ? {} : { retainedText }),
      ...(stepInput.inputIds && stepInput.inputIds.length > 0 ? { inputIds: [...stepInput.inputIds] } : {})
    })
    if (stepInput.inputIds && stepInput.inputIds.length > 0) {
      await input.inbox.consume?.(stepInput.inputIds)
    }

    // 本次请求是否已经处于收尾模式：决定响应带工具调用时是跳过还是判违约。
    const wrapUpAtRequest = wrapUpReason !== null
    const chatResult = await requestChatWithRetry(input, {
      runId: input.runId,
      stepIndex,
      definitionId: input.definition.id,
      connectionId: input.provider.connectionId,
      modelId: input.provider.modelId,
      messages: [...ordered.system, ...ordered.conversation],
      tools: toolSpecs,
      maxTokens,
      responseFormat,
      ...(promptCacheKey === undefined ? {} : { promptCacheKey })
    })
    if (chatResult.status !== 'ok') return chatResult
    const response = chatResult.response
    input.budget.chargeUsage(response.usage)
    // 这次响应可能刚好把账本或 token 推过软线：本轮的工具调用不再执行，下一步转收尾。
    const afterUsage = input.budget.status()
    if (afterUsage.stage === 'hard_stop') {
      const code = budgetErrorCode(afterUsage.reason)
      await input.emitter.emit({ kind: 'error', code, retryable: false })
      return { status: 'failed', code }
    }
    if (afterUsage.stage === 'soft_stop' && wrapUpReason === null) {
      wrapUpReason = afterUsage.reason
      input.budget.markSoftStop(wrapUpReason)
      if (!softStopAnnounced) {
        softStopAnnounced = true
        await input.emitter.emit({
          kind: 'budget.soft_stop',
          reason: wrapUpReason,
          usage: afterUsage.usage
        })
      }
    }
    await input.emitter.emit({
      kind: 'usage',
      usage: response.usage ?? { inputTokens: null, outputTokens: null, costUsd: null }
    })
    const finishFailure = await finishReasonFailure(input, response)
    if (finishFailure) return finishFailure
    if (response.finishReason === 'length') {
      if (outputContinuations >= maxOutputContinuations) {
        await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
        return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
      }
      outputContinuations += 1
      continuationText = mergeContinuation(continuationText, response.text)
      if (response.text.length > 0) {
        const continuationMessage: AgentMessage = { role: 'assistant', text: response.text }
        history.push(continuationMessage)
        await input.emitter.emit({
          kind: 'assistant.message',
          text: response.text,
          toolCalls: [],
          requestHash,
          toolSchemaHash,
          request,
          stepIndex
        })
        assistantSeqs.set(input.emitter.state().lastSeq, continuationMessage)
      }
      history.push({ role: 'user', text: OUTPUT_CONTINUATION_PROMPT })
      await input.emitter.emit({
        kind: 'user.message',
        message: { text: OUTPUT_CONTINUATION_PROMPT, images: [] },
        source: 'repair',
        contextHash: assembled.contextHash
      })
      continue
    }
    const continuedFromPartial = continuationText.length > 0
    const responseText = mergeContinuation(continuationText, response.text)
    // 一次非截断响应已经交卷；后续 schema 修复必须从完整新值开始。
    continuationText = ''
    // 跨线后才到达的调用会整批丢弃：不写 assistant.message，事件流与模型可见历史保持一致，
    // 恢复时的请求 hash 复算不会看到一条悬空的 tool_calls。
    const droppedToolCalls = wrapUpReason !== null && !wrapUpAtRequest && response.toolCalls.length > 0
    if (response.toolCalls.length > 0 && continuedFromPartial) {
      await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
      return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
    }
    if (response.toolCalls.length === 0 && !droppedToolCalls) {
      switch (await maybeAwaitChildrenBeforeFinal(input, history, assembled)) {
        case 'cancelled':
          return { status: 'cancelled' }
        case 'continue':
          continue
      }
    }
    let emittedAssistantSeq: number | null = null
    if (!droppedToolCalls) {
      await input.emitter.emit({
        kind: 'assistant.message',
        text: responseText,
        toolCalls: response.toolCalls,
        requestHash,
        toolSchemaHash,
        request,
        stepIndex
      })
      emittedAssistantSeq = input.emitter.state().lastSeq
    }

    if (response.toolCalls.length > 0) {
      if (wrapUpReason !== null) {
        // 请求时还没收尾、响应回来才跨线：丢弃这批调用，下一步改用无工具收尾请求。
        if (!wrapUpAtRequest) continue
        // 收尾回合本就没有提供工具，仍返回调用说明响应与契约不符。
        const code = budgetErrorCode(wrapUpReason)
        await input.emitter.emit({ kind: 'error', code, retryable: false })
        return { status: 'failed', code }
      }
      if (userMessage) {
        history.push({
          ...userMessage,
          contextOnly: true,
          ...(retainedText === undefined ? {} : { retainedText })
        })
      }
      const assistant: AgentMessage = {
        role: 'assistant',
        text: responseText,
        toolCalls: response.toolCalls
      }
      history.push(assistant)
      if (emittedAssistantSeq !== null) assistantSeqs.set(emittedAssistantSeq, assistant)
      const toolOutcome = await runToolBatches(
        input,
        response.toolCalls,
        stepIndex,
        history,
        assembled.estimatedTokens,
        toolResultSeqs,
        runtimeMedia
      )
      if (toolOutcome) return toolOutcome
      continue
    }

    const parsed = await parseFinalOutput(
      input.definition,
      responseText,
      input.isChild,
      input.snapshot,
      input.completionGuard !== undefined
    )
    if (!parsed.ok) {
      if (
        parsed.issues.some((issue) => issue.code === 'invalid_json') &&
        outputLooksTruncated(responseText)
      ) {
        await input.emitter.emit({ kind: 'error', code: 'AGENT_OUTPUT_TRUNCATED', retryable: false })
        return { status: 'failed', code: 'AGENT_OUTPUT_TRUNCATED' }
      }
      await input.emitter.emit({
        kind: 'output.rejected',
        schemaHash: outputContract.schemaHash,
        attempt: outputRepairs + 1,
        issues: parsed.issues
      })
      if (outputRepairs >= maxOutputRepairs) {
        // 收尾回合仍给不出合法输出时，失败原因回到预算本身，避免把降级失败报成 schema 错误。
        const code = wrapUpReason === null ? parsed.code : budgetErrorCode(wrapUpReason)
        await input.emitter.emit({ kind: 'error', code, retryable: false })
        return { status: 'failed', code }
      }
      outputRepairs += 1
      if (userMessage) {
        const retainedText = retainedUserText(stepInput)
        history.push({
          ...userMessage,
          contextOnly: true,
          ...(retainedText === undefined ? {} : { retainedText })
        })
      }
      history.push({ role: 'assistant', text: responseText })
      const repair = {
        role: 'user' as const,
        text: repairMessage(parsed.issues, outputContract.jsonSchema)
      }
      history.push(repair)
      await input.emitter.emit({
        kind: 'user.message',
        message: { text: repair.text, images: [] },
        source: 'repair',
        contextHash: assembled.contextHash
      })
      continue
    }
    // 守卫只在 schema/动态 guard 已通过后运行：拒绝时不产生 proposal/child result。
    const guard = await evaluateCompletionGuard(input)
    if (!guard.ok) return { status: 'failed', code: guard.code }
    const baseOutput = parsed.output === null ? null : applyDegradedBy(parsed.output, guard.degradedBy)
    // 预算收尾只标在输出信封上，不重算 proposalHash：业务 payload 保持模型原样。
    const budgetDegradedBy = wrapUpReason === null ? [] : [`budget:${wrapUpReason}`]
    const output =
      baseOutput !== null && baseOutput.kind === 'proposal' && budgetDegradedBy.length > 0
        ? { ...baseOutput, degradedBy: [...(baseOutput.degradedBy ?? []), ...budgetDegradedBy] }
        : baseOutput
    if (output !== null) {
      await emitFinalChunk(input, output)
    } else if (guard.degradedBy && guard.degradedBy.length > 0) {
      // 空最终文本同样要留下降级审计：没有 proposal 可承载 degradedBy。
      await input.emitter.emit({
        kind: 'error',
        code: 'AGENT_CHILD_FAILED',
        retryable: false,
        details: { degradedBy: guard.degradedBy }
      })
    } else if (wrapUpReason !== null) {
      // 收尾回合没有产出可承载标记的 proposal，同样留一条预算审计。
      await input.emitter.emit({
        kind: 'error',
        code: budgetErrorCode(wrapUpReason),
        retryable: false,
        details: { degradedBy: budgetDegradedBy }
      })
    }
    await input.emitter.emit(checkpointBody(input, input.budget.snapshot().steps + 1))
    return { status: 'completed', output }
  }
}
