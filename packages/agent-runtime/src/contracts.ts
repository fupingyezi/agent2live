import type {
  AgentOutput,
  AgentRunStatus,
  AgentSessionImage,
  AgentSessionMemory,
  AgentSessionState,
  CreateAgentRunRequest,
  ExternalRunSummary,
  PermissionCapability,
  PermissionDecision,
  SkillStatus
} from '@agent2live/contracts'
import type { z } from 'zod'
import type { LoadedSkill, SkillRef, SkillRejectionReason } from './skills/types'
import type { ToolApproval, ToolSideEffect } from './tools/definition'
import type { PreparedToolCall } from './tools/registry'
import type { AgentOperation } from './operations/model'

export type {
  AgentSessionImage,
  AgentSessionMemory,
  PermissionCapability,
  PermissionDecision
} from '@agent2live/contracts'

export class AgentRuntimeError extends Error {
  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(code)
    this.name = 'AgentRuntimeError'
  }
}

export interface ProviderToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface AgentImagePart {
  assetId: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  data: Buffer
  hash: string
  width?: number
  height?: number
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  text: string
  images?: AgentImagePart[]
  toolCalls?: ProviderToolCall[]
  toolCallId?: string
  /** 每步装配的投影、Skill 清单与输出契约；只作为当前请求上下文，不进入后续请求历史。 */
  contextOnly?: true
  /** 从装配消息中保留到后续步骤的用户转向或补充上下文。 */
  retainedText?: string
}

export interface AgentUsage {
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
}

export interface ProviderResponseSchemaFormat {
  type: 'json_schema'
  name: string
  strict: true
  schema: Record<string, unknown>
}

export type ProviderResponseFormat = 'json' | ProviderResponseSchemaFormat
export type ProviderFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'

/** 子 run 的终态；派发回执与结算事件共用，pending 不属于终态。 */
export type AgentChildTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'

export interface AgentOutputIssue {
  path: string
  code: string
  message: string
}

export interface AgentOutputGuardInput {
  snapshot: unknown
  value: unknown
}

export interface AgentOutputGuardResult {
  ok: boolean
  issues: AgentOutputIssue[]
}

/** 预算软收尾的触发维度；计数只记账，真正的收尾来自成本、时间与共享账本。 */
export const AGENT_BUDGET_REASONS = ['wall_time', 'tokens', 'ledger', 'cost'] as const

export type AgentBudgetReason = (typeof AGENT_BUDGET_REASONS)[number]

export function isAgentBudgetReason(value: unknown): value is AgentBudgetReason {
  return typeof value === 'string' && (AGENT_BUDGET_REASONS as readonly string[]).includes(value)
}

/** 步骤边界的累计消耗：检查点携带它，恢复从最近一条继续而不是重新计数。 */
export interface CheckpointBudget {
  steps: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** 已进入软收尾的原因；恢复时直接续在收尾模式，不会退回正常步骤。 */
  softStop?: AgentBudgetReason | null
}

export type AgentChunkBody =
  | { kind: 'message.delta'; text: string; stepIndex?: number }
  | { kind: 'status'; phase: string; stepIndex?: number }
  | { kind: 'tool.call.requested'; call: ProviderToolCall }
  | { kind: 'tool.call.prepared'; callId: string; inputHash: string; schemaHash: string }
  | {
      kind: 'tool.call.decided'
      callId: string
      outcome: 'allow' | 'require_approval' | 'deny'
      rule: string
    }
  | { kind: 'tool.call.started'; callId: string }
  | { kind: 'tool.call.completed'; callId: string }
  | { kind: 'tool.result'; callId: string; result: unknown }
  | { kind: 'reasoning.delta'; text: string; stepIndex: number }
  | { kind: 'operation.started'; operation: AgentOperation }
  | { kind: 'operation.updated'; operation: AgentOperation }
  | { kind: 'operation.finished'; operation: AgentOperation }
  | {
      kind: 'user.message'
      message: { text: string; images: Array<{ assetId: string; mimeType: string; hash: string }> }
      source: 'input' | 'steer' | 'inject' | 'repair'
      contextHash: string
      /** true 表示这条消息携带本步装配上下文，下一条 user 消息会替换它。 */
      contextOnly?: boolean
      /** 旧装配消息在下一次请求时保留的用户增量；为空则整条消息退出历史。 */
      retainedText?: string
      /** 持久 inbox 中被这条消息消费的输入；用于崩溃后对账去重。 */
      inputIds?: string[]
      /** 本条消息向模型确认的子 run 结算调用；恢复时据此去重。 */
      childCallIds?: string[]
    }
  | {
      kind: 'assistant.message'
      text: string
      /** 产生这条回复的模型步号；与 live delta 的 stepIndex 对应。 */
      stepIndex?: number
      toolCalls: ProviderToolCall[]
      requestHash: string
      toolSchemaHash: string
      request: {
        connectionId: string
        modelId: string
        maxTokens: number
        responseFormat: ProviderResponseFormat | null
        promptCacheKey?: string
        systemHash: string
        systemPolicyVersion?: string
        contextHash: string
        outputContractHash?: string
      }
    }
  | {
      kind: 'output.rejected'
      schemaHash: string
      attempt: number
      issues: AgentOutputIssue[]
    }
  | { kind: 'proposal'; proposalSchema: string; proposalHash: string; payload: unknown }
  | {
      kind: 'child.result'
      resultSchema: string
      resultHash: string
      payload: unknown
    }
  | { kind: 'external_agent.summary'; summary: ExternalRunSummary }
  | {
      kind: 'checkpoint'
      checkpointId: string
      stepIndex: number
      lastSeq: number
      lastHash: string | null
      projection: { id: string; version: string } | null
      baseHashes: Record<string, string>
      /** 边界处已累计的预算计数；恢复用它继续推进，不把限额与墙钟归零。 */
      budget: CheckpointBudget
      /** 本边界模型实际读取的快照引用 hash；null 表示上下文内联在 run 行里。 */
      snapshotRefHash: string | null
    }
  | {
      kind: 'session.compacted'
      sessionId: string
      sourceHash: string
      throughRunId: string
      summaryRunId: null
      tokenCount: number
      inputTokens: number | null
      outputTokens: number | null
    }
  | {
      kind: 'child.settled'
      childRunId: string
      callId: string
      status: AgentChildTerminalStatus
      resultHash: string | null
      errorCode: string | null
    }
  | { kind: 'usage'; usage: AgentUsage }
  | {
      kind: 'budget.warning'
      reason: AgentBudgetReason
      remainingWallTimeMs: number
      remainingTokens: number | null
    }
  | { kind: 'budget.soft_stop'; reason: AgentBudgetReason; usage: CheckpointBudget }
  | { kind: 'context.truncated'; sections: ContextTruncation[] }
  | {
      kind: 'context.compacted'
      fromSeq: number
      toSeq: number
      replacedToolResults: number
      // 被折叠的工具结果 callId：重放按 id 定向替换，不依赖区间内的位置猜内容。
      replacedCallIds: string[]
    }
  | {
      kind: 'context.assistant_compacted'
      /** 被折叠的 assistant.message 事件 seq；按持久链定位消息。 */
      replacedAssistantSeqs: number[]
      freedTokens: number
    }
  | {
      kind: 'skill.loaded'
      skills: Array<{ id: string; version: string; hash: string; status: LoadedSkill['status'] }>
      // detail 只携带定位信息（如两侧 hash），用于从事件核对漂移原因。
      rejected: Array<{ id: string; version: string; reason: SkillRejectionReason; detail?: string }>
      // 未在清单声明的文件只记录路径，用于事后核对内容是否被忽略；不包含正文。
      ignored: Array<{ id: string; version: string; path: string }>
    }
  /** Provider 可重试失败后的等待记录；同一 step 内可出现多条。 */
  | {
      kind: 'api.retry'
      code: string
      /** 第几次重试，从 1 起。 */
      attempt: number
      /** 额外尝试次数；本 step 的总请求数为 maxRetries + 1。 */
      maxRetries: number
      delayMs: number
      retryAfterMs: number | null
      stepIndex: number
    }
  | { kind: 'error'; code: string; retryable: boolean; details?: unknown }

export type AgentChunk = AgentChunkBody & { runId: string; seq: number }

/** 剥掉图片字节，只保留资产引用，供请求 hash 与事件持久化使用。 */
export function serializableMessages(messages: AgentMessage[]): unknown {
  return messages.map((message) => ({
    role: message.role,
    text: message.text,
    images: (message.images ?? []).map((image) => ({
      assetId: image.assetId,
      mimeType: image.mimeType,
      hash: image.hash
    })),
    ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {})
  }))
}

/** 每种 chunk 是否持久化的全量映射：新增 kind 未归类时编译失败，避免静默按临时事件丢弃。 */
const DURABLE_BY_KIND: { readonly [K in AgentChunkBody['kind']]: boolean } = {
  'message.delta': false,
  status: false,
  'tool.call.requested': true,
  'tool.call.prepared': true,
  'tool.call.decided': true,
  'tool.call.started': true,
  'tool.call.completed': true,
  'tool.result': true,
  'reasoning.delta': false,
  'operation.started': true,
  'operation.updated': true,
  'operation.finished': true,
  'user.message': true,
  'assistant.message': true,
  'output.rejected': true,
  proposal: true,
  'child.result': true,
  'external_agent.summary': true,
  checkpoint: true,
  usage: true,
  'budget.warning': true,
  'budget.soft_stop': true,
  'context.truncated': true,
  'context.compacted': true,
  'context.assistant_compacted': true,
  'skill.loaded': true,
  'api.retry': true,
  'child.settled': true,
  'session.compacted': true,
  error: true
}

export function isDurableChunk(kind: AgentChunkBody['kind']): boolean {
  return DURABLE_BY_KIND[kind]
}

export interface ContextSection {
  id: string
  kind: 'summary' | 'sampled'
  text: string
  media?: Array<{ assetId: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>
}

/** 单次投影截断的审计记录；字节数是该节 JSON 文本在丢弃媒体引用前后的 UTF-8 大小。 */
export interface ContextTruncation {
  sectionId: string
  reason: 'sampled_media_dropped'
  dropped: number
  beforeBytes: number
  afterBytes: number
}

export interface ProjectionInput {
  snapshot: unknown
  steers: readonly string[]
  injected: readonly string[]
}

export interface ContextProjection {
  id: string
  version: string
  project(input: ProjectionInput): ContextSection[]
}

export type DispatchNodeType =
  | 'agent'
  | 'external_agent'
  | 'tool'
  | 'sandbox'
  | 'validator'
  | 'approval'
  | 'join'

/** Coordinator 的必需阶段；定义 id、节点类型与数量共同约束动态派发。 */
export interface WorkflowStage {
  definitionId: string
  /** 该阶段只接受这种派发节点；省略时按 agent 处理。声明 stages 后其它类型不可派发。 */
  nodeType?: DispatchNodeType
  minCount: number
  maxCount: number
}

/** 编排工作流的静态上限：节点类型配额、深度、节点总数、只读并发与可派发子定义。 */
export interface WorkflowDefinition {
  name: string
  /** 协调者只能派发这里列出的 definition id；空清单让编排定义在加载时即被拒绝。 */
  allowedChildDefinitionIds?: readonly string[]
  nodeQuotas: Partial<Record<DispatchNodeType, number>>
  maxDepth: number
  maxNodes: number
  maxConcurrentReadOnly: number
  stages?: readonly WorkflowStage[]
}

/**
 * 工作流步骤的输入来源：静态值，或从 run 固定快照派生的函数。
 * 快照函数只在循环内求值一次，函数本身从不序列化或持久化。
 */
export type ToolWorkflowStep =
  | { toolId: string; input: unknown }
  | { toolId: string; inputFromSnapshot: (snapshot: unknown) => unknown }

/** definition 共享的预算与步数上限。 */
/**
 * 运行边界分两档：墙钟硬上限之外都只是软收尾线。
 * 步数与工具调用只记账，不再作为终止条件——复杂任务的成本由 token 账本与时间兜底。
 */
export interface AgentDefinitionLimits {
  /** 硬墙钟：越过即终止，不再给收尾回合。 */
  maxWallTimeMs: number
  /** 软收尾线占硬墙钟的比例，默认 0.8；到线后禁用工具并允许一步最终输出。 */
  softStopWallTimeRatio?: number
  /** 单 run 的 token 软收尾线，默认 200_000；只软收尾，不硬杀。 */
  softStopTokens?: number
  contextBudgetTokens?: number
  maxOutputTokens?: number
  /** Provider 因输出上限截断时，允许追加的续写轮数；默认 3。 */
  maxOutputContinuations?: number
  /** Provider 可重试失败（429/5xx/超时）的额外尝试次数；默认 2，不含首次请求；0 表示关闭重试。 */
  maxApiRetries?: number
  /** 退避基数，第 n 次等待为 base * 2^(n-1)；默认 500ms。 */
  apiRetryBaseMs?: number
  /** warning 阶段是否冻结宿主声明的高成本工具；默认 false。 */
  budgetWarningFreezeTools?: boolean
  /** 运行时媒体跨步保留数；默认 2，上限 10。 */
  runtimeMediaMaxSteps?: number
  /** 单条工具结果对模型可见的字节上限；完整结果仍持久化供读取。 */
  toolResultModelVisibleBytes?: number
  approvalTimeoutMs?: number
  costBudget?: { meter: 'usd' | 'tokens'; limit: number }
}

/** 四种角色共享的身份、提示词、输出契约与上下文投影。 */
interface AgentDefinitionBase {
  id: string
  version: string
  systemPolicy: string
  /**
   * 显式升级表示作者声明本次提示词变更是兼容的，进行中的 run 可以继续；
   * 未升级而 hash 变化按事件损坏拒绝。省略时沿用旧记录语义。
   */
  systemPolicyVersion?: string
  allowedTools: readonly string[]
  outputSchema: z.ZodType<unknown>
  /** 模型输出不符合契约时允许的修复轮数；未声明时允许 1 次。 */
  outputRepairAttempts?: number
  /** 在静态 schema 之后执行依赖冻结快照的业务校验，issue 会进入模型修复反馈。 */
  outputGuard?: (input: AgentOutputGuardInput) => Promise<AgentOutputGuardResult>
  proposalSchema: string
  ambiguityPolicy: 'fail_with_questions' | 'ask'
  projection: ContextProjection | null
  /** 绑定的 Skill 版本；加载、hash 与白名单校验在 run 开始时由 SkillRuntime 执行。 */
  skills?: readonly SkillRef[]
  /** 为 true 时无 Skill 即视为定义错误，避免强依赖知识包的 Agent 静默降级。 */
  skillsRequired?: boolean
  limits: AgentDefinitionLimits
}

/**
 * 单次模型运行：一次 run 内既不派发也不跑固定步骤，输出必须满足 outputSchema。
 * 对话、结构化生成与会话压缩的运行控制流相同，因此同属这一类。
 */
export interface SingleAgentDefinition extends AgentDefinitionBase {
  kind: 'single'
  toolWorkflow?: never
  orchestration?: never
  childFailurePolicy?: never
  role?: never
}

/** 确定性工具工作流：步骤在定义里写死，不经过模型决策。 */
export interface WorkflowAgentDefinition extends AgentDefinitionBase {
  kind: 'workflow'
  toolWorkflow: ReadonlyArray<ToolWorkflowStep>
  orchestration?: never
  childFailurePolicy?: never
  role?: never
}

/** 协调者：唯一能经 orchestration.dispatch 创建子 run 的角色。 */
export interface CoordinatorAgentDefinition extends AgentDefinitionBase {
  kind: 'coordinator'
  orchestration: WorkflowDefinition
  /** 子 run 失败时的完成策略。 */
  childFailurePolicy?: 'fail_workflow' | 'continue_degraded'
  toolWorkflow?: never
  role?: never
}

/** 子定义：只能由协调者派发，自身不能再派发。 */
export interface ChildAgentDefinition extends AgentDefinitionBase {
  kind: 'child'
  /** 派发节点属性；由目录校验与协调者的 stages 交叉核对。 */
  role: { nodeType: DispatchNodeType; writesCandidate: boolean }
  toolWorkflow?: never
  orchestration?: never
  childFailurePolicy?: never
}

/**
 * 角色判别联合：kind 决定运行时走哪条控制流。
 * 互斥字段用 never 排除，写错的组合在编译期失败，不依赖运行期兜底。
 */
export type AgentDefinition =
  | SingleAgentDefinition
  | WorkflowAgentDefinition
  | CoordinatorAgentDefinition
  | ChildAgentDefinition

/** 深度与节点总数受运行时展示上限约束：越界的工作流在定义校验阶段即被拒绝。 */
const MAX_ORCHESTRATION_DEPTH = 8
const MAX_ORCHESTRATION_NODES = 16

/** 宿主解析出的资源绑定：资源自身与它所属的根 scope，baseHash 是宿主读取的当前状态。 */
export interface ScopeBinding {
  rootScope: { kind: string; id: string }
  resource: { kind: string; id: string; baseHash: string | null }
}

/**
 * 工具的资源作用域声明。绑定只能由宿主从输入中的资源引用出发权威解析，
 * 工具实现的口头声明不参与判定；resolveBinding 抛错即视为越权。
 */
export interface ToolScope {
  kinds: readonly string[]
  requiresBase: boolean
  resolveBinding(
    input: unknown,
    context: { run: { id: string; scope: { kind: string; id: string } } }
  ): Promise<ScopeBinding>
}

/** 策略规则的稳定标识；每个决策携带规则，审计按规则归因而非按结果猜原因。 */
export type PolicyRuleId =
  | 'SCOPE_KIND'
  | 'SCOPE_BASE_REQUIRED'
  | 'SCOPE_BASE_MISMATCH'
  | 'PERMISSION_DENIED'
  | 'PERMISSION_ASK'
  | 'APPROVAL_ALWAYS'
  | 'APPROVAL_POLICY_WRITE'
  | 'PROOF_REQUIRED'
  | 'BUDGET_FROZEN'
  | 'DEFAULT_ALLOW'

/** 三态决策：拒绝携带可回给模型的结构化错误码，审批声明是否需要一次性 proof。 */
export type PolicyDecision =
  | { outcome: 'allow'; rule: PolicyRuleId }
  | { outcome: 'deny'; rule: PolicyRuleId; code: string }
  | { outcome: 'require_approval'; rule: PolicyRuleId; requiresProof: boolean }

/** 判定输入：run 的固定 scope 与基底、工具声明、宿主解析出的绑定与定义一并交给策略。 */
export interface PolicyContext {
  run: { id: string; scope: { kind: string; id: string }; baseHashes: Record<string, string> }
  tool: {
    id: string
    sideEffect: ToolSideEffect
    approval: ToolApproval
    proof: 'none' | 'required'
    scope?: ToolScope
  }
  /** 调用方先执行 tool.scope.resolveBinding；解析抛错时传 null。 */
  binding: ScopeBinding | null
  /** 宿主按工具声明的能力解析出的最严格权限决定；缺省表示未声明能力。 */
  permission?: {
    capabilities: readonly PermissionCapability[]
    decision: PermissionDecision
  }
  definition: AgentDefinition
}

export interface PolicyEngine {
  decide(input: PolicyContext): PolicyDecision
}

/**
 * 步骤结构在运行时再次校验：动态构造的定义可能同时携带两种输入，或声明的快照输入不是函数。
 * 循环只按其中一种取值，无法判定的步骤必须在进入运行前拒绝，而不是在执行期静默退化。
 */
function invalidWorkflowStep(step: unknown): boolean {
  if (step === null || typeof step !== 'object' || Array.isArray(step)) return true
  const candidate = step as { toolId?: unknown; inputFromSnapshot?: unknown }
  if (typeof candidate.toolId !== 'string' || candidate.toolId.length === 0) return true
  const hasStaticInput = Object.hasOwn(step, 'input')
  const hasSnapshotInput = Object.hasOwn(step, 'inputFromSnapshot')
  if (hasStaticInput === hasSnapshotInput) return true
  return hasSnapshotInput && typeof candidate.inputFromSnapshot !== 'function'
}

const DISPATCH_NODE_TYPES: readonly DispatchNodeType[] = [
  'agent',
  'external_agent',
  'tool',
  'sandbox',
  'validator',
  'approval',
  'join'
]

/** 重试配置允许 0 次重试；仍要求整数并在上限内。 */
function invalidApiRetryLimitOf(limits: AgentDefinitionLimits): boolean {
  const invalidRetries =
    limits.maxApiRetries !== undefined &&
    (!Number.isInteger(limits.maxApiRetries) || limits.maxApiRetries < 0 || limits.maxApiRetries > 5)
  const invalidBase =
    limits.apiRetryBaseMs !== undefined &&
    (!Number.isInteger(limits.apiRetryBaseMs) || limits.apiRetryBaseMs <= 0)
  return invalidRetries || invalidBase
}

/** 媒体步数与工具结果可见上限只接受正整数；媒体步数另有 10 的上界。 */
function invalidContextLimitsOf(limits: AgentDefinitionLimits): string[] {
  const errors: string[] = []
  if (
    limits.runtimeMediaMaxSteps !== undefined &&
    (!Number.isInteger(limits.runtimeMediaMaxSteps) ||
      limits.runtimeMediaMaxSteps <= 0 ||
      limits.runtimeMediaMaxSteps > 10)
  ) {
    errors.push('RUNTIME_MEDIA_LIMIT_INVALID')
  }
  if (
    limits.toolResultModelVisibleBytes !== undefined &&
    (!Number.isInteger(limits.toolResultModelVisibleBytes) || limits.toolResultModelVisibleBytes <= 0)
  ) {
    errors.push('TOOL_RESULT_LIMIT_INVALID')
  }
  return errors
}

/** 预算项错误按类型归码：正数约束与重试范围分开，调用方只消费错误列表。 */
function limitsErrorsOf(limits: AgentDefinitionLimits): string[] {
  const optionalLimits = [
    limits.contextBudgetTokens,
    limits.maxOutputTokens,
    limits.approvalTimeoutMs,
    limits.costBudget?.limit,
    limits.softStopTokens
  ]
  const invalidOptionalLimit = optionalLimits.some((value) => value !== undefined && value <= 0)
  const invalidContinuationLimit =
    limits.maxOutputContinuations !== undefined &&
    (!Number.isInteger(limits.maxOutputContinuations) || limits.maxOutputContinuations <= 0)
  const invalidSoftStopRatio =
    limits.softStopWallTimeRatio !== undefined &&
    (limits.softStopWallTimeRatio <= 0 || limits.softStopWallTimeRatio > 1)
  const errors: string[] = []
  // 重试次数允许 0（关闭重试），因此不能并入只校验正数的 optionalLimits。
  if (limits.maxWallTimeMs <= 0 || invalidOptionalLimit || invalidContinuationLimit || invalidSoftStopRatio) {
    errors.push('LIMITS_NOT_POSITIVE')
  }
  if (invalidApiRetryLimitOf(limits)) {
    errors.push('API_RETRY_LIMIT_INVALID')
  }
  errors.push(...invalidContextLimitsOf(limits))
  return errors
}

/** 与角色无关的约束：预算、输出契约与提问策略。 */
function validateCommonDefinition(definition: AgentDefinition): string[] {
  const errors: string[] = []
  const { limits } = definition
  errors.push(...limitsErrorsOf(limits))
  if (definition.proposalSchema.trim().length === 0) {
    errors.push('PROPOSAL_SCHEMA_REQUIRED')
  }
  if (
    definition.outputRepairAttempts !== undefined &&
    (!Number.isInteger(definition.outputRepairAttempts) ||
      definition.outputRepairAttempts < 0 ||
      definition.outputRepairAttempts > 3)
  ) {
    errors.push('OUTPUT_REPAIR_ATTEMPTS_INVALID')
  }
  if (definition.skillsRequired === true && (definition.skills?.length ?? 0) === 0) {
    errors.push('SKILLS_REQUIRED_WITHOUT_SKILLS')
  }
  if (definition.ambiguityPolicy === 'ask' && !definition.allowedTools.includes('agent.ask_user')) {
    errors.push('AMBIGUITY_ASK_REQUIRES_ASK_USER_TOOL')
  }
  // 类型层已禁止非协调者声明 childFailurePolicy；动态构造的定义在这里兜底。
  if (definition.kind !== 'coordinator' && definition.childFailurePolicy !== undefined) {
    errors.push('CHILD_POLICY_WITHOUT_ORCHESTRATION')
  }
  return errors
}

/** 工作流：步骤必须自洽，白名单只能引用步骤里真正会跑的工具。 */
function validateWorkflowDefinition(definition: WorkflowAgentDefinition): string[] {
  const errors: string[] = []
  // 动态构造的定义可能绕过编译期约束，这里按缺失处理而不是解引用崩溃。
  if ((definition.toolWorkflow?.length ?? 0) === 0) {
    errors.push('TOOL_WORKFLOW_REQUIRES_TOOLS')
  }
  for (const [index, step] of (definition.toolWorkflow ?? []).entries()) {
    if (invalidWorkflowStep(step)) errors.push(`WORKFLOW_STEP_INVALID:${index}`)
  }
  if (definition.allowedTools.length > 0) {
    const provided = new Set(
      (definition.toolWorkflow ?? []).flatMap((step) => {
        if (step === null || typeof step !== 'object') return []
        const toolId = (step as { toolId?: unknown }).toolId
        return typeof toolId === 'string' ? [toolId] : []
      })
    )
    for (const toolId of definition.allowedTools) {
      if (!provided.has(toolId)) errors.push(`WORKFLOW_TOOL_UNDECLARED:${toolId}`)
    }
  }
  return errors
}

/** 协调者：派发边界、预算与阶段表都必须静态可审计。 */
function validateCoordinatorDefinition(definition: CoordinatorAgentDefinition): string[] {
  const errors: string[] = []
  // 编排能力只能经 dispatch 工具暴露给模型；缺少该工具时工作流无法派发任何节点。
  if (!definition.allowedTools.includes('orchestration.dispatch')) {
    errors.push('ORCHESTRATION_TOOL_REQUIRED')
  }
  // 子 run 共享同一预算账本：没有成本上限时工作流可能无界消耗。
  if (!definition.limits.costBudget) {
    errors.push('ORCHESTRATION_REQUIRES_COST_BUDGET')
  }
  const { maxDepth, maxNodes, maxConcurrentReadOnly, nodeQuotas, allowedChildDefinitionIds, stages } =
    definition.orchestration
  // 没有子定义白名单时，任意注册定义都可能被模型派发，编排边界无法静态审计。
  if (
    !Array.isArray(allowedChildDefinitionIds) ||
    allowedChildDefinitionIds.length === 0 ||
    allowedChildDefinitionIds.some((id) => typeof id !== 'string' || id.trim().length === 0)
  ) {
    errors.push('ORCHESTRATION_CHILD_ALLOWLIST_REQUIRED')
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    errors.push('ORCHESTRATION_MAX_DEPTH_INVALID')
  } else if (maxDepth > MAX_ORCHESTRATION_DEPTH) {
    errors.push('ORCHESTRATION_MAX_DEPTH_EXCEEDED')
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    errors.push('ORCHESTRATION_MAX_NODES_INVALID')
  } else if (maxNodes > MAX_ORCHESTRATION_NODES) {
    errors.push('ORCHESTRATION_MAX_NODES_EXCEEDED')
  }
  if (!Number.isInteger(maxConcurrentReadOnly) || maxConcurrentReadOnly < 1) {
    errors.push('ORCHESTRATION_CONCURRENCY_INVALID')
  }
  const invalidQuota = Object.values(nodeQuotas).some(
    (quota) => quota !== undefined && (!Number.isInteger(quota) || quota < 0)
  )
  if (invalidQuota) {
    errors.push('ORCHESTRATION_QUOTA_INVALID')
  }
  const childAllowlist = allowedChildDefinitionIds ?? []
  for (const [index, stage] of (stages ?? []).entries()) {
    if (
      !childAllowlist.includes(stage.definitionId) ||
      !Number.isInteger(stage.minCount) ||
      !Number.isInteger(stage.maxCount) ||
      stage.minCount < 0 ||
      stage.maxCount < stage.minCount
    ) {
      errors.push(`ORCHESTRATION_STAGE_INVALID:${index}`)
    }
  }
  if (stages !== undefined && new Set(stages.map((stage) => stage.definitionId)).size !== stages.length) {
    errors.push('ORCHESTRATION_STAGE_DUPLICATE')
  }
  return errors
}

/** 子定义：派发节点属性必须落在节点类型枚举内，写入语义必须是布尔值。 */
function validateChildDefinition(definition: ChildAgentDefinition): string[] {
  const errors: string[] = []
  if (!DISPATCH_NODE_TYPES.includes(definition.role.nodeType)) {
    errors.push('CHILD_ROLE_NODE_TYPE_INVALID')
  }
  if (typeof definition.role.writesCandidate !== 'boolean') {
    errors.push('CHILD_ROLE_WRITES_CANDIDATE_INVALID')
  }
  return errors
}

/**
 * 按角色分派校验：公共约束先跑，再按 kind 追加该角色独有的约束。
 * 一次收集全部问题，不因第一条失败就停下。
 */
export function validateAgentDefinition(definition: AgentDefinition): string[] {
  const errors = validateCommonDefinition(definition)
  switch (definition.kind) {
    case 'workflow':
      errors.push(...validateWorkflowDefinition(definition))
      break
    case 'coordinator':
      errors.push(...validateCoordinatorDefinition(definition))
      break
    case 'child':
      errors.push(...validateChildDefinition(definition))
      break
    case 'single':
      break
  }
  return errors
}

export const AGENT_STATUS_TRANSITIONS: Record<AgentRunStatus, readonly AgentRunStatus[]> = {
  queued: ['running', 'cancelled', 'failed'],
  running: [
    'waiting_user',
    'waiting_approval',
    'waiting_child',
    'completed',
    'failed',
    'cancelled',
    'unknown_outcome'
  ],
  waiting_user: ['running', 'cancelled', 'failed'],
  waiting_approval: ['running', 'cancelled', 'unknown_outcome', 'failed'],
  waiting_child: ['running', 'cancelled', 'unknown_outcome', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  unknown_outcome: []
}

export function canTransition(from: AgentRunStatus, to: AgentRunStatus): boolean {
  return AGENT_STATUS_TRANSITIONS[from].includes(to)
}

export interface Clock {
  now(): number
}

export interface IdGenerator {
  next(
    kind:
      | 'agentSession'
      | 'agentRun'
      | 'agentEvent'
      | 'agentToolInvocation'
      | 'agentApproval'
      | 'agentApprovalProof'
      | 'agentSandboxRun'
      | 'agentChildResult'
      | 'agentRunInput'
      | 'skillBinding'
  ): string
}

export interface ProviderToolSpec {
  name: string
  description: string
  parametersJson: Record<string, unknown>
}

export interface ProviderChatInput {
  runId: string
  stepIndex: number
  definitionId: string
  connectionId: string
  modelId: string
  messages: AgentMessage[]
  tools: ProviderToolSpec[]
  maxTokens: number
  responseFormat: ProviderResponseFormat | null
  promptCacheKey?: string
  signal: AbortSignal
  /** 流式期间逐段回调展示文本；无流式能力时只在完成后回调一次完整文本。 */
  onDelta?: (text: string) => void
  /** 推理模型的 thinking 片段；只用于折叠展示，不进入最终可见文本。 */
  onReasoningDelta?: (text: string) => void
}

export interface ProviderChatResult {
  text: string
  toolCalls: ProviderToolCall[]
  usage: AgentUsage | null
  providerRequestId: string | null
  finishReason?: ProviderFinishReason
}

export interface AgentProviderGateway {
  chat(input: ProviderChatInput): Promise<ProviderChatResult>
  capabilities?(input: { connectionId: string; modelId: string }): Promise<{
    structuredOutputs: boolean
    promptCache: boolean
    maxOutputTokens?: number
  }>
}

export interface MediaResolver {
  resolve(assetId: string): Promise<AgentImagePart>
}

export interface AgentBaseVerifier {
  verify(scope: { kind: string; id: string }, recorded: Record<string, string>): Promise<string[]>
}

/** 快照在 artifact store 中的地址；hash 是字节内容的 sha256，恢复时用于拒绝被替换的存储。 */
export interface SnapshotRef {
  artifactId: string
  hash: string
}

/** 阶段解析完整快照：返回给模型的大对象与输入基底的权威 hash，由 Harness 负责落盘。 */
export interface SnapshotProvider {
  resolve(
    scope: { kind: string; id: string },
    context: Record<string, unknown>
  ): Promise<{ snapshot: unknown; baseHashes: Record<string, string> }>
  /** 子 run 创建前冻结父上下文的任务键；返回最终子上下文或抛错拒绝。 */
  freezeChildContext?(input: {
    scope: { kind: string; id: string }
    parentContext: Record<string, unknown>
    childContext: Record<string, unknown>
  }): Record<string, unknown>
}

/** 内容寻址的大对象存储；同一份字节重复写入返回同一 artifactId。 */
export interface ArtifactStore {
  put(input: {
    runId: string
    /** 额外授权读取该对象的 Run；用于父 Run 读取子 Run 产生的大结果。 */
    grantRunIds?: readonly string[]
    kind: 'snapshot' | 'staging' | 'evidence' | 'child_result'
    mediaType: string
    bytes: Uint8Array
    meta?: Record<string, unknown>
  }): Promise<{ artifactId: string; hash: string }>
  /** 读取必须同时给出 runId；未授予该 run 时按不存在返回，避免跨 Run 读取内容 hash。 */
  get(artifactId: string, runId: string): Promise<{ mediaType: string; bytes: Uint8Array } | null>
}

export interface AgentChunkEnvelope {
  schemaVersion: 'agent-chunk/1'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  emittedAt: number
  eventHash: string
}

export interface PersistedAgentEvent extends AgentChunkEnvelope {
  kind: AgentChunkBody['kind']
  payload: unknown
}

export interface LiveAgentEvent {
  runId: string
  kind: AgentChunkBody['kind']
  payload: unknown
  emittedAt: number
}

export type AgentStreamItem =
  | { kind: 'durable'; event: PersistedAgentEvent }
  | { kind: 'live'; event: LiveAgentEvent }
  | { kind: 'status'; status: AgentRunStatus }

export interface EventSink {
  appendDurable(event: PersistedAgentEvent): Promise<void>
  appendLive(event: LiveAgentEvent): void
  publishStatus(runId: string, status: AgentRunStatus): void
}

export interface AgentEventBus {
  subscribe(runId: string): AsyncIterable<AgentStreamItem>
}

/**
 * 创建请求可附带 scope 文档在发起时的内容 hash；省略表示该 run 没有可重验的基底。
 * 传入 sessionId 时运行归入既有会话并继承其已完成历史；省略则新建会话。
 * 传入 causedByRunId 时记录重试因果，目标 run 必须已经终态。
 */
export type CreateRunInput = CreateAgentRunRequest & {
  baseHashes?: Record<string, string>
  sessionId?: string
  causedByRunId?: string
}

/** Session 是可复用的聊天身份；消息由 durable 事件投影，不复制进界面状态。 */
export interface AgentSessionRecord {
  id: string
  surface: string | null
  scope: { kind: string; id: string } | null
  title: string
  titleSource: 'auto' | 'manual'
  state: AgentSessionState
  rowVersion: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface NewAgentSessionRecord {
  id: string
  surface: string
  scope: { kind: string; id: string }
  title: string
  titleSource: 'auto' | 'manual'
  state: AgentSessionState
  createdAt: number
}

export interface AgentSessionListFilter {
  surface: string
  scope: { kind: string; id: string }
  includeArchived: boolean
  limit: number
  cursor?: string
}

export interface AgentSessionSummary {
  id: string
  surface: string
  scope: { kind: string; id: string }
  title: string
  titleSource: 'auto' | 'manual'
  hasDraft: boolean
  activeRunId: string | null
  lastRunStatus: AgentRunStatus | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

/**
 * worker 租约：同一 run 同一时刻只允许一个进程推进。租约到期后其它进程可以接管；
 * 续约与释放都要求 owner 匹配，旧持有者因此无法覆盖或清掉新持有者的租约。
 */
export interface LeaseStore {
  /** 仅在没有存活租约或持有者就是本 owner 时成功；条件更新保证并发争抢只有一个赢家。 */
  acquireLease(runId: string, ownerId: string, expiresAt: number): Promise<boolean>
  renewLease(runId: string, ownerId: string, expiresAt: number): Promise<boolean>
  /** 只在 owner 匹配时清空，避免迟到的释放把已转交给新持有者的租约抹掉。 */
  releaseLease(runId: string, ownerId: string): Promise<void>
}

export interface AgentRunRecord {
  id: string
  sessionId: string
  parentRunId: string | null
  /** 父 run 的会话标识；根 run 为 null，子 run 借此归入发起编排的会话。 */
  parentSessionId: string | null
  /** 该 run 由哪次运行触发（例如对失败 run 的重试）；无因果时为 null。 */
  causedByRunId: string | null
  /** 根 run 为 0，子 run 为父 run 的 depth 加一；深度上限由派发校验约束。 */
  depth: number
  /** 该 run 所属的编排工作流名；未参与编排的 run 省略或为 null。 */
  workflowName?: string | null
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  status: AgentRunStatus
  inputHash: string
  context: unknown
  baseHashes: Record<string, string>
  /** 大对象快照的存储地址；null 表示上下文内联在 run 行里。 */
  snapshotRef?: SnapshotRef | null
  provider: { connectionId: string; modelId: string } | null
  output: AgentOutput | null
  errorCode: string | null
  createdAt: number
  finishedAt: number | null
  /** 当前持有该 run 的 worker 标识；没有租约时省略或为 null。 */
  leaseOwner?: string | null
  /** 租约到期时间（epoch ms）；到期后其它 worker 可以接管。 */
  leaseExpiresAt?: number | null
}

export interface NewAgentRunRecord {
  id: string
  sessionId: string
  parentRunId: string | null
  parentSessionId: string | null
  /** 触发该 run 的已终态 run；省略或 null 表示没有因果前置。 */
  causedByRunId?: string | null
  depth: number
  workflowName?: string | null
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  inputHash: string
  context: unknown
  baseHashes: Record<string, string>
  /** 快照已写入 artifact store 时只保存引用；省略或 null 时上下文内联在 run 行里。 */
  snapshotRef?: SnapshotRef | null
  provider: { connectionId: string; modelId: string } | null
  idempotencyKey: string
  createdAt: number
}

export interface ToolCallRecord {
  id: string
  runId: string
  toolId: string
  toolVersion: string
  callId: string
  inputHash: string
  outputHash: string | null
  status: 'prepared' | 'pending_approval' | 'started' | 'succeeded' | 'failed' | 'denied'
  errorCode: string | null
  policyRule: string | null
  startedAt: number
  finishedAt: number | null
}

export interface ToolInvocationRecorder {
  /** 创建状态为 prepared 的调用记录，返回 toolCallRecordId（审批请求引用它）。 */
  begin(
    record: Omit<ToolCallRecord, 'id' | 'outputHash' | 'status' | 'errorCode' | 'finishedAt'>
  ): Promise<string>
  /** 状态推进：pending_approval → started → succeeded/failed/denied；不覆盖终态。 */
  mark(
    id: string,
    status: 'pending_approval' | 'started' | 'succeeded' | 'failed' | 'denied',
    patch?: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number }
  ): Promise<void>
  /** 记录“已解析但被策略拒绝”的调用：单行终态 denied，含 policyRule，不进入执行生命周期。 */
  recordDenied(
    prepared: PreparedToolCall,
    input: { rule: string; errorCode: string; callId: string }
  ): Promise<void>
}

/**
 * 待决或已决的审批行。toolCallId 是 provider 调用 id，proof 绑定它以便重启后仍能校验；
 * 三类 hash 在请求时由服务端计算落库，客户端与模型都不参与。
 */
export interface PendingApproval {
  id: string
  runId: string
  toolCallRecordId: string
  toolId: string
  toolCallId: string
  status: 'pending' | 'approved' | 'denied' | 'expired'
  requiresProof: boolean
  inputHash: string | null
  stateHash: string | null
  contentHash: string | null
  createdAt: number
  resolvedAt: number | null
}

/** 一次性审批证明：绑定审批行铸造时的 toolCall 与 state/content hash。 */
export interface ApprovalProofRecord {
  id: string
  approvalId: string
  toolCallId: string
  stateHash: string
  contentHash: string
  status: 'minted' | 'consumed' | 'expired'
  createdAt: number
  expiresAt: number
  consumedAt: number | null
}

/** proof 消费时必须与铸造时完全一致的绑定字段。 */
export interface ApprovalProofBindings {
  toolCallId: string
  stateHash: string
  contentHash: string
}

/**
 * 审批落定结果：条件更新只接受 pending 行，非 pending 时带回当前状态，
 * 调用方据此区分“已处理”与“已过期”，缺失行返回 null 状态。
 */
export type ApprovalResolution =
  | { kind: 'resolved' }
  | { kind: 'not_pending'; status: PendingApproval['status'] | null }

/** 子结果相对同一定义已产出内容的新颖程度；not_applicable 用于无需去重的结果。 */
export type ChildResultNovelty = 'new' | 'duplicate' | 'not_applicable'

/** 子 run 交给编排者的结构化结果；hash 缺失表示该结果不参与去重比较。 */
export interface AgentChildResultRecord {
  id: string
  workflowRunId: string
  childRunId: string
  definitionId: string
  resultSchema: string
  resultHash: string | null
  payload: unknown
  novelty: ChildResultNovelty
  createdAt: number
}

/**
 * 一次运行实际加载的 Skill 快照。hash 由加载器按清单与声明文件计算，
 * 绑定行随 run 创建写入，后续内容变更只能体现为新版本或重审状态。
 */
export interface AgentSkillBindingRecord {
  id: string
  runId: string
  skillId: string
  skillVersion: string
  skillHash: string
  status: SkillStatus
  createdAt: number
}

/** 运行中接受的转向或补充上下文；queued 后即使进程重启也必须可领取。 */
export interface AgentRunInputRecord {
  id: string
  runId: string
  kind: 'steer' | 'inject'
  text: string
  createdAt: number
}

export interface AgentRunStore extends LeaseStore {
  /** 按 surface 与 scope 原子创建或取回唯一 Session。 */
  ensureSession(record: NewAgentSessionRecord): Promise<{
    session: AgentSessionRecord
    created: boolean
  }>
  createSession?(
    record: NewAgentSessionRecord,
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }>
  listSessions?(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]>
  /** 整体替换界面状态；只在预期版本匹配时推进 rowVersion。 */
  updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord>
  archiveSession?(id: string, expectedRowVersion: number): Promise<void>
  getSessionMemory(sessionId: string): Promise<AgentSessionMemory | null>
  commitSessionMemory(memory: AgentSessionMemory, expectedSourceHash: string): Promise<AgentSessionMemory>
  recordSessionImages(images: readonly AgentSessionImage[]): Promise<void>
  listSessionImages(sessionId: string): Promise<AgentSessionImage[]>
  getSessionMemoryFailureCount(sessionId: string): Promise<number>
  recordSessionMemoryFailure(sessionId: string, failureCount: number): Promise<void>
  createRun(record: NewAgentRunRecord): Promise<AgentRunRecord>
  getRun(id: string): Promise<AgentRunRecord | null>
  findByIdempotencyKey(key: string): Promise<AgentRunRecord | null>
  /** 会话是否存在；调用方在归入既有会话前先确认，不自动补建。 */
  getSession(sessionId: string): Promise<AgentSessionRecord | null>
  /** 会话内全部 run，按 created_at、id 升序；历史筛选由调用方按状态与深度完成。 */
  listSessionRuns(sessionId: string): Promise<AgentRunRecord[]>
  /** 会话内根 run 的全部 durable 事件，按到达顺序（rowid）返回，可跨 run 交错。 */
  listSessionEvents(sessionId: string): Promise<PersistedAgentEvent[]>
  updateRun(
    id: string,
    patch: {
      status?: AgentRunStatus
      output?: AgentOutput | null
      errorCode?: string | null
      finishedAt?: number | null
    }
  ): Promise<void>
  appendEvent(event: PersistedAgentEvent): Promise<void>
  readEvents(runId: string, afterSeq: number): Promise<PersistedAgentEvent[]>
  /** 按 callId 定位本 run 已持久化的工具结果；存储不支持索引时省略，由调用方退回事件扫描。 */
  findToolResult?(runId: string, callId: string): Promise<unknown | null>
  appendMessage(runId: string, message: { role: AgentMessage['role']; content: unknown }): Promise<void>
  listMessages(runId: string): Promise<Array<{ role: AgentMessage['role']; content: unknown }>>
  recordToolCall(record: ToolCallRecord): Promise<void>
  updateToolCallStatus(
    id: string,
    status: ToolCallRecord['status'],
    patch?: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number }
  ): Promise<void>
  recordDeniedToolCall(record: ToolCallRecord): Promise<void>
  /** 按开始时间列出 run 的工具调用行；恢复挂起提问时据此定位原调用的审计记录。 */
  listToolCalls(runId: string): Promise<ToolCallRecord[]>
  createApproval(record: PendingApproval): Promise<void>
  getApproval(id: string): Promise<PendingApproval | null>
  /**
   * 单事务落定审批：仅在行仍为 pending 时写入决定，批准时同事务插入 proof。
   * 已决或已过期的行不被覆盖，调用方按返回状态映射错误而不是重试覆盖。
   */
  resolveApprovalWithProof(
    id: string,
    decision: 'approved' | 'denied',
    proof: ApprovalProofRecord | null
  ): Promise<ApprovalResolution>
  resolveApproval(id: string, decision: 'approved' | 'denied' | 'expired'): Promise<void>
  expireApproval(id: string): Promise<void>
  findPendingApproval(runId: string): Promise<PendingApproval | null>
  createApprovalProof(record: ApprovalProofRecord): Promise<void>
  findApprovalProof(id: string): Promise<ApprovalProofRecord | null>
  /** 按审批行查已铸造证明：事务保证每个审批最多一条，用于超时/中断后对账。 */
  findApprovalProofByApproval(approvalId: string): Promise<ApprovalProofRecord | null>
  consumeApprovalProof(id: string, bindings: ApprovalProofBindings): Promise<void>
  /** 按创建顺序列出直接子 run；只展开一层，后代由各自父 run 继续展开。 */
  listChildRuns(parentRunId: string): Promise<AgentRunRecord[]>
  appendChildResult(record: AgentChildResultRecord): Promise<void>
  /** 按创建顺序列出某个编排 run 收到的全部子结果。 */
  listChildResults(workflowRunId: string): Promise<AgentChildResultRecord[]>
  /** 记录 run 启动时实际加载的 Skill 版本；内容 hash 来自加载器，不在此重新计算。 */
  recordSkillBinding(record: AgentSkillBindingRecord): Promise<void>
  /** 按创建顺序列出 run 的 Skill 绑定；同一时刻写入的行由 id 兜底排序。 */
  listSkillBindings(runId: string): Promise<AgentSkillBindingRecord[]>
  /** 持久化运行中输入；实现方同时负责有界容量与终态拒绝。 */
  enqueueRunInput?(record: AgentRunInputRecord): Promise<void>
  /** 原子领取全部排队输入，返回后这些行不再被其它循环重复领取。 */
  claimRunInputs?(runId: string): Promise<AgentRunInputRecord[]>
  /** 消息事件落库后确认输入已消费；崩溃恢复可据此避免重复交付。 */
  consumeRunInputs?(runId: string, inputIds: readonly string[]): Promise<void>
  /** 当前 queued 数量，用于有界队列的诊断和测试。 */
  countQueuedRunInputs?(runId: string): Promise<number>
}
