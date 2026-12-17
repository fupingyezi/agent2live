import type {
  AgentDefinition,
  AgentDefinitionLimits,
  ChildAgentDefinition,
  PipelineAgentDefinition,
  SingleAgentDefinition,
  WorkflowAgentDefinition
} from './definitions'

type ModelDefinition = SingleAgentDefinition | WorkflowAgentDefinition | ChildAgentDefinition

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
  if (
    limits.compactionStrategy !== undefined &&
    limits.compactionStrategy !== 'clear' &&
    limits.compactionStrategy !== 'summary' &&
    limits.compactionStrategy !== 'provider-native'
  ) {
    errors.push('COMPACTION_STRATEGY_INVALID')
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

function validateCommonDefinition(definition: {
  limits: AgentDefinitionLimits
  proposalSchema: string
  outputSchema: unknown
}): string[] {
  const errors = limitsErrorsOf(definition.limits)
  if (definition.proposalSchema.trim().length === 0) {
    errors.push('PROPOSAL_SCHEMA_REQUIRED')
  }
  if (
    definition.outputSchema === null ||
    typeof definition.outputSchema !== 'object' ||
    typeof (definition.outputSchema as { safeParse?: unknown }).safeParse !== 'function'
  ) {
    errors.push('OUTPUT_SCHEMA_REQUIRED')
  }
  return errors
}

/** 与角色无关的模型约束：输出修复、Skill 依赖与提问策略。 */
function validateModelDefinition(definition: ModelDefinition): string[] {
  const errors: string[] = []
  const legacy = definition as unknown as Record<string, unknown>
  for (const field of ['orchestration', 'childFailurePolicy', 'role', 'pipeline'] as const) {
    if (legacy[field] !== undefined) errors.push(`MODEL_LEGACY_FIELD:${field}`)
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

const PIPELINE_LEGACY_FIELDS = [
  'orchestration',
  'childFailurePolicy',
  'role',
  'allowedTools',
  'systemPolicy',
  'projection',
  'skills',
  'toolWorkflow'
] as const

function pipelineLegacyErrors(definition: PipelineAgentDefinition): string[] {
  const legacy = definition as unknown as Record<string, unknown>
  return PIPELINE_LEGACY_FIELDS.filter((field) => legacy[field] !== undefined).map(
    (field) => `PIPELINE_LEGACY_FIELD:${field}`
  )
}

function pipelineChildRefErrors(allowedChildren: unknown): string[] {
  if (!Array.isArray(allowedChildren) || allowedChildren.length === 0) {
    return ['PIPELINE_CHILDREN_REQUIRED']
  }
  const errors: string[] = []
  const seen = new Set<string>()
  for (const [index, ref] of allowedChildren.entries()) {
    if (
      ref === null ||
      typeof ref !== 'object' ||
      typeof ref.definitionId !== 'string' ||
      ref.definitionId.trim().length === 0 ||
      typeof ref.definitionVersion !== 'string' ||
      ref.definitionVersion.trim().length === 0
    ) {
      errors.push('PIPELINE_CHILD_REF_INVALID')
      continue
    }
    const key = `${ref.definitionId}@${ref.definitionVersion}`
    if (seen.has(key)) errors.push(`PIPELINE_CHILD_REF_DUPLICATE:${index}`)
    seen.add(key)
  }
  return errors
}

/** pipeline：白名单、预算与确定性函数必须在进入运行前可审计。 */
function validatePipelineDefinition(definition: PipelineAgentDefinition): string[] {
  const errors = [...pipelineLegacyErrors(definition), ...pipelineChildRefErrors(definition.allowedChildren)]
  if (typeof definition.pipeline !== 'function') errors.push('PIPELINE_FUNCTION_REQUIRED')
  if (!hasBudgetLimit(definition.limits)) errors.push('PIPELINE_REQUIRES_BUDGET')
  return errors
}

/** 子定义自身不能再声明 pipeline/toolWorkflow；结构字段由类型与通用校验覆盖。 */
function validateChildDefinition(definition: ChildAgentDefinition): string[] {
  const legacy = definition as unknown as Record<string, unknown>
  return legacy['orchestration'] === undefined && legacy['role'] === undefined ? [] : ['CHILD_LEGACY_FIELD']
}

function isModelDefinition(definition: AgentDefinition): definition is ModelDefinition {
  return definition.kind !== 'pipeline'
}

/**
 * 按角色分派校验：公共约束先跑，再按 kind 追加该角色独有的约束。
 * 一次收集全部问题，不因第一条失败就停下。
 */
export function validateAgentDefinition(definition: AgentDefinition): string[] {
  const errors = validateCommonDefinition(definition)
  if (definition.kind === 'pipeline') {
    errors.push(...validatePipelineDefinition(definition))
    return errors
  }
  errors.push(...validateModelDefinition(definition))
  if (!isModelDefinition(definition)) return errors
  switch (definition.kind) {
    case 'workflow':
      errors.push(...validateWorkflowDefinition(definition))
      break
    case 'child':
      errors.push(...validateChildDefinition(definition))
      break
    case 'single':
      break
  }
  return errors
}
