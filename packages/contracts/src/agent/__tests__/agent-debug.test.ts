import { describe, expect, it } from 'vitest'
import {
  agentDefinitionDebugDtoSchema,
  agentDefinitionDebugListSchema,
  type AgentDefinitionDebugDto
} from '../agent-debug'

const item: AgentDefinitionDebugDto = {
  id: 'test.debug',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: 'Return a diagnostic result.',
  allowedTools: ['tool.preview', 'tool.unregistered'],
  toolSideEffects: [
    { toolId: 'tool.preview', sideEffect: 'none' },
    { toolId: 'tool.unregistered', sideEffect: null }
  ],
  proposalSchema: 'test-debug/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: { id: 'test.debug.context', version: '1.0.0' },
  limits: {
    maxWallTimeMs: 30_000,
    softStopWallTimeRatio: 0.8,
    softStopTokens: 100_000,
    contextBudgetTokens: 16_000,
    costBudget: { meter: 'tokens', limit: 20_000 }
  },
  internal: false
}

describe('agentDefinitionDebugDtoSchema', () => {
  it('accepts serializable Agent definition metadata', () => {
    expect(agentDefinitionDebugDtoSchema.parse(item)).toEqual(item)
    expect(agentDefinitionDebugListSchema.parse({ items: [item] })).toEqual({ items: [item] })
  })

  it('rejects unknown fields and unsupported modes', () => {
    expect(() => agentDefinitionDebugDtoSchema.parse({ ...item, extra: true })).toThrow()
    expect(() => agentDefinitionDebugDtoSchema.parse({ ...item, executionMode: 'workflow' })).toThrow()
  })

  it('rejects unknown tool side effects and oversized identifiers', () => {
    expect(() =>
      agentDefinitionDebugDtoSchema.parse({
        ...item,
        toolSideEffects: [{ toolId: 'tool.preview', sideEffect: 'write' }]
      })
    ).toThrow()
    expect(() => agentDefinitionDebugDtoSchema.parse({ ...item, id: 'a'.repeat(65) })).toThrow()
    expect(() => agentDefinitionDebugDtoSchema.parse({ ...item, version: '1'.repeat(33) })).toThrow()
  })
})
