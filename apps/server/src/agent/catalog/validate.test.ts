import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HARNESS_BUILTIN_TOOL_IDS, SKILL_TOOL_IDS, type AgentDefinition } from '@agent2live/agent-runtime'
import { live2dAgentDefinitions } from '../../live2d/agent-definitions'
import { artworkAgentDefinitions } from '../../artwork/agent-definitions'
import { coreAgentDefinitions } from './index'
import { assertValidAgentCatalog, formatAgentCatalogIssues, validateAgentCatalog } from './validate'

function definition(
  id: string,
  allowedTools: string[] = [],
  patch: Record<string, unknown> = {}
): AgentDefinition {
  return {
    id,
    version: '1.0.0',
    kind: 'single',
    systemPolicy: `${id} policy`,
    allowedTools,
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: `${id}/1`,
    ambiguityPolicy: 'fail_with_questions',
    projection: { id: `${id}.context`, version: '1.0.0', project: () => [] },
    limits: { maxSteps: 2, maxWallTimeMs: 10_000, maxToolCalls: 2 },
    ...patch
  } as unknown as AgentDefinition
}

/** 编排定义的最小合法形态：派发工具、子定义白名单与成本预算由校验器强制要求。 */
function coordinator(id: string, childIds: string[], patch: Record<string, unknown> = {}): AgentDefinition {
  return definition(id, ['orchestration.dispatch'], {
    kind: 'coordinator',
    limits: {
      maxSteps: 4,
      maxWallTimeMs: 10_000,
      maxToolCalls: 4,
      costBudget: { meter: 'tokens', limit: 10_000 }
    },
    orchestration: {
      name: `${id} workflow`,
      allowedChildDefinitionIds: childIds,
      nodeQuotas: { agent: 2 },
      maxDepth: 2,
      maxNodes: 4,
      maxConcurrentReadOnly: 1
    },
    ...patch
  })
}

/** 子定义的最小合法形态：角色声明由目录校验与协调者的阶段表交叉核对。 */
function child(
  id: string,
  role: { nodeType: 'agent' | 'validator'; writesCandidate: boolean } = {
    nodeType: 'agent',
    writesCandidate: false
  }
): AgentDefinition {
  return definition(id, [], { kind: 'child', role })
}

/** 生产环境真实注册的工具 id：宿主工具加运行时内置工具。 */
const PRODUCTION_TOOL_IDS = [
  ...HARNESS_BUILTIN_TOOL_IDS,
  'sandbox.execute_script',
  'artwork.image.generate',
  'image.generate',
  'image.inspect',
  'image.observe',
  'live2d.board.generate',
  'layers.decompose',
  'layers.import_psd',
  'document.read',
  'selection.inspect',
  'layer.preview',
  'asset.generate',
  'rig.preview_proposals',
  'rig.read_state'
]

describe('validateAgentCatalog', () => {
  it('accepts the catalog that production actually registers', () => {
    const issues = validateAgentCatalog({
      definitions: [...coreAgentDefinitions, ...artworkAgentDefinitions, ...live2dAgentDefinitions],
      toolIds: PRODUCTION_TOOL_IDS,
      skillToolIds: SKILL_TOOL_IDS
    })
    expect(issues.filter((entry) => entry.severity === 'error')).toEqual([])
    // 绑定域协调者尚未声明阶段表：允许启动，但必须留下一条可追查的 warning。
    expect(issues.map((entry) => entry.code)).toEqual(['COORDINATOR_WITHOUT_STAGES'])
  })

  it('rejects the same id and version registered twice', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one'), definition('agent.one')],
      toolIds: []
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]?.code).toBe('DUPLICATE_DEFINITION')
  })

  it('rejects ids and versions that cannot be addressed by dispatch', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('Agent.One'), definition('agent.two', [], { version: '1' })],
      toolIds: []
    })
    expect(issues.map((entry) => entry.code)).toEqual(['DEFINITION_ID_INVALID', 'DEFINITION_VERSION_INVALID'])
  })

  it('surfaces structural errors from the per-definition validator', () => {
    const issues = validateAgentCatalog({
      definitions: [
        definition('agent.one', [], { limits: { maxSteps: 0, maxWallTimeMs: 0, maxToolCalls: 0 } })
      ],
      toolIds: []
    })
    expect(issues.map((entry) => entry.code)).toContain('DEFINITION_INVALID')
  })

  it('rejects a whitelisted tool that the host never registers', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one', ['document.read', 'document.reed'])],
      toolIds: ['document.read']
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]?.code).toBe('TOOL_NOT_FOUND')
    expect(issues[0]?.detail).toContain('document.reed')
  })

  it('rejects a dispatch tool on a definition that cannot dispatch', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one', ['orchestration.dispatch'])],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toEqual(['DISPATCH_TOOL_WITHOUT_ORCHESTRATION'])
  })

  it('rejects skill tools that no binding can register', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one', ['skill.read_instructions'])],
      toolIds: HARNESS_BUILTIN_TOOL_IDS,
      skillToolIds: SKILL_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toEqual(['SKILL_TOOL_WITHOUT_SKILLS'])
  })

  it('accepts skill tools when the definition binds a skill', () => {
    const issues = validateAgentCatalog({
      definitions: [
        definition('agent.one', ['skill.read_instructions'], { skills: [{ id: 'demo', version: '1.0.0' }] })
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS,
      skillToolIds: SKILL_TOOL_IDS
    })
    expect(issues).toEqual([])
  })

  it('rejects child definitions that are not registered', () => {
    const issues = validateAgentCatalog({
      definitions: [coordinator('agent.coordinator', ['agent.missing'])],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.filter((entry) => entry.severity === 'error').map((entry) => entry.code)).toEqual([
      'CHILD_DEFINITION_MISSING'
    ])
  })

  it('rejects a child that declares its own orchestration', () => {
    const issues = validateAgentCatalog({
      definitions: [
        coordinator('agent.coordinator', ['agent.child']),
        coordinator('agent.child', ['agent.coordinator'])
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    // 互相派发时两侧都会被判为「引用了非子定义」：协调者不能当子定义用。
    expect(issues.filter((entry) => entry.severity === 'error').map((entry) => entry.code)).toEqual([
      'CHILD_DEFINITION_NOT_CHILD',
      'CHILD_DEFINITION_NOT_CHILD'
    ])
  })

  it('rejects a child kind that still carries orchestration', () => {
    const rogue: AgentDefinition = {
      ...coordinator('agent.rogue', ['agent.coordinator']),
      kind: 'child',
      role: { nodeType: 'agent', writesCandidate: false }
    } as unknown as AgentDefinition
    const issues = validateAgentCatalog({
      definitions: [coordinator('agent.coordinator', ['agent.rogue']), rogue],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    // 类型层已禁止这种组合，校验器仍要兜住动态构造的定义。
    expect(issues.map((entry) => entry.code)).toContain('CHILD_DEFINITION_ORCHESTRATES')
  })

  it('rejects an allowlisted child that no stage can dispatch', () => {
    const issues = validateAgentCatalog({
      definitions: [
        coordinator('agent.coordinator', ['agent.first', 'agent.second'], {
          orchestration: {
            name: 'staged',
            allowedChildDefinitionIds: ['agent.first', 'agent.second'],
            nodeQuotas: { agent: 2 },
            maxDepth: 2,
            maxNodes: 4,
            maxConcurrentReadOnly: 1,
            stages: [{ definitionId: 'agent.first', nodeType: 'agent', minCount: 1, maxCount: 1 }]
          }
        }),
        child('agent.first'),
        child('agent.second')
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toEqual(['CHILD_WITHOUT_STAGE'])
    expect(issues[0]?.detail).toContain('agent.second')
  })

  it('rejects a child whose role disagrees with the stage node type', () => {
    const issues = validateAgentCatalog({
      definitions: [
        coordinator('agent.coordinator', ['agent.verifier'], {
          orchestration: {
            name: 'staged',
            allowedChildDefinitionIds: ['agent.verifier'],
            nodeQuotas: { agent: 2, validator: 1 },
            maxDepth: 2,
            maxNodes: 4,
            maxConcurrentReadOnly: 1,
            stages: [{ definitionId: 'agent.verifier', nodeType: 'agent', minCount: 1, maxCount: 1 }]
          }
        }),
        // 子定义自称 validator，阶段却按 agent 派发：运行期会被阶段白名单拒绝。
        child('agent.verifier', { nodeType: 'validator', writesCandidate: false })
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.filter((entry) => entry.severity === 'error').map((entry) => entry.code)).toEqual([
      'CHILD_ROLE_STAGE_MISMATCH'
    ])
  })

  it('rejects a child that no coordinator can dispatch', () => {
    const issues = validateAgentCatalog({
      definitions: [
        coordinator('agent.coordinator', ['agent.used']),
        child('agent.used'),
        child('agent.orphan')
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.filter((entry) => entry.severity === 'error').map((entry) => entry.code)).toEqual([
      'CHILD_NOT_DISPATCHABLE'
    ])
  })

  it('treats a coordinator without stages as a warning, not a startup failure', () => {
    const issues = validateAgentCatalog({
      definitions: [coordinator('agent.coordinator', []), child('agent.first')],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    const warning = issues.find((entry) => entry.code === 'COORDINATOR_WITHOUT_STAGES')
    expect(warning?.severity).toBe('warning')
    expect(() =>
      assertValidAgentCatalog({
        definitions: [coordinator('agent.free', ['agent.first']), child('agent.first')]
      })
    ).not.toThrow()
  })

  it('reports every problem in one pass so a startup failure is actionable', () => {
    const issues = validateAgentCatalog({
      definitions: [
        definition('Bad.Id', ['missing.tool'], { version: '2' }),
        definition('agent.dup'),
        definition('agent.dup')
      ],
      toolIds: []
    })
    expect(issues.map((entry) => entry.code)).toEqual([
      'DUPLICATE_DEFINITION',
      'DEFINITION_ID_INVALID',
      'DEFINITION_VERSION_INVALID',
      'TOOL_NOT_FOUND'
    ])
  })
})

describe('formatAgentCatalogIssues', () => {
  it('keeps the code, definition key and detail on one line', () => {
    const text = formatAgentCatalogIssues([
      {
        code: 'TOOL_NOT_FOUND',
        severity: 'error',
        definitionId: 'agent.one',
        definitionVersion: '1.0.0',
        detail: '白名单工具未注册：document.reed'
      }
    ])
    expect(text).toBe('TOOL_NOT_FOUND agent.one@1.0.0: 白名单工具未注册：document.reed')
  })
})
