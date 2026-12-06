import { SKILL_TOOL_IDS, validateAgentDefinition, type AgentDefinition } from '@agent2live/agent-runtime'

/**
 * 目录级问题码：逐条定义的结构校验由 validateAgentDefinition 负责，
 * 这里只补它看不到的跨定义约束（重名、子定义是否存在、工具是否真的注册）。
 */
export type AgentCatalogIssueCode =
  | 'DEFINITION_ID_INVALID'
  | 'DEFINITION_VERSION_INVALID'
  | 'DUPLICATE_DEFINITION'
  | 'DEFINITION_INVALID'
  | 'TOOL_NOT_FOUND'
  | 'DISPATCH_TOOL_WITHOUT_ORCHESTRATION'
  | 'SKILL_TOOL_WITHOUT_SKILLS'
  | 'CHILD_DEFINITION_MISSING'
  | 'CHILD_DEFINITION_ORCHESTRATES'
  | 'CHILD_WITHOUT_STAGE'
  | 'CHILD_DEFINITION_NOT_CHILD'
  | 'CHILD_NOT_DISPATCHABLE'
  | 'CHILD_ROLE_STAGE_MISMATCH'
  | 'COORDINATOR_WITHOUT_STAGES'

/**
 * error 阻止启动；warning 只表示编排边界弱化（例如协调者未声明阶段表），
 * 运行期仍可派发，但阶段次序不再受保护。
 */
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

/** 点分小写命名；派发、日志与审计都按 id 归因，格式不统一会让检索失效。 */
const DEFINITION_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/

/** 三段式版本号；只填 "1" 会让按版本查找的派发直接落到 DEFINITION_NOT_FOUND。 */
const DEFINITION_VERSION_PATTERN = /^\d+\.\d+\.\d+$/

const MAX_DETAIL_LENGTH = 200

function keyOf(definition: AgentDefinition): string {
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

/**
 * 注册期校验：在进程启动时跑完整目录，而不是等用户触发运行。
 * 任一问题都意味着某个运行注定失败，因此调用方应直接拒绝启动。
 */
export function validateAgentCatalog(input: AgentCatalogValidationInput): AgentCatalogIssue[] {
  const issues: AgentCatalogIssue[] = []
  const knownTools = input.toolIds === undefined ? null : new Set(input.toolIds)
  const skillTools = new Set(input.skillToolIds ?? SKILL_TOOL_IDS)
  const byId = new Map<string, AgentDefinition[]>()
  const seenKeys = new Set<string>()
  const referencedChildren = new Set<string>()

  for (const definition of input.definitions) {
    const key = keyOf(definition)
    if (seenKeys.has(key)) {
      issues.push(issue('DUPLICATE_DEFINITION', definition, `重复注册 ${key}`))
      continue
    }
    seenKeys.add(key)
    const sameId = byId.get(definition.id)
    if (sameId === undefined) byId.set(definition.id, [definition])
    else sameId.push(definition)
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
    if (knownTools !== null) {
      for (const toolId of definition.allowedTools) {
        if (!knownTools.has(toolId) && !skillTools.has(toolId)) {
          issues.push(issue('TOOL_NOT_FOUND', definition, `白名单工具未注册：${toolId}`))
        }
      }
    }
    // 派发工具只对编排定义有意义；声明了却不会派发的定义等于给模型一把空钥匙。
    const declaresDispatch = definition.allowedTools.includes('orchestration.dispatch')
    if (declaresDispatch && definition.orchestration === undefined) {
      issues.push(
        issue('DISPATCH_TOOL_WITHOUT_ORCHESTRATION', definition, '声明了 orchestration.dispatch 但未声明编排')
      )
    }
    // Skill 工具只在有绑定 Skill 时注册，没有 skills 的白名单永远补不上工具。
    const declaresSkillTool = definition.allowedTools.some((toolId) => skillTools.has(toolId))
    if (declaresSkillTool && (definition.skills?.length ?? 0) === 0) {
      issues.push(issue('SKILL_TOOL_WITHOUT_SKILLS', definition, '声明了 skill 工具但未绑定 Skill'))
    }
    if (definition.kind !== 'coordinator') continue
    const { allowedChildDefinitionIds, stages } = definition.orchestration
    const declaredStages = stages ?? []
    const staged = new Set(declaredStages.map((stage) => stage.definitionId))
    // 没有阶段表时派发次序只能靠提示词约束：运行期合法，但边界弱化，因此记为 warning。
    if (declaredStages.length === 0) {
      issues.push(
        issue('COORDINATOR_WITHOUT_STAGES', definition, '协调者未声明阶段表，派发次序不受静态约束', 'warning')
      )
    }
    for (const childId of allowedChildDefinitionIds ?? []) {
      referencedChildren.add(childId)
      const candidates = byId.get(childId)
      if (candidates === undefined) {
        issues.push(issue('CHILD_DEFINITION_MISSING', definition, `子定义未注册：${childId}`))
        continue
      }
      const child = candidates.find((candidate) => candidate.kind === 'child')
      if (child === undefined) {
        issues.push(issue('CHILD_DEFINITION_NOT_CHILD', definition, `白名单引用了非子定义：${childId}`))
        continue
      }
      // 子定义不允许再派发；类型已禁止，这里兜住动态构造的定义。
      if (candidates.some((candidate) => candidate.orchestration !== undefined)) {
        issues.push(issue('CHILD_DEFINITION_ORCHESTRATES', definition, `子定义自身声明了编排：${childId}`))
      }
      // 有阶段表时派发按阶段匹配；白名单里没写进阶段的子定义永远派不出去。
      if (declaredStages.length > 0 && !staged.has(childId)) {
        issues.push(issue('CHILD_WITHOUT_STAGE', definition, `子定义未出现在任何阶段：${childId}`))
      }
      // 阶段声明的节点类型是派发白名单：与子定义角色不一致时派发会被运行期拒绝。
      const stage = declaredStages.find((entry) => entry.definitionId === childId)
      if (stage?.nodeType !== undefined && stage.nodeType !== child.role.nodeType) {
        issues.push(
          issue(
            'CHILD_ROLE_STAGE_MISMATCH',
            definition,
            `阶段节点类型 ${stage.nodeType} 与子定义角色 ${child.role.nodeType} 不一致：${childId}`
          )
        )
      }
    }
  }

  // 子定义必须真的能被派发：没有任何协调者引用它，等于写了却跑不到。
  for (const definition of input.definitions) {
    if (definition.kind !== 'child') continue
    if (!referencedChildren.has(definition.id)) {
      issues.push(issue('CHILD_NOT_DISPATCHABLE', definition, '子定义未被任何协调者的派发白名单引用'))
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
