import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AGENT_STATUS_TRANSITIONS, canTransition } from '../agent/status'
import { isDurableChunk, type AgentChunkBody } from '../events/chunks'
import { serializableMessages } from '../loop/messages'
import { validateAgentDefinition } from '../agent/definition-validation'
import { type AgentDefinition } from '../agent/definitions'
import { type AgentRunRecord, type NewAgentRunRecord } from '../ports/store'

/** 校验器测试会故意构造非法组合，因此覆写用宽松字典，再断言成定义。 */
function definition(overrides: Record<string, unknown> = {}): AgentDefinition {
  return {
    id: 'test.agent',
    version: '1.0.0',
    kind: 'single',
    systemPrompt: '你是测试助手',
    allowedTools: [],
    outputSchema: z.object({ ok: z.boolean() }),
    proposalSchema: 'test-proposal/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    ...overrides
  } as unknown as AgentDefinition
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
          kind: 'workflow',
          toolWorkflow: [{ toolId: 'test.step', input: {} }]
        })
      )
    ).toContain('PROPOSAL_SCHEMA_REQUIRED')
  })

  it('requires at least one skill when the definition marks skills as required', () => {
    expect(validateAgentDefinition(definition({ skillsRequired: true }))).toContain(
      'SKILLS_REQUIRED_WITHOUT_SKILLS'
    )
    expect(validateAgentDefinition(definition({ skillsRequired: true, skills: [] }))).toContain(
      'SKILLS_REQUIRED_WITHOUT_SKILLS'
    )
    expect(
      validateAgentDefinition(
        definition({ skillsRequired: true, skills: [{ id: 'layer-helper', version: '1.0.0' }] })
      )
    ).toEqual([])
    expect(validateAgentDefinition(definition({ skillsRequired: false }))).toEqual([])
  })

  it('rejects ask policy without the ask_user tool', () => {
    expect(validateAgentDefinition(definition({ ambiguityHandling: 'ask' }))).toContain(
      'AMBIGUITY_ASK_REQUIRES_ASK_USER_TOOL'
    )
  })

  it('accepts ask policy when ask_user is allowed', () => {
    const errorCodes = validateAgentDefinition(
      definition({ ambiguityHandling: 'ask', allowedTools: ['agent.ask_user'] })
    )
    expect(errorCodes).toEqual([])
  })

  it('accepts an empty limits object without requiring a wall-clock limit', () => {
    expect(validateAgentDefinition(definition({ limits: {} }))).toEqual([])
  })

  it('rejects non-positive budget fields', () => {
    expect(validateAgentDefinition(definition({ limits: { tokenBudget: 0 } }))).toContain(
      'LIMITS_NOT_POSITIVE'
    )
  })

  it('rejects non-positive optional limits', () => {
    expect(
      validateAgentDefinition(
        definition({
          limits: { contextBudgetTokens: 0 }
        })
      )
    ).toContain('LIMITS_NOT_POSITIVE')
    expect(
      validateAgentDefinition(
        definition({
          limits: { approvalTimeoutMs: -1 }
        })
      )
    ).toContain('LIMITS_NOT_POSITIVE')
  })

  it('requires tool_workflow definitions to declare at least one tool', () => {
    expect(validateAgentDefinition(definition({ kind: 'workflow' }))).toContain(
      'TOOL_WORKFLOW_REQUIRES_TOOLS'
    )
  })

  it('rejects a workflow step that the allowed tools do not cover', () => {
    expect(
      validateAgentDefinition(
        definition({
          kind: 'workflow',
          allowedTools: ['test.other'],
          toolWorkflow: [{ toolId: 'test.step', input: {} }]
        })
      )
    ).toContain('WORKFLOW_STEP_NOT_ALLOWED:test.step')
  })
})

describe('validateAgentDefinition workflow and approval overrides', () => {
  it('accepts host-authorized tools beyond the workflow steps', () => {
    expect(
      validateAgentDefinition(
        definition({
          kind: 'workflow',
          allowedTools: ['test.step', 'artifact.read'],
          toolWorkflow: [{ toolId: 'test.step', input: {} }]
        })
      )
    ).toEqual([])
  })

  it('rejects invalid tool approval overrides', () => {
    expect(
      validateAgentDefinition(definition({ toolApprovalOverrides: { 'test.tool': 'sometimes' } }))
    ).toContain('TOOL_APPROVAL_OVERRIDE_INVALID')
    expect(validateAgentDefinition(definition({ toolApprovalOverrides: { 'test.tool': 'never' } }))).toEqual(
      []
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

  it('allows every non-terminal state to fail', () => {
    expect(canTransition('queued', 'failed')).toBe(true)
    expect(canTransition('waiting_user', 'failed')).toBe(true)
    expect(canTransition('waiting_approval', 'failed')).toBe(true)
    expect(canTransition('waiting_child', 'failed')).toBe(true)
  })

  it('rejects unknown outcomes from states without execution evidence', () => {
    expect(canTransition('queued', 'unknown_outcome')).toBe(false)
    expect(canTransition('waiting_user', 'unknown_outcome')).toBe(false)
    expect(AGENT_STATUS_TRANSITIONS.cancelled).toEqual([])
    expect(AGENT_STATUS_TRANSITIONS.unknown_outcome).toEqual([])
  })

  it('rejects transition targets not declared', () => {
    expect(canTransition('queued', 'completed')).toBe(false)
    expect(canTransition('running', 'queued')).toBe(false)
  })
})

describe('run record hierarchy', () => {
  it('run records carry hierarchy defaults', () => {
    const record: AgentRunRecord = {
      id: 'arun_1',
      sessionId: 'ases_1',
      parentRunId: null,
      parentSessionId: null,
      causedByRunId: null,
      depth: 0,
      definitionId: 'test',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: 't1' },
      status: 'queued',
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      output: null,
      errorCode: null,
      createdAt: 1,
      finishedAt: null
    }
    expect(record.depth).toBe(0)
    expect(record.parentSessionId).toBeNull()
    expect(record.workflowName).toBeUndefined()
  })

  it('new run records carry parent session and depth', () => {
    const record: NewAgentRunRecord = {
      id: 'arun_child',
      sessionId: 'ases_child',
      parentRunId: 'arun_1',
      parentSessionId: 'ases_1',
      depth: 1,
      workflowName: 'workflow.one',
      definitionId: 'test',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: 't1' },
      inputHash: 'b'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'k-child',
      createdAt: 2
    }
    expect(record.parentRunId).toBe('arun_1')
    expect(record.depth).toBe(1)
  })
})

describe('serializableMessages', () => {
  it('strips image data while keeping asset references and tool metadata', () => {
    const serialized = serializableMessages([
      {
        role: 'user',
        text: '看图',
        images: [
          { assetId: 'asset_1', mimeType: 'image/png', data: Buffer.from('image-bytes'), hash: 'hash_1' }
        ]
      },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'call_1', name: 'test.echo', argumentsJson: '{}' }]
      },
      { role: 'tool', text: 'ok', toolCallId: 'call_1' }
    ])
    expect(serialized).toEqual([
      {
        role: 'user',
        text: '看图',
        images: [{ assetId: 'asset_1', mimeType: 'image/png', hash: 'hash_1' }]
      },
      {
        role: 'assistant',
        text: '',
        images: [],
        toolCalls: [{ id: 'call_1', name: 'test.echo', argumentsJson: '{}' }]
      },
      { role: 'tool', text: 'ok', images: [], toolCallId: 'call_1' }
    ])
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
    expect(isDurableChunk('skill.loaded')).toBe(true)
  })

  it('treats context.compacted as durable and keeps its replay payload', () => {
    const chunk: AgentChunkBody = {
      kind: 'context.compacted',
      fromSeq: 3,
      toSeq: 9,
      replacedToolResults: 2,
      replacedCallIds: ['call_1', 'call_2']
    }
    expect(isDurableChunk(chunk.kind)).toBe(true)
    if (chunk.kind === 'context.compacted') {
      expect(chunk.fromSeq).toBe(3)
      expect(chunk.toSeq).toBe(9)
      expect(chunk.replacedToolResults).toBe(2)
      expect(chunk.replacedCallIds).toEqual(['call_1', 'call_2'])
    }
  })
})

describe('pipeline definition validation', () => {
  function pipelineDefinition(overrides: Record<string, unknown> = {}): AgentDefinition {
    return {
      id: 'test.pipeline',
      version: '1.0.0',
      kind: 'pipeline',
      outputSchema: z.object({ ok: z.boolean() }),
      proposalSchema: 'test-pipeline/1',
      limits: { tokenBudget: 1000 },
      allowedChildren: [{ definitionId: 'test.child', definitionVersion: '1.0.0' }],
      pipeline: async () => ({ ok: true }),
      ...overrides
    } as unknown as AgentDefinition
  }

  it('accepts a valid pipeline definition', () => {
    expect(validateAgentDefinition(pipelineDefinition())).toEqual([])
  })

  it('requires a token budget', () => {
    expect(validateAgentDefinition(pipelineDefinition({ limits: {} }))).toContain('PIPELINE_REQUIRES_BUDGET')
    expect(validateAgentDefinition(pipelineDefinition({ limits: { tokenBudget: 1000 } }))).toEqual([])
  })

  it('requires a non-empty unique child reference list', () => {
    expect(validateAgentDefinition(pipelineDefinition({ allowedChildren: [] }))).toContain(
      'PIPELINE_CHILDREN_REQUIRED'
    )
    expect(
      validateAgentDefinition(
        pipelineDefinition({
          allowedChildren: [
            { definitionId: 'test.child', definitionVersion: '1.0.0' },
            { definitionId: 'test.child', definitionVersion: '1.0.0' }
          ]
        })
      )
    ).toContain('PIPELINE_CHILD_REF_DUPLICATE:1')
    expect(
      validateAgentDefinition(
        pipelineDefinition({ allowedChildren: [{ definitionId: '', definitionVersion: '1.0.0' }] })
      )
    ).toContain('PIPELINE_CHILD_REF_INVALID')
  })

  it('requires a pipeline function and rejects legacy orchestration fields', () => {
    expect(validateAgentDefinition(pipelineDefinition({ pipeline: null }))).toContain(
      'PIPELINE_FUNCTION_REQUIRED'
    )
    expect(validateAgentDefinition(pipelineDefinition({ orchestration: { name: 'legacy' } }))).toContain(
      'PIPELINE_LEGACY_FIELD:orchestration'
    )
    expect(validateAgentDefinition(pipelineDefinition({ childFailurePolicy: 'fail_workflow' }))).toContain(
      'PIPELINE_LEGACY_FIELD:childFailurePolicy'
    )
  })

  it('rejects legacy fields on model definitions', () => {
    expect(validateAgentDefinition(definition({ childFailurePolicy: 'fail_workflow' }))).toContain(
      'MODEL_LEGACY_FIELD:childFailurePolicy'
    )
    expect(validateAgentDefinition(definition({ orchestration: { name: 'legacy' } }))).toContain(
      'MODEL_LEGACY_FIELD:orchestration'
    )
  })
})

describe('api retry chunk', () => {
  it('registers api.retry as a durable chunk', () => {
    expect(isDurableChunk('api.retry')).toBe(true)
  })
})
