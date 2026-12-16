import type { z } from 'zod'
import type { SkillRef } from '../skills/types'
import type { ContextProjection } from './context'
import type { AgentOutputGuardInput, AgentOutputGuardResult } from './output'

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
 * 运行边界：墙钟硬上限之外，token 与 USD 预算到达上限时在记账边界中止 run。
 * 步数与工具调用只记账，不再作为终止条件。
 */
export interface AgentDefinitionLimits {
  /** 硬墙钟：越过即终止。 */
  maxWallTimeMs: number
  /** 单 run 的累计 token 预算；与共享账本上限取最小，未配置时不判定。 */
  tokenBudget?: number
  /** 单 run 的累计 USD 预算；未配置时不判定。 */
  maxBudgetUsd?: number
  /** 单次请求可用的输入上下文上限；受模型窗口天花板约束。 */
  contextBudgetTokens?: number
  maxOutputTokens?: number
  /** Provider 因输出上限截断时，允许追加的续写轮数；默认 3。 */
  maxOutputContinuations?: number
  /** Provider 可重试失败（429/5xx/超时）的额外尝试次数；默认 2，不含首次请求；0 表示关闭重试。 */
  maxApiRetries?: number
  /** 退避基数，第 n 次等待为 base * 2^(n-1)；默认 500ms。 */
  apiRetryBaseMs?: number
  /** 运行时媒体跨步保留数；默认 2，上限 10。 */
  runtimeMediaMaxSteps?: number
  /** 单条工具结果对模型可见的字节上限；完整结果仍持久化供读取。 */
  toolResultModelVisibleBytes?: number
  approvalTimeoutMs?: number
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
