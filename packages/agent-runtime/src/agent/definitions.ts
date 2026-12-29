import type { z } from 'zod'
import type { SkillRef } from '../skills/types'
import type { AgentChildTerminalStatus } from '../events/chunks'
import type { ContextProjection } from '../context/types'
import type { ToolApproval } from '../tools/definition'
import type { AgentOutputGuardInput, AgentOutputGuardResult } from '../output/types'

/**
 * 工作流步骤的输入来源：静态值，或从 run 固定快照派生的函数。
 * 快照函数只在循环内求值一次，函数本身从不序列化或持久化。
 */
export type ToolWorkflowStep =
  | { toolId: string; input: unknown }
  | { toolId: string; inputFromSnapshot: (snapshot: unknown) => unknown }

/**
 * 运行预算项均为显式 opt-in：单 run 与共享账本的 token 预算到达上限时在记账边界中止 run；
 * 不存在 run 级墙钟硬上限，步数与工具调用只记账，不作为终止条件。
 */
export interface AgentDefinitionLimits {
  /** 单 run 的累计 token 预算；与共享账本上限取最小，未配置时不判定。 */
  tokenBudget?: number
  /** 单次请求可用的输入上下文上限；受模型窗口天花板约束。 */
  contextBudgetTokens?: number
  maxOutputTokens?: number
  approvalTimeoutMs?: number
  /** 上下文压缩策略；默认确定性折叠，选择 summary 时用模型摘要替换最老消息段。 */
  compactionStrategy?: 'clear' | 'summary'
}

/** 模型执行的三种角色共享的身份、提示词、输出契约与上下文投影。 */
interface ModelDefinitionBase {
  id: string
  version: string
  systemPrompt: string
  /**
   * 提示词内容版本：显式升级表示作者声明本次变更为兼容改动，进行中的 run 可以继续；
   * 同版本或未声明版本时仍按 systemHash 校验，hash 变化按事件损坏拒绝。
   */
  systemPromptVersion?: string
  allowedTools: readonly string[]
  /** 按服务选用本次发现且已经批准的 MCP 工具。 */
  mcpServers?: readonly string[]
  /** 按工具覆盖工具自身的审批声明；未列出的工具沿用工具声明。 */
  toolApprovalOverrides?: Readonly<Record<string, ToolApproval>>
  outputSchema: z.ZodType<unknown>
  /** 模型输出不符合契约时允许的修复轮数；未声明时允许 1 次。 */
  outputRepairAttempts?: number
  /** 在静态 schema 之后执行依赖冻结快照的业务校验，issue 会进入模型修复反馈。 */
  outputGuard?: (input: AgentOutputGuardInput) => Promise<AgentOutputGuardResult>
  proposalSchema: string
  ambiguityHandling: 'fail_with_questions' | 'ask'
  projection: ContextProjection | null
  /** 绑定的 Skill 版本；加载、hash 与白名单校验在 run 开始时由 SkillRuntime 执行。 */
  skills?: readonly SkillRef[]
  /** 为 true 时无 Skill 即视为定义错误，避免强依赖知识包的 Agent 静默降级。 */
  skillsRequired?: boolean
  limits: AgentDefinitionLimits
}

/** 单次模型运行：一次 run 内既不创建子 run 也不跑固定步骤，输出必须满足 outputSchema。 */
export interface SingleAgentDefinition extends ModelDefinitionBase {
  kind: 'single'
  toolWorkflow?: never
  pipeline?: never
  role?: never
}

/** 确定性工具工作流：步骤在定义里写死，不经过模型决策。 */
export interface WorkflowAgentDefinition extends ModelDefinitionBase {
  kind: 'workflow'
  toolWorkflow: ReadonlyArray<ToolWorkflowStep>
  pipeline?: never
  role?: never
}

/** 子定义：只能由 pipeline 的 `ctx.runAgent` 创建，自身不能再创建子 run。 */
export interface ChildAgentDefinition extends ModelDefinitionBase {
  kind: 'child'
  toolWorkflow?: never
  pipeline?: never
  role?: never
}

/** pipeline 可以按精确版本创建的子定义引用。 */
export interface PipelineChildRef {
  definitionId: string
  definitionVersion: string
}

/**
 * 子任务结果的投递策略：
 * - parent（缺省）：结果在父会话渲染成一条 subagent-settled 消息；
 * - caller：只返回结果给 pipeline function，不注入父会话。
 */
export type PipelineChildDelivery = 'parent' | 'caller'

/** 一次 `ctx.runAgent` 的输入；任务与上下文必须只来自冻结快照与先前子结果。 */
export interface PipelineAgentRequest {
  definitionId: string
  definitionVersion: string
  task: string
  context: Record<string, unknown>
  label?: string
  delivery?: PipelineChildDelivery
}

/** 子 run 的终态结果；失败是数据，不由 runAgent 抛异常。 */
export interface PipelineChildResult<T = unknown> {
  slotId: string
  childRunId: string
  /** 子 run 所属会话；结算消息的发送方归属为此会话。 */
  sessionId?: string
  definitionId: string
  definitionVersion: string
  status: AgentChildTerminalStatus
  result: {
    resultSchema: string
    resultHash: string
    payload: T
  } | null
  errorCode: string | null
}

/** pipeline 运行时可用的控制流原语：阶段边界、子 run、冻结输入与取消信号。 */
export interface PipelineContext {
  readonly runId: string
  /** 创建 run 时冻结的快照；不读取实时文档状态。 */
  readonly snapshot: unknown
  /** 创建 run 时冻结的 run.context。 */
  readonly input: Record<string, unknown>
  readonly signal: AbortSignal
  /** 宿主为当前 pipeline 注入的确定性能力；由定义按自身契约读取，运行时不做业务解释。 */
  readonly host?: Readonly<Record<string, unknown>>
  /** 已结束且状态不是 completed 的子 run id；最终输出会自动写入 degradedBy。 */
  readonly degradedBy: readonly string[]

  /** 声明一个可观察阶段的边界；同一 pipeline 内 stageId 唯一且不可嵌套。 */
  stage<T>(stageId: string, execute: () => Promise<T>): Promise<T>

  /** 在最近一个 stage 内启动或复用子 run，等待终态后返回结构化结果。 */
  runAgent<T = unknown>(slotId: string, request: PipelineAgentRequest): Promise<PipelineChildResult<T>>
}

export type PipelineFunction = (context: PipelineContext) => Promise<unknown>

/** 运行时执行的确定性 pipeline：父 run 无模型循环，子 run 通过 ctx.runAgent 创建。 */
export interface PipelineAgentDefinition {
  id: string
  version: string
  kind: 'pipeline'
  outputSchema: z.ZodType<unknown>
  proposalSchema: string
  limits: AgentDefinitionLimits
  systemPromptVersion?: string
  /** 目录校验与运行期共同校验的子定义白名单（精确到版本）。 */
  allowedChildren: readonly PipelineChildRef[]
  pipeline: PipelineFunction
  toolWorkflow?: never
  role?: never
}

/**
 * 角色判别联合：kind 决定运行时走哪条控制流。
 * 互斥字段用 never 排除，写错的组合在编译期失败，不依赖运行期兜底。
 */
export type AgentDefinition =
  | SingleAgentDefinition
  | WorkflowAgentDefinition
  | PipelineAgentDefinition
  | ChildAgentDefinition

export type NonPipelineAgentDefinition = Exclude<AgentDefinition, PipelineAgentDefinition>
