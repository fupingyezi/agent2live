import { describe, expect, it } from 'vitest'
import type { AgentDefinition, AgentRunRecord, PersistedAgentEvent } from '../../contracts'
import { projectSessionMessages } from '../session-messages'

const run: AgentRunRecord = {
  id: 'arun_1',
  sessionId: 'ases_1',
  parentRunId: null,
  parentSessionId: null,
  causedByRunId: null,
  depth: 0,
  definitionId: 'test.session',
  definitionVersion: '1.0.0',
  scope: { kind: 'live2dDocument', id: 'doc_1' },
  status: 'completed',
  inputHash: 'a'.repeat(64),
  context: {},
  baseHashes: {},
  provider: { connectionId: 'conn_1', modelId: 'model_1' },
  output: null,
  errorCode: null,
  createdAt: 10,
  finishedAt: 20
}

const definition = {
  id: 'test.session',
  version: '1.0.0',
  systemPolicy: '只修改选区。'
} as AgentDefinition

function event(
  seq: number,
  kind: PersistedAgentEvent['kind'],
  payload: Record<string, unknown>
): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/1',
    eventId: `aevt_${String(seq)}`,
    runId: run.id,
    parentRunId: null,
    seq,
    emittedAt: seq,
    eventHash: 'b'.repeat(64),
    kind,
    payload
  }
}

describe('projectSessionMessages', () => {
  it('projects system, user, assistant and tool messages in order', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        event(1, 'user.message', {
          kind: 'user.message',
          message: { text: '提高眼睛高光', images: [] },
          source: 'input',
          contextHash: 'c'.repeat(64)
        }),
        event(2, 'assistant.message', {
          kind: 'assistant.message',
          text: '{"intent":"调整眼睛"}',
          toolCalls: [
            {
              id: 'call_1',
              name: 'layer.preview',
              argumentsJson: '{"documentId":"doc_1"}'
            }
          ]
        }),
        event(3, 'tool.result', {
          kind: 'tool.result',
          callId: 'call_1',
          result: { ok: true }
        })
      ],
      definitionOf: () => definition
    })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(messages[0]).toMatchObject({ role: 'system', text: '只修改选区。' })
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      text: '{"intent":"调整眼睛"}',
      toolCalls: [
        {
          id: 'call_1',
          name: 'layer.preview',
          argumentsJson: '{"documentId":"doc_1"}'
        }
      ]
    })
    expect(messages[3]).toMatchObject({ role: 'tool', toolCallId: 'call_1' })
    expect(messages[3]?.text).toContain('"ok":true')
  })
})
