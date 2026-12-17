import { SKILL_TOOL_IDS, validateAgentDefinition, type AgentDefinition } from '@agent2live/agent-runtime'

/**
 * 目录级问题码：逐条定义的结构校验由 validateAgentDefinition 负责，
 * 这里只补它看不到的跨定义约束（重名、pipeline 子定义是否存在、工具是否真的注册）。
 */
export type AgentCatalogIssueCode =
  | 'DEFINITION_ID_INVALID'
  | 'DEFINITION_VERSION_INVALID'
  | 'DUPLICATE_DEFINITION'
  | 'DEFINITION_INVALID'
  | 'TOOL_NOT_FOUND'
  | 'SKILL_TOOL_WITHOUT_SKILLS'
  | 'PIPELINE_CHILD_DEFINITION_MISSING'
  | 'PIPELINE_CHILD_NOT_CHILD'
  | 'CHILD_NOT_REFERENCED'

export type AgentCatalogIssueSeverity = 'error' | 'warning'

export interface AgentCatalogIssue {
  code: AgentCatalogIssueCode
  severity: AgentCatalogIssueSeverity
  definitionId: string
  definitionVersion: string
  detail: string
}

export interface AgentCatalogValidationInput {
  definitions: readonly AgentDefinition[]
  /**
   * 宿主真正注册的工具 id，加上运行时内置工具 id。
   * 缺省表示只检查目录自洽：装配部分域的单元测试拿不到全量工具表，
   * 工具绑定由生产组合根按完整域集合校验。
   */
  toolIds?: Iterable<string>
  /** 只有绑定 Skill 才注册的工具 id；缺省按 agent-runtime 的清单。 */
  skillToolIds?: readonly string[]
}

/** 点分小写命名；运行、日志与审计都按 id 归因，格式不统一会让检索失效。 */
const DEFINITION_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/

/** 三段式版本号；只填 "1" 会让按版本查找的直接落到 DEFINITION_NOT_FOUND。 */
const DEFINITION_VERSION_PATTERN = /^\d+\.\d+\.\d+$/

const MAX_DETAIL_LENGTH = 200

function keyOf(definition: { id: string; version: string }): string {
  return `${definition.id}@${definition.version}`
}

function issue(
  code: AgentCatalogIssueCode,
  definition: AgentDefinition,
  detail: string,
  severity: AgentCatalogIssueSeverity = 'error'
): AgentCatalogIssue {
  return {
    code,
    severity,
    definitionId: definition.id,
    definitionVersion: definition.version,
    detail: detail.slice(0, MAX_DETAIL_LENGTH)
  }
}

function validateModelDefinitionEntry(
  definition: Exclude<AgentDefinition, { kind: 'pipeline' }>,
  knownTools: Set<string> | null,
  skillTools: Set<string>,
  issues: AgentCatalogIssue[]
): void {
  if (knownTools !== null) {
    for (const toolId of definition.allowedTools) {
      if (!knownTools.has(toolId) && !skillTools.has(toolId)) {
        issues.push(issue('TOOL_NOT_FOUND', definition, `白名单工具未注册：${toolId}`))
      }
    }
  }
  const declaresSkillTool = definition.allowedTools.some((toolId) => skillTools.has(toolId))
  if (declaresSkillTool && (definition.skills?.length ?? 0) === 0) {
    issues.push(issue('SKILL_TOOL_WITHOUT_SKILLS', definition, '声明了 skill 工具但未绑定 Skill'))
  }
}

function validatePipelineReferences(
  pipeline: Extract<AgentDefinition, { kind: 'pipeline' }>,
  byKey: ReadonlyMap<string, AgentDefinition>,
  referencedChildren: Set<string>,
  issues: AgentCatalogIssue[]
): void {
  for (const ref of pipeline.allowedChildren) {
    const key = keyOf({ id: ref.definitionId, version: ref.definitionVersion })
    referencedChildren.add(key)
    const target = byKey.get(key)
    if (target === undefined) {
      issues.push(issue('PIPELINE_CHILD_DEFINITION_MISSING', pipeline, `子定义未注册：${key}`))
      continue
    }
    if (target.kind !== 'child') {
      issues.push(issue('PIPELINE_CHILD_NOT_CHILD', pipeline, `白名单引用了非子定义：${key}`))
    }
  }
}

/**
 * 注册期校验：在进程启动时跑完整目录，而不是等用户触发运行。
 * 任一问题都意味着某个运行注定失败，因此调用方应直接拒绝启动。
 */
export function validateAgentCatalog(input: AgentCatalogValidationInput): AgentCatalogIssue[] {
  const issues: AgentCatalogIssue[] = []
  const knownTools = input.toolIds === undefined ? null : new Set(input.toolIds)
  const skillTools = new Set(input.skillToolIds ?? SKILL_TOOL_IDS)
  const byKey = new Map<string, AgentDefinition>()
  const seenKeys = new Set<string>()
  const referencedChildren = new Set<string>()

  for (const definition of input.definitions) {
    const key = keyOf(definition)
    if (seenKeys.has(key)) {
      issues.push(issue('DUPLICATE_DEFINITION', definition, `重复注册 ${key}`))
      continue
    }
    seenKeys.add(key)
    byKey.set(key, definition)
  }

  for (const definition of input.definitions) {
    if (!DEFINITION_ID_PATTERN.test(definition.id)) {
      issues.push(issue('DEFINITION_ID_INVALID', definition, `id 不符合点分小写命名：${definition.id}`))
    }
    if (!DEFINITION_VERSION_PATTERN.test(definition.version)) {
      issues.push(issue('DEFINITION_VERSION_INVALID', definition, `版本号需要三段式：${definition.version}`))
    }
    const structural = validateAgentDefinition(definition)
    if (structural.length > 0) {
      issues.push(issue('DEFINITION_INVALID', definition, structural.join(', ')))
    }
    if (definition.kind === 'pipeline') {
      validatePipelineReferences(definition, byKey, referencedChildren, issues)
      continue
    }
    validateModelDefinitionEntry(definition, knownTools, skillTools, issues)
  }

  for (const definition of input.definitions) {
    if (definition.kind !== 'child') continue
    if (!referencedChildren.has(keyOf(definition))) {
      issues.push(
        issue('CHILD_NOT_REFERENCED', definition, '子定义未被任何 pipeline 的 allowedChildren 引用')
      )
    }
  }
  return issues
}

/** 启动日志只保留稳定问题码与定义 key，具体内容按码可复现。 */
export function formatAgentCatalogIssues(issues: readonly AgentCatalogIssue[]): string {
  return issues
    .map((entry) => `${entry.code} ${entry.definitionId}@${entry.definitionVersion}: ${entry.detail}`)
    .join('; ')
}

/**
 * 注册期断言：存在 error 级问题时直接阻止进程完成组装，而不是留到第一次运行才暴露。
 * 返回非致命的 warning，由调用方决定是否记录。
 */
export function assertValidAgentCatalog(input: AgentCatalogValidationInput): AgentCatalogIssue[] {
  const issues = validateAgentCatalog(input)
  const errors = issues.filter((entry) => entry.severity === 'error')
  if (errors.length > 0) {
    throw new Error(`AGENT_CATALOG_INVALID ${formatAgentCatalogIssues(errors)}`)
  }
  return issues
}
