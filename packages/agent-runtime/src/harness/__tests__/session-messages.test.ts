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
  systemPrompt: '只修改选区。'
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

function stepUserEvent(
  seq: number,
  text: string,
  options: { source?: string; steers?: string[]; injected?: string[] } = {}
): PersistedAgentEvent {
  const source = options.source ?? 'input'
  return event(seq, 'user.message', {
    kind: 'user.message',
    message: { text, images: [] },
    source,
    contextHash: 'c'.repeat(64),
    contextOnly: true,
    ...(options.steers === undefined ? {} : { steers: options.steers }),
    ...(options.injected === undefined ? {} : { injected: options.injected })
  })
}

function assistantEvent(seq: number, text: string, toolCalls: unknown[] = []): PersistedAgentEvent {
  return event(seq, 'assistant.message', {
    kind: 'assistant.message',
    text,
    toolCalls
  })
}

describe('projectSessionMessages', () => {
  it('projects system, user and the assistant reply in order', () => {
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

    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant'])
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
  })
})

describe('projectSessionMessages step contexts', () => {
  it('projects one user turn and the final assistant reply across repeated step contexts', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子'),
        assistantEvent(2, '   ', [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }]),
        event(3, 'tool.result', { kind: 'tool.result', callId: 'call_1', result: { ok: true } }),
        stepUserEvent(4, '## task\nintent=拆分裙子\n\n## tool-output-media\n变化'),
        assistantEvent(5, '', [{ id: 'call_2', name: 'layer.crop', argumentsJson: '{}' }]),
        event(6, 'tool.result', { kind: 'tool.result', callId: 'call_2', result: { ok: true } }),
        stepUserEvent(7, '## task\nintent=拆分裙子\n\n## tool-output-media\n再次变化'),
        assistantEvent(8, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}')
      ],
      definitionOf: () => null,
      sessionUserMessageResolver: () => '拆分裙子'
    })

    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ['user', '拆分裙子'],
      ['assistant', '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
  })

  it('keeps the first input context when the host does not resolve user text', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子'),
        assistantEvent(2, '{"intent":"拆分裙子"}'),
        stepUserEvent(3, '## task\nintent=拆分裙子\n\n## tool-output-media\n变化'),
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}')
      ],
      definitionOf: () => null
    })

    expect(messages.filter((message) => message.role === 'user').map((message) => message.text)).toEqual([
      '## task\nintent=拆分裙子'
    ])
    expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(1)
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      text: '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}'
    })
  })
})

describe('projectSessionMessages pipeline and steer turns', () => {
  it('projects pipeline output as the assistant reply', () => {
    const pipelineRun: AgentRunRecord = {
      ...run,
      definitionId: 'test.pipeline',
      output: {
        kind: 'proposal',
        proposalSchema: 'test-proposal/1',
        proposalHash: 'd'.repeat(64),
        payload: {
          intent: '拆分裙子',
          operations: [],
          evidence: { summary: '已生成图层改动' }
        }
      }
    }
    const messages = projectSessionMessages({
      runs: [pipelineRun],
      events: [event(1, 'pipeline.stage.started', { kind: 'pipeline.stage.started', stageId: 'analyze' })],
      definitionOf: () => ({ id: 'test.pipeline', version: '1.0.0', kind: 'pipeline' }) as AgentDefinition,
      sessionUserMessageResolver: () => '拆分裙子'
    })

    expect(messages).toMatchObject([
      { role: 'user', source: 'input', text: '拆分裙子', runId: run.id },
      { role: 'assistant', runId: run.id }
    ])
    expect(JSON.parse(messages[1]!.text)).toEqual(
      pipelineRun.output?.kind === 'proposal' ? pipelineRun.output.payload : null
    )
  })

  it('projects consumed steer inputs as separate user turns', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子'),
        assistantEvent(2, '', [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }]),
        stepUserEvent(3, '## task\nintent=拆分裙子\n\n## 用户转向指示\n- 边界左移一点', {
          source: 'steer',
          steers: ['边界左移一点']
        }),
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}')
      ],
      definitionOf: () => null,
      sessionUserMessageResolver: () => '拆分裙子'
    })

    expect(
      messages.map((message) => [message.role, message.role === 'user' ? message.source : null, message.text])
    ).toEqual([
      ['user', 'input', '拆分裙子'],
      ['user', 'steer', '边界左移一点'],
      ['assistant', null, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
  })
})

describe('projectSessionMessages internal events', () => {
  it('skips internal repair and tool context events', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子'),
        event(2, 'user.message', {
          kind: 'user.message',
          message: { text: 'repair prompt', images: [] },
          source: 'repair',
          contextHash: 'c'.repeat(64)
        }),
        event(3, 'user.message', {
          kind: 'user.message',
          message: { text: 'tool follow-up context', images: [] },
          source: 'tool',
          contextHash: 'c'.repeat(64)
        }),
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}')
      ],
      definitionOf: () => null,
      sessionUserMessageResolver: () => '拆分裙子'
    })

    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ['user', '拆分裙子'],
      ['assistant', '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
  })
})
