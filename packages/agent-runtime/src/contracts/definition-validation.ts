import type {
  AgentDefinition,
  AgentDefinitionLimits,
  ChildAgentDefinition,
  CoordinatorAgentDefinition,
  DispatchNodeType,
  WorkflowAgentDefinition
} from './definitions'

/** 深度与节点总数受运行时展示上限约束：越界的工作流在定义校验阶段即被拒绝。 */
const MAX_ORCHESTRATION_DEPTH = 8
const MAX_ORCHESTRATION_NODES = 16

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
    limits.tokenBudget,
    limits.maxBudgetUsd
  ]
  const invalidOptionalLimit = optionalLimits.some((value) => value !== undefined && value <= 0)
  const invalidContinuationLimit =
    limits.maxOutputContinuations !== undefined &&
    (!Number.isInteger(limits.maxOutputContinuations) || limits.maxOutputContinuations <= 0)
  const errors: string[] = []
  // 重试次数允许 0（关闭重试），因此不能并入只校验正数的 optionalLimits。
  if (limits.maxWallTimeMs <= 0 || invalidOptionalLimit || invalidContinuationLimit) {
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

/** 判定定义是否声明了任一累计预算上限。 */
function hasBudgetLimit(limits: AgentDefinitionLimits): boolean {
  return limits.tokenBudget !== undefined || limits.maxBudgetUsd !== undefined
}

/** 协调者：派发边界、预算与阶段表都必须静态可审计。 */
function validateCoordinatorDefinition(definition: CoordinatorAgentDefinition): string[] {
  const errors: string[] = []
  // 编排能力只能经 dispatch 工具暴露给模型；缺少该工具时工作流无法派发任何节点。
  if (!definition.allowedTools.includes('orchestration.dispatch')) {
    errors.push('ORCHESTRATION_TOOL_REQUIRED')
  }
  // 子 run 共享同一预算账本：没有 token 或 USD 上限时工作流可能无界消耗。
  if (!hasBudgetLimit(definition.limits)) {
    errors.push('ORCHESTRATION_REQUIRES_BUDGET')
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
