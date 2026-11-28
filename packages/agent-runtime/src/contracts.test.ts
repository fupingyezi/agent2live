import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AGENT_STATUS_TRANSITIONS,
  canTransition,
  isDurableChunk,
  validateAgentDefinition,
  type AgentDefinition
} from './contracts'

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'test.agent',
    version: '1.0.0',
    executionMode: 'model',
    systemPolicy: '你是测试助手',
    allowedTools: [],
    outputSchema: z.object({ ok: z.boolean() }),
    proposalSchema: 'test-proposal/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxSteps: 3, maxWallTimeMs: 60_000, maxToolCalls: 2 },
    ...overrides
  }
}

describe('validateAgentDefinition', () => {
  it('accepts a sound model definition', () => {
    expect(validateAgentDefinition(definition())).toEqual([])
  })

  it('rejects definitions without a proposal schema in both modes', () => {
    expect(validateAgentDefinition(definition({ proposalSchema: '' }))).toContain('PROPOSAL_SCHEMA_REQUIRED')
    expect(
      validateAgentDefinition(
        definition({
          proposalSchema: '',
          executionMode: 'tool_workflow',
          toolWorkflow: [{ toolId: 'test.step', input: {} }]
        })
      )
    ).toContain('PROPOSAL_SCHEMA_REQUIRED')
  })

  it('rejects ask policy without the ask_user tool', () => {
    expect(validateAgentDefinition(definition({ ambiguityPolicy: 'ask' }))).toContain(
      'AMBIGUITY_ASK_REQUIRES_ASK_USER_TOOL'
    )
  })

  it('accepts ask policy when ask_user is allowed', () => {
    const errorCodes = validateAgentDefinition(
      definition({ ambiguityPolicy: 'ask', allowedTools: ['agent.ask_user'] })
    )
    expect(errorCodes).toEqual([])
  })

  it('rejects non-positive limits', () => {
    expect(
      validateAgentDefinition(definition({ limits: { maxSteps: 0, maxWallTimeMs: 60_000, maxToolCalls: 2 } }))
    ).toContain('LIMITS_NOT_POSITIVE')
  })

  it('requires tool_workflow definitions to declare at least one tool', () => {
    expect(validateAgentDefinition(definition({ executionMode: 'tool_workflow' }))).toContain(
      'TOOL_WORKFLOW_REQUIRES_TOOLS'
    )
  })
})

describe('status transitions', () => {
  it('allows queued -> running and rejection of terminal re-entry', () => {
    expect(canTransition('queued', 'running')).toBe(true)
    expect(canTransition('completed', 'running')).toBe(false)
    expect(canTransition('failed', 'running')).toBe(false)
  })

  it('allows waiting states to return to running', () => {
    expect(canTransition('running', 'waiting_user')).toBe(true)
    expect(canTransition('waiting_user', 'running')).toBe(true)
    expect(canTransition('waiting_approval', 'running')).toBe(true)
  })

  it('allows running to enter waiting_child and back', () => {
    expect(canTransition('running', 'waiting_child')).toBe(true)
    expect(canTransition('waiting_child', 'running')).toBe(true)
  })

  it('rejects transition targets not declared', () => {
    for (const target of AGENT_STATUS_TRANSITIONS.queued) {
      expect(['running', 'cancelled']).toContain(target)
    }
  })
})

describe('durable chunk classification', () => {
  it('treats message.delta and status as ephemeral', () => {
    expect(isDurableChunk('message.delta')).toBe(false)
    expect(isDurableChunk('status')).toBe(false)
    expect(isDurableChunk('tool.result')).toBe(true)
    expect(isDurableChunk('proposal')).toBe(true)
    expect(isDurableChunk('user.message')).toBe(true)
    expect(isDurableChunk('assistant.message')).toBe(true)
    expect(isDurableChunk('child.result')).toBe(true)
  })
})
