import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AGENT_STATUS_TRANSITIONS,
  canTransition,
  isDurableChunk,
  serializableMessages,
  validateAgentDefinition,
  type AgentChunkBody,
  type AgentDefinition,
  type AgentRunRecord,
  type NewAgentRunRecord
} from '../contracts'

/** 校验器测试会故意构造非法组合，因此覆写用宽松字典，再断言成定义。 */
function definition(overrides: Record<string, unknown> = {}): AgentDefinition {
  return {
    id: 'test.agent',
    version: '1.0.0',
    kind: 'single',
    systemPolicy: '你是测试助手',
    allowedTools: [],
    outputSchema: z.object({ ok: z.boolean() }),
    proposalSchema: 'test-proposal/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxWallTimeMs: 60_000 },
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
    expect(validateAgentDefinition(definition({ limits: { maxWallTimeMs: 0 } }))).toContain(
      'LIMITS_NOT_POSITIVE'
    )
  })

  it('rejects soft stop thresholds outside their valid ranges', () => {
    expect(
      validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, softStopTokens: 0 } }))
    ).toContain('LIMITS_NOT_POSITIVE')
    for (const ratio of [0, 1.5]) {
      expect(
        validateAgentDefinition(
          definition({ limits: { maxWallTimeMs: 60_000, softStopWallTimeRatio: ratio } })
        )
      ).toContain('LIMITS_NOT_POSITIVE')
    }
  })

  it('rejects non-positive optional limits', () => {
    expect(
      validateAgentDefinition(
        definition({
          limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 0 }
        })
      )
    ).toContain('LIMITS_NOT_POSITIVE')
    expect(
      validateAgentDefinition(
        definition({
          limits: { maxWallTimeMs: 60_000, approvalTimeoutMs: -1 }
        })
      )
    ).toContain('LIMITS_NOT_POSITIVE')
    expect(
      validateAgentDefinition(
        definition({
          limits: {
            maxWallTimeMs: 60_000,
            costBudget: { meter: 'usd', limit: 0 }
          }
        })
      )
    ).toContain('LIMITS_NOT_POSITIVE')
  })

  it('rejects invalid output continuation limits', () => {
    for (const maxOutputContinuations of [0, -1, 1.5]) {
      expect(
        validateAgentDefinition(
          definition({
            limits: { maxWallTimeMs: 60_000, maxOutputContinuations }
          })
        )
      ).toContain('LIMITS_NOT_POSITIVE')
    }
  })

  it('requires tool_workflow definitions to declare at least one tool', () => {
    expect(validateAgentDefinition(definition({ kind: 'workflow' }))).toContain(
      'TOOL_WORKFLOW_REQUIRES_TOOLS'
    )
  })

  it('rejects allowed tools absent from the workflow steps', () => {
    expect(
      validateAgentDefinition(
        definition({
          kind: 'workflow',
          allowedTools: ['test.step', 'test.other'],
          toolWorkflow: [{ toolId: 'test.step', input: {} }]
        })
      )
    ).toContain('WORKFLOW_TOOL_UNDECLARED:test.other')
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

describe('orchestration definition validation', () => {
  const orchestration = {
    name: 'test.workflow',
    allowedChildDefinitionIds: ['test.child'],
    nodeQuotas: { agent: 2 },
    maxDepth: 2,
    maxNodes: 4,
    maxConcurrentReadOnly: 2
  }
  const orchestrationLimits = {
    maxWallTimeMs: 60_000,
    costBudget: { meter: 'tokens' as const, limit: 1000 }
  }

  it('requires the dispatch tool when orchestration is declared', () => {
    expect(
      validateAgentDefinition(definition({ kind: 'coordinator', orchestration, limits: orchestrationLimits }))
    ).toContain('ORCHESTRATION_TOOL_REQUIRED')
    expect(
      validateAgentDefinition(
        definition({
          kind: 'coordinator',
          orchestration,
          allowedTools: ['orchestration.dispatch'],
          limits: orchestrationLimits
        })
      )
    ).toEqual([])
  })

  it('requires a cost budget when orchestration is declared', () => {
    expect(
      validateAgentDefinition(
        definition({ kind: 'coordinator', orchestration, allowedTools: ['orchestration.dispatch'] })
      )
    ).toContain('ORCHESTRATION_REQUIRES_COST_BUDGET')
    expect(
      validateAgentDefinition(
        definition({
          kind: 'coordinator',
          orchestration,
          allowedTools: ['orchestration.dispatch'],
          limits: {
            maxWallTimeMs: 60_000,
            costBudget: { meter: 'usd', limit: 1 }
          }
        })
      )
    ).toEqual([])
  })

  it('rejects orchestration depth beyond the runtime cap', () => {
    expect(
      validateAgentDefinition(
        definition({
          kind: 'coordinator',
          allowedTools: ['orchestration.dispatch'],
          limits: orchestrationLimits,
          orchestration: { ...orchestration, maxDepth: 9 }
        })
      )
    ).toContain('ORCHESTRATION_MAX_DEPTH_EXCEEDED')
  })

  it('rejects orchestration node counts beyond the runtime cap', () => {
    expect(
      validateAgentDefinition(
        definition({
          kind: 'coordinator',
          allowedTools: ['orchestration.dispatch'],
          limits: orchestrationLimits,
          orchestration: { ...orchestration, maxNodes: 17 }
        })
      )
    ).toContain('ORCHESTRATION_MAX_NODES_EXCEEDED')
  })

  it('rejects non-integer or non-positive orchestration bounds', () => {
    const base = {
      kind: 'coordinator',
      allowedTools: ['orchestration.dispatch'],
      limits: orchestrationLimits
    }
    expect(
      validateAgentDefinition(definition({ ...base, orchestration: { ...orchestration, maxDepth: 0 } }))
    ).toContain('ORCHESTRATION_MAX_DEPTH_INVALID')
    expect(
      validateAgentDefinition(definition({ ...base, orchestration: { ...orchestration, maxDepth: 1.5 } }))
    ).toContain('ORCHESTRATION_MAX_DEPTH_INVALID')
    expect(
      validateAgentDefinition(definition({ ...base, orchestration: { ...orchestration, maxNodes: 0 } }))
    ).toContain('ORCHESTRATION_MAX_NODES_INVALID')
    expect(
      validateAgentDefinition(definition({ ...base, orchestration: { ...orchestration, maxNodes: 2.5 } }))
    ).toContain('ORCHESTRATION_MAX_NODES_INVALID')
    expect(
      validateAgentDefinition(
        definition({ ...base, orchestration: { ...orchestration, maxConcurrentReadOnly: 0 } })
      )
    ).toContain('ORCHESTRATION_CONCURRENCY_INVALID')
    expect(
      validateAgentDefinition(
        definition({ ...base, orchestration: { ...orchestration, nodeQuotas: { agent: -1 } } })
      )
    ).toContain('ORCHESTRATION_QUOTA_INVALID')
    expect(
      validateAgentDefinition(
        definition({ ...base, orchestration: { ...orchestration, nodeQuotas: { agent: 1.5 } } })
      )
    ).toContain('ORCHESTRATION_QUOTA_INVALID')
  })

  it('requires a non-empty child definition allowlist', () => {
    const base = {
      kind: 'coordinator',
      allowedTools: ['orchestration.dispatch'],
      limits: orchestrationLimits
    }
    const missing = { ...orchestration } as Record<string, unknown>
    delete missing.allowedChildDefinitionIds
    expect(
      validateAgentDefinition(definition({ ...base, orchestration: missing as typeof orchestration }))
    ).toContain('ORCHESTRATION_CHILD_ALLOWLIST_REQUIRED')
    expect(
      validateAgentDefinition(
        definition({ ...base, orchestration: { ...orchestration, allowedChildDefinitionIds: [] } })
      )
    ).toContain('ORCHESTRATION_CHILD_ALLOWLIST_REQUIRED')
    expect(
      validateAgentDefinition(
        definition({ ...base, orchestration: { ...orchestration, allowedChildDefinitionIds: ['  '] } })
      )
    ).toContain('ORCHESTRATION_CHILD_ALLOWLIST_REQUIRED')
  })

  it('only allows childFailurePolicy together with orchestration', () => {
    expect(validateAgentDefinition(definition({ childFailurePolicy: 'fail_workflow' }))).toContain(
      'CHILD_POLICY_WITHOUT_ORCHESTRATION'
    )
    expect(
      validateAgentDefinition(
        definition({
          kind: 'coordinator',
          orchestration,
          allowedTools: ['orchestration.dispatch'],
          limits: orchestrationLimits,
          childFailurePolicy: 'continue_degraded'
        })
      )
    ).toEqual([])
  })
})

describe('api retry limits', () => {
  it('accepts zero retries and positive base delays', () => {
    expect(
      validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, maxApiRetries: 0 } }))
    ).toEqual([])
    expect(
      validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, apiRetryBaseMs: 500 } }))
    ).toEqual([])
  })

  it('rejects out-of-range or fractional retry settings', () => {
    for (const maxApiRetries of [6, -1, 0.5]) {
      expect(
        validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, maxApiRetries } }))
      ).toContain('API_RETRY_LIMIT_INVALID')
    }
    for (const apiRetryBaseMs of [0, -1, 1.5]) {
      expect(
        validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, apiRetryBaseMs } }))
      ).toContain('API_RETRY_LIMIT_INVALID')
    }
  })

  it('registers api.retry as a durable chunk', () => {
    expect(isDurableChunk('api.retry')).toBe(true)
  })
})

describe('context limits', () => {
  it('accepts bounded runtime media and tool result limits', () => {
    expect(
      validateAgentDefinition(
        definition({
          limits: { maxWallTimeMs: 60_000, runtimeMediaMaxSteps: 4, toolResultModelVisibleBytes: 1024 }
        })
      )
    ).toEqual([])
  })

  it('rejects out-of-range context limits', () => {
    for (const runtimeMediaMaxSteps of [0, 11, 1.5]) {
      expect(
        validateAgentDefinition(definition({ limits: { maxWallTimeMs: 60_000, runtimeMediaMaxSteps } }))
      ).toContain('RUNTIME_MEDIA_LIMIT_INVALID')
    }
    for (const toolResultModelVisibleBytes of [0, -1, 1.5]) {
      expect(
        validateAgentDefinition(
          definition({ limits: { maxWallTimeMs: 60_000, toolResultModelVisibleBytes } })
        )
      ).toContain('TOOL_RESULT_LIMIT_INVALID')
    }
  })
})
