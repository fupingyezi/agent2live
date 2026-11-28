import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createDefaultPolicyEngine } from './engine'
import type { AgentDefinition } from '../contracts'

const definition = {
  id: 'test',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: '',
  allowedTools: ['t'],
  outputSchema: z.object({}),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 1000, maxToolCalls: 1 }
} satisfies AgentDefinition

describe('default policy engine', () => {
  it('allows read tools with never approval', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({ runId: 'r', toolId: 't', sideEffect: 'read', approval: 'never', definition })
    ).toEqual({ outcome: 'allow' })
  })

  it('requires approval for always and for policy+workspace-write', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({ runId: 'r', toolId: 't', sideEffect: 'read', approval: 'always', definition })
    ).toEqual({ outcome: 'require_approval' })
    expect(
      engine.decide({
        runId: 'r',
        toolId: 't',
        sideEffect: 'workspace-write',
        approval: 'policy',
        definition
      })
    ).toEqual({ outcome: 'require_approval' })
  })

  it('allows policy+proposal without approval', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({ runId: 'r', toolId: 't', sideEffect: 'proposal', approval: 'policy', definition })
    ).toEqual({ outcome: 'allow' })
  })

  it('requires approval for policy+external', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({ runId: 'r', toolId: 't', sideEffect: 'external', approval: 'policy', definition })
    ).toEqual({ outcome: 'require_approval' })
  })

  it('allows workspace-write when approval is never', () => {
    const engine = createDefaultPolicyEngine()
    expect(
      engine.decide({
        runId: 'r',
        toolId: 't',
        sideEffect: 'workspace-write',
        approval: 'never',
        definition
      })
    ).toEqual({ outcome: 'allow' })
  })
})
