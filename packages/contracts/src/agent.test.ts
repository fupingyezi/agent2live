import { describe, expect, it } from 'vitest'
import {
  agentApprovalDecisionSchema,
  agentApprovalDtoSchema,
  agentAskUserAnswerSchema,
  agentEventDtoSchema,
  agentOutputSchema,
  agentRunDtoSchema,
  createAgentRunRequestSchema,
  isTerminalRunStatus
} from './agent'
import { isId, newId } from './ids'

const request = {
  definitionId: 'prompt.reverse',
  definitionVersion: '1.0.0',
  scope: { kind: 'artProject', id: 'artp_01H' },
  context: { draftId: 'pd_01H' },
  provider: { connectionId: 'conn_x', modelId: 'vision-model' },
  idempotencyKey: 'job-1'
}

describe('createAgentRunRequestSchema', () => {
  it('accepts a model run', () => {
    expect(createAgentRunRequestSchema.parse(request).definitionId).toBe('prompt.reverse')
  })

  it('accepts a tool_workflow run with null provider', () => {
    const parsed = createAgentRunRequestSchema.parse({ ...request, provider: null })
    expect(parsed.provider).toBeNull()
  })

  it('rejects blank idempotencyKey', () => {
    expect(() => createAgentRunRequestSchema.parse({ ...request, idempotencyKey: '' })).toThrow()
  })
})

describe('agentOutputSchema', () => {
  it('accepts proposal output', () => {
    const output = {
      kind: 'proposal' as const,
      proposalSchema: 'prompt-reverse-proposal/1',
      proposalHash: 'a'.repeat(64),
      payload: { note: 'ok' }
    }
    expect(agentOutputSchema.parse(output)).toEqual(output)
  })

  it('rejects a proposalHash that is not sha256 hex', () => {
    expect(() =>
      agentOutputSchema.parse({
        kind: 'proposal',
        proposalSchema: 'x/1',
        proposalHash: 'short',
        payload: {}
      })
    ).toThrow()
  })
})

describe('agentRunDtoSchema', () => {
  it('round-trips waiting_user', () => {
    const dto = {
      id: newId('agentRun'),
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_01H' },
      status: 'waiting_user' as const,
      inputHash: 'b'.repeat(64),
      output: null,
      errorCode: null,
      createdAt: 1,
      finishedAt: null
    }
    expect(agentRunDtoSchema.parse(dto)).toEqual(dto)
  })
})

describe('agent approval decision', () => {
  it('accepts a plain approval decision', () => {
    expect(agentApprovalDecisionSchema.parse({ decision: 'approved' })).toEqual({
      decision: 'approved'
    })
  })

  it('rejects client-supplied proof hashes', () => {
    expect(() =>
      agentApprovalDecisionSchema.parse({
        decision: 'approved',
        proof: { stateHash: 'a'.repeat(64), contentHash: 'b'.repeat(64) }
      })
    ).toThrow()
  })
})

describe('agentApprovalDtoSchema', () => {
  it('round-trips a pending approval that requires proof', () => {
    const dto = {
      id: newId('agentApproval'),
      runId: newId('agentRun'),
      toolId: 'live2d.commitVersion',
      status: 'pending' as const,
      requiresProof: true,
      createdAt: 1,
      resolvedAt: null
    }
    expect(agentApprovalDtoSchema.parse(dto)).toEqual(dto)
  })

  it('rejects an unknown approval status', () => {
    expect(() =>
      agentApprovalDtoSchema.parse({
        id: newId('agentApproval'),
        runId: newId('agentRun'),
        toolId: 'live2d.commitVersion',
        status: 'cancelled',
        requiresProof: false,
        createdAt: 1,
        resolvedAt: null
      })
    ).toThrow()
  })
})

describe('agentEventDtoSchema', () => {
  const event = {
    schemaVersion: 'agent-chunk/1' as const,
    eventId: newId('agentEvent'),
    runId: newId('agentRun'),
    parentRunId: null,
    seq: 1,
    kind: 'chunk',
    emittedAt: 2,
    eventHash: 'c'.repeat(64),
    payload: { delta: 'hi' }
  }

  it('accepts a durable event envelope', () => {
    expect(agentEventDtoSchema.parse(event)).toEqual(event)
  })

  it('rejects a wrong schemaVersion', () => {
    expect(() => agentEventDtoSchema.parse({ ...event, schemaVersion: 'agent-chunk/2' })).toThrow()
  })

  it('rejects a missing eventId', () => {
    const withoutEventId: Record<string, unknown> = { ...event }
    delete withoutEventId.eventId
    expect(() => agentEventDtoSchema.parse(withoutEventId)).toThrow()
  })
})

describe('status helpers', () => {
  it('marks only terminal statuses terminal', () => {
    expect(isTerminalRunStatus('failed')).toBe(true)
    expect(isTerminalRunStatus('waiting_user')).toBe(false)
  })
})

describe('agent ids', () => {
  it('issues valid agent run ids', () => {
    const id = newId('agentRun')
    expect(id.startsWith('arun_')).toBe(true)
    expect(isId('agentRun', id)).toBe(true)
  })
})

describe('agentAskUserAnswerSchema', () => {
  it('accepts answers with null value for defaults', () => {
    const parsed = agentAskUserAnswerSchema.parse({
      answers: [{ questionId: 'q1', value: null }]
    })
    expect(parsed.answers[0]!.value).toBeNull()
  })
})
