import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import { serializableMessages, type AgentMessage } from '../../loop/messages'
import { type PersistedAgentEvent } from '../../events/types'
import { chainEventHash, type EnvelopeDraft } from '../../events/emitter'
import { compactedAssistantText } from '../../persistence/compaction'
import * as rebuildModule from '../rebuild'
import {
  materializeSessionHistory,
  rebuildHistory,
  verifyEventChain,
  verifyReplay,
  verifySystemPrompt
} from '../rebuild'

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

  it('ignores audit events such as skill loads when rebuilding history', () => {
    const events = [
      {
        seq: 1,
        kind: 'skill.loaded',
        payload: { kind: 'skill.loaded', skills: [], rejected: [], ignored: [] }
      },
      {
        seq: 2,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'hi', images: [] },
          source: 'input',
          contextHash: 'a'.repeat(64)
        }
      }
    ] as never
    const history = rebuildHistory(events)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ role: 'user', text: 'hi' })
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

  function openToolCallEvents(): Array<{ seq: number; kind: string; payload: unknown }> {
    return [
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
          text: 'call',
          toolCalls: [{ id: 'c1', name: 't', argumentsJson: '{}' }]
        }
      }
    ]
  }

  it('rejects a stream that ends with an open tool call', () => {
    expect(replayError(() => rebuildHistory(openToolCallEvents() as never))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID'
    })
  })

  it('rejects a user message that arrives before outstanding tool results', () => {
    const events = [
      ...openToolCallEvents(),
      {
        seq: 3,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'next', images: [] },
          source: 'input',
          contextHash: 'b'.repeat(64)
        }
      }
    ] as never
    expect(replayError(() => rebuildHistory(events))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID'
    })
  })
})

describe('verifyReplay', () => {
  const request = {
    connectionId: 'conn_1',
    modelId: 'm',
    maxTokens: 100,
    responseFormat: 'json' as const,
    systemHash: hashCanonical('sys'),
    contextHash: 'a'.repeat(64)
  }

  function eventsWith(requestHash: string, userText = 'hi', contextHash = 'a'.repeat(64)): never {
    return [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: userText, images: [] },
          source: 'input',
          contextHash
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

  it('replaces a previous context-only user message with the current projection', () => {
    const toolCalls = [{ id: 'c1', name: 't', argumentsJson: '{}' }]
    const firstHash = hashCanonical({
      ...request,
      contextHash: 'a'.repeat(64),
      messages: serializableMessages([{ role: 'user', text: 'first projection' }]),
      toolSchemaHash: hashCanonical([])
    })
    const secondHash = hashCanonical({
      ...request,
      contextHash: 'b'.repeat(64),
      messages: serializableMessages([
        { role: 'assistant', text: '', toolCalls },
        { role: 'tool', toolCallId: 'c1', text: '{"ok":true}' },
        { role: 'user', text: 'second projection' }
      ]),
      toolSchemaHash: hashCanonical([])
    })
    const events = [
      {
        seq: 1,
        kind: 'user.message',
        payload: {
          message: { text: 'first projection', images: [] },
          source: 'input',
          contextHash: 'a'.repeat(64),
          contextOnly: true
        }
      },
      {
        seq: 2,
        kind: 'assistant.message',
        payload: {
          text: '',
          toolCalls,
          requestHash: firstHash,
          toolSchemaHash: hashCanonical([]),
          request: { ...request, contextHash: 'a'.repeat(64) }
        }
      },
      { seq: 3, kind: 'tool.result', payload: { callId: 'c1', result: { ok: true } } },
      {
        seq: 4,
        kind: 'user.message',
        payload: {
          message: { text: 'second projection', images: [] },
          source: 'input',
          contextHash: 'b'.repeat(64),
          contextOnly: true
        }
      },
      {
        seq: 5,
        kind: 'assistant.message',
        payload: {
          text: '{"answer":1}',
          toolCalls: [],
          requestHash: secondHash,
          toolSchemaHash: hashCanonical([]),
          request: { ...request, contextHash: 'b'.repeat(64) }
        }
      }
    ] as never
    expect(verifyReplay(events)).toEqual({ ok: true })
    expect(rebuildHistory(events).map((message) => message.text)).toEqual([
      '',
      '{"ok":true}',
      'second projection',
      '{"answer":1}'
    ])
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
          request: {
            connectionId: 'conn_1',
            modelId: 'm',
            maxTokens: 100,
            responseFormat: 'json',
            systemHash: hashCanonical('sys'),
            contextHash: 'a'.repeat(64)
          }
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

  it('detects a user context hash that does not match the request commitment', () => {
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([{ role: 'user', text: 'hi' }]),
      toolSchemaHash: hashCanonical([])
    })
    expect(verifyReplay(eventsWith(requestHash, 'hi', 'b'.repeat(64)))).toEqual({ ok: false, seq: 2 })
  })

  it('accepts tool workflow streams without conversation events', () => {
    const events = [
      { seq: 1, kind: 'tool.call.requested', payload: { call: { id: 'wf_1' } } },
      { seq: 2, kind: 'tool.result', payload: { callId: 'wf_1', result: { ok: true } } },
      { seq: 3, kind: 'proposal', payload: { proposalHash: 'd'.repeat(64) } }
    ] as never
    expect(verifyReplay(events)).toEqual({ ok: true })
  })
})

describe('verifySystemPrompt', () => {
  function assistantEvent(systemPrompt: string, version?: string): PersistedAgentEvent[] {
    return [
      {
        seq: 1,
        kind: 'assistant.message',
        payload: {
          text: '{}',
          toolCalls: [],
          requestHash: 'a'.repeat(64),
          toolSchemaHash: 'b'.repeat(64),
          request: {
            connectionId: 'conn',
            modelId: 'm',
            maxTokens: 100,
            responseFormat: null,
            systemHash: hashCanonical(systemPrompt),
            ...(version === undefined ? {} : { systemPromptVersion: version }),
            contextHash: 'c'.repeat(64)
          }
        }
      }
    ] as never
  }

  it('still hash-checks legacy events without a recorded prompt version', () => {
    expect(verifySystemPrompt(assistantEvent('policy-v1'), 'policy-v1')).toBe('ok')
    expect(verifySystemPrompt(assistantEvent('policy-v1'), 'changed')).toBe('system_changed')
    expect(verifySystemPrompt(assistantEvent('policy-v1'), 'changed', '2.0.0')).toBe('system_changed')
  })

  it('rejects a prompt change within the same recorded version', () => {
    expect(verifySystemPrompt(assistantEvent('policy-v1', '1'), 'policy-v1', '1')).toBe('ok')
    expect(verifySystemPrompt(assistantEvent('policy-v1', '1'), 'changed', '1')).toBe('system_changed')
  })

  it('treats an explicit prompt version upgrade as a compatible change', () => {
    expect(verifySystemPrompt(assistantEvent('policy-v1', '1'), 'changed', '2')).toBe('version_changed')
    expect(verifySystemPrompt(assistantEvent('policy-v1', '2'), 'policy-v1', '2')).toBe('ok')
  })

  it('accepts streams without assistant requests and exposes no duplicate hash verifier', () => {
    expect(verifySystemPrompt([], 'sys')).toBe('ok')
    expect('verifySystemHash' in rebuildModule).toBe(false)
  })
})

describe('verifyEventChain', () => {
  const bodies: Array<Pick<PersistedAgentEvent, 'kind' | 'payload'>> = [
    {
      kind: 'user.message',
      payload: {
        kind: 'user.message',
        message: { text: 'hi', images: [] },
        source: 'input',
        contextHash: 'a'.repeat(64)
      }
    },
    {
      kind: 'assistant.message',
      payload: { kind: 'assistant.message', text: 'ok', toolCalls: [] }
    },
    {
      kind: 'tool.result',
      payload: { kind: 'tool.result', callId: 'c1', result: { value: 1 } }
    }
  ]

  function chained(): PersistedAgentEvent[] {
    let previousHash: string | null = null
    return bodies.map((body, index) => {
      const draft: EnvelopeDraft = {
        schemaVersion: 'agent-chunk/2',
        surfaceOp: 'none',
        eventId: `aevt_chain_${index + 1}`,
        runId: 'arun_chain',
        parentRunId: null,
        seq: index + 1,
        emittedAt: 1000 + index,
        kind: body.kind,
        payload: body.payload
      }
      const eventHash = chainEventHash(previousHash, draft)
      previousHash = eventHash
      return { ...draft, eventHash }
    })
  }

  it('accepts a complete chain and an empty stream', () => {
    expect(verifyEventChain(chained())).toEqual({ ok: true })
    expect(verifyEventChain([])).toEqual({ ok: true })
  })

  it('rejects a rewritten event hash', () => {
    const events = chained()
    events[1] = { ...events[1]!, eventHash: 'f'.repeat(64) }
    expect(verifyEventChain(events)).toEqual({ ok: false, seq: 2 })
  })

  it('rejects a stream whose first seq is not 1', () => {
    expect(verifyEventChain(chained().slice(1))).toEqual({ ok: false, seq: 2 })
  })

  it('rejects a stream with a removed middle event', () => {
    const events = chained()
    expect(verifyEventChain([events[0]!, events[2]!])).toEqual({ ok: false, seq: 3 })
  })

  it('rejects a rewritten payload whose hash was not recomputed', () => {
    const events = chained()
    events[2] = {
      ...events[2]!,
      payload: { kind: 'tool.result', callId: 'c1', result: { value: 2 } }
    }
    expect(verifyEventChain(events)).toEqual({ ok: false, seq: 3 })
  })
})

describe('materializeSessionHistory', () => {
  it('drops assembly projections and keeps only the last user delta', () => {
    const messages: AgentMessage[] = [
      { role: 'user', text: 'projection one', contextOnly: true },
      { role: 'assistant', text: 'answer one' },
      { role: 'user', text: 'projection two', contextOnly: true, retainedText: '转向：保留选区' },
      { role: 'assistant', text: 'answer two' },
      { role: 'user', text: 'typed input' }
    ]
    expect(materializeSessionHistory(messages)).toEqual([
      { role: 'assistant', text: 'answer one' },
      { role: 'user', text: '转向：保留选区' },
      { role: 'assistant', text: 'answer two' },
      { role: 'user', text: 'typed input' }
    ])
  })

  it('strips the output contract and bounds the retained projection excerpt', () => {
    const projection = `## task\nintent=keep going ${'x'.repeat(1_500)}`
    const messages: AgentMessage[] = [
      { role: 'assistant', text: 'answer' },
      {
        role: 'user',
        text: `${projection}\n\n## output-contract\nReturn exactly one JSON object.`,
        contextOnly: true
      }
    ]
    const materialized = materializeSessionHistory(messages)
    expect(materialized[1]).toEqual({ role: 'user', text: projection.slice(0, 1_000) })
    expect(materialized[1]!.text).not.toContain('output-contract')
  })

  it('drops an empty assembly message', () => {
    expect(materializeSessionHistory([{ role: 'user', text: ' ', contextOnly: true }])).toEqual([])
  })
})

describe('context.assistant_compacted replay', () => {
  function assistantEvent(seq: number, text: string): PersistedAgentEvent {
    return {
      seq,
      kind: 'assistant.message',
      payload: {
        text,
        toolCalls: [],
        requestHash: 'a'.repeat(64),
        toolSchemaHash: 'b'.repeat(64)
      }
    } as unknown as PersistedAgentEvent
  }

  it('folds the assistant messages named by the event seqs', () => {
    const events = [
      assistantEvent(1, 'first'),
      assistantEvent(2, 'second'),
      {
        seq: 3,
        kind: 'context.assistant_compacted',
        payload: {
          kind: 'context.assistant_compacted',
          replacedAssistantSeqs: [1],
          freedTokens: 12
        }
      } as unknown as PersistedAgentEvent
    ]

    const history = rebuildHistory(events)

    expect(history.map((message) => message.text)).toEqual([compactedAssistantText(), 'second'])
  })

  it('rejects unknown or out-of-range assistant seqs', () => {
    const events = [
      assistantEvent(1, 'first'),
      {
        seq: 2,
        kind: 'context.assistant_compacted',
        payload: {
          kind: 'context.assistant_compacted',
          replacedAssistantSeqs: [9],
          freedTokens: 12
        }
      } as unknown as PersistedAgentEvent
    ]

    expect(replayError(() => rebuildHistory(events))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'COMPACTION_INVALID', field: 'replacedAssistantSeqs' }
    })
  })
})

describe('tool exposure replay', () => {
  it('recovers only successful authorized search results from durable events, independent of compacted history', () => {
    const identity = { name: 'custom.one', version: '1', schemaHash: 'a'.repeat(64) }
    const unknown = { name: 'custom.new', version: '1', schemaHash: 'b'.repeat(64) }
    const events = [
      {
        seq: 1,
        kind: 'user.message',
        payload: { toolCatalog: [identity], toolNames: ['agent.tool_search'] }
      },
      { seq: 2, kind: 'assistant.message', payload: { toolCalls: [{ id: 's', name: 'agent.tool_search' }] } },
      {
        seq: 3,
        kind: 'tool.result',
        payload: {
          callId: 's',
          result: {
            ok: true,
            output: {
              matches: [
                { ...identity, source: 'custom', description: 'one' },
                { ...unknown, source: 'custom', description: 'not authorized' }
              ],
              unavailable: [],
              message: 'found'
            }
          }
        }
      },
      { seq: 4, kind: 'context.compacted', payload: {} }
    ] as unknown as PersistedAgentEvent[]
    expect(rebuildModule.recoverToolExposure(events)).toEqual({ catalog: [identity], selected: [identity] })
  })
})
