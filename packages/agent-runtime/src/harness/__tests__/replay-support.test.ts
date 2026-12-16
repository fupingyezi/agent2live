import { describe, expect, it } from 'vitest'
import type { AgentChunkBody, PersistedAgentEvent } from '../../contracts'
import { recoverLastCheckpoint, toolResultSeqsOf } from '../replay-support'

function eventOf(seq: number, kind: AgentChunkBody['kind'], payload: unknown): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/1',
    eventId: `evt_${seq}`,
    runId: 'arun_1',
    parentRunId: null,
    seq,
    emittedAt: 1000,
    eventHash: 'a'.repeat(64),
    kind,
    payload
  }
}

function checkpointOf(seq: number, payload: Record<string, unknown>): PersistedAgentEvent {
  return eventOf(seq, 'checkpoint', { kind: 'checkpoint', checkpointId: `cp_${seq}`, ...payload })
}

const emptyToolResult = (seq: number, callId: string): PersistedAgentEvent =>
  eventOf(seq, 'tool.result', { kind: 'tool.result', callId, result: {} })

describe('recoverLastCheckpoint', () => {
  it('reads the budget from the last checkpoint', () => {
    const events = [
      checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget: budgetOf(1) }),
      eventOf(2, 'tool.result', { kind: 'tool.result', callId: 'c1', result: {} }),
      checkpointOf(3, { stepIndex: 2, lastSeq: 2, budget: budgetOf(2) })
    ]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget: budgetOf(2) })
  })

  it('restores consecutive compaction failures and rejects malformed values', () => {
    const budget = {
      steps: 1,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      consecutiveCompactionFailures: 2
    }
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget })]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget })
    const malformed = [
      checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget: { ...budget, consecutiveCompactionFailures: -1 } })
    ]
    expect(recoverLastCheckpoint(malformed, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'budget' }
    })
  })
})

function budgetOf(steps: number): Record<string, number> {
  return { steps, toolCalls: 0, inputTokens: 10, outputTokens: 5, costUsd: 0.25 }
}
