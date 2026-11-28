import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import { serializableMessages, type PersistedAgentEvent } from '../contracts'
import { rebuildHistory, verifyReplay } from './rebuild'

function replayError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected replay to fail')
}

describe('rebuildHistory', () => {
  it('rebuilds message history from durable events', () => {
    const events = [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'hi', images: [] },
          source: 'input',
          contextHash: 'a'.repeat(64)
        }
      },
      {
        seq: 2,
        kind: 'assistant.message',
        payload: {
          text: 'call',
          toolCalls: [{ id: 'c1', name: 't', argumentsJson: '{}' }],
          requestHash: 'b'.repeat(64),
          toolSchemaHash: 'c'.repeat(64)
        }
      },
      { seq: 3, kind: 'tool.result', payload: { callId: 'c1', result: { value: 1 } } }
    ] as never
    const history = rebuildHistory(events)
    expect(history.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(history[2]!.toolCallId).toBe('c1')
    expect(history[2]!.text).toBe('{"value":1}')
  })

  it('keeps image asset references without image bytes', () => {
    const events = [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: {
            text: '看图',
            images: [{ assetId: 'ast_1', mimeType: 'image/png', hash: 'd'.repeat(64) }]
          },
          source: 'input',
          contextHash: 'a'.repeat(64)
        }
      }
    ] as never
    const images = rebuildHistory(events)[0]!.images ?? []
    expect(images).toEqual([
      {
        assetId: 'ast_1',
        mimeType: 'image/png',
        hash: 'd'.repeat(64),
        data: expect.any(Buffer)
      }
    ])
    expect(images[0]!.data.length).toBe(0)
  })

  it('rejects events that are not ordered by seq', () => {
    const events = [
      { seq: 2, kind: 'user.message', payload: {} },
      { seq: 1, kind: 'user.message', payload: {} }
    ] as never
    expect(replayError(() => rebuildHistory(events))).toMatchObject({ code: 'AGENT_REPLAY_INVALID' })
  })

  it('rejects malformed message payloads and unmatched tool results', () => {
    expect(
      replayError(() => rebuildHistory([{ seq: 1, kind: 'user.message', payload: {} }] as never))
    ).toMatchObject({ code: 'AGENT_REPLAY_INVALID' })
    expect(
      replayError(() =>
        rebuildHistory([{ seq: 1, kind: 'tool.result', payload: { callId: 'c1', result: {} } }] as never)
      )
    ).toMatchObject({ code: 'AGENT_REPLAY_INVALID' })
  })
})

describe('verifyReplay', () => {
  const request = { connectionId: 'conn_1', modelId: 'm', maxTokens: 100, responseFormat: 'json' as const }

  function eventsWith(requestHash: string, userText = 'hi'): never {
    return [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: userText, images: [] },
          source: 'input',
          contextHash: 'a'.repeat(64)
        }
      },
      {
        seq: 2,
        kind: 'assistant.message',
        payload: {
          kind: 'assistant.message',
          text: 'ok',
          toolCalls: [],
          requestHash,
          toolSchemaHash: hashCanonical([]),
          request
        }
      }
    ] as never
  }

  it('accepts a request hash recomputed from the durable history', () => {
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([{ role: 'user', text: 'hi' }]),
      toolSchemaHash: hashCanonical([])
    })
    expect(verifyReplay(eventsWith(requestHash))).toEqual({ ok: true })
  })

  it('detects a tampered request hash', () => {
    const events = [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'hi', images: [] },
          source: 'input',
          contextHash: 'a'.repeat(64)
        }
      },
      {
        seq: 2,
        kind: 'assistant.message',
        payload: {
          kind: 'assistant.message',
          text: 'ok',
          toolCalls: [],
          requestHash: 'b'.repeat(64),
          toolSchemaHash: 'c'.repeat(64),
          request: { connectionId: 'conn_1', modelId: 'm', maxTokens: 100, responseFormat: 'json' }
        }
      }
    ] as never
    const tampered = (
      events as unknown as Array<{ seq: number; kind: string; payload: Record<string, unknown> }>
    ).map((event) =>
      event.kind === 'assistant.message'
        ? { ...event, payload: { ...event.payload, requestHash: 'f'.repeat(64) } }
        : event
    )
    expect(verifyReplay(tampered as unknown as PersistedAgentEvent[])).toEqual({ ok: false, seq: 2 })
  })

  it('detects a tampered durable message body', () => {
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([{ role: 'user', text: 'hi' }]),
      toolSchemaHash: hashCanonical([])
    })
    expect(verifyReplay(eventsWith(requestHash, 'tampered'))).toEqual({ ok: false, seq: 2 })
  })
})
