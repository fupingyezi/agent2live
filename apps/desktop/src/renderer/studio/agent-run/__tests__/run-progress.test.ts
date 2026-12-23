import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '@studio/api'
import { runProgressOf, runStreamHint } from '../run-progress'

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

describe('runProgressOf', () => {
  it('returns null for phase-only status events instead of inventing a percentage', () => {
    const events = [
      durable(1, 'status', { kind: 'status', phase: 'thinking', stepIndex: 1 }),
      live('status', { kind: 'status', phase: 'thinking' })
    ]
    expect(runProgressOf(events)).toBeNull()
  })

  it('reads the latest explicit numeric progress and clamps it to 0..100', () => {
    expect(
      runProgressOf([
        durable(1, 'status', { kind: 'status', phase: 'thinking', progress: 40 }),
        durable(2, 'status', { kind: 'status', phase: 'thinking', progress: 120 }),
        { kind: 'finished', runId: 'run_1', status: 'completed' }
      ])
    ).toBe(100)
    expect(
      runProgressOf([
        live('status', { kind: 'status', phase: 'thinking', progress: 42 }),
        live('message.delta', { kind: 'message.delta', text: 'x' })
      ])
    ).toBe(42)
  })

  it('ignores non-numeric or non-finite progress payloads', () => {
    expect(
      runProgressOf([
        durable(1, 'status', { kind: 'status', phase: 'thinking', progress: '50' }),
        durable(2, 'status', { kind: 'status', phase: 'thinking', progress: Number.NaN })
      ])
    ).toBeNull()
  })
})

describe('runStreamHint', () => {
  it('only reports stream interruptions', () => {
    expect(runStreamHint('reconnecting')).toBe('连接中断，正在重连')
    expect(runStreamHint('error')).toBe('连接中断，正在重新获取状态')
    expect(runStreamHint('streaming')).toBeNull()
    expect(runStreamHint('finished')).toBeNull()
    expect(runStreamHint('idle')).toBeNull()
  })
})
