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

/** 压缩策略只接受已实现的两种：确定性折叠与模型摘要。 */
function compactionStrategyErrorsOf(limits: AgentDefinitionLimits): string[] {
  if (
    limits.compactionStrategy !== undefined &&
    limits.compactionStrategy !== 'clear' &&
    limits.compactionStrategy !== 'summary'
  ) {
    return ['COMPACTION_STRATEGY_INVALID']
  }
  return []
}

/** 预算项错误按类型归码：正数约束与调用方消费的错误列表分离。 */
function limitsErrorsOf(limits: AgentDefinitionLimits): string[] {
  const optionalLimits = [
    limits.contextBudgetTokens,
    limits.maxOutputTokens,
    limits.approvalTimeoutMs,
    limits.tokenBudget
  ]
  const invalidOptionalLimit = optionalLimits.some((value) => value !== undefined && value <= 0)
  const errors: string[] = []
  if (invalidOptionalLimit) errors.push('LIMITS_NOT_POSITIVE')
  errors.push(...compactionStrategyErrorsOf(limits))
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
  if (definition.ambiguityHandling === 'ask' && !definition.allowedTools.includes('agent.ask_user')) {
    errors.push('AMBIGUITY_ASK_REQUIRES_ASK_USER_TOOL')
  }
  if (definition.toolApprovalOverrides !== undefined) {
    const invalid = Object.entries(definition.toolApprovalOverrides).some(
      ([toolId, approval]) =>
        toolId.length === 0 || (approval !== 'never' && approval !== 'policy' && approval !== 'always')
    )
    if (invalid) errors.push('TOOL_APPROVAL_OVERRIDE_INVALID')
  }
  return errors
}

/**
 * 工作流：步骤必须自洽；声明白名单时每个步骤工具都必须被放行。
 * 白名单可以额外包含宿主授权工具（例如 Harness 注入或能力表声明的工具），
 * 工作流不经模型，不会调用步骤之外的工具。
 */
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
    for (const step of definition.toolWorkflow ?? []) {
      if (step === null || typeof step !== 'object') continue
      const toolId = (step as { toolId?: unknown }).toolId
      if (typeof toolId === 'string' && !definition.allowedTools.includes(toolId)) {
        errors.push(`WORKFLOW_STEP_NOT_ALLOWED:${toolId}`)
      }
    }
  }
  return errors
}

/** 判定定义是否声明了任一累计预算上限。 */
function hasBudgetLimit(limits: AgentDefinitionLimits): boolean {
  return limits.tokenBudget !== undefined
}

const PIPELINE_LEGACY_FIELDS = [
  'orchestration',
  'childFailurePolicy',
  'role',
  'allowedTools',
  'systemPrompt',
  'projection',
  'skills',
  'toolWorkflow',
  'toolApprovalOverrides'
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
