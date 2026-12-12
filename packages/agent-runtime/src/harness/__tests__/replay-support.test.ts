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

  it('restores the recorded soft stop reason', () => {
    const budget = {
      steps: 1,
      toolCalls: 0,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0,
      softStop: 'ledger'
    }
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget })]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget })
  })

  it('rejects an unknown soft stop reason', () => {
    const budget = {
      steps: 1,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      softStop: 'mystery'
    }
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget })]
    expect(recoverLastCheckpoint(events, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'budget' }
    })
  })

  it('treats a legacy checkpoint without budget fields as an empty record', () => {
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0 })]
    expect(recoverLastCheckpoint(events, null)).toEqual({ ok: true, budget: null })
  })

  it('returns no budget when the run has no checkpoint', () => {
    expect(recoverLastCheckpoint([emptyToolResult(1, 'c1')], null)).toEqual({ ok: true, budget: null })
  })

  it('rejects a watermark beyond the durable event tail', () => {
    const events = [
      checkpointOf(1, { stepIndex: 2, lastSeq: 5 }),
      eventOf(2, 'tool.result', { kind: 'tool.result', callId: 'c1', result: {} })
    ]
    expect(recoverLastCheckpoint(events, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_WATERMARK_AHEAD', checkpointSeq: 5, tail: 2 }
    })
  })

  it('rejects a snapshot commitment that differs from the run reference', () => {
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: 'b'.repeat(64) })]
    expect(recoverLastCheckpoint(events, 'a'.repeat(64))).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' }
    })
    expect(recoverLastCheckpoint(events, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' }
    })
  })

  it('accepts matching and inline snapshot commitments', () => {
    const hash = 'a'.repeat(64)
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: hash })]
    expect(recoverLastCheckpoint(events, hash)).toEqual({ ok: true, budget: null })
    const inline = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, snapshotRefHash: null })]
    expect(recoverLastCheckpoint(inline, null)).toEqual({ ok: true, budget: null })
  })

  it('rejects a malformed budget record', () => {
    const events = [checkpointOf(1, { stepIndex: 1, lastSeq: 0, budget: { steps: -1 } })]
    expect(recoverLastCheckpoint(events, null)).toEqual({
      ok: false,
      details: { reason: 'CHECKPOINT_INVALID', field: 'budget' }
    })
  })
})

describe('toolResultSeqsOf', () => {
  it('maps call ids to their first durable result seq', () => {
    const events = [
      emptyToolResult(1, 'c1'),
      eventOf(2, 'usage', { kind: 'usage', usage: null }),
      emptyToolResult(3, 'c2')
    ]
    expect([...toolResultSeqsOf(events)]).toEqual([
      ['c1', 1],
      ['c2', 3]
    ])
  })
})

function budgetOf(steps: number): Record<string, number> {
  return { steps, toolCalls: 0, inputTokens: 10, outputTokens: 5, costUsd: 0.25 }
}
