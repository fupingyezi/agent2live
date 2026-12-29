import { describe, expect, it } from 'vitest'
import type { PersistedAgentEvent } from '../../events/types'
import { foldSurface } from '../surface'

function eventOf(input: {
  runId: string
  seq: number
  kind: PersistedAgentEvent['kind']
  surfaceOp: NonNullable<PersistedAgentEvent['surfaceOp']>
  messageId: string
  sourceEventSeqs?: number[]
}): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/2',
    eventId: `aevt_${input.runId}_${String(input.seq)}`,
    runId: input.runId,
    parentRunId: null,
    seq: input.seq,
    emittedAt: input.seq,
    eventHash: 'a'.repeat(64),
    kind: input.kind,
    payload: { kind: input.kind },
    surfaceOp: input.surfaceOp,
    messageId: input.messageId,
    ...(input.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: input.sourceEventSeqs })
  }
}

describe('foldSurface', () => {
  it('applies replace only to the same run when runs share sequence numbers', () => {
    const nodes = foldSurface([
      eventOf({ runId: 'arun_1', seq: 1, kind: 'user.message', surfaceOp: 'append', messageId: 'amsg_u1' }),
      eventOf({
        runId: 'arun_1',
        seq: 2,
        kind: 'assistant.message',
        surfaceOp: 'append',
        messageId: 'amsg_a1'
      }),
      eventOf({ runId: 'arun_2', seq: 1, kind: 'user.message', surfaceOp: 'append', messageId: 'amsg_u2' }),
      eventOf({
        runId: 'arun_2',
        seq: 2,
        kind: 'assistant.message',
        surfaceOp: 'append',
        messageId: 'amsg_a2'
      }),
      eventOf({
        runId: 'arun_2',
        seq: 3,
        kind: 'assistant.message',
        surfaceOp: 'replace',
        sourceEventSeqs: [2],
        messageId: 'amsg_a3'
      })
    ])

    expect(nodes.filter((node) => node.runId === 'arun_1').map((node) => node.messageId)).toEqual([
      'amsg_u1',
      'amsg_a1'
    ])
    expect(nodes.filter((node) => node.runId === 'arun_2').map((node) => node.messageId)).toEqual([
      'amsg_u2',
      'amsg_a3'
    ])
  })

  it('orders nodes within a run by sequence and drops non-surface events', () => {
    const nodes = foldSurface([
      eventOf({
        runId: 'arun_1',
        seq: 2,
        kind: 'assistant.message',
        surfaceOp: 'append',
        messageId: 'amsg_a1'
      }),
      eventOf({ runId: 'arun_1', seq: 3, kind: 'tool.result', surfaceOp: 'none', messageId: 'amsg_ignored' }),
      eventOf({ runId: 'arun_1', seq: 1, kind: 'user.message', surfaceOp: 'append', messageId: 'amsg_u1' })
    ])

    expect(nodes.map((node) => node.messageId)).toEqual(['amsg_u1', 'amsg_a1'])
  })
})
