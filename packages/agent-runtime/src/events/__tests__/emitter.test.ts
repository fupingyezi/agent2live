import { describe, expect, it } from 'vitest'
import { chainEventHash, createChunkEmitter, type EnvelopeDraft } from '../emitter'
import { verifyEventChain } from '../../replay/rebuild'
import type { LiveAgentEvent, PersistedAgentEvent } from '../../contracts'

function harness(start?: { lastSeq: number; lastHash: string | null }) {
  const durable: PersistedAgentEvent[] = []
  const live: LiveAgentEvent[] = []
  let counter = 0
  const emitter = createChunkEmitter({
    runId: 'arun_1',
    parentRunId: null,
    clock: { now: () => 1000 },
    ids: { next: () => `aevt_${++counter}` },
    sink: {
      appendDurable: async (event) => {
        durable.push(event)
      },
      appendLive: (event) => {
        live.push(event)
      },
      publishStatus: () => undefined
    },
    ...(start ? { start } : {})
  })
  return { emitter, durable, live }
}

function draftOf(event: PersistedAgentEvent): EnvelopeDraft {
  const { eventHash: _ignored, ...draft } = event
  return draft
}

describe('chainEventHash', () => {
  it('covers every envelope field and the predecessor', () => {
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: 'aevt_1',
      runId: 'arun_1',
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'tool.result',
      payload: { kind: 'tool.result', callId: 'c1', result: { ok: true } }
    }
    const first = chainEventHash(null, draft)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(chainEventHash(null, draft)).toBe(first)
    expect(chainEventHash(first, draft)).not.toBe(first)
    expect(chainEventHash(null, { ...draft, parentRunId: 'arun_0' })).not.toBe(first)
    expect(chainEventHash(null, { ...draft, seq: 2 })).not.toBe(first)
    expect(chainEventHash(null, { ...draft, eventId: 'aevt_2' })).not.toBe(first)
  })
})

describe('chunk emitter', () => {
  it('stamps the full envelope and chains hashes for durable chunks', async () => {
    const { emitter, durable } = harness()
    await emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
    await emitter.emit({ kind: 'tool.result', callId: 'c1', result: { ok: true } })
    expect(durable.map((event) => event.seq)).toEqual([1, 2])
    expect(durable.map((event) => event.eventId)).toEqual(['aevt_1', 'aevt_2'])
    expect(durable[0]!.schemaVersion).toBe('agent-chunk/2')
    expect(durable[0]!.surfaceOp).toBe('none')
    expect(durable[0]!.parentRunId).toBeNull()
    expect(durable[1]!.eventHash).toBe(chainEventHash(durable[0]!.eventHash, draftOf(durable[1]!)))
    expect(emitter.state()).toEqual({ lastSeq: 2, lastHash: durable[1]!.eventHash })
  })

  it('does not advance seq or stamp event ids for ephemeral chunks', async () => {
    const { emitter, durable, live } = harness()
    await emitter.emit({ kind: 'message.delta', text: '你好' })
    await emitter.emit({ kind: 'status', phase: 'thinking' })
    await emitter.emit({ kind: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })
    expect(live).toHaveLength(2)
    expect(durable.map((event) => event.seq)).toEqual([1])
    expect(durable[0]!.eventId).toBe('aevt_1')
    expect(emitter.state().lastSeq).toBe(1)
  })

  it('hashes durable payloads in their persisted JSON form', async () => {
    const { emitter, durable } = harness()
    const at = new Date('2026-11-28T00:00:00.000Z')
    const bytes = Buffer.from([1, 2, 3])
    await emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
    await emitter.emit({ kind: 'tool.result', callId: 'c1', result: { at, bytes } })
    const stored = durable[1]!
    expect(stored.payload).toEqual({
      kind: 'tool.result',
      callId: 'c1',
      result: {
        at: '2026-11-28T00:00:00.000Z',
        bytes: { type: 'Buffer', data: [1, 2, 3] }
      }
    })
    expect(stored.eventHash).toBe(chainEventHash(durable[0]!.eventHash, draftOf(stored)))
    expect(verifyEventChain(durable)).toEqual({ ok: true })
  })

  it('rejects durable bodies that cannot round-trip through JSON', async () => {
    const { emitter, durable } = harness()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    await expect(emitter.emit({ kind: 'tool.result', callId: 'c1', result: cyclic })).rejects.toMatchObject({
      code: 'SYS_INTERNAL',
      details: { reason: 'CHUNK_NOT_SERIALIZABLE', kind: 'tool.result' }
    })
    expect(durable).toEqual([])
    expect(emitter.state()).toEqual({ lastSeq: 0, lastHash: null })
  })

  it('resumes from a supplied checkpoint state', async () => {
    const { emitter, durable } = harness({ lastSeq: 7, lastHash: 'f'.repeat(64) })
    await emitter.emit({ kind: 'error', code: 'X', retryable: false })
    expect(durable[0]!.seq).toBe(8)
    expect(durable[0]!.eventHash).toBe(chainEventHash('f'.repeat(64), draftOf(durable[0]!)))
  })

  it('serializes concurrent durable emits so seq and hashes chain in order', async () => {
    const { emitter, durable } = harness()
    const first = emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
    const second = emitter.emit({ kind: 'tool.result', callId: 'c1', result: { ok: true } })
    await Promise.all([first, second])
    expect(durable.map((event) => event.seq)).toEqual([1, 2])
    expect(durable[1]!.eventHash).toBe(chainEventHash(durable[0]!.eventHash, draftOf(durable[1]!)))
  })

  it('keeps the durable queue alive after a failed append', async () => {
    const durable: PersistedAgentEvent[] = []
    let counter = 0
    let failNext = true
    const emitter = createChunkEmitter({
      runId: 'arun_1',
      parentRunId: null,
      clock: { now: () => 1000 },
      ids: { next: () => `aevt_${++counter}` },
      sink: {
        appendDurable: async (event) => {
          if (failNext) {
            failNext = false
            throw new Error('append failed')
          }
          durable.push(event)
        },
        appendLive: () => undefined,
        publishStatus: () => undefined
      }
    })
    const failed = emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
    const next = emitter.emit({ kind: 'tool.call.completed', callId: 'c1' })
    await expect(failed).rejects.toThrow('append failed')
    await next
    expect(durable.map((event) => event.seq)).toEqual([1])
    expect(emitter.state().lastSeq).toBe(1)
  })
})
