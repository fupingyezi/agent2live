import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentDefinition, ToolSideEffect } from '@agent2live/agent-runtime'
import { createAgentDefinitionDebugMetadata } from './definition-metadata'

function definition(
  id: string,
  allowedTools: string[],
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
    limits: {
      maxSteps: 2,
      maxWallTimeMs: 10_000,
      maxToolCalls: allowedTools.length
    },
    ...patch
  } as unknown as AgentDefinition
}

describe('createAgentDefinitionDebugMetadata', () => {
  it('returns sorted serializable metadata with tool side effects', () => {
    const sideEffects = new Map<string, ToolSideEffect>([['tool.one', 'workspace-write']])
    const items = createAgentDefinitionDebugMetadata(
      [
        definition('b.agent', ['missing.tool']),
        definition('a.agent', ['tool.one', 'missing.tool']),
        definition('agent.session.compact', [])
      ],
      (toolId) => sideEffects.get(toolId) ?? null
    )

    expect(items.map((item) => item.id)).toEqual(['a.agent', 'agent.session.compact', 'b.agent'])
    expect(items[0]).toMatchObject({
      systemPolicy: 'a.agent policy',
      projection: { id: 'a.agent.context', version: '1.0.0' },
      toolSideEffects: [
        { toolId: 'tool.one', sideEffect: 'workspace-write' },
        { toolId: 'missing.tool', sideEffect: null }
      ],
      internal: false
    })
    expect(items[1]?.internal).toBe(true)
    expect(items.every((item) => !('outputSchema' in item))).toBe(true)
  })
})
