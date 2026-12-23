import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { suggestionProgressSteps } from '../ai-progress'

function durable(seq: number, kind: string, payload: unknown): AgentRunStreamItem {
  return {
    kind: 'durable',
    event: {
      schemaVersion: 'agent-chunk/2',
      eventId: `event_${String(seq)}`,
      runId: 'run_1',
      parentRunId: null,
      seq,
      kind,
      emittedAt: seq,
      eventHash: 'a'.repeat(64),
      payload,
      surfaceOp: 'none'
    }
  }
}

function live(kind: string, payload: unknown): AgentRunStreamItem {
  return { kind: 'live', event: { runId: 'run_1', kind, payload, emittedAt: 1 } }
}

describe('suggestionProgressSteps', () => {
  it('waits for the first run event before marking context steps complete', () => {
    expect(suggestionProgressSteps([], false)).toEqual(['active', 'waiting', 'waiting'])
  })

  it('advances from model thinking to proposal using shared run events', () => {
    const thinking = [live('status', { kind: 'status', phase: 'thinking', stepIndex: 1 })]
    expect(suggestionProgressSteps(thinking, false)).toEqual(['done', 'done', 'active'])
    const proposal = durable(1, 'proposal', { kind: 'proposal', payload: {} })
    expect(suggestionProgressSteps([...thinking, proposal], false)).toEqual(['done', 'done', 'done'])
  })

  it('treats terminal runs as fully complete', () => {
    expect(suggestionProgressSteps([], true)).toEqual(['done', 'done', 'done'])
  })
})
