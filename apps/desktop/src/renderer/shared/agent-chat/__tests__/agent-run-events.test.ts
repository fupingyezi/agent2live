import { describe, expect, it } from 'vitest'
import type { SseFrame } from '../../server-events'
import { AgentRunEventReader, streamAgentRun, type AgentRunStreamItem } from '../api'

function durableFrame(seq: number): SseFrame {
  const event = {
    schemaVersion: 'agent-chunk/2',
    eventId: `evt_${seq}`,
    runId: 'arun_1',
    parentRunId: null,
    seq,
    kind: 'assistant.message',
    emittedAt: 1_760_000_000_000 + seq,
    eventHash: 'a'.repeat(64),
    payload: { text: `step ${seq}` },
    surfaceOp: 'none'
  }
  return { id: String(seq), event: event.kind, data: JSON.stringify(event) }
}

function liveFrame(): SseFrame {
  return {
    event: 'message.delta',
    data: JSON.stringify({
      runId: 'arun_1',
      kind: 'message.delta',
      payload: { text: '推理中' },
      emittedAt: 1_760_000_000_100
    })
  }
}

function finishedFrame(status = 'completed'): SseFrame {
  return { event: 'agent.run.finished', data: JSON.stringify({ runId: 'arun_1', status }) }
}

function wireFrame(frame: SseFrame): string {
  const lines: string[] = []
  if (frame.id !== undefined) lines.push(`id: ${frame.id}`)
  if (frame.event !== undefined) lines.push(`event: ${frame.event}`)
  lines.push(`data: ${frame.data}`)
  return `${lines.join('\n')}\n\n`
}

describe('AgentRunEventReader', () => {
  it('tracks durable sequence and drops replayed or out-of-order frames', () => {
    const reader = new AgentRunEventReader()

    const first = reader.push(durableFrame(3))
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ kind: 'durable', event: { seq: 3, runId: 'arun_1' } })
    expect(reader.lastSeq).toBe(3)

    expect(reader.push(durableFrame(3))).toEqual([])
    expect(reader.push(durableFrame(2))).toEqual([])
    expect(reader.lastSeq).toBe(3)
  })

  it('accepts v2 durable frames with surface metadata', () => {
    const reader = new AgentRunEventReader()
    const event = {
      schemaVersion: 'agent-chunk/2',
      eventId: 'evt_1',
      runId: 'arun_1',
      parentRunId: null,
      seq: 1,
      kind: 'user.message',
      emittedAt: 1_760_000_000_000,
      eventHash: 'a'.repeat(64),
      payload: { kind: 'user.message' },
      surfaceOp: 'append',
      messageId: 'amsg_1',
      source: { kind: 'user-input' }
    }
    const items = reader.push({ id: '1', event: 'user.message', data: JSON.stringify(event) })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'durable',
      event: {
        schemaVersion: 'agent-chunk/2',
        seq: 1,
        surfaceOp: 'append',
        messageId: 'amsg_1',
        source: { kind: 'user-input' }
      }
    })
  })

  it('yields live frames without advancing the replay cursor', () => {
    const reader = new AgentRunEventReader()
    reader.push(durableFrame(1))

    const items = reader.push(liveFrame())
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'live', event: { kind: 'message.delta', runId: 'arun_1' } })
    expect(reader.lastSeq).toBe(1)
  })

  it('finishes once the terminal frame arrives and ignores later frames', () => {
    const reader = new AgentRunEventReader()

    const items = reader.push(finishedFrame())
    expect(items).toEqual([{ kind: 'finished', runId: 'arun_1', status: 'completed' }])
    expect(reader.finished).toEqual({ runId: 'arun_1', status: 'completed' })
    expect(reader.push(durableFrame(4))).toEqual([])
    expect(reader.push(finishedFrame())).toEqual([])
  })

  it('drops malformed frames and unknown terminal statuses', () => {
    const reader = new AgentRunEventReader()

    expect(reader.push({ data: 'not-json' })).toEqual([])
    expect(
      reader.push({
        id: '1',
        event: 'assistant.message',
        data: JSON.stringify({ schemaVersion: 'agent-chunk/2', seq: 1 })
      })
    ).toEqual([])
    expect(
      reader.push({
        id: '1',
        event: 'assistant.message',
        data: JSON.stringify({
          schemaVersion: 'agent-chunk/1',
          eventId: 'evt_1',
          runId: 'arun_1',
          parentRunId: null,
          seq: 1,
          kind: 'assistant.message',
          emittedAt: 1,
          eventHash: 'a'.repeat(64),
          payload: {},
          surfaceOp: 'none'
        })
      })
    ).toEqual([])
    expect(reader.push(finishedFrame('running'))).toEqual([])
    expect(reader.lastSeq).toBe(0)
    expect(reader.finished).toBeNull()
  })
})

describe('streamAgentRun', () => {
  it('resumes from the supplied sequence and stops after the terminal frame', async () => {
    const token = 'a'.repeat(32)
    const items: AgentRunStreamItem[] = []
    let requestedAfter: string | null = null

    await streamAgentRun('arun_1', 7, (item) => items.push(item), new AbortController().signal, {
      getLocalServiceInfo: async () => ({
        baseUrl: 'http://127.0.0.1:43123',
        token,
        pid: 1
      }),
      fetchImpl: async (input, init) => {
        const url = new URL(input)
        requestedAfter = url.searchParams.get('after')
        expect(url.pathname).toBe('/api/v1/agent-runs/arun_1/events')
        expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`)
        return new Response(`${wireFrame(durableFrame(8))}${wireFrame(finishedFrame())}`, {
          status: 200
        })
      }
    })

    expect(requestedAfter).toBe('7')
    expect(items.map((item) => item.kind)).toEqual(['durable', 'finished'])
  })
})
