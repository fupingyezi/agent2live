import { describe, expect, it } from 'vitest'
import type { AgentDefinition } from '../../agent/definitions'
import type { AgentRunRecord } from '../../ports/store'
import type { PersistedAgentEvent } from '../../events/types'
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

interface EventOptions {
  surfaceOp?: PersistedAgentEvent['surfaceOp']
  messageId?: string
  sourceEventSeqs?: number[]
  source?: PersistedAgentEvent['source']
  schemaVersion?: string
}

function event(
  seq: number,
  kind: PersistedAgentEvent['kind'],
  payload: Record<string, unknown>,
  options: EventOptions = {}
): PersistedAgentEvent {
  return {
    schemaVersion: (options.schemaVersion ?? 'agent-chunk/2') as PersistedAgentEvent['schemaVersion'],
    eventId: `aevt_${String(seq)}`,
    runId: run.id,
    parentRunId: null,
    seq,
    emittedAt: seq,
    eventHash: 'b'.repeat(64),
    kind,
    payload,
    surfaceOp: options.surfaceOp ?? 'none',
    ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
    ...(options.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    ...(options.source === undefined ? {} : { source: options.source })
  }
}

function stepUserEvent(
  seq: number,
  text: string,
  options: {
    source?: string
    messageId?: string
    userText?: string
    steers?: string[]
    injected?: string[]
  } = {}
): PersistedAgentEvent {
  const source = options.source ?? 'input'
  const visible = source === 'input' || source === 'steer' || source === 'inject'
  return event(
    seq,
    'user.message',
    {
      kind: 'user.message',
      message: { text, images: [] },
      source,
      contextHash: 'c'.repeat(64),
      contextOnly: true,
      ...(options.userText === undefined ? {} : { userText: options.userText }),
      ...(options.steers === undefined ? {} : { steers: options.steers }),
      ...(options.injected === undefined ? {} : { injected: options.injected })
    },
    visible
      ? { surfaceOp: 'append', messageId: options.messageId ?? `amsg_u${String(seq)}` }
      : { surfaceOp: 'none' }
  )
}

function assistantEvent(
  seq: number,
  text: string,
  options: {
    replacedSeq?: number
    messageId?: string
    toolCalls?: unknown[]
    source?: PersistedAgentEvent['source']
  } = {}
): PersistedAgentEvent {
  return event(
    seq,
    'assistant.message',
    {
      kind: 'assistant.message',
      text,
      toolCalls: options.toolCalls ?? []
    },
    options.replacedSeq === undefined
      ? {
          surfaceOp: 'append',
          messageId: options.messageId ?? `amsg_a${String(seq)}`,
          ...(options.source === undefined ? {} : { source: options.source })
        }
      : {
          surfaceOp: 'replace',
          sourceEventSeqs: [options.replacedSeq],
          messageId: options.messageId ?? `amsg_a${String(seq)}`,
          ...(options.source === undefined ? {} : { source: options.source })
        }
  )
}

describe('projectSessionMessages', () => {
  it('projects system, user and the final assistant reply with stable message ids', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## 上下文\n提高眼睛高光', { userText: '提高眼睛高光', messageId: 'amsg_u1' }),
        assistantEvent(2, '{"intent":"初版"}', { messageId: 'amsg_a1' }),
        event(3, 'tool.result', { kind: 'tool.result', callId: 'call_1', result: { ok: true } }),
        assistantEvent(4, '{"intent":"调整眼睛"}', {
          replacedSeq: 2,
          messageId: 'amsg_a2',
          toolCalls: [
            {
              id: 'call_1',
              name: 'layer.preview',
              argumentsJson: '{"documentId":"doc_1"}'
            }
          ]
        })
      ],
      definitionOf: () => definition
    })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant'])
    expect(messages[0]).toMatchObject({ id: 'sys:arun_1', role: 'system', text: '只修改选区。' })
    expect(messages[1]).toMatchObject({ id: 'amsg_u1', role: 'user', text: '提高眼睛高光' })
    expect(messages[2]).toMatchObject({
      id: 'amsg_a2',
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

  it('rejects events outside the v2 envelope and invalid surface metadata', () => {
    expect(() =>
      projectSessionMessages({
        runs: [run],
        events: [event(1, 'status', { kind: 'status' }, { schemaVersion: 'agent-chunk/1' })],
        definitionOf: () => null
      })
    ).toThrowError(expect.objectContaining({ code: 'AGENT_REPLAY_INVALID' }))

    expect(() =>
      projectSessionMessages({
        runs: [run],
        events: [
          event(1, 'assistant.message', { kind: 'assistant.message', text: 'x' }, { surfaceOp: 'append' })
        ],
        definitionOf: () => null
      })
    ).toThrowError(expect.objectContaining({ code: 'AGENT_REPLAY_INVALID' }))

    expect(() =>
      projectSessionMessages({
        runs: [run],
        events: [
          assistantEvent(1, 'x', { messageId: 'amsg_a1' }),
          event(
            2,
            'assistant.message',
            { kind: 'assistant.message', text: 'y' },
            { surfaceOp: 'replace', messageId: 'amsg_a2' }
          )
        ],
        definitionOf: () => null
      })
    ).toThrowError(expect.objectContaining({ code: 'AGENT_REPLAY_INVALID' }))
  })
})

describe('projectSessionMessages step contexts', () => {
  it('uses the frozen user text written on the input event', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子', { userText: '拆分裙子' }),
        assistantEvent(2, '   ', {
          toolCalls: [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }]
        }),
        event(3, 'tool.result', { kind: 'tool.result', callId: 'call_1', result: { ok: true } }),
        stepUserEvent(4, '## task\nintent=拆分裙子\n\n## tool-output-media\n变化', {
          userText: '拆分裙子'
        }),
        assistantEvent(5, '', {
          toolCalls: [{ id: 'call_2', name: 'layer.crop', argumentsJson: '{}' }],
          replacedSeq: 2
        }),
        event(6, 'tool.result', { kind: 'tool.result', callId: 'call_2', result: { ok: true } }),
        stepUserEvent(7, '## task\nintent=拆分裙子\n\n## tool-output-media\n再次变化', {
          userText: '拆分裙子'
        }),
        assistantEvent(8, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}', {
          replacedSeq: 5
        })
      ],
      definitionOf: () => null
    })

    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ['user', '拆分裙子'],
      ['assistant', '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
  })

  it('falls back to the first input event text when no frozen user text exists', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子'),
        assistantEvent(2, '{"intent":"拆分裙子"}'),
        stepUserEvent(3, '## task\nintent=拆分裙子\n\n## tool-output-media\n变化'),
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}', {
          replacedSeq: 2
        })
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
      events: [
        stepUserEvent(1, '拆分裙子', { userText: '拆分裙子', messageId: 'amsg_pipeline_input' }),
        event(2, 'pipeline.stage.started', { kind: 'pipeline.stage.started', stageId: 'analyze' })
      ],
      definitionOf: () => ({ id: 'test.pipeline', version: '1.0.0', kind: 'pipeline' }) as AgentDefinition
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
        stepUserEvent(1, '## task\nintent=拆分裙子', { userText: '拆分裙子', messageId: 'amsg_input' }),
        assistantEvent(2, '', {
          toolCalls: [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }],
          messageId: 'amsg_step1'
        }),
        stepUserEvent(3, '## task\nintent=拆分裙子\n\n## 用户转向指示\n- 边界左移一点', {
          source: 'steer',
          steers: ['边界左移一点'],
          messageId: 'amsg_steer'
        }),
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}', {
          replacedSeq: 2,
          messageId: 'amsg_final'
        })
      ],
      definitionOf: () => null
    })

    expect(
      messages.map((message) => [message.role, message.role === 'user' ? message.source : null, message.text])
    ).toEqual([
      ['user', 'input', '拆分裙子'],
      ['user', 'steer', '边界左移一点'],
      ['assistant', null, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
    expect(messages.map((message) => message.id)).toEqual(['amsg_input', 'amsg_steer:steer:0', 'amsg_final'])
  })

  it('preserves relay sender attribution on assistant messages', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        assistantEvent(1, '{"message":"子任务转述"}', {
          messageId: 'amsg_relay',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ases_child' }
        })
      ],
      definitionOf: () => null
    })

    expect(messages).toMatchObject([{ role: 'assistant', id: 'amsg_relay', senderSessionId: 'ases_child' }])
  })
})

describe('projectSessionMessages internal events', () => {
  it('skips internal repair and tool context events', () => {
    const messages = projectSessionMessages({
      runs: [run],
      events: [
        stepUserEvent(1, '## task\nintent=拆分裙子', { userText: '拆分裙子', messageId: 'amsg_input' }),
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
        assistantEvent(4, '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}', {
          messageId: 'amsg_final'
        })
      ],
      definitionOf: () => null
    })

    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ['user', '拆分裙子'],
      ['assistant', '{"intent":"拆分裙子","operations":[],"evidence":{"summary":"完成"}}']
    ])
  })
})
