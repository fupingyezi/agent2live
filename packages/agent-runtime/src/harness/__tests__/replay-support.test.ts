import { describe, expect, it } from 'vitest'
import type { AgentChunkBody } from '../../events/chunks'
import type { PersistedAgentEvent } from '../../events/types'
import { recoverLastCheckpoint, toolResultSeqsOf } from '../replay-support'

function eventOf(seq: number, kind: AgentChunkBody['kind'], payload: unknown): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/2',
    surfaceOp: 'none',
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

const EMPTY_BUDGET = { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }

describe('recoverLastCheckpoint', () => {
  it('reads the budget from the last checkpoint', () => {
    const events = [
      checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget: budgetOf(1), snapshotRefHash: null }),
      emptyToolResult(2, 'c1'),
      checkpointOf(3, { stepIndex: 2, lastSeq: 2, budget: budgetOf(2), snapshotRefHash: null })
    ]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget: budgetOf(2) })
  })

  it('restores consecutive compaction failures and rejects malformed values', () => {
    const budget = {
      steps: 1,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      consecutiveCompactionFailures: 2
    }
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget, snapshotRefHash: null })]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget })
    const malformed = [
      checkpointOf(1, {
        stepIndex: 1,
        lastSeq: 0,
        budget: { ...budget, consecutiveCompactionFailures: -1 },
        snapshotRefHash: null
      })
    ]
    expect(recoverLastCheckpoint(malformed, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'budget' }
    })
  })

  it('reads legacy checkpoints without budget or snapshot as empty records', () => {
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0 })]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget: EMPTY_BUDGET })
  })

  it('uses the empty budget when no checkpoint exists', () => {
    expect(recoverLastCheckpoint([], null)).toEqual({ ok: true, budget: EMPTY_BUDGET })
  })

  it('rejects corrupted watermarks on legacy checkpoints', () => {
    const ahead = [checkpointOf(1, { stepIndex: 1, lastSeq: 5 })]
    expect(recoverLastCheckpoint(ahead, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_WATERMARK_AHEAD', checkpointSeq: 5, tail: 1 }
    })
    const malformed = [checkpointOf(1, { stepIndex: 1, lastSeq: 1.5 })]
    expect(recoverLastCheckpoint(malformed, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'lastSeq' }
    })
  })

  it('compares the snapshot commitment and treats a missing legacy field as inline', () => {
    const hash = 'f'.repeat(64)
    const legacy = [checkpointOf(1, { stepIndex: 1, lastSeq: 0 })]
    expect(recoverLastCheckpoint(legacy, hash)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' }
    })
    const inline = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: null })]
    expect(recoverLastCheckpoint(inline, null)).toEqual({ ok: true, budget: EMPTY_BUDGET })
    const matching = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: hash })]
    expect(recoverLastCheckpoint(matching, hash)).toEqual({ ok: true, budget: EMPTY_BUDGET })
    expect(recoverLastCheckpoint(matching, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' }
    })
    const malformed = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: 1 })]
    expect(recoverLastCheckpoint(malformed, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'snapshotRefHash' }
    })
  })
})

describe('toolResultSeqsOf', () => {
  it('keeps the first durable seq per call id', () => {
    const events = [emptyToolResult(1, 'c1'), emptyToolResult(2, 'c1'), emptyToolResult(3, 'c2')]
    expect([...toolResultSeqsOf(events)]).toEqual([
      ['c1', 1],
      ['c2', 3]
    ])
  })
})

function budgetOf(steps: number): Record<string, number> {
  return { steps, toolCalls: 0, inputTokens: 10, outputTokens: 5 }
}
