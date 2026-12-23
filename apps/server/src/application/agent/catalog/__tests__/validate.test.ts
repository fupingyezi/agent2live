import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HARNESS_BUILTIN_TOOL_IDS, SKILL_TOOL_IDS, type AgentDefinition } from '@agent2live/agent-runtime'
import { live2dAgentDefinitions } from '../../../../domains/live2d'
import { artworkAgentDefinitions } from '../../../../domains/artwork'
import { petAgentDefinitions } from '../../../../domains/pet'
import { coreAgentDefinitions } from '../index'
import { assertValidAgentCatalog, formatAgentCatalogIssues, validateAgentCatalog } from '../validate'

function definition(
  id: string,
  allowedTools: string[] = [],
  patch: Record<string, unknown> = {}
): AgentDefinition {
  return {
    id,
    version: '1.0.0',
    kind: 'single',
    systemPrompt: `${id} policy`,
    allowedTools,
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: `${id}/1`,
    ambiguityHandling: 'fail_with_questions',
    projection: { id: `${id}.context`, version: '1.0.0', project: () => [] },
    limits: {},
    ...patch
  } as unknown as AgentDefinition
}

/** pipeline 定义的最小合法形态：白名单与共享预算必须静态可审计。 */
function pipeline(
  id: string,
  childRefs: Array<string | { definitionId: string; definitionVersion: string }>,
  patch: Record<string, unknown> = {}
): AgentDefinition {
  return {
    id,
    version: '1.0.0',
    kind: 'pipeline',
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: `${id}/1`,
    limits: { tokenBudget: 10_000 },
    allowedChildren: childRefs.map((ref) =>
      typeof ref === 'string' ? { definitionId: ref, definitionVersion: '1.0.0' } : ref
    ),
    pipeline: async () => ({ ok: true }),
    ...patch
  } as unknown as AgentDefinition
}

function child(id: string): AgentDefinition {
  return definition(id, [], { kind: 'child' })
}

/** 生产环境真实注册的工具 id：宿主工具加运行时内置工具。 */
const PRODUCTION_TOOL_IDS = [
  ...HARNESS_BUILTIN_TOOL_IDS,
  'files.list',
  'files.search',
  'files.read',
  'web.search',
  'web.fetch',
  'memory.search',
  'memory.get',
  'memory.propose_update',
  'task.create',
  'task.list',
  'task.update',
  'task.schedule',
  'task.cancel',
  'calc.eval',
  'clock.now',
  'system.get_context',
  'sandbox.append_script',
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
  'layer.locate',
  'layer.preview',
  'layer.crop',
  'layer.reference',
  'layer.intersect_mask',
  'layer.split_by_color',
  'layer.split_by_occlusion',
  'layer.split_by_path',
  'layer.validate',
  'board.list',
  'board.view',
  'facial.prepare',
  'asset.generate',
  'rig.preview_proposals',
  'rig.read_state',
  'rig.validate'
]

const PRODUCTION_DEFINITIONS = [
  ...coreAgentDefinitions,
  ...artworkAgentDefinitions,
  ...live2dAgentDefinitions,
  ...petAgentDefinitions
]

describe('validateAgentCatalog', () => {
  it('accepts the catalog that production actually registers', () => {
    const issues = validateAgentCatalog({
      definitions: PRODUCTION_DEFINITIONS,
      toolIds: PRODUCTION_TOOL_IDS,
      skillToolIds: SKILL_TOOL_IDS
    })
    expect(issues.filter((entry) => entry.severity === 'error')).toEqual([])
    expect(issues).toEqual([])
  })

  it('rejects the same id and version registered twice', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one'), definition('agent.one')],
      toolIds: []
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]?.code).toBe('DUPLICATE_DEFINITION')
  })

  it('rejects ids and versions that cannot be addressed by definition lookup', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('Agent.One'), definition('agent.two', [], { version: '1' })],
      toolIds: []
    })
    expect(issues.map((entry) => entry.code)).toEqual(['DEFINITION_ID_INVALID', 'DEFINITION_VERSION_INVALID'])
  })

  it('entrypoints structural errors from the per-definition validator', () => {
    const issues = validateAgentCatalog({
      definitions: [definition('agent.one', [], { limits: { tokenBudget: 0 } })],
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

  it('rejects a pipeline child definition that is not registered at the exact version', () => {
    const issues = validateAgentCatalog({
      definitions: [pipeline('agent.pipeline', ['agent.missing'])],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toContain('PIPELINE_CHILD_DEFINITION_MISSING')
    expect(issues[0]?.detail).toContain('agent.missing@1.0.0')
  })

  it('rejects a pipeline child reference that is not a child definition', () => {
    const issues = validateAgentCatalog({
      definitions: [pipeline('agent.pipeline', ['agent.single']), definition('agent.single')],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toEqual(['PIPELINE_CHILD_NOT_CHILD'])
  })

  it('rejects a child definition that no pipeline references', () => {
    const issues = validateAgentCatalog({
      definitions: [pipeline('agent.pipeline', ['agent.used']), child('agent.used'), child('agent.orphan')],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues.map((entry) => entry.code)).toEqual(['CHILD_NOT_REFERENCED'])
    expect(issues[0]?.definitionId).toBe('agent.orphan')
  })

  it('accepts a valid pipeline and child catalog', () => {
    const issues = validateAgentCatalog({
      definitions: [
        pipeline('agent.pipeline', [{ definitionId: 'agent.child', definitionVersion: '1.0.0' }]),
        child('agent.child')
      ],
      toolIds: HARNESS_BUILTIN_TOOL_IDS
    })
    expect(issues).toEqual([])
    expect(() =>
      assertValidAgentCatalog({
        definitions: [
          pipeline('agent.pipeline', [{ definitionId: 'agent.child', definitionVersion: '1.0.0' }]),
          child('agent.child')
        ]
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
