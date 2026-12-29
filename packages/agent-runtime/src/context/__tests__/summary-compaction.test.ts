import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../../agent/errors'
import { serializableMessages, type AgentMessage } from '../../loop/messages'
import { type AgentChunkBody } from '../../events/chunks'
import { type AgentProviderGateway } from '../../ports/provider'
import { type PersistedAgentEvent } from '../../events/types'
import { createRunBudget } from '../../loop/step-budget'
import { rebuildHistory } from '../../replay/rebuild'
import type { ChunkEmitter } from '../../events/emitter'
import { createCompactionStrategy, type CompactionRunInput } from '../compaction-strategy'
import { contextSummaryMessageText } from '../summary'

function fakeEmitter() {
  const bodies: Array<{ seq: number; body: AgentChunkBody }> = []
  const emitter: ChunkEmitter = {
    async emit(body) {
      bodies.push({ seq: bodies.length + 1, body })
    },
    state: () => ({
      lastSeq: bodies.at(-1)?.seq ?? 0,
      lastHash: bodies.at(-1) ? hashCanonical(bodies.at(-1)!.body) : null
    })
  }
  return { emitter, bodies }
}

function sourceHashOf(message: AgentMessage): string {
  return hashCanonical(serializableMessages([message]))
}

function summaryGateway(
  responseText: string,
  usage: { inputTokens: number; outputTokens: number } | null = null
): { gateway: AgentProviderGateway; calls: unknown[] } {
  const calls: unknown[] = []
  return {
    calls,
    gateway: {
      async chat(input) {
        calls.push(input)
        return { text: responseText, toolCalls: [], usage, providerRequestId: null }
      }
    }
  }
}

function compactionInput(overrides: Partial<CompactionRunInput> = {}): {
  input: CompactionRunInput
  bodies: Array<{ seq: number; body: AgentChunkBody }>
} {
  const user: AgentMessage = {
    role: 'user',
    text: 'find the bug in the layer pipeline and explain the root cause in detail for the report'
  }
  const assistant: AgentMessage = {
    role: 'assistant',
    text: 'looking at the layers and comparing the contour evidence with the selection mask for every target layer'
  }
  const tool: AgentMessage = { role: 'tool', toolCallId: 'call_1', text: 'layer result' }
  const latest: AgentMessage = { role: 'assistant', text: 'latest answer' }
  const history = [user, assistant, tool, latest]
  const origins = new WeakMap<AgentMessage, number>()
  origins.set(user, 1)
  origins.set(assistant, 2)
  origins.set(tool, 3)
  origins.set(latest, 4)
  const { emitter, bodies } = fakeEmitter()
  const budget = createRunBudget({})
  const { gateway } = summaryGateway(
    JSON.stringify({
      summary: '定位图层问题',
      messages: [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '检查图层' }
      ]
    }),
    { inputTokens: 42, outputTokens: 5 }
  )
  return {
    bodies,
    input: {
      history,
      toolResultSeqs: new Map([['call_1', 3]]),
      assistantSeqs: new Map([
        [2, assistant],
        [4, latest]
      ]),
      messageBudgetTokens: 10,
      fromIndex: 0,
      reason: 'threshold',
      emitter,
      budget,
      signal: new AbortController().signal,
      messageEventSeq: origins,
      summary: {
        gateway,
        provider: { connectionId: 'conn_1', modelId: 'm' },
        runId: 'arun_1',
        definitionId: 'test.loop',
        capabilities: null,
        stepIndex: 3
      },
      ...overrides
    }
  }
}

describe('summary compaction strategy', () => {
  it('summarizes the oldest segment and replaces it with a durable summary message', async () => {
    const { input, bodies } = compactionInput()
    const strategy = createCompactionStrategy('summary')
    const changed = await strategy.compact(input, 'summary')

    expect(changed).toBe(true)
    expect(input.history).toHaveLength(3)
    const summaryMessage = input.history[0]!
    expect(summaryMessage.role).toBe('user')
    expect(summaryMessage.text).toBe(
      contextSummaryMessageText('定位图层问题', [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '检查图层' }
      ])
    )
    expect(input.history.slice(1).map((message) => message.text)).toEqual(['layer result', 'latest answer'])
    expect(input.assistantSeqs.has(2)).toBe(false)
    const emitted = bodies.find((entry) => entry.body.kind === 'context.summarized')!
    expect(emitted.body).toMatchObject({
      kind: 'context.summarized',
      fromSeq: 1,
      toSeq: 2,
      summary: '定位图层问题',
      messageSummaries: [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '检查图层' }
      ],
      usage: { inputTokens: 42, outputTokens: 5 },
      replaced: [
        {
          seq: 1,
          role: 'user',
          hash: sourceHashOf({
            role: 'user',
            text: 'find the bug in the layer pipeline and explain the root cause in detail for the report'
          })
        },
        {
          seq: 2,
          role: 'assistant',
          hash: sourceHashOf({
            role: 'assistant',
            text: 'looking at the layers and comparing the contour evidence with the selection mask for every target layer'
          })
        }
      ]
    })
  })

  it('skips compaction below the auto compact threshold', async () => {
    const { input } = compactionInput({ messageBudgetTokens: 1_000_000 })
    const strategy = createCompactionStrategy('summary')
    expect(await strategy.compact(input, 'summary')).toBe(false)
    expect(input.history).toHaveLength(4)
  })
})

function persisted(seq: number, kind: AgentChunkBody['kind'], payload: unknown): PersistedAgentEvent {
  return {
    runId: 'arun_1',
    seq,
    eventId: `evt_${seq}`,
    parentRunId: null,
    schemaVersion: 'agent-chunk/2',
    surfaceOp: 'none',
    eventHash: hashCanonical({ seq, kind, payload }),
    kind,
    payload,
    emittedAt: 1000
  }
}

describe('context.summarized replay', () => {
  it('replays the summary event into the same model-visible history', () => {
    const user: AgentMessage = { role: 'user', text: 'find the bug' }
    const assistant: AgentMessage = { role: 'assistant', text: 'looking at the layers' }
    const replaced = [
      { seq: 1, role: 'user', hash: sourceHashOf(user) },
      { seq: 2, role: 'assistant', hash: sourceHashOf(assistant) }
    ]
    const events: PersistedAgentEvent[] = [
      persisted(1, 'user.message', {
        message: { text: 'find the bug', images: [] },
        contextHash: 'ctx',
        contextOnly: false
      }),
      persisted(2, 'assistant.message', {
        text: 'looking at the layers',
        toolCalls: [],
        requestHash: 'request',
        toolSchemaHash: 'schema',
        request: {},
        stepIndex: 1
      }),
      persisted(3, 'context.summarized', {
        fromSeq: 1,
        toSeq: 2,
        sourceHash: hashCanonical(replaced),
        summary: '用户要求定位图层问题',
        messageSummaries: [{ role: 'user', summary: '定位图层问题' }],
        replaced
      })
    ]
    const history = rebuildHistory(events, [])
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      role: 'user',
      text: contextSummaryMessageText('用户要求定位图层问题', [{ role: 'user', summary: '定位图层问题' }])
    })
  })

  it('rejects a tampered summary source hash', () => {
    const user: AgentMessage = { role: 'user', text: 'find the bug' }
    const events: PersistedAgentEvent[] = [
      persisted(1, 'user.message', {
        message: { text: 'find the bug', images: [] },
        contextHash: 'ctx'
      }),
      persisted(2, 'context.summarized', {
        fromSeq: 1,
        toSeq: 1,
        sourceHash: 'tampered',
        summary: '摘要',
        messageSummaries: [{ role: 'user', summary: '摘要' }],
        replaced: [{ seq: 1, role: 'user', hash: sourceHashOf(user) }]
      })
    ]
    expect(() => rebuildHistory(events, [])).toThrow(AgentRuntimeError)
  })
})

describe('summary compaction invariants', () => {
  it('rejects a summary that is not smaller than the replaced segment', async () => {
    const user: AgentMessage = { role: 'user', text: 'hi' }
    const assistant: AgentMessage = { role: 'assistant', text: 'ok' }
    const latest: AgentMessage = { role: 'assistant', text: 'latest' }
    const origins = new WeakMap<AgentMessage, number>([
      [user, 1],
      [assistant, 2],
      [latest, 3]
    ])
    const { emitter, bodies } = fakeEmitter()
    const { gateway } = summaryGateway(
      JSON.stringify({
        summary: '这是一段比原始消息更长的摘要文本，用来验证摘要不变量不会被静默接受',
        messages: [
          { role: 'user', summary: '一段很长的用户消息摘要' },
          { role: 'assistant', summary: '一段很长的助手消息摘要' }
        ]
      })
    )
    const input: CompactionRunInput = {
      history: [user, assistant, latest],
      toolResultSeqs: new Map(),
      assistantSeqs: new Map([[2, assistant]]),
      messageBudgetTokens: 1,
      fromIndex: 0,
      reason: 'overflow',
      emitter,
      budget: createRunBudget({}),
      signal: new AbortController().signal,
      messageEventSeq: origins,
      summary: {
        gateway,
        provider: { connectionId: 'conn_1', modelId: 'm' },
        runId: 'arun_1',
        definitionId: 'test.loop',
        capabilities: null,
        stepIndex: 2
      }
    }
    await expect(createCompactionStrategy('summary').compact(input, 'summary')).rejects.toMatchObject({
      code: 'CONTEXT_BUDGET_EXCEEDED',
      details: { reason: 'summary_not_smaller' }
    })
    expect(input.history).toEqual([user, assistant, latest])
    expect(bodies.some((entry) => entry.body.kind === 'context.summarized')).toBe(false)
  })
})
