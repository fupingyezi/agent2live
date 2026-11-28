import { describe, expect, it } from 'vitest'
import {
  AGENT_CHILD_RESULT_PAYLOAD_LIMIT,
  AGENT_SESSION_RUN_LIMIT,
  agentApprovalDecisionSchema,
  agentApprovalDtoSchema,
  agentAskUserAnswerSchema,
  agentChildRunListSchema,
  agentEventDtoSchema,
  agentOutputSchema,
  agentRunDtoSchema,
  agentSessionDtoSchema,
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

  it('round-trips degradedBy on a degraded proposal', () => {
    const output = {
      kind: 'proposal' as const,
      proposalSchema: 'prompt-reverse-proposal/1',
      proposalHash: 'a'.repeat(64),
      payload: { note: 'partial' },
      degradedBy: ['arun_01J0', 'arun_01J1']
    }
    expect(agentOutputSchema.parse(output)).toEqual(output)
  })

  it('rejects a degradedBy list beyond the cap', () => {
    expect(() =>
      agentOutputSchema.parse({
        kind: 'proposal',
        proposalSchema: 'x/1',
        proposalHash: 'a'.repeat(64),
        payload: {},
        degradedBy: Array.from({ length: 17 }, (_, i) => `arun_${i}`)
      })
    ).toThrow()
  })

  it('accepts a child result output', () => {
    const output = {
      kind: 'child_result' as const,
      resultSchema: 'agent-child-result/1',
      resultHash: 'c'.repeat(64),
      payload: { findings: ['a'] }
    }
    expect(agentOutputSchema.parse(output)).toEqual(output)
  })

  it('rejects a child result whose resultHash is not sha256 hex', () => {
    expect(() =>
      agentOutputSchema.parse({
        kind: 'child_result',
        resultSchema: 'agent-child-result/1',
        resultHash: 'short',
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

const baseRunDto = {
  id: newId('agentRun'),
  definitionId: 'test',
  definitionVersion: '1.0.0',
  scope: { kind: 'test', id: 't1' },
  status: 'running' as const,
  inputHash: 'a'.repeat(64),
  output: null,
  errorCode: null,
  createdAt: 1,
  finishedAt: null
}

describe('agent run hierarchy fields', () => {
  it('accepts optional parent and depth', () => {
    const dto = { ...baseRunDto, parentRunId: 'arun_0', depth: 1 }
    expect(agentRunDtoSchema.parse(dto).depth).toBe(1)
  })

  it('keeps hierarchy fields optional for existing runs', () => {
    const dto = { ...baseRunDto, status: 'queued' as const }
    expect(agentRunDtoSchema.parse(dto).parentRunId).toBeUndefined()
  })

  it('accepts a null parentRunId for a root run', () => {
    expect(agentRunDtoSchema.parse({ ...baseRunDto, parentRunId: null }).parentRunId).toBeNull()
  })

  it('rejects a depth outside the supported range', () => {
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, depth: -1 })).toThrow()
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, depth: 9 })).toThrow()
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, depth: 1.5 })).toThrow()
  })

  it('rejects a blank parentRunId', () => {
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, parentRunId: '' })).toThrow()
  })
})

describe('agent run session and causation fields', () => {
  it('keeps session and causation fields optional for existing runs', () => {
    const parsed = agentRunDtoSchema.parse(baseRunDto)
    expect(parsed.sessionId).toBeUndefined()
    expect(parsed.causedByRunId).toBeUndefined()
  })

  it('accepts a session id and a causal predecessor', () => {
    const parsed = agentRunDtoSchema.parse({
      ...baseRunDto,
      sessionId: 'ases_01J',
      causedByRunId: 'arun_01H'
    })
    expect(parsed.sessionId).toBe('ases_01J')
    expect(parsed.causedByRunId).toBe('arun_01H')
  })

  it('accepts a null causedByRunId when there is no causal predecessor', () => {
    expect(agentRunDtoSchema.parse({ ...baseRunDto, causedByRunId: null }).causedByRunId).toBeNull()
  })

  it('rejects blank session and causation ids', () => {
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, sessionId: '' })).toThrow()
    expect(() => agentRunDtoSchema.parse({ ...baseRunDto, causedByRunId: '' })).toThrow()
  })
})

describe('agentSessionDtoSchema', () => {
  it('round-trips a session with its runs', () => {
    const dto = {
      id: 'ases_01J',
      createdAt: 5,
      runs: [{ ...baseRunDto, sessionId: 'ases_01J' }]
    }
    expect(agentSessionDtoSchema.parse(dto)).toEqual(dto)
  })

  it('accepts the maximum number of runs', () => {
    const runs = Array.from({ length: AGENT_SESSION_RUN_LIMIT }, (_, i) => ({
      ...baseRunDto,
      id: `arun_${i}`
    }))
    expect(agentSessionDtoSchema.parse({ id: 'ases_01J', createdAt: 1, runs }).runs).toHaveLength(
      AGENT_SESSION_RUN_LIMIT
    )
  })

  it('rejects more runs than the session cap', () => {
    const runs = Array.from({ length: AGENT_SESSION_RUN_LIMIT + 1 }, (_, i) => ({
      ...baseRunDto,
      id: `arun_${i}`
    }))
    expect(() => agentSessionDtoSchema.parse({ id: 'ases_01J', createdAt: 1, runs })).toThrow()
  })

  it('rejects unknown session fields', () => {
    expect(() =>
      agentSessionDtoSchema.parse({ id: 'ases_01J', createdAt: 1, runs: [], extra: true })
    ).toThrow()
  })

  it('rejects a run with unknown fields inside the session', () => {
    expect(() =>
      agentSessionDtoSchema.parse({
        id: 'ases_01J',
        createdAt: 1,
        runs: [{ ...baseRunDto, protocolVersion: 2 }]
      })
    ).toThrow()
  })
})

describe('agentChildRunListSchema', () => {
  it('accepts child runs and rejects extra fields', () => {
    const parsed = agentChildRunListSchema.parse({
      items: [{ ...baseRunDto, parentRunId: baseRunDto.id, depth: 1 }]
    })
    expect(parsed.items).toHaveLength(1)
    expect(() => agentChildRunListSchema.parse({ items: [], extra: true })).toThrow()
  })

  it('rejects more than 100 child runs', () => {
    const items = Array.from({ length: 101 }, (_, i) => ({
      ...baseRunDto,
      id: `arun_${i}`,
      parentRunId: baseRunDto.id,
      depth: 1
    }))
    expect(() => agentChildRunListSchema.parse({ items })).toThrow()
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

  it('issues child result ids', () => {
    expect(newId('agentChildResult').startsWith('acrs_')).toBe(true)
  })
})

describe('child result payload limit', () => {
  it('exports the JSON byte limit shared with the dispatch tool', () => {
    expect(AGENT_CHILD_RESULT_PAYLOAD_LIMIT).toBe(32_768)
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
